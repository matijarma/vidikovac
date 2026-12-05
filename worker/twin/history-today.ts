import { HOUR_MS, historyCellKey, mergeDurationHistograms, type DurationCell } from '../../shared/motion/transit-history';
import { TRANSIT_TODAY_MAX_CROSSINGS, type TodayCrossing, type TodayDwell } from '../../shared/statistika-v2-today';
import type { BoardingScope, StopVisit, TimeBounds } from '../../shared/transit-observations';
import { historyScopeKey } from './history-batch';
import { compareText, HistoryStore, SegmentRow, SLOT_MS, type ExpectedSegment, type PartitionSegment, type VisitEntry } from './history-archive';

function visitScope(visit: StopVisit): string | null {
  try { return HistoryStore.scopeKey(visit); }
  catch { throw new Error('history: invalid today row'); } // Never log the contents of a visit.
}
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

function decode<T>(row: SegmentRow, name: string): T | undefined {
  try { return row.read<T>(name); }
  catch { throw new Error('history: invalid today row'); } // Never log the contents of a visit.
}

/** Today's evidence for one boarding scope: visits by 15-minute slot and expectations by hour, from the
 * selected route's segment only; dwell and crossing cells from the hourly partitions. The limits, order
 * and truncation are those of the old per-row SQL reads. */
export function readHistoryToday(store: HistoryStore, query: HistoryTodayQuery, throughMs: number | null) {
  const { selection, fromMs, nowMs, previousThroughMs } = query;
  const before = store.counters.rowsRead;
  const observedThroughMs = Math.max(throughMs ?? 0, previousThroughMs ?? 0) || null;
  const toMs = Math.max(fromMs, Math.min(nowMs, observedThroughMs ?? fromMs));
  let truncated = false;
  const limit = <T>(rows: T[], n: number) => {
    if (rows.length > n) {
      truncated = true;
      return rows.slice(0, n);
    }
    return rows;
  };
  const passageBounds: TimeBounds[] = [];
  let scheduled: number | null = null, dwell: TodayDwell | null = null;
  let crossings: TodayCrossing[] = [];
  if (toMs > fromMs) {
    const key = historyScopeKey(selection), route = selection.routeId;
    const visits: VisitEntry[] = [];
    for (const { body } of store.each<{ body: ArrayBuffer }>('SELECT body FROM visits WHERE slot15>=? AND slot15<? ORDER BY slot15',
      Math.floor(fromMs / SLOT_MS) * SLOT_MS, toMs))
      for (const visit of decode<VisitEntry[]>(new SegmentRow(body), route) ?? [])
        if (visit.evidenceThroughMs >= fromMs && visit.evidenceThroughMs < toMs && visitScope(visit) === key) visits.push(visit);
    // Stable: equal times share a slot and segment, whose order is the order of arrival.
    visits.sort((a, b) => a.evidenceThroughMs - b.evidenceThroughMs);
    for (const visit of limit(visits, HISTORY_TODAY_LIMITS.visits)) {
      const endpoint = todayPassageBounds(visit, selection.proxy);
      if (endpoint) passageBounds.push(endpoint);
    }
    let expected = 0;
    for (const { body } of store.each<{ body: ArrayBuffer }>('SELECT body FROM expected WHERE bucket>=? AND bucket<?',
      Math.floor(fromMs / HOUR_MS) * HOUR_MS, toMs))
      for (const e of decode<ExpectedSegment>(new SegmentRow(body), route)?.expected ?? [])
        if (historyScopeKey(e.scope) === key && e.originalScheduledMs >= fromMs && e.originalScheduledMs < toMs) expected++;
    if (expected > HISTORY_TODAY_LIMITS.expected) truncated = true;
    // The archived ledger has no scope/day completeness marker. No rows cannot prove zero service.
    scheduled = Math.min(expected, HISTORY_TODAY_LIMITS.expected) || null;
    const dwellCells: [number, string, DurationCell][] = [], crossingCells: [number, string, DurationCell][] = [];
    for (const { bucket, body } of store.each<{ bucket: number; body: ArrayBuffer }>(
      'SELECT bucket, body FROM "partition" WHERE bucket>=? AND bucket<? ORDER BY bucket', fromMs, toMs)) {
      const row = new SegmentRow(body);
      for (const name of row.names()) {
        for (const cell of decode<PartitionSegment>(row, name)?.cells ?? []) {
          if (cell.kind === 'stop-dwell' && cell.entityId === selection.platformId)
            dwellCells.push([bucket, historyCellKey(cell), cell]);
          else if (cell.kind === 'crossing-wait' && name === route && cell.routeId === route
            && cell.direction === selection.direction && cell.mode === selection.mode)
            crossingCells.push([bucket, historyCellKey(cell), cell]);
        }
      }
    }
    const ordered = (rows: [number, string, DurationCell][]) =>
      rows.sort((a, b) => a[0] - b[0] || compareText(a[1], b[1])).map(([, , cell]) => cell);
    dwell = todayDwell(limit(ordered(dwellCells), HISTORY_TODAY_LIMITS.dwell));
    crossings = todayCrossings(limit(ordered(crossingCells), HISTORY_TODAY_LIMITS.crossings));
  }
  return { toMs, observedThroughMs, passageBounds, scheduled, dwell, crossings, truncated, rowsRead: store.counters.rowsRead - before };
}
