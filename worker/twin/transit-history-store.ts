import { createHash } from 'node:crypto';
import { censorEpisodeCheckpoint, closeEpisodeCheckpoint, emptyEpisodeCheckpoint, extractEpisodeStep, type CrossingTraversalLookup, type EpisodeCheckpoint, type EpisodeReport, type FinalEpisode } from '../../shared/motion/episodes';
import { emptyEpisodeLearning, episodeLearningKey, learnEpisode, trimEpisodeLearning, type EpisodeLearning, type EpisodeLearningEpoch, type PlannerCell } from '../../shared/motion/episode-learning';
import { DAY_MS, HOUR_MS, durationCell, historyCellKey, mergeHistoryCells, passengerWaitCell, type HistoryCell, type HistoryVersions } from '../../shared/motion/transit-history';
import type { WaitPartitionInput } from '../../shared/passenger-wait';
import type { TransitReportQuery } from '../../shared/statistika-v2';
import type { Env } from '../env';
import { loadOriginalBoardings, type OriginalTimetable } from '../stats/transit-timetable';
import type { TimeWindow } from '../../shared/transit-observations';
import { scheduledWaitPartition, type ScheduledWaitSource } from './scheduled-wait';
import { ensureTransitSchema } from './transit-schema';

const MAX_BATCH_REPORTS = 10_000;
const MAX_READ_CELLS = 100_000; // internal daily archive
export const MAX_REPORT_CELLS = 2_400;
const MAX_REPORT_CHARS = 4_000_000;
const MAX_REPORT_CELL_CHARS = 32_000;
export const TRANSIT_REPORT_LIMIT = 'transit history: query too large';
export const MAX_REPORT_WINDOWS = 180;
const MAX_CHECKPOINT_BYTES = 128_000;
interface StoredCheckpoint { checkpoint: EpisodeCheckpoint; throughOrdinal: number }
export interface TransitFrame {
  /** Opaque key is SHA-256 of a source vehicle identity. Not a report dimension. */
  streamKey: string;
  reports: readonly EpisodeReport[];
}
export function transitStreamKey(vehicleId: string): string {
  return createHash('sha256').update('transit-processing-v1\0').update(vehicleId).digest('hex');
}
export interface TransitStoreOptions extends HistoryVersions {
  /** Null collects history without teaching a planner. */
  learningEpoch: EpisodeLearningEpoch | null;
}

/** Owned by TwinDO. Atomic extraction + final aggregate + learner + cursor.
 * No in-memory committed cursor is trusted after any SQLite failure. */
export class TransitHistoryStore {
  constructor(private readonly storage: DurableObjectStorage, private readonly options: TransitStoreOptions) {
    ensureTransitSchema(storage.sql);
    const identity = JSON.stringify(options);
    storage.transactionSync(() => {
      const previous = this.meta('configuration');
      if (previous !== null && previous !== identity) throw new Error('transit history: explicit epoch transition required');
      if (previous === null) {
        this.assertBaseline();
        this.setMeta('configuration', identity);
      }
    });
  }

  private meta(key: string): string | null {
    return this.storage.sql.exec<{ value: string }>('SELECT value FROM transit_observation_meta WHERE key = ?', key).toArray()[0]?.value ?? null;
  }
  private setMeta(key: string, value: string): void {
    this.storage.sql.exec('INSERT INTO transit_observation_meta VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', key, value);
  }
  private assertConfiguration(): void {
    if (this.meta('configuration') !== JSON.stringify(this.options)) throw new Error('transit history: stale configuration');
  }
  private assertBaseline(options = this.options): void {
    const epoch = options.learningEpoch;
    if (!epoch) return;
    emptyEpisodeLearning(epoch); // validates the new namespace
    if (options.learningVersion !== `${epoch.baselineEpoch}/${epoch.method}`) throw new Error('transit history: new learning namespace required');
    const row = this.storage.sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = 'learning:baseline:v1'").toArray()[0];
    const baseline = row ? JSON.parse(row.value) as { epoch?: number; activatedAt?: number } : null;
    if (baseline?.epoch !== epoch.baselineEpoch || typeof baseline.activatedAt !== 'number'
      || epoch.activatedAtMs < baseline.activatedAt || epoch.catalogueVersion !== options.catalogueVersion) {
      throw new Error('transit history: active learning baseline required');
    }
  }

