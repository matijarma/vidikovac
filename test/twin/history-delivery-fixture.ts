// Deliveries for the history tests: one builder, and a synthetic service day shaped like the sealed day
// 2026-12-03 (19 tram routes, a delivery every 15 minutes, expected boardings an hour at a time).
import { HOUR_MS } from '../../shared/motion/transit-history';
import type { ExpectedBoardingOccurrence } from '../../shared/motion/arrival-opportunities';
import type { HistoryCoverage } from '../../worker/twin/history-batch';
import { historyMonth } from '../../worker/twin/history-batch';
import { HISTORY_DELIVERY_MS, type HistoryDelivery } from '../../worker/twin/history-delivery';
import { crossingWait, expected, selection, stopDwell, visit } from './history-today-fixture';

export const SOURCE = 'c'.repeat(64);

export function delivery(sequence: number, fromMs: number, data: Partial<HistoryDelivery> = {}): HistoryDelivery {
  return { version: 2, source: SOURCE, sequence, month: historyMonth(fromMs), fromMs, throughMs: fromMs + HISTORY_DELIVERY_MS,
    cells: [], visits: [], expected: [], coverage: [], ...data };
}

export const ROUTES = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '11', '12', '13', '14', '15', '17', '31', '32', '33', '34'];

/** Delivery i (0 to 95) of a synthetic Zagreb day starting at dayStartMs. Per route: dwell cells at 20
 * platforms, crossing cells at 8 crossings, 40 final visits that name their expectation, and coverage in
 * two slices; on the hour, the next hour's expected boardings (about 4,600, 2026-12-03 had about 4,800). */
export function syntheticDelivery(dayStartMs: number, i: number, source = SOURCE): HistoryDelivery {
  const fromMs = dayStartMs + i * HISTORY_DELIVERY_MS, at = fromMs + 60_000;
  const d = delivery(i + 1, fromMs, { source });
  for (const route of ROUTES) {
    const scope = (p: number) => ({ ...selection, routeId: route, platformId: `p${route}-${p}` });
    for (let p = 0; p < 20; p++) d.cells.push({ ...stopDwell(at, 10 + (p % 7), 20 + (p % 11), route), entityId: `p${route}-${p}` });
    for (let c = 0; c < 8; c++) d.cells.push({ ...crossingWait(at, `x${route}-${c}`, c % 2 ? 'east' : 'west', c * 3), routeId: route });
    for (let v = 0; v < 40; v++) {
      const t = fromMs + v * 20_000, key = `${route}|${i}|${v}`;
      d.visits.push({ ...visit(t, `${route}-${i}-${v}`, { routeId: route, platformId: scope(v % 20).platformId }), expectedKey: key });
    }
    const slices: HistoryCoverage[] = [
      { routeId: route, fromMs, toMs: fromMs + 600_000, fresh: true, joined: true, sourceThroughMs: fromMs + 590_000 },
      { routeId: route, fromMs: fromMs + 600_000, toMs: fromMs + HISTORY_DELIVERY_MS, fresh: i % 13 !== 5, joined: true,
        sourceThroughMs: fromMs + 890_000 },
    ];
    d.coverage.push(...slices);
    if (i % 4 === 0) {
      // The next hour's schedule: 4 deliveries x 40 visits per route, keys the visits will name.
      for (let k = 0; k < 4; k++)
        for (let v = 0; v < 40; v++)
          for (let extra = 0; extra < 1 + (v % 2); extra++) {
            const e: ExpectedBoardingOccurrence = expected(fromMs + HOUR_MS + k * HISTORY_DELIVERY_MS + v * 20_000 + extra, scope(v % 20));
            d.expected.push({ ...e, key: extra ? `${route}|${i + 4 + k}|${v}|x` : `${route}|${i + 4 + k}|${v}` });
          }
    }
  }
  d.coverage.push({ fromMs, toMs: fromMs + HISTORY_DELIVERY_MS, fresh: true, joined: true, sourceThroughMs: fromMs + 895_000 });
  return d;
}
