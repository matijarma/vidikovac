/// <reference types="vite/client" />
// The twin evicted in the middle of the 3 December replay (rework L5, review
// findings 1 and 6), against the uninterrupted run its golden holds:
// - an eviction right after a 2-minute checkpoint resumes from it and yields
//   exactly what the uninterrupted run yields: every published payload, the
//   hindsight, the forecast rollups, the learned evidence and every history
//   delivery, coverage included. Nothing was missed, so nothing is declared
//   unwatched; a restore that did miss minutes declares them (fresh: false,
//   test/twin/restore.workers.test.ts);
// - an eviction after the hourly flush and before a checkpoint holds the hour
//   closed does not count the hour twice: neither its counters nor its learned
//   evidence nor its forecast rollups.

import { runInDurableObject } from 'cloudflare:test';
import { afterEach, describe, expect, it } from 'vitest';
import type { TwinDO } from '../../worker/do/twin-do';
import type { TransitHistoryStore } from '../../worker/twin/transit-history-store';
import { hourKey } from '../../worker/twin/hour-counters';
import type { LearnedAggregates } from '../../shared/motion/learn';
import {
  FIXTURE_FEED, TICK_MS, bucketBehaviour, canonical, clearSeams, emptySinks, fixtureFrames, goldenTwin, installSeams, loadGolden, metricSums,
  pinSalts, replaySpan, replayTicks, splitMetricSums, type DeliveryGolden, type GoldenSinks, type TwinGolden,
} from './golden-harness';

const FIXTURE = '2026-12-03-0640-0704-all' as const;
const SLOT_MS = 120_000;

afterEach(() => clearSeams());

/** Everything the replay leaves behind, read as the golden test reads it. */
async function finish(stub: DurableObjectStub<TwinDO>, sinks: GoldenSinks) {
  const end = await runInDurableObject(stub, async (instance: TwinDO, state) => {
    await instance.flushForTest();
    const forecastDaily = state.storage.sql.exec<TwinGolden['forecastDaily'][number]>(
      'SELECT mode, day, horizon, provenance, body FROM forecast_daily ORDER BY mode, day, horizon, provenance').toArray().map((r) => ({ ...r }));
    const store = (instance as unknown as { observation: TransitHistoryStore | null }).observation;
    return {
      forecastDaily,
      learned: canonical((instance as unknown as { learned: LearnedAggregates }).learned),
      window: store?.toJSON().window ?? null,
      pending: [...instance.pendingDeliveriesForTest()],
      source: store ? store.deliverySource : null,
    };
  });
  const { DeliveryWindow } = await import('../../worker/twin/delivery');
  const complete = [...sinks.deliveries.map((d) => d.delivery), ...end.pending];
  const tail = end.window ? DeliveryWindow.fromJSON(end.window).deliveries(end.source!) : [];
  return { ...end, complete, tail };
}

function totals(learned: LearnedAggregates): Record<string, number> {
  const sum = (table: Record<string, number[]>) => Object.values(table).reduce((n, h) => n + h.reduce((a, b) => a + b, 0), 0);
  return { edges: sum(learned.edges), stops: sum(learned.stops), nodes: sum(learned.nodes), passes: Object.values(learned.nodePasses).reduce((a, b) => a + b, 0) };
}