  /** Explicit method/catalogue/baseline change: retain measured history,
   * finalize old pending evidence, and start EMPTY planner inputs. Calendar
   * refreshes with the same physical catalogue do not call this method. */
  transitionEpoch(options: TransitStoreOptions): TransitHistoryStore {
    this.storage.transactionSync(() => {
      this.assertConfiguration();
      this.assertBaseline(options);
      if (JSON.stringify(options) === JSON.stringify(this.options)) return;
      for (const row of this.storage.sql.exec<{ stream: string; body: string }>('SELECT stream, body FROM transit_episode_checkpoint').toArray()) {
        const saved = JSON.parse(row.body) as StoredCheckpoint;
        const step = closeEpisodeCheckpoint(saved.checkpoint, row.stream);
        for (const final of step.finalized) {
          const cell = durationCell(final.episode, this.options);
          if (cell) this.add(cell);
        }
        // Keep the source cursor/sequence through a rollout or rollback.
        saved.checkpoint = { ...step.checkpoint, previous: null, pending: [], passedAlongM: -1 };
        this.storage.sql.exec('UPDATE transit_episode_checkpoint SET body = ? WHERE stream = ?', JSON.stringify(saved), row.stream);
      }
      this.storage.sql.exec('DELETE FROM transit_episode_learning');
      this.setMeta('configuration', JSON.stringify(options));
    });
    return new TransitHistoryStore(this.storage, options);
  }

  readCheckpoint(streamKey: string): StoredCheckpoint {
    const row = this.storage.sql.exec<{ body: string }>('SELECT body FROM transit_episode_checkpoint WHERE stream = ?', streamKey).toArray()[0];
    return row ? JSON.parse(row.body) as StoredCheckpoint : { checkpoint: emptyEpisodeCheckpoint(), throughOrdinal: 0 };
  }
  readLearning(): EpisodeLearning | null {
    if (!this.options.learningEpoch) return null;
    const state = emptyEpisodeLearning(this.options.learningEpoch);
    for (const row of this.storage.sql.exec<{ cell: string; body: string }>('SELECT cell, body FROM transit_episode_learning')) state.cells[row.cell] = JSON.parse(row.body) as PlannerCell;
    return state;
  }
  private add(cell: HistoryCell): void {
    for (const [table, bucket] of [
      ['transit_history_hourly', cell.bucketStartMs],
      ['transit_history_daily', Math.floor(cell.bucketStartMs / DAY_MS) * DAY_MS],
    ] as const) {
      const key = historyCellKey(cell);
      const row = this.storage.sql.exec<{ body: string }>(`SELECT body FROM ${table} WHERE cell = ? AND bucket = ?`, key, bucket).toArray()[0];
      const combined = row ? mergeHistoryCells(JSON.parse(row.body) as HistoryCell, cell) : cell;
      this.storage.sql.exec(`INSERT INTO ${table} VALUES (?, ?, ?) ON CONFLICT(cell, bucket) DO UPDATE SET body = excluded.body`, key, bucket, JSON.stringify(combined));
    }
  }

