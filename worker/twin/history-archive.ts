import { createHash } from 'node:crypto';
import {
  HOUR_MS,
  DAY_MS,
  historyCellKey,
  mergeHistoryCells,
  passengerWaitCell,
  type HistoryCell,
} from '../../shared/motion/transit-history';
import { zagrebDate } from '../../shared/motion/episode-learning';
import { arrivalPartition, type ExpectedBoardingOccurrence } from '../../shared/motion/arrival-opportunities';
import { projectBoardingProxy, type BoardingScope, type StopVisit } from '../../shared/transit-observations';
import {
  historyMonth,
  historyScopeKey,
  HISTORY_BATCH_BYTES,
  type HistoryBatch,
  type HistoryCoverage,
  zagrebHour,
  zagrebMidnight,
} from './history-batch';
import { validateHistoryQuery } from './transit-history-store';
import { TRANSIT_BAND_HOURS, type TransitTimeBand } from '../../shared/statistika-v2';
import type { TransitReportQuery } from '../../shared/statistika-v2';
import { knownHistoryRefusal, unknownHistoryWait, describeHistoryRefusal, countHistoryRefusal,
  type HistoryRefusal, type HistoryRefusalCounter } from './history-unknown';

export function ensureHistoryArchive(sql: SqlStorage) {
  sql.exec('CREATE TABLE IF NOT EXISTS history_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  sql.exec(
    'CREATE TABLE IF NOT EXISTS history_receipts (source TEXT PRIMARY KEY, sequence INTEGER NOT NULL, hash TEXT NOT NULL)',
  );
  sql.exec(`CREATE TABLE IF NOT EXISTS history_cells (cell TEXT NOT NULL, bucket INTEGER NOT NULL, service_date TEXT NOT NULL,
    kind TEXT NOT NULL, entity TEXT NOT NULL, route TEXT NOT NULL, direction INTEGER NOT NULL, mode TEXT NOT NULL, proxy TEXT NOT NULL,
    body TEXT NOT NULL, PRIMARY KEY(cell,bucket))`);
  for (const [name, columns] of Object.entries({
    bucket: 'bucket',
    selection: 'entity,route,direction,bucket',
    entity: 'entity,bucket',
    route: 'route,direction,bucket',
    mode: 'mode,bucket',
    date: 'service_date,bucket',
  }))
    sql.exec(`CREATE INDEX IF NOT EXISTS history_${name} ON history_cells (${columns})`);
  sql.exec('CREATE INDEX IF NOT EXISTS history_cell_rollup ON history_cells(service_date,cell,bucket)');
  sql.exec('CREATE INDEX IF NOT EXISTS history_cell_export ON history_cells(service_date,bucket,cell)');
  sql.exec(`CREATE TABLE IF NOT EXISTS history_rollups (cell TEXT NOT NULL,service_date TEXT NOT NULL,band TEXT NOT NULL,
    kind TEXT NOT NULL,entity TEXT NOT NULL,route TEXT NOT NULL,direction INTEGER NOT NULL,mode TEXT NOT NULL,proxy TEXT NOT NULL,body TEXT NOT NULL,
    PRIMARY KEY(cell,service_date,band))`);
  for (const [name, columns] of Object.entries({
    selection: 'entity,service_date,band',
    route: 'route,direction,service_date,band',
    date: 'service_date,band',
  }))
    sql.exec(`CREATE INDEX IF NOT EXISTS history_rollup_${name} ON history_rollups(${columns})`);
  sql.exec(
    'CREATE TABLE IF NOT EXISTS history_visits (event TEXT PRIMARY KEY, expected_key TEXT, scope TEXT NOT NULL, at INTEGER NOT NULL, body TEXT NOT NULL)',
  );
  sql.exec('CREATE INDEX IF NOT EXISTS history_visits_expected ON history_visits(expected_key)');
  sql.exec('CREATE INDEX IF NOT EXISTS history_visits_time ON history_visits(at)');
  sql.exec('CREATE INDEX IF NOT EXISTS history_visits_scope ON history_visits(scope,at)');
  sql.exec(
    'CREATE TABLE IF NOT EXISTS history_expected (id TEXT PRIMARY KEY, scope TEXT NOT NULL, at INTEGER NOT NULL, body TEXT NOT NULL)',
  );
  sql.exec('CREATE INDEX IF NOT EXISTS history_expected_time ON history_expected(at)');
  sql.exec('CREATE INDEX IF NOT EXISTS history_expected_scope ON history_expected(scope,at)');
  sql.exec(
    'CREATE TABLE IF NOT EXISTS history_coverage (route TEXT NOT NULL,start INTEGER NOT NULL, end INTEGER NOT NULL, fresh INTEGER NOT NULL, joined INTEGER NOT NULL, source INTEGER,PRIMARY KEY(route,start))',
  );
  sql.exec(
    'CREATE TABLE IF NOT EXISTS history_coverage_hours (route TEXT NOT NULL,bucket INTEGER NOT NULL,fresh INTEGER NOT NULL,joined INTEGER NOT NULL,joint INTEGER NOT NULL,source INTEGER,PRIMARY KEY(route,bucket))',
  );
  sql.exec(
    'CREATE TABLE IF NOT EXISTS history_wait_jobs (scope TEXT NOT NULL,bucket INTEGER NOT NULL,versions TEXT NOT NULL,PRIMARY KEY(scope,bucket))',
  );
  sql.exec('CREATE INDEX IF NOT EXISTS history_wait_jobs_bucket ON history_wait_jobs(bucket,scope)');
  sql.exec('CREATE INDEX IF NOT EXISTS history_coverage_start ON history_coverage(start)');
  sql.exec(
    'CREATE TABLE IF NOT EXISTS history_export_chunks (day TEXT NOT NULL,part INTEGER NOT NULL,body BLOB NOT NULL,PRIMARY KEY(day,part))',
  );
  sql.exec('CREATE TABLE IF NOT EXISTS history_exports (day TEXT PRIMARY KEY, state TEXT NOT NULL)');
}