describe('the twin evicted in the middle of a replay', () => {
  it('resumes from the checkpoint and yields the uninterrupted run', { timeout: 1_800_000 }, async () => {
    const twinGolden = loadGolden<TwinGolden>(FIXTURE, 'twin');
    const deliveryGolden = loadGolden<DeliveryGolden>(FIXTURE, 'deliveries');
    const frames = fixtureFrames(FIXTURE);
    const sinks = emptySinks();
    installSeams(frames, sinks, FIXTURE_FEED[FIXTURE]);
    const span = replaySpan(frames);
    // The first tick of the 2-minute slot of 06:52 UTC: its alarm ends with a checkpoint.
    const slot = Math.ceil(Date.UTC(2026, 11, 3, 6, 52, 0) / SLOT_MS) * SLOT_MS;
    const evictAt = span.fromMs + Math.ceil((slot - span.fromMs) / TICK_MS) * TICK_MS;
    const { stub } = await goldenTwin(sinks, (_instance, state) => pinSalts(state));
    const before = await replayTicks(stub, frames, { fromMs: span.fromMs, throughMs: evictAt });
    expect(sinks.puts.filter((p) => p.key === 'private/twin/checkpoint.json.gz').at(-1)?.atMs).toBe(evictAt);
    await runInDurableObject(stub, (instance: TwinDO) => instance.forgetForTest());
    const after = await replayTicks(stub, frames, { fromMs: evictAt + TICK_MS, throughMs: span.throughMs });
    const end = await finish(stub, sinks);
    const ticks = [...before, ...after];

    // Every tick, and every published payload, as without the eviction.
    expect(ticks.map((t) => [t.atMs, t.outcome])).toEqual(twinGolden.ticks.map((t) => [t.atMs, t.outcome]));
    const digests = ticks.map((t) => t.digest);
    const firstDiff = digests.findIndex((d, i) => d !== twinGolden.ticks[i].digest);
    expect(firstDiff, `first differing payload at ${firstDiff >= 0 ? new Date(ticks[firstDiff].atMs).toISOString() : '-'}`).toBe(-1);

    // The measurements: hindsight, forecast rollups and learned evidence as without it.
    const { hindsight, events } = splitMetricSums(metricSums(sinks));
    expect(hindsight).toEqual(twinGolden.hindsight);
    expect(end.forecastDaily).toEqual(twinGolden.forecastDaily);
    expect(end.learned).toEqual(twinGolden.learned);
    // The counters differ only by the restore itself: one tick counted cold, not warm.
    const expectedEvents = { ...twinGolden.events };
    const restoredTick = `twin_tick|${after[0].outcome}`;
    expectedEvents[`${restoredTick}|warm`] -= 1;
    expectedEvents[`${restoredTick}|cold`] = (expectedEvents[`${restoredTick}|cold`] ?? 0) + 1;
    expect(events).toEqual(expectedEvents);

    // The history: the same episodes, visits, expected boardings and coverage in the same deliveries.
    expect(end.complete).toEqual(deliveryGolden.complete);
    expect(end.tail).toEqual(deliveryGolden.tail);
  });

  it('counts an hour once when the object is lost after its flush and before a checkpoint holds it', { timeout: 1_800_000 }, async () => {
    const twinGolden = loadGolden<TwinGolden>(FIXTURE, 'twin');
    const frames = fixtureFrames(FIXTURE);
    const sinks = emptySinks();
    installSeams(frames, sinks, FIXTURE_FEED[FIXTURE]);
    const span = replaySpan(frames);
    // The first tick of 07:00 UTC flushes the Zagreb hour 07; its own checkpoint put fails.
    const hourAt = Date.UTC(2026, 11, 3, 7, 0, 0);
    const flushAt = span.fromMs + Math.ceil((hourAt - span.fromMs) / TICK_MS) * TICK_MS;
    const { stub } = await goldenTwin(sinks, (_instance, state) => pinSalts(state));
    await replayTicks(stub, frames, { fromMs: span.fromMs, throughMs: flushAt - TICK_MS });
    bucketBehaviour.failPut = /^private\/twin\/checkpoint\.json\.gz$/;
    await replayTicks(stub, frames, { fromMs: flushAt, throughMs: flushAt });
    const mark = await runInDurableObject(stub, (instance: TwinDO) => instance.flushMarkForTest());
    expect(mark).toMatchObject({ learnedAtMs: flushAt, forecastAtMs: flushAt, counters: hourKey('2026-12-03', 7) });
    // Lost before the next checkpoint: the one before the flush is what a new life finds.
    await runInDurableObject(stub, (instance: TwinDO) => instance.forgetForTest());
    bucketBehaviour.failPut = null;
    await replayTicks(stub, frames, { fromMs: flushAt + TICK_MS, throughMs: span.throughMs });
    const end = await finish(stub, sinks);

    // The hour's counters reached MetricsDO in one batch, and the restored life did not send them again.
    const hour7 = sinks.metricRows.filter(({ rows }) => rows.some((r) => r.day === '2026-12-03' && r.hour === 7));
    expect(hour7).toHaveLength(1);
    expect(hour7[0].atMs).toBe(flushAt);
    const { hindsight } = splitMetricSums(metricSums(sinks));
    const graded = (h: Record<string, number>) => Object.entries(h).filter(([k]) => k.startsWith('twin_hindsight|')).reduce((n, [, v]) => n + v, 0);
    expect(graded(hindsight)).toBeLessThanOrEqual(graded(twinGolden.hindsight));
    expect(graded(hindsight)).toBeGreaterThan(0.9 * graded(twinGolden.hindsight));
    // The learned evidence of the flushed hour is in the partitions once: never more than the
    // uninterrupted run gathered (the restored life missed the frames since its checkpoint).
    const got = totals(end.learned as LearnedAggregates);
    const want = totals(twinGolden.learned as LearnedAggregates);
    for (const key of Object.keys(want)) {
      expect(got[key], key).toBeLessThanOrEqual(want[key]);
      expect(got[key], key).toBeGreaterThan(0.9 * want[key]);
    }
    // The forecast rollups the flush wrote were not rolled back to the older checkpoint's.
    const eligible = (rows: TwinGolden['forecastDaily']) => rows.reduce((n, r) => n + (JSON.parse(r.body) as { eligible: number }[]).reduce((m, c) => m + c.eligible, 0), 0);
    expect(eligible(end.forecastDaily)).toBeGreaterThan(0.95 * eligible(twinGolden.forecastDaily));
    expect(eligible(end.forecastDaily)).toBeLessThanOrEqual(eligible(twinGolden.forecastDaily));
  });
});