  /** A frame may be retried, delivered late or applied by a cold constructor.
   * Caller can compose saveState in this SAME transaction through commitState.
   * The callback must contain synchronous SQLite writes only. */
  consumeFrame(frames: readonly TransitFrame[], lookup: CrossingTraversalLookup, nowMs: number, commitState?: () => void,
    committedLearning?: (learning: EpisodeLearning) => void): { episodes: number; acceptedReports: number } {
    if (!Number.isSafeInteger(nowMs) || nowMs <= 0 || frames.reduce((n, f) => n + f.reports.length, 0) > MAX_BATCH_REPORTS) throw new TypeError('transit history: invalid batch');
    const streamKeys = new Set<string>();
    for (const frame of frames) {
      if (!/^[a-f0-9]{64}$/.test(frame.streamKey) || streamKeys.has(frame.streamKey)) throw new TypeError('transit history: invalid stream');
      streamKeys.add(frame.streamKey);
    }
    let updates: EpisodeLearning | null = null;
    const result = this.storage.transactionSync(() => {
      this.assertConfiguration();
      this.assertBaseline();
      // Read only cells this frame can change. A busy Twin must not parse its
      // entire 28-day planner archive at every ten-second poll.
      const learning = this.options.learningEpoch ? emptyEpisodeLearning(this.options.learningEpoch) : null;
      const beforeLearning = new Map<string, string | null>();
      let episodes = 0;
      let acceptedReports = 0;
      const consume = (final: FinalEpisode, saved: StoredCheckpoint) => {
        const ordinal = Number(final.episode.eventId.slice(final.episode.eventId.lastIndexOf(':') + 1));
        // Finalization order need not match opening order (overlapping platform
        // and crossing windows). Extractor cursor, not max ordinal, deduplicates.
        saved.throughOrdinal = Math.max(saved.throughOrdinal, ordinal);
        const cell = durationCell(final.episode, this.options);
        if (cell) this.add(cell);
        if (learning) {
          const key = episodeLearningKey(final.episode);
          if (!beforeLearning.has(key)) {
            const row = this.storage.sql.exec<{ body: string }>('SELECT body FROM transit_episode_learning WHERE cell = ?', key).toArray()[0];
            beforeLearning.set(key, row?.body ?? null);
            if (row) learning.cells[key] = JSON.parse(row.body) as PlannerCell;
          }
          learnEpisode(learning, final.episode);
        }
        episodes++;
      };
      const write = (stream: string, saved: StoredCheckpoint) => {
        const body = JSON.stringify(saved);
        if (new TextEncoder().encode(body).byteLength > MAX_CHECKPOINT_BYTES) throw new Error('transit history: checkpoint too large');
        this.storage.sql.exec('INSERT INTO transit_episode_checkpoint VALUES (?, ?, ?) ON CONFLICT(stream) DO UPDATE SET cursor = excluded.cursor, body = excluded.body',
          stream, saved.checkpoint.cursorMs, body);
      };
      for (const frame of frames) {
        const saved = this.readCheckpoint(frame.streamKey);
        for (const report of [...frame.reports].sort((a, b) => a.sourceAtMs - b.sourceAtMs)) {
          if (report.receivedAtMs > nowMs) throw new TypeError('transit history: future receipt');
          const step = extractEpisodeStep(saved.checkpoint, report, lookup, frame.streamKey);
          saved.checkpoint = step.checkpoint;
          for (const final of step.finalized) consume(final, saved);
          if (step.accepted) acceptedReports++;
        }
        write(frame.streamKey, saved);
      }
      // Outages/evictions censor pending evidence exactly once, including
      // streams absent from this frame. Cursor tombstones survive cleanup.
      for (const row of this.storage.sql.exec<{ stream: string; body: string }>('SELECT stream, body FROM transit_episode_checkpoint WHERE cursor < ?', nowMs - 60_000).toArray()) {
        const saved = JSON.parse(row.body) as StoredCheckpoint;
        const step = censorEpisodeCheckpoint(saved.checkpoint, nowMs, row.stream);
        if (!step.accepted) continue;
        saved.checkpoint = step.checkpoint;
        for (const final of step.finalized) consume(final, saved);
        write(row.stream, saved);
      }
      if (learning) {
        trimEpisodeLearning(learning, nowMs);
        for (const key of beforeLearning.keys()) if (!learning.cells[key]) this.storage.sql.exec('DELETE FROM transit_episode_learning WHERE cell = ?', key);
        for (const [key, value] of Object.entries(learning.cells)) {
          const body = JSON.stringify(value);
          if (beforeLearning.get(key) !== body) this.storage.sql.exec('INSERT INTO transit_episode_learning VALUES (?, ?) ON CONFLICT(cell) DO UPDATE SET body = excluded.body', key, body);
        }
      }
      this.setMeta('persistedThroughMs', String(Math.max(Number(this.meta('persistedThroughMs') ?? 0), nowMs)));
      commitState?.();
      updates = learning;
      return { episodes, acceptedReports };
    });
    if (updates !== null) committedLearning?.(updates);
    return result;
  }

