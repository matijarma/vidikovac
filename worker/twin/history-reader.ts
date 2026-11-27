import type { Env } from '../env';
import type { TransitReportQuery, TransitReportEnvelope } from '../../shared/statistika-v2';
import { historyStub } from '../do/history-do';
import { historyMonths } from './history-batch';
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
