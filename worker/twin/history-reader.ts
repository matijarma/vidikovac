import type { Env } from '../env';
import type { TransitReportQuery, TransitReportEnvelope } from '../../shared/statistika-v2';
import type { BoardingScope } from '../../shared/transit-observations';
import { historyStub } from '../do/history-do';
import { buildTransitToday, transitTodayCivilWindow } from '../stats/transit-today';
import { historyMonths } from './history-batch';
import { HISTORY_TODAY_FLOOR_MONTH } from './history-today';
import { buildTransitReport, type TransitNames } from './transit-report';
import { validateHistoryQuery } from './transit-history-store';

/** F's deps.history adapter. Fanout is at most four service-month objects for
 * a 90-day selection. No history SQL or JSON parsing runs inside TwinDO. */
export async function readTransitHistory(
  env: Pick<Env, 'HISTORY_DO'>,
  query: TransitReportQuery,
  nowMs = Date.now(),
  names: TransitNames = { platform: (id) => id, crossing: (id) => id, approach: (id) => id },
): Promise<TransitReportEnvelope> {
  validateHistoryQuery(query);
  const results = await Promise.all(
    historyMonths(query.fromMs, query.toMs).map((month) => historyStub(env, month).read(query)),
  );
  const min = (values: (number | null)[]) => {
    const n = values.filter((v): v is number => v !== null);
    return n.length ? Math.min(...n) : null;
  };
  const max = (values: (number | null)[]) => {
    const n = values.filter((v): v is number => v !== null);
    return n.length ? Math.max(...n) : null;
  };
  return buildTransitReport(
    results.flatMap((r) => r.cells),
    query,
    nowMs,
    {
      fromMs: min(results.map((r) => r.collected.fromMs)),
      toMs: max(results.map((r) => r.collected.toMs)),
      persistedThroughMs: max(results.map((r) => r.collected.persistedThroughMs)),
    },
    names,
  );
}

export async function readTransitToday(env: Pick<Env, 'HISTORY_DO'>, selection: BoardingScope, nowMs: number) {
  const { month, previousMonth, fromMs } = transitTodayCivilWindow(nowMs);
  // Monthly storage is partitioned by Zagreb date. The last source watermark
  // can still be in the preceding shard at the start of a new month.
  const previousThroughMs = previousMonth ? await historyStub(env, previousMonth).todayThrough() : null;
  const day = await historyStub(env, month).today({ selection, fromMs, nowMs, previousThroughMs });
  // Look up the start after the daily read so the first ingest cannot leave
  // observed passages in a response that still says observation has not begun.
  const observedSinceMs = month < HISTORY_TODAY_FLOOR_MONTH
    ? null : await historyStub(env, HISTORY_TODAY_FLOOR_MONTH).todayObservedSince(month);
  return buildTransitToday(selection, nowMs, { ...day, observedSinceMs });
}