  /** Collection entry point after resolving original service spells and
   * associating source evidence to the release's exact trip/date/sequence. */
  async commitScheduledWaitHour(env: Pick<Env, 'ASSETS' | 'MAPS'>, original: OriginalTimetable,
    source: Omit<ScheduledWaitSource, 'plan'>, guardRange: TimeWindow, persistedThroughMs: number): Promise<boolean> {
    if (original.releaseId !== source.epoch.releaseId || guardRange.fromMs > source.query.fromMs || guardRange.toMs < source.query.toMs) {
      throw new TypeError('transit wait: original release and complete hour required');
    }
    const plan = await loadOriginalBoardings(env, original, source.scope, guardRange);
    return this.commitWaitHour(scheduledWaitPartition({ ...source, plan }), persistedThroughMs);
  }

  /** Complete-hour waiting summaries are immutable. A retry of identical
   * evidence is a no-op; a conflicting revision fails instead of double
   * counting opportunities or silently changing the frozen measurement. */
  commitWaitHour(input: WaitPartitionInput, persistedThroughMs: number): boolean {
    if (!Number.isSafeInteger(persistedThroughMs) || persistedThroughMs < input.query.toMs
      || input.guaranteed.some((g) => g.evidenceThroughMs > persistedThroughMs)) throw new TypeError('transit history: incomplete hour');
    const cell = passengerWaitCell(input, this.options, persistedThroughMs);
    const key = historyCellKey(cell);
    return this.storage.transactionSync(() => {
      this.assertConfiguration();
      const old = this.storage.sql.exec<{ body: string }>('SELECT body FROM transit_history_hourly WHERE cell = ? AND bucket = ?', key, cell.bucketStartMs).toArray()[0];
      if (old) {
        const previous = JSON.parse(old.body) as HistoryCell;
        if (JSON.stringify({ ...previous, persistedThroughMs: 0 }) !== JSON.stringify({ ...cell, persistedThroughMs: 0 })) throw new Error('transit history: conflicting final hour');
        return false;
      }
      const watermark = Number(this.meta(`wait:${key}`) ?? -1);
      if (cell.bucketStartMs <= watermark) throw new Error('transit history: delayed final hour');
      this.add(cell);
      this.setMeta(`wait:${key}`, String(cell.bucketStartMs));
      this.setMeta('persistedThroughMs', String(Math.max(Number(this.meta('persistedThroughMs') ?? 0), persistedThroughMs)));
      return true;
    });
  }

