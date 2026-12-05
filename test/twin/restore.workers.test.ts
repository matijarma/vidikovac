// A deploy in the middle of a service day (rework L5, review focus 4): the
// twin resumes from its 2-minute R2 checkpoint, and the minutes it did not
// watch are honestly unfresh in the next history delivery, never interpolated.
// A checkpoint older than 15 minutes describes a fleet that has gone and is
// ignored.

import { runInDurableObject } from 'cloudflare:test';
import { afterEach, describe, expect, it } from 'vitest';
import type { TwinDO } from '../../worker/do/twin-do';
import { HISTORY_DELIVERY_MS } from '../../worker/twin/history-delivery';
import { CHECKPOINT_KEY } from '../../worker/twin/checkpoint';
import {
  TICK_MS, clearSeams, emptySinks, fixtureFrames, goldenTwin, installSeams, pinSalts, replaySpan, replayTicks,
} from './golden-harness';

type Payload = { items: { id: string }[]; sources: { zet: { status: string; collector?: { sequence: number } } } };
const vehicles = (p: Payload | null) => (p?.items ?? []).filter((i) => i.id.startsWith('vehicle:')).length;

afterEach(() => clearSeams());

describe('the twin resumes from its checkpoint', () => {
  it('after 30 frames and a checkpoint, a fresh object 3 minutes later carries on and marks the gap unfresh', { timeout: 900_000 }, async () => {
    const frames = fixtureFrames('2026-09-21-1715-1744');
    const sinks = emptySinks();
    installSeams(frames, sinks);
    const span = replaySpan(frames);
    const first = await goldenTwin(sinks, (_instance, state) => pinSalts(state));
    // Thirty frames: the ticks up to the 30th frame's availability.
    const through = frames[29].headerTs * 1000 + 2_000;
    const stopAt = span.fromMs + Math.ceil((through - span.fromMs) / TICK_MS) * TICK_MS;
    await replayTicks(first.stub, frames, { fromMs: span.fromMs, throughMs: stopAt });
    const before = await runInDurableObject(first.stub, async (instance: TwinDO) => {
      const receipt = await instance.checkpointNow();
      const payload = (instance as unknown as { payload: Payload }).payload;
      return { receipt, vehicles: vehicles(payload), sequence: payload.sources.zet.collector?.sequence ?? 0 };
    });
    expect(before.receipt.key).toMatch(/^private\/twin\/checkpoints\/.+\.json\.gz$/);
    expect(before.receipt.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(sinks.objects.has(CHECKPOINT_KEY)).toBe(true);
    expect(before.vehicles).toBeGreaterThan(50);

    // A fresh object (another instance, empty memory and its own SQLite) three minutes later.
    const resumeAt = stopAt + 3 * 60_000;
    const second = await goldenTwin(sinks, (_instance, state) => pinSalts(state));
    // Run past the next 15-minute boundary and the checkpoint after it, so the window holding the gap is delivered.
    const boundary = (Math.floor(resumeAt / HISTORY_DELIVERY_MS) + 1) * HISTORY_DELIVERY_MS;
    const deliveredBefore = sinks.deliveries.length;
    const ticks = await replayTicks(second.stub, frames, { fromMs: resumeAt, throughMs: boundary + 3 * 60_000 });
    const resumed = await runInDurableObject(second.stub, (instance: TwinDO) => (instance as unknown as { payload: Payload }).payload);
    // The fleet and the collector came back: the first tick's report was not cold-empty, the sequence went on.
    expect(ticks[0].outcome).not.toBe('error');
    expect(vehicles(resumed)).toBeGreaterThan(50);
    expect(resumed.sources.zet.collector!.sequence).toBeGreaterThan(before.sequence);

    const delivered = sinks.deliveries.slice(deliveredBefore).map((d) => d.delivery);
    expect(delivered).toHaveLength(1);
    const fleetWide = delivered[0].coverage.filter((c) => c.routeId === undefined);
    // The gap: from the last receipt before the checkpoint to the first tick after the restore, unfresh.
    const gap = fleetWide.find((c) => c.fromMs === stopAt);
    expect(gap).toMatchObject({ fromMs: stopAt, toMs: resumeAt, fresh: false });
    // Before and after it, the twin watched: fresh.
    expect(fleetWide.some((c) => c.fresh && c.toMs <= stopAt)).toBe(true);
    expect(fleetWide.some((c) => c.fresh && c.fromMs >= resumeAt)).toBe(true);
    // The window restored from the checkpoint carries what the first object observed before it.
    expect(delivered[0].fromMs).toBeLessThan(stopAt);
  });

  it('ignores a checkpoint older than 15 minutes', { timeout: 900_000 }, async () => {
    const frames = fixtureFrames('2026-09-21-1715-1744');
    const sinks = emptySinks();
    installSeams(frames, sinks);
    const span = replaySpan(frames);
    const first = await goldenTwin(sinks, (_instance, state) => pinSalts(state));
    const stopAt = span.fromMs + 30 * TICK_MS;
    await replayTicks(first.stub, frames, { fromMs: span.fromMs, throughMs: stopAt });
    const sequence = await runInDurableObject(first.stub, async (instance: TwinDO) => {
      await instance.checkpointNow();
      return (instance as unknown as { payload: Payload }).payload.sources.zet.collector?.sequence ?? 0;
    });
    expect(sequence).toBeGreaterThan(20);

    const second = await goldenTwin(sinks, (_instance, state) => pinSalts(state));
    const lateAt = stopAt + 16 * 60_000;
    const ticks = await replayTicks(second.stub, frames, { fromMs: lateAt, throughMs: lateAt });
    const report = await runInDurableObject(second.stub, (instance: TwinDO) => instance.lastReportForTest());
    const payload = await runInDurableObject(second.stub, (instance: TwinDO) => (instance as unknown as { payload: Payload }).payload);
    expect(ticks).toHaveLength(1);
    // A cold start from nothing: the collector starts its sequence again, and only this frame's fixes exist.
    expect(payload.sources.zet.collector!.sequence).toBe(1);
    expect(report).toMatchObject({ cold: true, outcome: 'ok' });
  });
});