/** Month shard. The only owner of archived cells, final boarding evidence and
 * report reads; never instantiated by TwinDO. */
/** Entity filters apply to their own measurement section; a platform/route
 * selection also includes that route's crossings, matching the public API. */
function selectionClauses(query: TransitReportQuery, prefix = '') {
  const clauses: string[] = [], bindings: (string | number)[] = [];
  const column = (name: string) => prefix + name;
  for (const [field, value] of [['route', query.routeId], ['direction', query.direction], ['mode', query.mode]] as const)
    if (value !== undefined) { clauses.push(column(field) + '=?'); bindings.push(value); }
  const entities: string[] = [];
  if (query.platformId !== undefined) {
    entities.push(`(${column('kind')}!='crossing-wait' AND ${column('entity')}=?)`);
    bindings.push(query.platformId);
  }
  if (query.crossingId !== undefined || (query.platformId !== undefined && query.routeId !== undefined)) {
    entities.push(`(${column('kind')}='crossing-wait'${query.crossingId === undefined ? '' : ` AND ${column('entity')}=?`})`);
    if (query.crossingId !== undefined) bindings.push(query.crossingId);
  }
  if (entities.length) clauses.push('(' + entities.join(' OR ') + ')');
  if (query.proxy !== undefined) {
    clauses.push(`(${column('kind')}!='passenger-wait' OR ${column('proxy')}=?)`);
    bindings.push(query.proxy);
  }
  return { clauses, bindings };
}