  /** Hourly detail is required for Zagreb dates/bands. UTC daily cells are an
   * archive, never a substitute for a partial-day or civil-day query. */
  readCells(query: TransitReportQuery): HistoryCell[] {
    return readTransitHistoryCells(this.storage.sql, query);
  }
  readDailyArchive(fromMs: number, toMs: number): HistoryCell[] {
    if (fromMs % DAY_MS || toMs % DAY_MS || toMs <= fromMs || toMs - fromMs > 730 * DAY_MS) throw new TypeError('transit history: whole UTC days required');
    const rows = this.storage.sql.exec<{ body: string }>('SELECT body FROM transit_history_daily WHERE bucket >= ? AND bucket < ? ORDER BY bucket, cell LIMIT ?', fromMs, toMs, MAX_READ_CELLS + 1).toArray();
    if (rows.length > MAX_READ_CELLS) throw new RangeError('transit history: query too large');
    return rows.map((r) => JSON.parse(r.body) as HistoryCell);
  }
  retainedBounds(): { fromMs: number | null; toMs: number | null; persistedThroughMs: number | null } {
    return transitRetainedBounds(this.storage.sql);
  }
  prune(nowMs: number): void {
    this.storage.transactionSync(() => {
      this.storage.sql.exec('DELETE FROM transit_history_hourly WHERE bucket < ?', Math.floor(nowMs / HOUR_MS) * HOUR_MS - 90 * DAY_MS);
      this.storage.sql.exec('DELETE FROM transit_history_daily WHERE bucket < ?', Math.floor(nowMs / DAY_MS) * DAY_MS - 730 * DAY_MS);
      if (this.options.learningEpoch) {
        // Cursor iteration bounds memory; sparse day histograms keep rows
        // small. Old cells are expired once per civil day, not per tick.
        for (const row of this.storage.sql.exec<{ cell: string; body: string }>('SELECT cell, body FROM transit_episode_learning')) {
          const state = emptyEpisodeLearning(this.options.learningEpoch);
          state.cells[row.cell] = JSON.parse(row.body) as PlannerCell;
          trimEpisodeLearning(state, nowMs);
          const value = state.cells[row.cell];
          if (!value) this.storage.sql.exec('DELETE FROM transit_episode_learning WHERE cell = ?', row.cell);
          else if (JSON.stringify(value) !== row.body) this.storage.sql.exec('UPDATE transit_episode_learning SET body = ? WHERE cell = ?', JSON.stringify(value), row.cell);
        }
      }
      // Keep only monotonic source cursors once transient context has expired.
      for (const row of this.storage.sql.exec<{ stream: string; body: string }>('SELECT stream, body FROM transit_episode_checkpoint WHERE cursor < ?', nowMs - DAY_MS).toArray()) {
        const saved = JSON.parse(row.body) as StoredCheckpoint;
        if (saved.checkpoint.pending.length) throw new Error('transit history: censor before pruning');
        saved.checkpoint.previous = null;
        saved.checkpoint.passedAlongM = -1;
        this.storage.sql.exec('UPDATE transit_episode_checkpoint SET body = ? WHERE stream = ?', JSON.stringify(saved), row.stream);
      }
    });
  }
}

export function transitHistoryExists(sql: SqlStorage): boolean {
  return sql.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'transit_history_hourly'").toArray().length === 1;
}
export function readTransitHistoryCells(sql: SqlStorage, query: TransitReportQuery): HistoryCell[] {
  validateHistoryQuery(query);
  if (!transitHistoryExists(sql)) return [];
  if (query.windows.length > MAX_REPORT_WINDOWS) throw new RangeError(TRANSIT_REPORT_LIMIT);
  const expr = (i: number) => `json_extract(cell, '$[${i}]')`;
  type Clause = [string, (number | string)?];
  const equal = (key: number, value: number | string): Clause => [expr(key) + ' = ?', value];
  const kind = expr(0);
  const base: Clause[] = [];
  if (query.routeId !== undefined) base.push(equal(2, query.routeId));
  if (query.mode !== undefined) base.push(equal(1, query.mode));
  if (query.direction !== undefined) base.push(equal(3, query.direction));
  const proxy: Clause[] = query.proxy === undefined ? []
    : [[`(${kind} <> 'passenger-wait' OR ${expr(5)} = ?)`, query.proxy]];

  // The three measurements have different entity dimensions. In a stop +
  // route report, compare crossing rows for that route and direction; a
  // crossing filter narrows only that section. A crossing-only report stays
  // restricted to that crossing. Proxy filters only passenger waiting.
  const selects: Clause[][] = [];
  if (query.platformId !== undefined) {
    selects.push([...base, equal(4, query.platformId), [`${kind} <> 'crossing-wait'`], ...proxy]);
  } else if (query.crossingId === undefined) {
    selects.push([...base, ...proxy]);
  }
  if (query.crossingId !== undefined || (query.platformId !== undefined && query.routeId !== undefined)) {
    selects.push([...base, [`${kind} = 'crossing-wait'`],
      ...(query.crossingId === undefined ? [] : [equal(4, query.crossingId)])]);
  }

  const cells: HistoryCell[] = [];
  let chars = 0;
  for (const terms of selects) {
    const where = terms.length ? ' AND ' + terms.map(([clause]) => clause).join(' AND ') : '';
    const args = terms.flatMap(([, arg]) => arg === undefined ? [] : [arg]);
    for (const w of query.windows) {
      for (const row of sql.exec<{ body: string | null }>(
        `SELECT CASE WHEN length(body) <= ? THEN body END AS body FROM transit_history_hourly
         WHERE bucket >= ? AND bucket < ?${where} ORDER BY bucket LIMIT ?`,
        MAX_REPORT_CELL_CHARS, w.fromMs, w.toMs, ...args, MAX_REPORT_CELLS - cells.length + 1)) {
        if (row.body === null || cells.length >= MAX_REPORT_CELLS || (chars += row.body.length) > MAX_REPORT_CHARS) {
          throw new RangeError(TRANSIT_REPORT_LIMIT);
        }
        cells.push(JSON.parse(row.body) as HistoryCell);
      }
    }
  }
  return cells;
}
export function transitRetainedBounds(sql: SqlStorage): { fromMs: number | null; toMs: number | null; persistedThroughMs: number | null } {
  if (!transitHistoryExists(sql)) return { fromMs: null, toMs: null, persistedThroughMs: null };
  const row = sql.exec<{ first: number | null; last: number | null }>('SELECT min(bucket) AS first, max(bucket) AS last FROM transit_history_hourly').one();
  const through = sql.exec<{ value: string }>("SELECT value FROM transit_observation_meta WHERE key = 'persistedThroughMs'").toArray()[0]?.value;
  return { fromMs: row.first, toMs: row.last === null ? null : row.last + HOUR_MS, persistedThroughMs: through === undefined ? null : Number(through) };
}

