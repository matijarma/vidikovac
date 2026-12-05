/// <reference types="vite/client" />
// The twin's storage rewrite changes how it stores, never what it computes
// (rework L5): the same replay as the golden capture
// (test/twin/golden-capture.workers.test.ts, before the rewrite) must give
// byte-identical published payloads, the same hindsight and other counters,
// the same forecast_daily rows and learned aggregates, and the same
// 15-minute history deliveries.

import { runInDurableObject } from 'cloudflare:test';
import { afterEach, describe, expect, it } from 'vitest';
import { zagrebDayHour } from '../../worker/metrics';
import { hourKey } from '../../worker/twin/hour-counters';
import type { TwinDO } from '../../worker/do/twin-do';
import type { TransitHistoryStore } from '../../worker/twin/transit-history-store';
import {
  FIXTURE_FEED, GOLDEN_FIXTURES, canonical, clearSeams, emptySinks, fixtureFrames, goldenTwin, installSeams, loadGolden, metricSums, pinSalts, replayTicks,
  splitMetricSums, type DeliveryGolden, type TwinGolden,
} from './golden-harness';

const golden = loadGolden;

describe('the twin after the storage rewrite matches its goldens', () => {
  afterEach(() => clearSeams());

  for (const fixture of GOLDEN_FIXTURES) {
    it(fixture, { timeout: 1_800_000 }, async () => {
      const twinGolden = golden<TwinGolden>(fixture, 'twin');
      const deliveryGolden = golden<DeliveryGolden>(fixture, 'deliveries');
      const frames = fixtureFrames(fixture);
      const sinks = emptySinks();
      installSeams(frames, sinks, FIXTURE_FEED[fixture]);
      const { stub } = await goldenTwin(sinks, (_instance, state) => pinSalts(state));
      const ticks = await replayTicks(stub, frames);

      const end = await runInDurableObject(stub, async (instance: TwinDO, state) => {
        await instance.flushForTest();
        const forecastDaily = state.storage.sql.exec<TwinGolden['forecastDaily'][number]>(
          'SELECT mode, day, horizon, provenance, body FROM forecast_daily ORDER BY mode, day, horizon, provenance').toArray().map((r) => ({ ...r }));
        const store = (instance as unknown as { observation: TransitHistoryStore | null }).observation;
        const window = store?.toJSON().window ?? null;
        return {
          forecastDaily,
          learned: canonical((instance as unknown as { learned: unknown }).learned),
          window,
          pending: [...instance.pendingDeliveriesForTest()],
          source: store ? store.deliverySource : null,
        };
      });

      expect(ticks.map((t) => [t.atMs, t.outcome])).toEqual(twinGolden.ticks.map((t) => [t.atMs, t.outcome]));
      const digests = ticks.map((t) => t.digest);
      const goldenDigests = twinGolden.ticks.map((t) => t.digest);
      const firstDiff = digests.findIndex((d, i) => d !== goldenDigests[i]);
      expect(firstDiff, `first differing payload at tick ${firstDiff}`).toBe(-1);

      // The counters left in one batch an hour, each row filed at the Zagreb hour it counted (L9's
      // recordBatch), never at the hour it arrived; the last batch is the test's own flush.
      expect(sinks.metricBatches).toEqual([]);
      const hourOf = (atMs: number) => { const { day, hour } = zagrebDayHour(new Date(atMs)); return hourKey(day, hour); };
      const batches = sinks.metricRows.map(({ atMs, rows }) => ({ atMs, hours: [...new Set(rows.map((r) => hourKey(r.day, r.hour)))] }));
      const hourly = batches.slice(0, -1);
      const span = { from: ticks[0].atMs, to: ticks[ticks.length - 1].atMs };
      expect(hourly).toHaveLength(Math.floor(span.to / 3_600_000) - Math.floor(span.from / 3_600_000));
      for (const { atMs, hours } of hourly) expect(hours).toEqual([hourOf(atMs - 3_600_000)]);
      expect(batches.at(-1)!.hours).toEqual([hourOf(span.to)]);

      const { hindsight, events } = splitMetricSums(metricSums(sinks));
      expect(hindsight).toEqual(twinGolden.hindsight);
      expect(events).toEqual(twinGolden.events);
      expect(end.forecastDaily).toEqual(twinGolden.forecastDaily);
      expect(end.learned).toEqual(twinGolden.learned);

      // A window closed on the last tick waits for the next checkpoint before it is sent.
      expect([...sinks.deliveries.map((d) => d.delivery), ...end.pending]).toEqual(deliveryGolden.complete);
      const { DeliveryWindow } = await import('../../worker/twin/delivery');
      const tail = end.window ? DeliveryWindow.fromJSON(end.window).deliveries(end.source!) : [];
      expect(tail).toEqual(deliveryGolden.tail);
    });
  }
});
