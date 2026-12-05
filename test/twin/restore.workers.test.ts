// A deploy in the middle of a service day (rework L5, review focus 4): the
// twin resumes from its 2-minute R2 checkpoint, and the minutes it did not
// watch are honestly unfresh in the next history delivery, never interpolated.
// A checkpoint older than 15 minutes describes a fleet that has gone and is
// not resumed from, but what it owed (closed deliveries, counters, learned
// evidence) is still delivered (review finding 7). A slow read is tried once
// more, and a release check that fails at the cold start leaves the history
// state saved for the next hourly asset check (finding 8).

import { runInDurableObject } from 'cloudflare:test';
import { afterEach, describe, expect, it } from 'vitest';
import { gunzipSync } from 'node:zlib';
import type { TwinDO } from '../../worker/do/twin-do';
import { HISTORY_DELIVERY_MS } from '../../worker/twin/history-delivery';
import { CHECKPOINT_KEY, type TwinCheckpoint } from '../../worker/twin/checkpoint';
import { INDEX_RECHECK_MS, deserializeState } from '../../worker/twin/persist';
import { setDeployedTransitReleaseForTest } from '../../worker/city/transit-release';
import {
  TICK_MS, bucketBehaviour, clearSeams, emptySinks, fixtureFrames, goldenTwin, goldenWorld, historyBehaviour, installSeams, pinSalts, replaySpan, replayTicks,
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

  it('resumes nothing of the fleet from a checkpoint older than 15 minutes, but delivers and counts what it owed', { timeout: 900_000 }, async () => {
    const frames = fixtureFrames('2026-09-21-1715-1744');
    const sinks = emptySinks();
    installSeams(frames, sinks);
    const span = replaySpan(frames);
    const first = await goldenTwin(sinks, (_instance, state) => pinSalts(state));
    // Past the 15:30 window boundary with the history object down: the closed window waits.
    historyBehaviour.fail = true;
    const stopAt = span.fromMs + 108 * TICK_MS;
    await replayTicks(first.stub, frames, { fromMs: span.fromMs, throughMs: stopAt });
    const before = await runInDurableObject(first.stub, async (instance: TwinDO) => {
      await instance.checkpointNow();
      return {
        sequence: (instance as unknown as { payload: Payload }).payload.sources.zet.collector?.sequence ?? 0,
        pending: instance.pendingDeliveriesForTest().map((d) => d.sequence),
        ticks: instance.countersForTest().filter((r) => r.event === 'twin_tick').reduce((n, r) => n + r.count, 0),
      };
    });
    expect(before.sequence).toBeGreaterThan(100);
    expect(before.pending).toEqual([Math.floor(span.fromMs / HISTORY_DELIVERY_MS)]);
    const saved = JSON.parse(gunzipSync(sinks.objects.get(CHECKPOINT_KEY)!).toString()) as TwinCheckpoint;
    const pendingEdges = Object.keys(deserializeState(saved.state!).pendingLearned.edges).length;
    expect(pendingEdges).toBeGreaterThan(0);
    const openWindow = saved.observation!.window!.index;

    historyBehaviour.fail = false;
    const second = await goldenTwin(sinks, (_instance, state) => pinSalts(state));
    const lateAt = stopAt + 16 * 60_000;
    const deliveredBefore = sinks.deliveries.length;
    const ticks = await replayTicks(second.stub, frames, { fromMs: lateAt, throughMs: lateAt + TICK_MS });
    const after = await runInDurableObject(second.stub, (instance: TwinDO) => ({
      report: instance.lastReportForTest(),
      payload: (instance as unknown as { payload: Payload }).payload,
      ticks: instance.countersForTest().filter((r) => r.event === 'twin_tick').reduce((n, r) => n + r.count, 0),
      edgeKeys: instance.learnedForTest().edgeKeys,
    }));
    expect(ticks).toHaveLength(2);
    // Not the fleet: a cold start from nothing, the collector's sequence begun again.
    expect(after.payload.sources.zet.collector!.sequence).toBe(2);
    expect(ticks[0].outcome).toBe('ok');
    // But what it owed: the closed window and the window it had open, delivered...
    const delivered = sinks.deliveries.slice(deliveredBefore).map((d) => d.delivery);
    expect(delivered.map((d) => d.sequence)).toEqual([...before.pending, openWindow]);
    expect(delivered[0].cells.length).toBeGreaterThan(0);
    expect(Math.max(...delivered[1].coverage.map((c) => c.toMs))).toBeLessThanOrEqual(stopAt);
    // ...its hour's counters, still to be sent...
    expect(after.ticks).toBe(before.ticks + 2);
    // ...and its hour's learned evidence, not yet in the partitions.
    expect(after.edgeKeys).toBeGreaterThanOrEqual(pendingEdges);
  });

  it('tries a checkpoint read once more when the first one is slower than its bound', { timeout: 900_000 }, async () => {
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
    Object.assign(bucketBehaviour, { slowGet: /^private\/twin\/checkpoint\.json\.gz$/, slowGets: 1, slowMs: 6_000, gets: [] });
    const second = await goldenTwin(sinks, (_instance, state) => pinSalts(state));
    await replayTicks(second.stub, frames, { fromMs: stopAt + 60_000, throughMs: stopAt + 60_000 });
    const payload = await runInDurableObject(second.stub, (instance: TwinDO) => (instance as unknown as { payload: Payload }).payload);
    expect(bucketBehaviour.gets.filter((key) => key === CHECKPOINT_KEY)).toHaveLength(2);
    // Restored: the collector went on from where the first object left it.
    expect(payload.sources.zet.collector!.sequence).toBe(sequence + 1);
  });

  it('keeps the history state a failed release check could not wire, and wires it at the next hourly asset check', { timeout: 900_000 }, async () => {
    const frames = fixtureFrames('2026-09-21-1715-1744');
    const sinks = emptySinks();
    installSeams(frames, sinks);
    const span = replaySpan(frames);
    const first = await goldenTwin(sinks, (_instance, state) => pinSalts(state));
    const stopAt = span.fromMs + 30 * TICK_MS;
    await replayTicks(first.stub, frames, { fromMs: span.fromMs, throughMs: stopAt });
    await runInDurableObject(first.stub, (instance: TwinDO) => instance.checkpointNow());
    const firstWindow = Math.floor(stopAt / HISTORY_DELIVERY_MS);
    const deliveredBefore = sinks.deliveries.length;

    // The next life's release check fails at its cold start (its own assets unreadable just then).
    setDeployedTransitReleaseForTest({ mode: 'invalid', error: 'assets-unreadable', transient: true });
    const second = await goldenTwin(sinks, (_instance, state) => pinSalts(state));
    const resumeAt = stopAt + 3 * 60_000;
    await replayTicks(second.stub, frames, { fromMs: resumeAt, throughMs: resumeAt + 15 * TICK_MS });
    expect(await runInDurableObject(second.stub, (instance: TwinDO) => instance.pendingDeliveriesForTest())).toEqual([]);
    // Unwired, it still carries the first life's history state in its own checkpoints.
    const carried = JSON.parse(gunzipSync(sinks.objects.get(CHECKPOINT_KEY)!).toString()) as TwinCheckpoint;
    expect(carried.savedAtMs).toBeGreaterThan(resumeAt);
    expect(carried.observation?.window?.index).toBe(firstWindow);
    expect(carried.observation?.cursors.length).toBeGreaterThan(0);

    // The release reads again; the hourly asset check wires the saved state, and its window is delivered.
    setDeployedTransitReleaseForTest({ mode: 'release', release: goldenWorld().release });
    const laterAt = resumeAt + INDEX_RECHECK_MS + TICK_MS;
    await replayTicks(second.stub, frames, { fromMs: laterAt, throughMs: laterAt + 20 * TICK_MS });
    const delivered = sinks.deliveries.slice(deliveredBefore).map((d) => d.delivery);
    const restored = delivered.find((d) => d.sequence === firstWindow);
    expect(restored).toBeDefined();
    expect(restored!.cells.length).toBeGreaterThan(0);
    expect(Math.min(...restored!.coverage.map((c) => c.fromMs))).toBeLessThan(stopAt);
  });
});
