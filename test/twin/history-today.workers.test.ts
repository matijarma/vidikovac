import { env, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { DAY_MS, HOUR_MS, historyCellKey } from '../../shared/motion/transit-history';
import type { Env } from '../../worker/env';
import { historyStub, type HistoryDO } from '../../worker/do/history-do';
import { buildTransitToday, transitTodayCivilWindow } from '../../worker/stats/transit-today';
import { historyScopeKey, type HistoryBatch } from '../../worker/twin/history-batch';
import { readTransitToday } from '../../worker/twin/history-reader';
import { HISTORY_TODAY_FLOOR_MONTH, HISTORY_TODAY_LIMITS, HISTORY_TODAY_SINCE_KEY, preserveFirstPrunedVisit } from '../../worker/twin/history-today';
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
    { name: 'busy platform', visits: 360, expected: 365, dwell: 168, crossings: 960, truncated: false, rowsRead: 1856 },
    { name: 'overflow', visits: 802, expected: 802, dwell: 702, crossings: 2_002, truncated: true, rowsRead: 4305 },
  ])('bounds real SQLite reads for $name', async (size) => {
    const h = isolated();
    await runInDurableObject(h, (_instance, ctx) => ctx.storage.transactionSync(() => {
      const sql = ctx.storage.sql, key = historyScopeKey(selection);
      const trip = JSON.stringify(visit(at, 'load'));
      sql.exec("INSERT INTO history_coverage_hours VALUES ('',?,1,1,1,?)", fromMs, fromMs + DAY_MS + 1);
      for (let i = 0; i < size.visits; i++)
        sql.exec('INSERT INTO history_visits VALUES (?,NULL,?,?,?)', `v${i}`, key, fromMs + 120_000 * i % DAY_MS, trip);
      for (let i = 0; i < size.expected; i++)
        sql.exec("INSERT INTO history_expected VALUES (?,?,?,'{}')", `s${i}`, key, fromMs + 120_000 * i % DAY_MS);
      const dwell = stopDwell(at, 10, 20);
      const crossing = crossingWait(at, 'x', 'east', 5);
      for (let i = 0; i < size.dwell; i++) {
        const bucket = fromMs + (i % 24) * HOUR_MS, routeId = String(i % 23);
        const row = { ...dwell, bucketStartMs: bucket, routeId, compatibilityKey: String(Math.floor(i / 552)) };
        sql.exec('INSERT INTO history_cells VALUES (?,?,?,?,?,?,?,?,?,?)',
          historyCellKey(row), bucket, '2026-11-28', row.kind, row.entityId, routeId, 0, 'tram', '', JSON.stringify(row));
      }
      for (let i = 0; i < size.crossings; i++) {
        const bucket = fromMs + (i % 24) * HOUR_MS, entityId = `x-${Math.floor(i / 24) % 42}`;
        const row = { ...crossing, bucketStartMs: bucket, entityId, approachId: i < 1_008 ? 'east' : 'west' };
        sql.exec('INSERT INTO history_cells VALUES (?,?,?,?,?,?,?,?,?,?)',
          historyCellKey(row), bucket, '2026-11-28', row.kind, entityId, row.routeId, 0, 'tram', '', JSON.stringify(row));
      }
      // Similar keys in the wrong scope or kind should never be read or parsed.
      for (let i = 0; i < 5_000; i++) {
        sql.exec("INSERT INTO history_cells VALUES (?,?,?,'other',?,?,0,'tram','','invalid')",
          `ignored${i}`, at, '2026-11-28', selection.platformId, selection.routeId);
        sql.exec("INSERT INTO history_visits VALUES (?,NULL,?,?,'invalid')", `ignored${i}`, historyScopeKey(other), at);
      }
    }));
    const result = await h.today({ selection, fromMs, nowMs: fromMs + DAY_MS - 1 });
    expect(result.rowsRead).toBeLessThanOrEqual(size.rowsRead);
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
    await runInDurableObject(december, (_instance, ctx) => {
      preserveFirstPrunedVisit(ctx.storage.sql, first + HOUR_MS);
      ctx.storage.sql.exec('DELETE FROM history_visits');
    });
    expect(await floor.todayObservedSince('2027-01')).toBe(first + 30_000);
    await runInDurableObject(december, (_instance, ctx) => {
      ctx.storage.sql.exec("DELETE FROM history_meta WHERE key='today:first-pruned-visit'");
    });
    expect(await floor.todayObservedSince('2027-02')).toBe(first + 30_000);
    await runInDurableObject(floor, async (_instance, ctx) => {
      expect(await ctx.storage.get(HISTORY_TODAY_SINCE_KEY)).toBe(first + 30_000);
    });
  });
});
