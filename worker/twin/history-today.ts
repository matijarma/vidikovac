import { mergeDurationHistograms, type DurationCell } from '../../shared/motion/transit-history';
import { TRANSIT_TODAY_MAX_CROSSINGS, type TodayCrossing, type TodayDwell } from '../../shared/statistika-v2-today';
import type { BoardingScope, StopVisit, TimeBounds } from '../../shared/transit-observations';
import { historyScopeKey } from './history-batch';
import { quantileBounds } from './transit-report';

export const HISTORY_TODAY_FLOOR_MONTH = '2026-11';
export const HISTORY_TODAY_SINCE_KEY = 'today:observed-since';
export const HISTORY_TODAY_LIMITS = { visits: 800, expected: 800, dwell: 700, crossings: 2_000 } as const;

export interface HistoryTodayQuery {
  selection: BoardingScope;
  fromMs: number;
  nowMs: number;
  previousThroughMs?: number | null;
}

export function ensureHistoryTodayCells(sql: SqlStorage): void {
  sql.exec('CREATE INDEX IF NOT EXISTS history_today_dwell ON history_cells(kind,entity,bucket,cell)');
  sql.exec('CREATE INDEX IF NOT EXISTS history_today_crossings ON history_cells(kind,route,direction,mode,bucket,cell)');
}

export function ensureHistoryTodayCoverage(sql: SqlStorage): void {
  sql.exec('CREATE INDEX IF NOT EXISTS history_today_source ON history_coverage_hours(source) WHERE source IS NOT NULL');
}

export function readTodayThrough(sql: SqlStorage) {
  // Same fleet-wide source watermark as HistoryArchive.bounds(), using the source index.
  const rows = sql.exec<{ source: number }>(
    'SELECT source FROM history_coverage_hours WHERE source IS NOT NULL ORDER BY source DESC LIMIT 1',
  );
  return { throughMs: rows.toArray()[0]?.source ?? null, rowsRead: rows.rowsRead };
}

export function readFirstHistoryVisit(sql: SqlStorage): number | null {
  const first = sql.exec<{ at: number }>('SELECT at FROM history_visits ORDER BY at LIMIT 1').toArray()[0]?.at;
  const prior = sql.exec<{ value: string }>("SELECT value FROM history_meta WHERE key='today:first-pruned-visit' LIMIT 1")
    .toArray()[0]?.value;
  if (prior === undefined) return first ?? null;
  return first === undefined ? Number(prior) : Math.min(first, Number(prior));
}

/** Keep the first timestamp even if no public request arrived before pruning. */
export function preserveFirstPrunedVisit(sql: SqlStorage, beforeMs: number): void {
  sql.exec(`INSERT INTO history_meta(key,value)
    SELECT 'today:first-pruned-visit', at FROM history_visits WHERE at<? ORDER BY at LIMIT 1
    ON CONFLICT(key) DO UPDATE SET value=excluded.value WHERE CAST(excluded.value AS INTEGER)<CAST(value AS INTEGER)`, beforeMs);
}

/** The archive selects the boarding scope; a non-null endpoint is witnessed,
 * even when the other endpoint or the whole episode is censored. */
export function todayPassageBounds(visit: Pick<StopVisit, 'arrival' | 'departure'>, proxy: BoardingScope['proxy']): TimeBounds | null {
  const endpoint = proxy === 'arrival' ? visit.arrival : visit.departure;
  if (!endpoint || !Number.isSafeInteger(endpoint.lowerMs) || !Number.isSafeInteger(endpoint.upperMs)
    || endpoint.lowerMs <= 0 || endpoint.upperMs < endpoint.lowerMs) return null;
  return { lowerMs: endpoint.lowerMs, upperMs: endpoint.upperMs };
}

export function todayDwell(cells: readonly DurationCell[]): TodayDwell | null {
  let pooled: Pick<DurationCell, 'samples' | 'histogram'> | undefined;
  for (const { samples, histogram } of cells) {
    pooled = pooled
      ? { samples: pooled.samples + samples, histogram: mergeDurationHistograms(pooled.histogram, histogram) }
      : { samples, histogram };
  }
  if (!pooled) return null;
  const { lowerSec, upperSec } = quantileBounds(pooled, 0.5);
  return { samples: pooled.samples, medianSec: lowerSec === null || upperSec === null ? null : { lowerSec, upperSec } };
}

