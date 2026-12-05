/// <reference types="vite/client" />
// The golden capture of the twin before its storage rewrite (lane L5 task 1).
// Skipped unless VITE_GOLDEN_TWIN_CAPTURE is set: `node scripts/golden-twin.mjs`
// sets it, runs this file and writes what each test leaves in `task.meta` to
// test/fixtures/golden/twin/. Never edit the goldens by hand.
//
// This file drives the pre-rewrite twin: its salts live in
// transit_observation_meta, its history leaves as per-tick outbox batches, and
// each batch is filed under the tick that enqueued it, then merged into the
// 15-minute deliveries the rewritten twin sends (worker/twin/delivery.ts).

import { runInDurableObject } from 'cloudflare:test';
import { afterEach, describe, expect, it } from 'vitest';
import type { TwinDO } from '../../worker/do/twin-do';
import type { HistoryBatch } from '../../worker/twin/history-batch';
import { deliverySource, deliveryWindowOf, DeliveryWindow } from '../../worker/twin/delivery';
import {
  FIXTURE_FEED, GOLDEN_DEPLOYMENT, GOLDEN_FIXTURES, GOLDEN_ROOT_SALT, GOLDEN_SALT, canonical, clearSeams, emptySinks, fixtureFrames,
  goldenTwin, installSeams, metricSums, replayTicks, splitMetricSums, type DeliveryGolden, type TwinGolden,
} from './golden-harness';

const CAPTURE = Boolean(import.meta.env.VITE_GOLDEN_TWIN_CAPTURE);

describe.skipIf(!CAPTURE)('golden twin capture, pre-rewrite storage', () => {
  afterEach(() => clearSeams());

  for (const fixture of GOLDEN_FIXTURES) {
    it(fixture, { timeout: 1_800_000 }, async ({ task }) => {
      const frames = fixtureFrames(fixture);
      const sinks = emptySinks();
      const upstream = installSeams(frames, sinks, FIXTURE_FEED[fixture]);
      const { stub, alarms } = await goldenTwin(sinks, (_instance, state) => {
        for (const [key, value] of [['processing-root-salt', GOLDEN_ROOT_SALT], ['processing-salt', GOLDEN_SALT], ['processing-deployment', GOLDEN_DEPLOYMENT]]) {
          state.storage.sql.exec('INSERT INTO transit_observation_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', key, value);
        }
      });
      const enqueuedBy: { upTo: number; atMs: number }[] = [];
      const ticks = await replayTicks(stub, frames, {
        afterTick: (_instance, state, atMs) => {
          const row = state.storage.sql.exec<{ value: string }>("SELECT value FROM transit_observation_meta WHERE key = 'outbox-sequence'").toArray()[0];
          enqueuedBy.push({ upTo: Number(row?.value ?? 0), atMs });
        },
      });
      // Every tick fetched once, and the real alarm never ran on its own.
      expect(upstream.calls()).toBe(ticks.length);
      expect(alarms.set.length).toBeGreaterThanOrEqual(ticks.length);

      const end = await runInDurableObject(stub, (instance: TwinDO, state) => {
        const sql = state.storage.sql;
        const forecastDaily = sql.exec<TwinGolden['forecastDaily'][number]>(
          'SELECT mode, day, horizon, provenance, body FROM forecast_daily ORDER BY mode, day, horizon, provenance').toArray().map((r) => ({ ...r }));
        const pending = sql.exec<{ value: string }>("SELECT value FROM transit_observation_meta WHERE key GLOB 'outbox:*' ORDER BY key")
          .toArray().map((r) => JSON.parse(r.value) as HistoryBatch);
        return { forecastDaily, pending, learned: canonical((instance as unknown as { learned: unknown }).learned) };
      });

      const batches = new Map<number, HistoryBatch>();
      for (const { batch } of sinks.batches) batches.set(batch.sequence, batch);
      for (const batch of end.pending) if (!batches.has(batch.sequence)) batches.set(batch.sequence, batch);
      // The per-tick batches named the deployment salt; deliveries name the root salt's source.
      expect(new Set([...batches.values()].map((b) => b.source))).toEqual(new Set([GOLDEN_SALT]));
      const source = deliverySource(GOLDEN_ROOT_SALT);
      const windows = new Map<number, DeliveryWindow>();
      for (const batch of [...batches.values()].sort((a, b) => a.sequence - b.sequence)) {
        const atMs = enqueuedBy.find((e) => e.upTo >= batch.sequence)?.atMs;
        if (atMs === undefined) throw new Error(`golden: batch ${batch.sequence} has no tick`);
        const index = deliveryWindowOf(atMs);
        let window = windows.get(index);
        if (!window) windows.set(index, window = new DeliveryWindow(index));
        window.addBatch(batch.month, batch);
      }
      const last = deliveryWindowOf(ticks[ticks.length - 1].atMs);
      const ordered = [...windows.values()].sort((a, b) => a.index - b.index);
      const deliveries: DeliveryGolden = {
        fixture,
        complete: ordered.filter((w) => w.index < last).flatMap((w) => w.deliveries(source)),
        tail: ordered.filter((w) => w.index === last).flatMap((w) => w.deliveries(source)),
      };
      const { hindsight, events } = splitMetricSums(metricSums(sinks));
      const twin: TwinGolden = { fixture, ticks, hindsight, events, forecastDaily: end.forecastDaily, learned: end.learned };
      expect(deliveries.complete.length).toBeGreaterThan(0);
      expect(twin.forecastDaily.length).toBeGreaterThan(0);
      (task.meta as Record<string, unknown>).golden = { twin, deliveries };
    });
  }
});