export class HistoryArchive {
  constructor(private readonly storage: DurableObjectStorage) {
    ensureHistoryArchive(storage.sql);
  }
  ingest(batch: HistoryBatch): { duplicate: boolean } {
    const body = JSON.stringify(batch);
    if (
      batch.version !== 1 ||
      !/^[\da-f]{64}$/.test(batch.source) ||
      !/^\d{4}-\d{2}$/.test(batch.month) ||
      !Number.isSafeInteger(batch.sequence) ||
      batch.sequence < 1 ||
      new TextEncoder().encode(body).length > HISTORY_BATCH_BYTES
    )
      throw new TypeError('history: invalid batch');
    const hash = createHash('sha256').update(body).digest('hex');
    return this.storage.transactionSync(() => {
      const sql = this.storage.sql;
      const month = sql.exec<{ value: string }>("SELECT value FROM history_meta WHERE key='month'").toArray()[0]?.value;
      if (month && month !== batch.month) throw new TypeError('history: wrong shard');
      sql.exec("INSERT OR IGNORE INTO history_meta VALUES ('month',?)", batch.month);
      const receipt = sql
        .exec<{
          sequence: number;
          hash: string;
        }>('SELECT sequence,hash FROM history_receipts WHERE source=?', batch.source)
        .toArray()[0];
      if (receipt && receipt.sequence >= batch.sequence) {
        if (receipt.sequence === batch.sequence && receipt.hash !== hash) throw new Error('history: conflicting retry');
        return { duplicate: true };
      }
      const check = (at: number) => {
        if (historyMonth(at) !== batch.month) throw new TypeError('history: wrong month');
        if (sql.exec('SELECT day FROM history_exports WHERE day=?', zagrebDate(at)).toArray().length)
          throw new Error('history: sealed day');
      };
      for (const cell of batch.cells) {
        check(cell.bucketStartMs);
        this.add(cell);
      }
      for (const visit of batch.visits) {
        check(visit.evidenceThroughMs);
        const projection = projectBoardingProxy(visit);
        if (projection.kind === 'excluded' || visit.mode === null || visit.direction === null) continue;
        const scope: BoardingScope = { ...projection.value.scope, mode: visit.mode, direction: visit.direction };
        sql.exec(
          'INSERT OR IGNORE INTO history_visits VALUES (?,?,?,?,?)',
          visit.eventId,
          visit.expectedKey ?? null,
          historyScopeKey(scope),
          visit.evidenceThroughMs,
          JSON.stringify(visit),
        );
        if (visit.expectedKey) {
          const target = sql.exec<{ at: number }>('SELECT at FROM history_expected WHERE id=?', visit.expectedKey).toArray()[0];
          // A delayed/new-day visit is retained, but cannot mutate an already
          // sealed prior day's expected row while its archive is being paged.
          if (target && !sql.exec('SELECT day FROM history_exports WHERE day=?', zagrebDate(target.at)).toArray().length)
            sql.exec("UPDATE history_expected SET body=json_set(body,'$.eventId',?,'$.observedService',json('true')) WHERE id=?",
              visit.eventId, visit.expectedKey);
        }
      }
      for (const original of batch.expected) {
        const link = sql
          .exec<{ event: string }>('SELECT event FROM history_visits WHERE expected_key=? LIMIT 1', original.key)
          .toArray()[0];
        const expected = link ? { ...original, eventId: link.event, observedService: true } : original;
        check(expected.originalScheduledMs);
        sql.exec(
          'INSERT INTO history_expected VALUES (?,?,?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body',
          expected.key,
          historyScopeKey(expected.scope),
          expected.originalScheduledMs,
          JSON.stringify(expected),
        );
        sql.exec(
          'INSERT OR IGNORE INTO history_wait_jobs VALUES (?,?,?)',
          JSON.stringify(expected.scope),
          Math.floor(expected.originalScheduledMs / HOUR_MS) * HOUR_MS,
          JSON.stringify({
            learningVersion: 'restored',
            catalogueVersion: expected.epoch.compatibilityKey,
            releaseId: expected.epoch.releaseId,
          }),
        );
      }
      for (const coverage of batch.coverage) {
        check(coverage.fromMs);
        if (coverage.toMs <= coverage.fromMs || coverage.toMs - coverage.fromMs > HOUR_MS)
          throw new TypeError('history: coverage span');
        const previous = sql
          .exec<{
            end: number;
            fresh: number;
            joined: number;
          }>(
            'SELECT end,fresh,joined FROM history_coverage WHERE route=? AND start=?',
            coverage.routeId ?? '',
            coverage.fromMs,
          )
          .toArray()[0];
        sql.exec(
          'INSERT INTO history_coverage VALUES (?,?,?,?,?,?) ON CONFLICT(route,start) DO UPDATE SET end=max(end,excluded.end),fresh=min(fresh,excluded.fresh),joined=min(joined,excluded.joined),source=CASE WHEN source IS NULL THEN excluded.source WHEN excluded.source IS NULL THEN source ELSE max(source,excluded.source) END',
          coverage.routeId ?? '',
          coverage.fromMs,
          coverage.toMs,
          Number(coverage.fresh),
          Number(coverage.joined),
          coverage.sourceThroughMs,
        );
        const ms = Math.max(previous?.end ?? coverage.fromMs, coverage.toMs) - coverage.fromMs,
          oldMs = previous ? previous.end - coverage.fromMs : 0;
        const fresh = coverage.fresh && (!previous || !!previous.fresh),
          joined = coverage.joined && (!previous || !!previous.joined);
        sql.exec(
          'INSERT INTO history_coverage_hours VALUES (?,?,?,?,?,?) ON CONFLICT(route,bucket) DO UPDATE SET fresh=fresh+excluded.fresh,joined=joined+excluded.joined,joint=joint+excluded.joint,source=CASE WHEN source IS NULL THEN excluded.source WHEN excluded.source IS NULL THEN source ELSE max(source,excluded.source) END',
          coverage.routeId ?? '',
          Math.floor(coverage.fromMs / HOUR_MS) * HOUR_MS,
          (fresh ? ms : 0) - (previous?.fresh ? oldMs : 0),
          (joined ? ms : 0) - (previous?.joined ? oldMs : 0),
          (fresh && joined ? ms : 0) - (previous?.fresh && previous?.joined ? oldMs : 0),
          coverage.fresh && coverage.joined ? coverage.sourceThroughMs : null,
        );
      }
      sql.exec(
        'INSERT INTO history_receipts VALUES (?,?,?) ON CONFLICT(source) DO UPDATE SET sequence=excluded.sequence,hash=excluded.hash',
        batch.source,
        batch.sequence,
        hash,
      );
      return { duplicate: false };
    });
  }
  add(cell: HistoryCell) {
    const sql = this.storage.sql,
      key = historyCellKey(cell);
    const prior = sql
      .exec<{ body: string }>('SELECT body FROM history_cells WHERE cell=? AND bucket=?', key, cell.bucketStartMs)
      .toArray()[0];
    const merged = prior ? mergeHistoryCells(JSON.parse(prior.body) as HistoryCell, cell) : cell;
    sql.exec(
      'INSERT INTO history_cells VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(cell,bucket) DO UPDATE SET body=excluded.body',
      key,
      cell.bucketStartMs,
      zagrebDate(cell.bucketStartMs),
      cell.kind,
      cell.kind === 'passenger-wait' ? cell.summary.scope.platformId : cell.entityId,
      cell.routeId,
      cell.direction,
      cell.mode,
      cell.kind === 'passenger-wait' ? cell.summary.scope.proxy : '',
      JSON.stringify(merged),
    );
  }
  coverage(fromMs: number, toMs: number, routeId = ''): HistoryCoverage[] {
    const local = this.storage.sql
      .exec(
        'SELECT route FROM history_coverage WHERE route=? AND start>=? AND start<? LIMIT 1',
        routeId,
        fromMs - HOUR_MS,
        toMs,
      )
      .toArray().length;
    routeId = local ? routeId : '';
    return this.storage.sql
      .exec<{ start: number; end: number; fresh: number; joined: number; source: number | null }>(
        'SELECT * FROM history_coverage WHERE route=? AND start>=? AND start<? ORDER BY start',
        routeId,
        fromMs - HOUR_MS,
        toMs,
      )
      .toArray()
      .filter((r) => r.end > fromMs)
      .map((r) => ({
        fromMs: Math.max(fromMs, r.start),
        toMs: Math.min(toMs, r.end),
        fresh: !!r.fresh,
        joined: !!r.joined,
        sourceThroughMs: r.source,
      }));
  }
  private readHourly(query: TransitReportQuery): { cells: HistoryCell[]; rowsRead: number } {
    validateHistoryQuery(query);
    const { clauses, bindings } = selectionClauses(query, 'c.');
    const cells: HistoryCell[] = [];
    let rowsRead = 0;
    for (const window of query.windows) {
      const cursor = this.storage.sql.exec<{
        body: string;
        fresh: number | null;
        joined: number | null;
        joint: number | null;
      }>(
        `SELECT c.body,coalesce(hr.fresh,h.fresh) AS fresh,coalesce(hr.joined,h.joined) AS joined,coalesce(hr.joint,h.joint) AS joint FROM history_cells c LEFT JOIN history_coverage_hours h ON h.bucket=c.bucket AND h.route='' LEFT JOIN history_coverage_hours hr ON hr.bucket=c.bucket AND hr.route=c.route WHERE ${[...clauses, 'c.bucket>=?', 'c.bucket<?'].join(' AND ')} ORDER BY c.bucket`,
        ...bindings,
        window.fromMs,
        window.toMs,
      );
      for (const row of cursor) {
        const cell = JSON.parse(row.body) as HistoryCell;
        if (cell.kind !== 'passenger-wait') {
          cell.coverage = {
            exposureMs: cell.bucketEndMs - cell.bucketStartMs,
            freshMs: row.fresh ?? 0,
            joinedMs: row.joined ?? 0,
            freshJoinedMs: row.joint ?? 0,
          };
        }
        cell.observedBuckets = [cell.bucketStartMs];
        cell.availableBuckets = (
          cell.kind === 'passenger-wait'
            ? cell.summary.whole.freshJoinedMs >= cell.summary.whole.exposureMs
            : cell.coverage!.freshJoinedMs >= cell.coverage!.exposureMs
        )
          ? [cell.bucketStartMs]
          : [];
        cells.push(cell);
      }
      rowsRead += cursor.rowsRead;
    }
    return { cells, rowsRead };
  }
  readCells(query: TransitReportQuery): { cells: HistoryCell[]; rowsRead: number } {
    validateHistoryQuery(query);
    const dates = new Map<string, number[]>();
    for (const w of query.windows)
      for (let at = w.fromMs; at < w.toMs; at += HOUR_MS) {
        const day = zagrebDate(at),
          hours = dates.get(day) ?? [];
        hours.push(at);
        dates.set(day, hours);
      }
    const groups = new Map<string, HistoryCell>();
    let rowsRead = 0;
    const accept = (cell: HistoryCell) => {
      const key = historyCellKey(cell),
        prior = groups.get(key);
      groups.set(key, prior ? mergeHistoryCells(prior, cell) : cell);
    };
    for (const [date, hours] of dates) {
      const next = new Date(Date.parse(date + 'T12:00:00Z') + DAY_MS).toISOString().slice(0, 10);
      const all: number[] = [];
      for (let at = zagrebMidnight(date); at < zagrebMidnight(next); at += HOUR_MS) all.push(at);
      const band = (Object.keys(TRANSIT_BAND_HOURS) as TransitTimeBand[]).find(
        (b) =>
          JSON.stringify(
            all.filter((at) => TRANSIT_BAND_HOURS[b].some(([a, z]) => zagrebHour(at) >= a && zagrebHour(at) < z)),
          ) === JSON.stringify(hours),
      );
      const rolled =
        band && this.storage.sql.exec('SELECT key FROM history_meta WHERE key=?', 'rollup:' + date).toArray().length;
      if (rolled) {
        const clauses = ['service_date=?', 'band=?'],
          args: (string | number)[] = [date, band];
        const selection = selectionClauses(query);
        clauses.push(...selection.clauses);
        args.push(...selection.bindings);
        const rows = this.storage.sql.exec<{ body: string }>(
          'SELECT body FROM history_rollups WHERE ' + clauses.join(' AND '),
          ...args,
        );
        for (const row of rows) accept(JSON.parse(row.body) as HistoryCell);
        rowsRead += rows.rowsRead;
      } else {
        // At most one civil day is in memory. Query selection is in SQL.
        const result = this.readHourly({ ...query, windows: hours.map((at) => ({ fromMs: at, toMs: at + HOUR_MS })) });
        rowsRead += result.rowsRead;
        for (const cell of result.cells) accept(cell);
      }
    }
    return { cells: [...groups.values()], rowsRead };
  }
  /** Bounded rollup over immutable/sealed inputs: one cell's at most25 hours
   * in memory, and a durable key cursor. Public reads use hourly rows until the
   * final marker exists. No whole-day array of all route/platform cells. */
  rollupDay(date: string, limit = 32): boolean {
    const sql = this.storage.sql;
    if (sql.exec('SELECT key FROM history_meta WHERE key=?', 'rollup:' + date).toArray().length) return true;
    const progressKey = 'rollup-cursor:' + date;
    const after = sql.exec<{ value: string }>('SELECT value FROM history_meta WHERE key=?', progressKey).toArray()[0]?.value ?? '';
    const keys = sql.exec<{ cell: string }>('SELECT DISTINCT cell FROM history_cells WHERE service_date=? AND cell>? ORDER BY cell LIMIT ?', date, after, limit + 1).toArray();
    this.storage.transactionSync(() => {
      for (const { cell: key } of keys.slice(0, limit)) {
        const groups = new Map<TransitTimeBand, HistoryCell>();
        const rows = sql.exec<{ body: string; fresh: number | null; joined: number | null; joint: number | null }>(
          `SELECT c.body,coalesce(hr.fresh,h.fresh) AS fresh,coalesce(hr.joined,h.joined) AS joined,coalesce(hr.joint,h.joint) AS joint
          FROM history_cells c LEFT JOIN history_coverage_hours h ON h.bucket=c.bucket AND h.route=''
          LEFT JOIN history_coverage_hours hr ON hr.bucket=c.bucket AND hr.route=c.route
          WHERE c.service_date=? AND c.cell=? ORDER BY c.bucket`, date, key).toArray();
        for (const row of rows) {
          const cell = JSON.parse(row.body) as HistoryCell;
          if (cell.kind !== 'passenger-wait') cell.coverage = { exposureMs: cell.bucketEndMs - cell.bucketStartMs,
            freshMs: row.fresh ?? 0, joinedMs: row.joined ?? 0, freshJoinedMs: row.joint ?? 0 };
          cell.observedBuckets = [cell.bucketStartMs];
          cell.availableBuckets = (cell.kind === 'passenger-wait'
            ? cell.summary.whole.freshJoinedMs >= cell.summary.whole.exposureMs
            : cell.coverage!.freshJoinedMs >= cell.coverage!.exposureMs) ? [cell.bucketStartMs] : [];
          const hour = zagrebHour(cell.bucketStartMs);
          for (const band of Object.keys(TRANSIT_BAND_HOURS) as TransitTimeBand[]) {
            if (!TRANSIT_BAND_HOURS[band].some(([a,b]) => hour >= a && hour < b)) continue;
            const previous = groups.get(band);
            groups.set(band, previous ? mergeHistoryCells(previous, cell) : cell);
          }
        }
        for (const [band, cell] of groups) sql.exec('INSERT OR REPLACE INTO history_rollups VALUES (?,?,?,?,?,?,?,?,?,?)',
          key, date, band, cell.kind, cell.kind === 'passenger-wait' ? cell.summary.scope.platformId : cell.entityId,
          cell.routeId, cell.direction, cell.mode, cell.kind === 'passenger-wait' ? cell.summary.scope.proxy : '', JSON.stringify(cell));
        sql.exec('INSERT OR REPLACE INTO history_meta VALUES (?,?)', progressKey, key);
      }
      if (keys.length <= limit) {
        sql.exec('INSERT INTO history_meta VALUES (?,?)', 'rollup:' + date, 'complete');
        sql.exec('DELETE FROM history_meta WHERE key=?', progressKey);
      }
    });
    return keys.length <= limit;
  }
  bounds() {
    const sql = this.storage.sql;
    const row = sql
      .exec<{
        first: number | null;
        last: number | null;
      }>('SELECT min(bucket) AS first,max(bucket) AS last FROM history_cells')
      .one();
    const through = sql
      .exec<{ source: number | null }>('SELECT max(source) AS source FROM history_coverage_hours')
      .one().source;
    return { fromMs: row.first, toMs: row.last === null ? null : row.last + HOUR_MS, persistedThroughMs: through };
  }
  /** Original expectations + retained visits, including guard observations.
   * Missing guard/coverage stays unbounded in the approved kernel. */
  finalizeWait(
    scope: BoardingScope,
    fromMs: number,
    versions: { learningVersion: string; catalogueVersion: string; releaseId?: string | null },
  ): boolean {
    const sql = this.storage.sql,
      key = historyScopeKey(scope),
      toMs = fromMs + HOUR_MS;
    const expected = sql
      .exec<{ body: string }>(
        'SELECT body FROM history_expected WHERE scope=? AND at>=? AND at<? ORDER BY at',
        key,
        fromMs - HOUR_MS,
        toMs + HOUR_MS,
      )
      .toArray()
      .map((r) => JSON.parse(r.body) as ExpectedBoardingOccurrence);
    const first = expected[0];
    if (!first) return false;
    const episodes = sql
      .exec<{ body: string }>(
        'SELECT body FROM history_visits WHERE scope=? AND at>=? AND at<? ORDER BY at',
        key,
        fromMs - HOUR_MS,
        toMs + HOUR_MS,
      )
      .toArray()
      .map((r) => JSON.parse(r.body) as StopVisit);
    const coverage = this.coverage(fromMs - HOUR_MS, toMs + HOUR_MS, scope.routeId).map((c) => ({
      ...c,
      serviceSpellId: first.serviceSpellId,
      epoch: first.epoch,
      status: c.fresh && c.joined ? ('qualified' as const) : ('unknown' as const),
      reason: 'feed-and-trip-join',
    }));
    let cell: HistoryCell;
    let refusal: HistoryRefusal | null = null;
    try {
      const input = arrivalPartition({
        scope,
        methodVersion: first.epoch.methodVersion,
        compatibilityKey: first.epoch.compatibilityKey!,
        query: { fromMs, toMs },
        episodes,
        expected,
        exposure: [{ fromMs, toMs, serviceSpellId: first.serviceSpellId, epoch: first.epoch }],
        coverage,
        scheduleComplete: false,
      });
      cell = passengerWaitCell(input, versions, Math.max(toMs, ...episodes.map((e) => e.evidenceThroughMs)));
    } catch (error) {
      // A typed kernel refusal rejects this WAIT estimate, not its archival
      // source evidence. Error/TypeError/storage failures are not refusals.
      if (!knownHistoryRefusal(error)) throw error;
      // Errors in this independently validated non-assertion must escape: an
      // invalid fallback identity/construction leaves the job unchanged.
      cell = unknownHistoryWait(scope, fromMs, versions, expected);
      refusal = describeHistoryRefusal(error);
    }
    if (
      sql.exec('SELECT cell FROM history_cells WHERE cell=? AND bucket=?', historyCellKey(cell), fromMs).toArray()
        .length
    )
      return false;
    this.add(cell);
    if (refusal) {
      // One bounded diagnostic row per civil day, updated in the same job
      // transaction. It contains no raw error text or trip/vehicle/visit IDs.
      const key = `finalization-refusal:${zagrebDate(fromMs)}`;
      const value = sql.exec<{ value: string }>('SELECT value FROM history_meta WHERE key=?', key).toArray()[0]?.value;
      const previous = value ? JSON.parse(value) as HistoryRefusalCounter : null;
      sql.exec('INSERT OR REPLACE INTO history_meta VALUES (?,?)', key,
        JSON.stringify(countHistoryRefusal(previous, refusal, fromMs)));
    }
    return true;
  }
  finalizeHours(nowMs: number, limit = 128, beforeMs = nowMs - 2 * HOUR_MS): number {
    const jobs = this.storage.sql
      .exec<{
        scope: string;
        bucket: number;
        versions: string;
      }>('SELECT * FROM history_wait_jobs WHERE bucket<? ORDER BY bucket LIMIT ?', Math.min(nowMs - 2 * HOUR_MS, beforeMs), limit)
      .toArray();
    for (const job of jobs)
      this.storage.transactionSync(() => {
        this.finalizeWait(JSON.parse(job.scope) as BoardingScope, job.bucket, JSON.parse(job.versions));
        this.storage.sql.exec('DELETE FROM history_wait_jobs WHERE scope=? AND bucket=?', job.scope, job.bucket);
      });
    return jobs.length;
  }
  prune(nowMs: number) {
    this.storage.sql.exec(
      "DELETE FROM history_cells WHERE bucket<? AND service_date IN (SELECT day FROM history_exports WHERE state='complete')",
      nowMs - 90 * DAY_MS,
    );
    this.storage.sql.exec('DELETE FROM history_rollups WHERE service_date<?', zagrebDate(nowMs - 730 * DAY_MS));
    this.storage.sql.exec('DELETE FROM history_visits WHERE at<?', nowMs - 90 * DAY_MS);
    this.storage.sql.exec('DELETE FROM history_expected WHERE at<?', nowMs - 90 * DAY_MS);
    this.storage.sql.exec('DELETE FROM history_coverage WHERE end<?', nowMs - 730 * DAY_MS);
  }
}