export function validateHistoryQuery(query: TransitReportQuery): void {
  if (!Number.isSafeInteger(query.fromMs) || !Number.isSafeInteger(query.toMs) || query.fromMs < 0
    || query.fromMs % HOUR_MS || query.toMs % HOUR_MS || query.toMs <= query.fromMs || query.toMs - query.fromMs > 91 * DAY_MS
    || !['hour', 'day'].includes(query.resolution) || !query.windows.length || query.windows.length > 2200) throw new TypeError('transit history: invalid query');
  let last = query.fromMs;
  for (const window of query.windows) {
    if (!Number.isSafeInteger(window.fromMs) || !Number.isSafeInteger(window.toMs) || window.fromMs < last
      || window.toMs <= window.fromMs || window.toMs > query.toMs || window.fromMs % HOUR_MS || window.toMs % HOUR_MS) throw new TypeError('transit history: invalid windows');
    last = window.toMs;
  }
  if (query.mode !== undefined && !['tram', 'bus'].includes(query.mode)
    || query.direction !== undefined && query.direction !== 0 && query.direction !== 1
    || query.proxy !== undefined && !['arrival', 'terminal-departure'].includes(query.proxy)) throw new TypeError('transit history: invalid selection');
  for (const value of [query.platformId, query.routeId, query.crossingId]) {
    if (value !== undefined && (typeof value !== 'string' || !value.length || value.length > 200 || /[\u0000-\u001f\u007f]/.test(value))) throw new TypeError('transit history: invalid selection');
  }
}

/** Explicit HTTP-safe echo; unknown RPC properties are never reflected. */
export function publicHistoryQuery(query: TransitReportQuery): TransitReportQuery {
  validateHistoryQuery(query);
  return { fromMs: query.fromMs, toMs: query.toMs, resolution: query.resolution,
    windows: query.windows.map((w) => ({ fromMs: w.fromMs, toMs: w.toMs })),
    ...(query.mode === undefined ? {} : { mode: query.mode }),
    ...(query.direction === undefined ? {} : { direction: query.direction }),
    ...(query.proxy === undefined ? {} : { proxy: query.proxy }),
    ...(query.platformId === undefined ? {} : { platformId: query.platformId }),
    ...(query.routeId === undefined ? {} : { routeId: query.routeId }),
    ...(query.crossingId === undefined ? {} : { crossingId: query.crossingId }) };
}
