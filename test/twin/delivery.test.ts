// worker/twin/delivery.ts: what a 15-minute window's ticks produced, merged
// without losing anything the history object computes from it.
import { describe, expect, it } from 'vitest';
import { DeliveryWindow, deliverySource, deliveryWindowOf } from '../../worker/twin/delivery';
import { HISTORY_DELIVERY_MS } from '../../worker/twin/history-delivery';
import type { HistoryCoverage } from '../../worker/twin/history-batch';
import type { ExpectedBoardingOccurrence } from '../../shared/motion/arrival-opportunities';

const T = Date.UTC(2026, 11, 14, 6, 0, 0);
const slice = (fromS: number, toS: number, fresh = true, routeId?: string, source: number | null = T + toS * 1000): HistoryCoverage =>
  ({ ...(routeId ? { routeId } : {}), fromMs: T + fromS * 1000, toMs: T + toS * 1000, fresh, joined: true, sourceThroughMs: source });
const occurrence = (key: string, atS: number, note = ''): ExpectedBoardingOccurrence =>
  ({ key, originalScheduledMs: T + atS * 1000, note } as unknown as ExpectedBoardingOccurrence);

describe('history deliveries', () => {
  it('numbers windows by 15 minutes and names a source that outlives deployments', () => {
    expect(deliveryWindowOf(T)).toBe(T / HISTORY_DELIVERY_MS);
    expect(deliveryWindowOf(T + HISTORY_DELIVERY_MS - 1)).toBe(T / HISTORY_DELIVERY_MS);
    expect(deliverySource('a'.repeat(64))).toMatch(/^[0-9a-f]{64}$/);
    expect(deliverySource('a'.repeat(64))).toBe(deliverySource('a'.repeat(64)));
    expect(deliverySource('a'.repeat(64))).not.toBe(deliverySource('b'.repeat(64)));
  });

  it('joins touching coverage of one route and freshness into runs, and keeps every gap and change', () => {
    const window = new DeliveryWindow(deliveryWindowOf(T));
    const items = (coverage: HistoryCoverage[]) => ({ cells: [], visits: [], coverage, expected: [] });
    window.addBatch('2026-12', items([slice(0, 10), slice(0, 10, true, '6')]));
    window.addBatch('2026-12', items([slice(10, 20), slice(10, 20, true, '6', null)]));
    window.addBatch('2026-12', items([slice(20, 200, false)]));
    window.addBatch('2026-12', items([slice(200, 210), slice(210, 220)]));
    // A route absent for a while: a gap that must stay a gap.
    window.addBatch('2026-12', items([slice(230, 240, true, '6')]));
    const [delivery] = window.deliveries('src');
    expect(delivery.coverage).toEqual([
      { fromMs: T, toMs: T + 20_000, fresh: true, joined: true, sourceThroughMs: T + 20_000 },
      { routeId: '6', fromMs: T, toMs: T + 20_000, fresh: true, joined: true, sourceThroughMs: T + 10_000 },
      { fromMs: T + 20_000, toMs: T + 200_000, fresh: false, joined: true, sourceThroughMs: T + 200_000 },
      { fromMs: T + 200_000, toMs: T + 220_000, fresh: true, joined: true, sourceThroughMs: T + 220_000 },
      { routeId: '6', fromMs: T + 230_000, toMs: T + 240_000, fresh: true, joined: true, sourceThroughMs: T + 240_000 },
    ]);
    // Fresh time per hour is what it was slice by slice.
    const fresh = (c: HistoryCoverage[]) => c.filter((s) => s.fresh && s.routeId === undefined).reduce((n, s) => n + s.toMs - s.fromMs, 0);
    expect(fresh(delivery.coverage)).toBe(40_000);
  });

  it('keeps one expected occurrence per key, the last body in the first place, and splits by month', () => {
    const window = new DeliveryWindow(deliveryWindowOf(T));
    window.addBatch('2026-12', { cells: [], visits: [], coverage: [], expected: [occurrence('k1', 60), occurrence('k2', 120)] });
    window.addBatch('2026-12', { cells: [], visits: [], coverage: [], expected: [occurrence('k1', 60, 'observed'), occurrence('k3', 180)] });
    window.addBatch('2026-11', { cells: [], visits: [], coverage: [slice(-7200, -7190)], expected: [] });
    const deliveries = window.deliveries('src');
    expect(deliveries.map((d) => d.month)).toEqual(['2026-11', '2026-12']);
    expect(deliveries[1].expected.map((e) => [e.key, (e as unknown as { note: string }).note])).toEqual([['k1', 'observed'], ['k2', ''], ['k3', '']]);
    for (const d of deliveries) expect(d).toMatchObject({ version: 2, source: 'src', sequence: window.index, fromMs: window.index * HISTORY_DELIVERY_MS, throughMs: (window.index + 1) * HISTORY_DELIVERY_MS });
  });

  it('survives the checkpoint: a restored window goes on merging where it left off', () => {
    const window = new DeliveryWindow(deliveryWindowOf(T));
    window.addBatch('2026-12', { cells: [], visits: [], coverage: [slice(0, 10)], expected: [occurrence('k1', 60)] });
    const restored = DeliveryWindow.fromJSON(JSON.parse(JSON.stringify(window.toJSON())));
    restored.addBatch('2026-12', { cells: [], visits: [], coverage: [slice(10, 20)], expected: [occurrence('k1', 60, 'again')] });
    const [delivery] = restored.deliveries('src');
    expect(delivery.coverage).toEqual([{ fromMs: T, toMs: T + 20_000, fresh: true, joined: true, sourceThroughMs: T + 20_000 }]);
    expect(delivery.expected).toHaveLength(1);
    expect(new DeliveryWindow(1).isEmpty()).toBe(true);
    expect(new DeliveryWindow(1).deliveries('src')).toEqual([]);
  });
});
