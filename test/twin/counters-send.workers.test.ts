// The twin's hourly counter batch (rework L5, review findings 4 and 9):
// - each row leaves whole, naming the Zagreb day and hour it counted, through
//   MetricsDO.recordBatch (lane L9), which files it there; a MetricsDO without
//   recordBatch gets recordMany, as before;
// - the call is bounded like the R2 puts: a MetricsDO that does not answer
//   cannot hold the alarm, and the hour leaves with the next one.

import { runInDurableObject } from 'cloudflare:test';
import { afterEach, describe, expect, it } from 'vitest';
import type { TwinDO } from '../../worker/do/twin-do';
import {
  TICK_MS, alarmBehaviour, clearSeams, emptySinks, fixtureFrames, goldenTwin, installSeams, metricsBehaviour, pinSalts, replaySpan, replayTicks,
} from './golden-harness';

afterEach(() => clearSeams());

const HOUR_MS = 3_600_000;

describe('the hourly counter batch', () => {
  it('reaches a MetricsDO without recordBatch through recordMany', { timeout: 600_000 }, async () => {
    const frames = fixtureFrames('2026-09-21-1715-1744');
    const sinks = emptySinks();
    installSeams(frames, sinks);
    metricsBehaviour.batch = 'missing';
    const span = replaySpan(frames);
    const { stub } = await goldenTwin(sinks, (_instance, state) => pinSalts(state));
    await replayTicks(stub, frames, { fromMs: span.fromMs, throughMs: span.fromMs + 5 * TICK_MS });
    const held = await runInDurableObject(stub, (instance: TwinDO) => instance.countersForTest().reduce((n, r) => n + r.count, 0));
    await runInDurableObject(stub, (instance: TwinDO) => instance.flushForTest());
    expect(sinks.metricRows).toEqual([]);
    expect(sinks.metricBatches).toHaveLength(1);
    expect(sinks.metricBatches[0].entries.reduce((n, e) => n + (e.count ?? 1), 0)).toBe(held);
    expect(await runInDurableObject(stub, (instance: TwinDO) => instance.countersForTest())).toEqual([]);
  });

  it('gives a MetricsDO that does not answer up after the bound, and sends that hour with the next', { timeout: 600_000 }, async () => {
    const frames = fixtureFrames('2026-09-21-1715-1744');
    const sinks = emptySinks();
    installSeams(frames, sinks);
    const span = replaySpan(frames);
    const { stub, alarms } = await goldenTwin(sinks, (_instance, state) => pinSalts(state));
    await replayTicks(stub, frames, { fromMs: span.fromMs, throughMs: span.fromMs + 5 * TICK_MS });
    // The first tick of the next hour (16:00 UTC, 18:00 in Zagreb) sends the hour 17; MetricsDO hangs.
    metricsBehaviour.batch = 'hang';
    const nextHour = (Math.floor(span.fromMs / HOUR_MS) + 1) * HOUR_MS + (span.fromMs % TICK_MS);
    const started = Date.now();
    await replayTicks(stub, frames, { fromMs: nextHour, throughMs: nextHour });
    const waited = Date.now() - started;
    expect(waited).toBeGreaterThanOrEqual(9_000);
    expect(waited).toBeLessThan(30_000);
    // The alarm went on: armed, and nothing was filed.
    expect(alarms.set.at(-1)!.atMs).toBe(nextHour);
    expect(alarmBehaviour.fail).toBe(false);
    expect(sinks.metricRows).toEqual([]);
    // The hour after, MetricsDO answers: both hours leave in one batch, each row at its own hour.
    metricsBehaviour.batch = 'present';
    await replayTicks(stub, frames, { fromMs: nextHour + HOUR_MS, throughMs: nextHour + HOUR_MS });
    expect(sinks.metricRows).toHaveLength(1);
    const hours = [...new Set(sinks.metricRows[0].rows.map((r) => `${r.day} ${r.hour}`))].sort();
    expect(hours).toEqual(['2026-09-21 17', '2026-09-21 18']);
  });
});
