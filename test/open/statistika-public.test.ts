import { describe, expect, it } from 'vitest';
import type { DwellRow } from '../../shared/motion/dwell';
import { toPlane } from '../../shared/motion/geo';
import type { JunctionRow } from '../../shared/motion/junction';
import { statistikaWindow } from '../../shared/statistika';
import type { MetricsTotalRow } from '../../worker/metrics-do';
import { LIVE_ROWS, SOURCE_ORDER, buildPublicStats, dayList, shapeLive, type PublicStatsInput } from '../../worker/stats/public';
import { MODULE_IDS } from '../../worker/feed/registry';

const total = (event: string, dim1: string, dim2: string, count: number, day = ''): MetricsTotalRow => ({ day, event, dim1, dim2, count });

const SYSTEM: MetricsTotalRow[] = [
  total('source_fetch', 'zet-rt', 'ok', 8639),
  total('source_fetch', 'zet-rt', 'error', 1),
  total('source_fetch', 'dhmz-now', 'stale', 3),
  total('twin_tick', 'ok', 'warm', 900),
  total('twin_tick', 'unchanged', 'warm', 80),
  total('twin_tick', 'error', 'cold', 7),
  total('twin_hindsight', '30s', 'lt25', 120),
  total('twin_hindsight', '30s', 'ge200', 3),
  total('twin_hindsight_sign', '30s', 'ahead_ge50', 9),
  total('twin_plan', 'floor', 'tram', 44),
  total('twin_plan', 'floor', 'bus', 6),
  total('twin_order', 'swap', 'tram', 2),
  total('static_watch', 'current', '', 71),
];

const TICK_DAILY: MetricsTotalRow[] = [
  total('twin_tick', 'ok', 'warm', 500, '2026-09-21'),
  total('twin_tick', 'error', 'cold', 5, '2026-09-21'),
  total('twin_tick', 'overrides_unreadable', 'warm', 9, '2026-09-21'),
];

function input(over: Partial<PublicStatsInput> = {}): PublicStatsInput {
  const { ...rest } = over;
  return {
    days: 7,
    since: '2026-09-18',
    today: '2026-09-24',
    now: new Date('2026-09-24T12:00:00Z'),
    systemTotals: SYSTEM,
    tickDaily: TICK_DAILY,
    live: null,
    ...rest,
  };
}

describe('the system report (GET /api/statistika)', () => {
  const stats = buildPublicStats(input());

  it('carries no number about people: no venues, temporary screens, /hitno or publication rule (rework L9)', () => {
    expect(Object.keys(stats).sort()).toEqual(['days', 'generatedAt', 'legacy', 'system', 'version', 'window']);
    expect(JSON.stringify(stats)).not.toMatch(/session|kiosk|hitno|evaluation|venue/);
  });

  it('is a valid, empty report for a window with nothing in it', () => {
    const empty = buildPublicStats(input({ systemTotals: [], tickDaily: [] }));
    expect(empty.days).toHaveLength(7);
    expect(empty.system.sources).toEqual([]);
    expect(empty.system.ticksAll).toEqual([0, 0, 0, 0, 0, 0, 0]);
  });

  it('counts sources and ticks exactly', () => {
    expect(stats.system.sources).toEqual([
      { module: 'zet-rt', ok: 8639, partial: 0, stale: 0, error: 1 },
      { module: 'dhmz-now', ok: 0, partial: 0, stale: 3, error: 0 },
    ]);
    expect(stats.system.ticks).toEqual({ ok: 900, unchanged: 80, error: 7, stale_index: 0, overrides_unreadable: 0, deferred: 0 });
    expect(stats.system.coldTicks).toBe(7);
    expect(stats.system.ticksAll).toEqual([0, 0, 0, 505, 0, 0, 0]);
    expect(stats.system.ticksGood).toEqual([0, 0, 0, 500, 0, 0, 0]);
  });

  it('lists the sources in the module order, the October modules after the rest, a module it does not know last', () => {
    const october = [...SYSTEM, ...['prekidi', 'hak', 'hrt-news', 'dhmz-hourly', 'programi', 'kultura-zg', 'dogadanja'].map((m) => total('source_fetch', m, 'ok', 10))];
    expect(buildPublicStats(input({ systemTotals: october })).system.sources.map((s) => s.module)).toEqual([
      // hak and prekidi went in December 2026: their old counters are modules it does not know, by name.
      'zet-rt', 'dhmz-now', 'dogadanja', 'kultura-zg', 'programi', 'dhmz-hourly', 'hak', 'hrt-news', 'prekidi',
    ]);
    expect(SOURCE_ORDER).toEqual(['zet-rt', ...MODULE_IDS]);
  });

  it('drops the fetch history of a module that no longer exists when the route names the ones that do; without the list every row stays', () => {
    const withHistory = [...SYSTEM, total('source_fetch', 'hrt-news', 'ok', 412), total('source_fetch', 'hrt-news', 'error', 6)];
    const all = buildPublicStats(input({ systemTotals: withHistory }));
    expect(all.system.sources.map((s) => s.module)).toEqual(['zet-rt', 'dhmz-now', 'hrt-news']);
    const current = buildPublicStats(input({ systemTotals: withHistory, modules: ['zet-rt', 'dhmz-now'] }));
    expect(current.system.sources).toEqual(stats.system.sources);
    expect(buildPublicStats(input({ systemTotals: withHistory, modules: [] })).system.sources).toEqual([]);
  });

  it('reads the hindsight grades, the planner and the timetable', () => {
    const h30 = stats.system.hindsight.find((h) => h.horizon === '30s')!;
    expect(h30.buckets).toEqual({ lt25: 120, lt50: 0, lt100: 0, lt200: 0, ge200: 3 });
    expect(h30.sign).toEqual({ ahead_ge50: 9, within50: 0, behind_ge50: 0 });
    expect(stats.system.hindsight.map((h) => h.horizon)).toEqual(['10s', '30s', '60s']);
    expect(stats.system.plan.find((p) => p.key === 'floor')!.count).toBe(50);
    expect(stats.system.order.find((p) => p.key === 'swap')!.count).toBe(2);
    expect(stats.system.timetable).toEqual({ current: 71, newer: 0, unknown: 0, error: 0 });
  });
});