export function todayCrossings(cells: readonly DurationCell[]): TodayCrossing[] {
  const groups = new Map<string, TodayCrossing>();
  for (const cell of cells) {
    let group = groups.get(cell.entityId);
    if (!group) {
      group = { crossingId: cell.entityId, approachId: cell.approachId, passages: 0, stoppedAtLeast: 0, standingLowerSec: 0 };
      groups.set(cell.entityId, group);
    }
    if (group.approachId !== cell.approachId) group.approachId = null;
    group.passages += cell.samples;
    // Lower bounds floor into the histogram: bin zero is [0, 5) seconds.
    group.stoppedAtLeast += cell.samples - cell.histogram.lowerCounts[0];
    group.standingLowerSec += cell.lowerDurationSumSec;
  }
  return [...groups.values()]
    .sort((a, b) => b.standingLowerSec - a.standingLowerSec
      || (a.crossingId < b.crossingId ? -1 : a.crossingId > b.crossingId ? 1 : 0))
    .slice(0, TRANSIT_TODAY_MAX_CROSSINGS);
}

function decode<T>(body: string): T {
  try { return JSON.parse(body) as T; }
  catch { throw new Error('history: invalid today row'); } // Never log the contents of a visit.
}

export function readHistoryToday(sql: SqlStorage, query: HistoryTodayQuery) {
  const { selection, fromMs, nowMs, previousThroughMs } = query;
  const coverage = readTodayThrough(sql);
  const observedThroughMs = Math.max(coverage.throughMs ?? 0, previousThroughMs ?? 0) || null;
  const toMs = Math.max(fromMs, Math.min(nowMs, observedThroughMs ?? fromMs));
  let rowsRead = coverage.rowsRead;
  let truncated = false;
  function read<T extends Record<string, SqlStorageValue>>(limit: number, statement: string, ...bindings: (number | string)[]) {
    const cursor = sql.exec<T>(statement, ...bindings, limit + 1);
    const rows = cursor.toArray();
    rowsRead += cursor.rowsRead;
    if (rows.length > limit) {
      truncated = true;
      rows.pop();
    }
    return rows;
  }

  const passageBounds: TimeBounds[] = [];
  let scheduled: number | null = null, dwell: TodayDwell | null = null;
  let crossings: TodayCrossing[] = [];
  if (toMs > fromMs) {
    const key = historyScopeKey(selection);
    for (const { body } of read<{ body: string }>(HISTORY_TODAY_LIMITS.visits,
      'SELECT body FROM history_visits WHERE scope=? AND at>=? AND at<? ORDER BY at LIMIT ?', key, fromMs, toMs)) {
      const endpoint = todayPassageBounds(decode<StopVisit>(body), selection.proxy);
      if (endpoint) passageBounds.push(endpoint);
    }
    const expected = read<{ at: number }>(HISTORY_TODAY_LIMITS.expected,
      'SELECT at FROM history_expected WHERE scope=? AND at>=? AND at<? ORDER BY at LIMIT ?', key, fromMs, toMs);
    // The archived ledger has no scope/day completeness marker. No rows cannot prove zero service.
    scheduled = expected.length || null;
    dwell = todayDwell(read<{ body: string }>(HISTORY_TODAY_LIMITS.dwell,
      `SELECT body FROM history_cells WHERE kind='stop-dwell' AND entity=? AND bucket>=? AND bucket<? ORDER BY bucket,cell LIMIT ?`,
      selection.platformId, fromMs, toMs).map(({ body }) => decode<DurationCell>(body)));
    crossings = todayCrossings(read<{ body: string }>(HISTORY_TODAY_LIMITS.crossings,
      `SELECT body FROM history_cells WHERE kind='crossing-wait' AND route=? AND direction=? AND mode=?
        AND bucket>=? AND bucket<? ORDER BY bucket,cell LIMIT ?`,
      selection.routeId, selection.direction, selection.mode, fromMs, toMs).map(({ body }) => decode<DurationCell>(body)));
  }
  return { toMs, observedThroughMs, passageBounds, scheduled, dwell, crossings, truncated, rowsRead };
}
