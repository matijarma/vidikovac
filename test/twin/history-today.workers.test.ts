import { env, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { DAY_MS, HOUR_MS } from '../../shared/motion/transit-history';
import type { Env } from '../../worker/env';
import { historyStub, type HistoryDO } from '../../worker/do/history-do';
import { buildTransitToday, transitTodayCivilWindow } from '../../worker/stats/transit-today';
import type { HistoryBatch } from '../../worker/twin/history-batch';
import { readTransitToday } from '../../worker/twin/history-reader';
import { HISTORY_TODAY_FLOOR_MONTH, HISTORY_TODAY_LIMITS, HISTORY_TODAY_SINCE_KEY } from '../../worker/twin/history-today';
import { HistoryStore } from '../../worker/twin/history-archive';
import { delivery } from './history-delivery-fixture';
import { crossingWait, expected, selection, stopDwell, visit } from './history-today-fixture';

const ENV = env as unknown as Env;
const isolated = () => ENV.HISTORY_DO!.get(ENV.HISTORY_DO!.newUniqueId()) as DurableObjectStub<HistoryDO>;
const nowMs = Date.parse('2026-11-28T12:00:00Z');
const { fromMs } = transitTodayCivilWindow(nowMs);
const at = fromMs + 8 * HOUR_MS;
const through = nowMs - 5_000;
const other = { ...selection, routeId: '3' };
const batch = (month: string, data: Partial<HistoryBatch> = {}): HistoryBatch => ({
  version: 1, sequence: 1, source: 'b'.repeat(64), month, cells: [], visits: [], expected: [], coverage: [], ...data,
});

describe('today history reader', () => {
  it('reads only the selected day and scope, with the gap bounds made from projected real rows', async () => {
    const h = isolated();
    const prior = at - DAY_MS;
    await h.ingest(batch('2026-11', {
      visits: [
        visit(prior, 'yesterday'), visit(at, 'today'), visit(at + 600_000, 'later'),
        visit(at + 120_000, 'no-arrival', { status: 'censored', arrival: null, dwell: { lowerSec: 10, upperSec: null } }),
        visit(at + 300_000, 'another-route', { routeId: other.routeId }), visit(through - 30_000, 'at-watermark'),
      ],
      expected: [expected(prior), expected(at), expected(at + 600_000), expected(at, other), expected(through)],
      cells: [
        stopDwell(prior, 25, 30), stopDwell(at, 11, 18), stopDwell(at, 21, 24, other.routeId),
        crossingWait(prior, 'x-prior', 'east', 12), crossingWait(at, 'x-current', 'east', 9),
        { ...crossingWait(at, 'x-other-direction', 'east', 20), direction: 1 },
      ],
      coverage: [{ routeId: '9', fromMs: through - 10_000, toMs: through, sourceThroughMs: through, fresh: true, joined: true }],
    }));
    const raw = await h.today({ selection, fromMs, nowMs });
    expect(raw.passageBounds).toEqual([
      { lowerMs: at, upperMs: at + 10_000 }, { lowerMs: at + 600_000, upperMs: at + 610_000 },
    ]);
    expect(JSON.stringify(raw)).not.toMatch(/private-|vehicleId|tripId|eventId/);
    const view = buildTransitToday(selection, nowMs, { ...raw, observedSinceMs: await h.todayFirstVisit() });
    expect(view).toMatchObject({
      window: { fromMs, toMs: through }, status: 'ready', reasons: [],
      observedSinceMs: prior + 30_000, observedThroughMs: through, truncated: false,
      passages: {
        observed: 2, scheduled: 2, firstAtMs: at, lastAtMs: at + 610_000,
        gaps: { count: 1, medianSec: { lowerSec: 590, upperSec: 610 }, longestSec: { lowerSec: 590, upperSec: 610 } },
      },
      dwell: { samples: 2, medianSec: { lowerSec: 10, upperSec: 20 } },
      crossings: [{ crossingId: 'x-current', approachId: 'east', passages: 1, stoppedAtLeast: 1, standingLowerSec: 9 }],
    });
    const terminal = { ...selection, proxy: 'terminal-departure' as const };
    await h.ingest(batch('2026-11', { sequence: 2, visits: [
      visit(at, 'terminal', { terminal: 'outbound' }),
      visit(at, 'terminal-silent', { terminal: 'outbound', status: 'censored', departure: null, dwell: { lowerSec: 10, upperSec: null } }),
    ] }));
    expect(await h.today({ selection: terminal, fromMs, nowMs })).toMatchObject({
      passageBounds: [{ lowerMs: at + 20_000, upperMs: at + 30_000 }], scheduled: null,
    });
  });

  it.each([
    { name: 'busy platform', visits: 360, expected: 365, dwell: 168, crossings: 960, truncated: false },
    { name: 'overflow', visits: 802, expected: 802, dwell: 702, crossings: 2_002, truncated: true },
  ])('bounds the rows read for $name: one row per visit slot, expectation hour and partition hour', async (size) => {
    const h = isolated();
    const dwell = stopDwell(at, 10, 20), crossing = crossingWait(at, 'x', 'east', 5);
    const d = delivery(1, fromMs, {
      coverage: [{ fromMs, toMs: fromMs + 60_000, fresh: true, joined: true, sourceThroughMs: fromMs + DAY_MS + 1 }],
      visits: [
        ...Array.from({ length: size.visits }, (_, i) => visit(fromMs + (120_000 * i) % DAY_MS, `v${i}`)),
        // The same platform on another route, and other kinds, are never read for this scope.
        ...Array.from({ length: 500 }, (_, i) => visit(at + i * 1000, `other-${i}`, { routeId: other.routeId })),
      ],
      expected: Array.from({ length: size.expected }, (_, i) => ({ ...expected(fromMs + 120_000 * i % DAY_MS), key: `s${i}` })),
      cells: [
        ...Array.from({ length: size.dwell }, (_, i) => ({ ...dwell, bucketStartMs: fromMs + (i % 24) * HOUR_MS,
          bucketEndMs: fromMs + (i % 24 + 1) * HOUR_MS, routeId: String(i % 23), compatibilityKey: String(Math.floor(i / 552)) })),
        ...Array.from({ length: size.crossings }, (_, i) => ({ ...crossing, bucketStartMs: fromMs + (i % 24) * HOUR_MS,
          bucketEndMs: fromMs + (i % 24 + 1) * HOUR_MS, entityId: `x-${Math.floor(i / 24) % 42}`, approachId: i < 1_008 ? 'east' : 'west' })),
      ],
    });
    await h.deliver(d);
    const result = await h.today({ selection, fromMs, nowMs: fromMs + DAY_MS - 1 });
    // 96 visit slots, 24 expectation hours and 24 partition hours, plus the cursors' end-of-range reads.
    expect(result.rowsRead).toBeLessThanOrEqual(96 + 24 + 24 + 3);
    expect(result.toMs).toBe(fromMs + DAY_MS - 1);
    expect(result.truncated).toBe(size.truncated);
    expect(result.passageBounds).toHaveLength(Math.min(size.visits, HISTORY_TODAY_LIMITS.visits));
    expect(result.scheduled).toBe(Math.min(size.expected, HISTORY_TODAY_LIMITS.expected));
    expect(result.dwell?.samples).toBe(Math.min(size.dwell, HISTORY_TODAY_LIMITS.dwell));
    expect(result.crossings).toHaveLength(5);
  });

  it('keeps a stale prior-month watermark at rollover without counting prior-day rows', async () => {
    const h = historyStub(ENV, '2026-09');
    const midnight = Date.parse('2026-09-30T22:00:00Z');
    const old = midnight - HOUR_MS;
    await h.ingest(batch('2026-09', {
      coverage: [{ fromMs: old - 10_000, toMs: old, sourceThroughMs: old, fresh: true, joined: true }],
      visits: [visit(old, 'prior-month')], expected: [expected(old)],
    }));
    const view = await readTransitToday(ENV, selection, midnight + 1000);
    expect(view).toMatchObject({
      serviceDate: '2026-10-01', observedSinceMs: null, observedThroughMs: old, window: { fromMs: midnight, toMs: midnight },
      passages: { observed: 0, scheduled: null }, dwell: null, crossings: [],
    });
    expect(view.reasons).toContain('observation-stale');
  });
});

describe('fleet first observation', () => {
  it('walks to the floor past scheduled-only data, caches positive results and survives pruning', async () => {
    const floor = historyStub(ENV, HISTORY_TODAY_FLOOR_MONTH);
    await floor.ingest(batch('2026-11', { expected: [expected(at)] }));
    expect(await floor.todayObservedSince('2027-01')).toBeNull();
    const first = Date.parse('2026-12-18T07:00:00Z');
    const december = historyStub(ENV, '2026-12'), january = historyStub(ENV, '2027-01');
    await january.ingest(batch('2027-01', { visits: [visit(Date.parse('2027-01-05T08:00:00Z'), 'january')] }));
    await december.ingest(batch('2026-12', { visits: [visit(first, 'december')] }));
    // Visits are working data, pruned after three days; the first visit is kept in the month's state.
    await december.tick(first + 10 * DAY_MS);
    await runInDurableObject(december, (_instance, ctx) => {
      expect(ctx.storage.sql.exec('SELECT slot15 FROM visits').toArray()).toEqual([]);
    });
    expect(await december.todayFirstVisit()).toBe(first + 30_000);
    expect(await floor.todayObservedSince('2027-01')).toBe(first + 30_000);
    expect(await floor.todayObservedSince('2027-02')).toBe(first + 30_000);
    await runInDurableObject(floor, (_instance, ctx) => {
      expect(new HistoryStore(ctx.storage).meta(HISTORY_TODAY_SINCE_KEY)).toBe(String(first + 30_000));
    });
  });
});