describe('the model live tables, shaped for the public', () => {
  const dwell = (name: string, samples: number): DwellRow => ({
    stopId: name,
    name,
    defaultSec: 20,
    override: { defaultSec: 30, pin: true, route: null, reason: 'owner note: private' },
    p50: 18,
    pPlan: 30,
    samples,
    recent: 1,
    lastSampleSec: 1,
    plannedSec: 25,
  });
  const junction = (node: number, passes: number, waits: number, p50: number | null): JunctionRow => ({ node, passes, waits, share: waits / passes, p50, booked: true });
  const a = toPlane(15.977, 45.813);
  const b = toPlane(15.99, 45.8);
  const net = {
    edges: [{ from: 1, to: 2, pts: [a, b] }],
    stops: [
      { name: 'Trg bana Jelačića', p: toPlane(15.9771, 45.8131) },
      { name: 'Daleko', p: toPlane(16.1, 45.9) },
    ],
  };

  it('keeps the busiest stops, the costliest crossings, and no owner text', () => {
    const live = shapeLive(
      {
        at: 100,
        dwell: Array.from({ length: 20 }, (_, i) => dwell(`Stop ${i}`, i)),
        junctions: [junction(1, 100, 50, 20), junction(2, 100, 10, 10), junction(3, 100, 0, null)],
      },
      net,
    );
    expect(live.stops).toHaveLength(LIVE_ROWS);
    expect(live.stops[0]).toEqual({ name: 'Stop 19', p50: 18, pPlan: 30, plannedSec: 25, samples: 19 });
    expect(live.stopsKnown).toBe(19);
    expect(live.junctions.map((j) => j.near)).toEqual(['Trg bana Jelačića', null]);
    expect(live.junctions[0]).toMatchObject({ lon: 15.977, lat: 45.813, passes: 100, waits: 50, share: 0.5, p50: 20 });
    expect(live.junctionsKnown).toBe(3);
    expect(JSON.stringify(live)).not.toContain('owner note');
  });

  it('draws no crossing without a graph to place it on', () => {
    expect(shapeLive({ at: 1, dwell: [], junctions: [junction(1, 10, 5, 3)] }, null).junctions).toEqual([]);
  });
});

describe('windows and days', () => {
  it('normalises dani to an offered window', () => {
    expect(statistikaWindow('7')).toBe(7);
    expect(statistikaWindow('30')).toBe(30);
    expect(statistikaWindow('365')).toBe(365);
    expect(statistikaWindow('31')).toBe(90);
    expect(statistikaWindow(null)).toBe(90);
    expect(statistikaWindow('abc')).toBe(90);
  });

  it('lists every Zagreb day of the window', () => {
    expect(dayList('2026-09-24', '2026-09-24')).toEqual(['2026-09-24']);
    expect(dayList('2025-09-25', '2026-09-24')).toHaveLength(365);
  });
});
