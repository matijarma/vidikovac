import { env, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { gunzipSync } from 'node:zlib';
import type { Env } from '../../worker/env';
import { activeTwin } from './active-twin';
import { TwinDO, twinStub } from '../../worker/do/twin-do';
import { metricsStub, zagrebDayHour } from '../../worker/metrics';
import { FEED_TICK_MS, TICK_MIN_DELAY_MS } from '../../worker/twin/clock';
import { AGE_INTERVAL_MS } from '../../worker/twin/poll';
import { setTwinIndexSourceForTest, setTwinNetworkSourceForTest, setTwinUpstreamForTest } from '../../worker/twin/seams';
import { recordingKey } from '../../worker/twin/record';
import { RECORDING_BATCH_MS, RECORDING_V2_PREFIX, batchKey, decodeRecords } from '../../worker/twin/recording-format';
import { CHECKPOINT_KEY } from '../../worker/twin/checkpoint';
import type { TwinState } from '../../worker/twin/state';
import { emptyHistogram, stopKey, type LearnedAggregates } from '../../shared/motion/learn';
import { zagrebBands } from '../../shared/motion/times';
import { evalPathPlan } from '../../shared/motion/plan';
import { isFreeMotion, isPathMotion, type PathMotion } from '../../shared/motion/wire';
import { corridorIndex } from './engine-fixture';
import { frame, type FrameVehicle } from './frames';
import { corridorSpec, lonLatOf, syntheticNetwork } from '../motion/synthetic-network';

const testEnv = env as unknown as Env;
const HOUR_MS = 3_600_000;

// The corridor (test/motion/synthetic-network.ts) as the twin's world: route
// '1' east along the trunk (path 1_0), route '2' north (path 2_0), bus '109'
// on a polyline south of the trunk. Trips t1a/t1b run 1_0, t2 runs 2_0, and
// t9 runs the shapeless pattern's synthetic path.
const NET = syntheticNetwork(corridorSpec());
const INDEX = corridorIndex(NET, [
  { tripId: 't1a', pathId: '1_0' },
  { tripId: 't1b', pathId: '1_0' },
  { tripId: 't2', pathId: '2_0' },
  { tripId: 't9', pathId: 'path:9:0:abc' },
]);

/** A tram on the trunk at metre `x`, reported `at`. */
function tram(vehicleId: string, tripId: string, routeId: string, x: number, at: number): FrameVehicle {
  const { lon, lat } = lonLatOf({ x, y: 0 });
  return { vehicleId, tripId, routeId, lon, lat, at };
}

// A day ahead of the real clock: the alarms the twin arms around T0 are then
// always in the future, so miniflare never fires one on its own mid-test;
// runDurableObjectAlarm fires them by hand where a test wants that.
// T0 ends in 3 (seconds), so the ticks the tests pin at T0 + 2 s, T0 + 12 s ... fall on the twin's
// default poll grid (worker/twin/poll.ts DEFAULT_POLL_PHASE_MS: epoch % 10 000 === 5 000).
const T0 = Math.floor((Date.now() / 1000 + 86_400) / 10) * 10 + 3;

// One object per test: the production singleton would carry memory and an
// alarm from one test into the next.
let twinSeq = 0;
const freshTwin = () => activeTwin(testEnv, `twin-test-${++twinSeq}`);

/** An upstream that serves a scripted sequence of frames (or 304s, or throws). */
function scriptedUpstream(script: Array<Uint8Array | 304 | Error>, etag = (i: number) => `W/"frame-${i}"`) {
  let i = 0;
  const seen: Array<string | null> = [];
  const upstream = async (ifNoneMatch: string | null): Promise<Response> => {
    seen.push(ifNoneMatch);
    const step = script[Math.min(i, script.length - 1)];
    const index = i++;
    if (step instanceof Error) throw step;
    if (step === 304) return new Response(null, { status: 304 });
    return new Response(step, { status: 200, headers: { etag: etag(index), 'content-type': 'application/x-protobuf' } });
  };
  return { upstream, seen, calls: () => i };
}

async function pinClock(stub: DurableObjectStub<TwinDO>, ms: number): Promise<void> {
  await runInDurableObject(stub, (instance: TwinDO) => {
    vi.spyOn(instance, 'now').mockReturnValue(ms);
  });
}

const armedAlarm = (stub: DurableObjectStub<TwinDO>) => runInDurableObject(stub, (_i: TwinDO, state) => state.storage.getAlarm());
const pin = (payload: { items: { id: string }[] }, id: string) => payload.items.find((item) => item.id === `vehicle:${id}`) as { id: string; geo?: { coordinates: number[] }; data?: Record<string, unknown>; motion?: unknown } | undefined;

/**
 * Fires the alarm just past the first 2-minute boundary after `firstMs` (and
 * not before `notBeforeMs`, so the clock never runs backwards), which flushes
 * the recording batch whose first acquisition was at `firstMs`; that batch's
 * records, decoded.
 */
async function flushedBatch(stub: DurableObjectStub<TwinDO>, firstMs: number, firstSequence: number, notBeforeMs = firstMs) {
  const boundary = (Math.floor(firstMs / RECORDING_BATCH_MS) + 1) * RECORDING_BATCH_MS;
  await pinClock(stub, Math.max(boundary, notBeforeMs) + 1_000);
  await runInDurableObject(stub, (instance: TwinDO) => instance.alarm());
  const object = await testEnv.RECORDINGS!.get(batchKey(firstMs, firstSequence));
  expect(object).not.toBeNull();
  return decodeRecords(gunzipSync(new Uint8Array(await object!.arrayBuffer())));
}

beforeEach(() => {
  setTwinIndexSourceForTest(async () => INDEX);
  setTwinNetworkSourceForTest(async () => NET);
});

afterEach(async () => {
  setTwinUpstreamForTest(null);
  setTwinIndexSourceForTest(null);
  setTwinNetworkSourceForTest(null);
  // The checkpoint outlives the object that wrote it, and every twin reads the
  // same key: a later test's fresh twin would resume from this one's fleet.
  for (const prefix of ['private/twin/', `${RECORDING_V2_PREFIX}/`]) {
    const listed = await testEnv.RECORDINGS!.list({ prefix });
    if (listed.objects.length > 0) await testEnv.RECORDINGS!.delete(listed.objects.map((object) => object.key));
  }
});

describe('TwinDO', () => {
  it('ticks inline on the first read: a path plan per tram with the pin at the plan, the join and the twin scalars, no history, the alarm armed, the frame recorded', async () => {
    const bytes = frame(T0, [tram('a', 't1a', '1', 400, T0 - 5), tram('c', 't2', '2', 900, T0 - 2)]);
    const { upstream, seen } = scriptedUpstream([bytes]);
    setTwinUpstreamForTest(upstream);
    const stub = (await freshTwin());
    await pinClock(stub, T0 * 1000 + 2_000);

    const payload = await stub.publish();
    expect(seen).toEqual([null]);
    expect(payload.sourceUpdatedAt).toBe(new Date(T0 * 1000).toISOString());
    expect(payload.validUntil).toBe(new Date(T0 * 1000 + 2_000 + FEED_TICK_MS).toISOString());
    expect(payload.sources?.zet.status).toBe('live');
    const a = pin(payload, 'a')!;
    expect(a.data).toMatchObject({ routeId: '1', tripId: 't1a', direction: 0, headsign: 'Kraj 1_0', shapeId: '1_0' });
    expect(typeof a.data?.speed).toBe('number');
    expect(typeof a.data?.confidence).toBe('number');
    expect(typeof a.data?.held).toBe('boolean');
    expect(a.motion && isPathMotion(a.motion as PathMotion)).toBe(true);
    const motion = a.motion as PathMotion;
    expect(motion.path).toBe('1_0');
    expect(motion).not.toHaveProperty('history');
    const [lon, lat] = (() => {
      const pathIdx = NET.paths.findIndex((p) => p.id === '1_0');
      const p = NET.toPathPoint(pathIdx, evalPathPlan(motion.plan as [number, number][], 0));
      return [lonLatOf(p).lon, lonLatOf(p).lat];
    })();
    expect(a.geo!.coordinates[0]).toBeCloseTo(lon, 4);
    expect(a.geo!.coordinates[1]).toBeCloseTo(lat, 4);
    expect((pin(payload, 'c')!.motion as PathMotion).path).toBe('2_0');
    // The watchdog armed the next wake, one age interval on, before the inline tick.
    expect(await armedAlarm(stub)).toBe(T0 * 1000 + 2_000 + AGE_INTERVAL_MS);
    const report = await runInDurableObject(stub, (instance: TwinDO) => instance.lastReportForTest());
    expect(report).toMatchObject({ outcome: 'ok', indexLoaded: true, networkLoaded: true, cold: true, recorded: 'batched' });

    // The frame joined the 2-minute batch, filed under its header, and the
    // first alarm past the boundary puts it in R2 byte for byte.
    const records = await flushedBatch(stub, T0 * 1000 + 2_000, 1);
    expect(records).toHaveLength(1);
    expect(records[0].entry.legacyKey).toBe(recordingKey(T0));
    expect(records[0].entry.processing).toMatchObject({ outcome: 'accepted', accepted: true, headerSec: T0 });
    expect(Array.from(records[0].raw)).toEqual(Array.from(bytes));
    expect(await stub.health()).toMatchObject({ rawRecording: 'stored', receiptRecording: 'stored', recordingIssue: null });
  });

  it('carries the plan forward across ticks, sends the ETag it was given, refuses a second fetch inside the floor, and grades its own plans into one batched histogram write', async () => {
    const script = [0, 1, 2, 3].map((k) => frame(T0 + 10 * k, [tram('a', 't1a', '1', 400 + 100 * k, T0 + 10 * k - 3)]));
    const { upstream, seen, calls } = scriptedUpstream(script);
    setTwinUpstreamForTest(upstream);
    const stub = (await freshTwin());
    const day = zagrebDayHour(new Date()).day;
    const before = (await metricsStub(testEnv).query(day)).filter((r) => r.event === 'twin_hindsight').reduce((sum, r) => sum + r.count, 0);
    await pinClock(stub, T0 * 1000 + 2_000);
    await stub.publish();
    let graded = 0;
    for (let k = 1; k <= 3; k++) {
      await pinClock(stub, (T0 + 10 * k) * 1000 + 2_000);
      const report = await stub.tick();
      expect(report).toMatchObject({ outcome: 'ok', headerTs: T0 + 10 * k, newFixes: 1, cold: false });
      graded += report.hindsightSamples;
    }
    expect(seen).toEqual([null, 'W/"frame-0"', 'W/"frame-1"', 'W/"frame-2"']);
    expect(graded).toBeGreaterThan(0);
    const payload = await stub.publish();
    const a = pin(payload, 'a')!;
    expect(evalPathPlan((a.motion as PathMotion).plan as [number, number][], 0)).toBeGreaterThan(600); // the plan has followed the tram east
    // The histogram is summed in memory as counted cells, not one write per
    // vehicle or per tick, and reaches MetricsDO in one batch.
    const held = (await stub.countersForTest()).filter((r) => r.event === 'twin_hindsight');
    expect(held.reduce((sum, r) => sum + r.count, 0)).toBe(graded);
    await stub.flushForTest();
    expect(await stub.countersForTest()).toEqual([]);
    const after = (await metricsStub(testEnv).query(day)).filter((r) => r.event === 'twin_hindsight');
    expect(after.reduce((sum, r) => sum + r.count, 0) - before).toBe(graded);
    expect(after.every((r) => ['10s', '30s', '60s'].includes(r.dim1) && ['lt25', 'lt50', 'lt100', 'lt200', 'ge200'].includes(r.dim2))).toBe(true);
    // A retried alarm inside the floor is a no-op, not a second fetch.
    await pinClock(stub, (T0 + 30) * 1000 + 2_000 + TICK_MIN_DELAY_MS - 1);
    expect(await stub.tick()).toMatchObject({ outcome: 'deferred' });
    expect(calls()).toBe(4);
  });

  it('counts what the ordering register did as twin_order cells, sent in one batch', async () => {
    // Two trams on the trunk, the leader 400 m ahead and both moving: by the
    // second frame the register has written the relation, and every tick
    // counts what it DID (E3): dim1 the register's own event vocabulary,
    // dim2 the kind.
    const script = [0, 1, 2].map((k) =>
      frame(T0 + 10 * k, [tram('a', 't1a', '1', 1000 + 80 * k, T0 + 10 * k - 2), tram('b', 't1b', '1', 600 + 80 * k, T0 + 10 * k - 2)]),
    );
    const { upstream } = scriptedUpstream(script);
    setTwinUpstreamForTest(upstream);
    const stub = (await freshTwin());
    const day = zagrebDayHour(new Date()).day;
    const orderRows = async () => (await metricsStub(testEnv).query(day)).filter((r) => r.event === 'twin_order');
    const before = (await orderRows()).reduce((sum, r) => sum + r.count, 0);
    await pinClock(stub, T0 * 1000 + 2_000);
    await stub.publish();
    for (let k = 1; k <= 2; k++) {
      await pinClock(stub, (T0 + 10 * k) * 1000 + 2_000);
      expect(await stub.tick()).toMatchObject({ outcome: 'ok' });
    }
    await stub.flushForTest();
    const after = await orderRows();
    expect(after.reduce((sum, r) => sum + r.count, 0)).toBeGreaterThan(before);
    expect(after.every((r) => ['established', 'dropped', 'hold', 'push', 'concession', 'swap'].includes(r.dim1))).toBe(true);
    expect(after.every((r) => r.dim2 === 'tram')).toBe(true);
    expect(after.some((r) => r.dim1 === 'established')).toBe(true);
    // The standing count of relations is a gauge and this table sums over the
    // hour, so it is never written as a counter cell.
    expect(after.some((r) => r.dim1 === 'relation')).toBe(false);
  });

  it('treats a 304 and a repeated header as no new evidence but still re-plans: validUntil moves, the plan stands, no new frame is filed; an upstream error keeps the last payload', async () => {
    const first = frame(T0, [tram('a', 't1a', '1', 400, T0 - 5)]);
    const { upstream } = scriptedUpstream([first, 304, first, new Error('upstream 503 Service Unavailable')]);
    setTwinUpstreamForTest(upstream);
    const stub = (await freshTwin());
    await pinClock(stub, T0 * 1000 + 2_000);
    await stub.publish();
    await pinClock(stub, T0 * 1000 + 12_000);
    expect(await stub.tick()).toMatchObject({ outcome: 'unchanged', headerTs: T0, newFixes: 0 });
    await pinClock(stub, T0 * 1000 + 22_000);
    expect(await stub.tick()).toMatchObject({ outcome: 'unchanged', headerTs: T0, newFixes: 0 });
    let payload = await stub.publish();
    expect(payload.validUntil).toBe(new Date(T0 * 1000 + 22_000 + AGE_INTERVAL_MS).toISOString());
    expect((pin(payload, 'a')!.motion as PathMotion).path).toBe('1_0');
    await pinClock(stub, T0 * 1000 + 32_000);
    expect(await stub.tick()).toMatchObject({ outcome: 'error' });
    payload = await stub.publish();
    expect(pin(payload, 'a')).toBeDefined();
    // Every acquisition is a record of the batch, but only the new frame is
    // filed under its header: the 304 brought no bytes, the repeat no new frame.
    const records = await flushedBatch(stub, T0 * 1000 + 2_000, 1, T0 * 1000 + 32_000);
    expect(records.map((r) => r.entry.receipt.sequence)).toEqual([1, 2, 3, 4]);
    expect(records.map((r) => r.entry.legacyKey)).toEqual([recordingKey(T0), null, null, null]);
    expect(records.map((r) => r.entry.processing?.outcome)).toEqual(['accepted', 'unchanged', 'unchanged', 'aged']);
    expect(records[1].raw.byteLength).toBe(0);
  });

  it('the alarm arms its next wake as it enters and ticks; ensureRunning arms once and leaves an armed alarm alone', async () => {
    const { upstream } = scriptedUpstream([frame(T0, [tram('a', 't1a', '1', 400, T0 - 5)]), frame(T0 + 10, [tram('a', 't1a', '1', 500, T0 + 4)])]);
    setTwinUpstreamForTest(upstream);
    const stub = (await freshTwin());
    await pinClock(stub, T0 * 1000 + 2_000);
    await stub.publish();
    const alarmNow = T0 * 1000 + 2_000 + FEED_TICK_MS;
    await pinClock(stub, alarmNow);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    // Armed once, at entry: one age interval on (the fetch deadline is not
    // strictly inside it), and the tick's new deadline is not earlier.
    expect(await armedAlarm(stub)).toBe(alarmNow + AGE_INTERVAL_MS);
    expect((await runInDurableObject(stub, (instance: TwinDO) => instance.lastReportForTest()))?.headerTs).toBe(T0 + 10);

    const idle = (await freshTwin());
    await pinClock(idle, T0 * 1000);
    expect(await armedAlarm(idle)).toBeNull();
    await idle.ensureRunning();
    const first = await armedAlarm(idle);
    // From an instant off the grid, the next instant on it (phase 5 000): 2 s later.
    expect(first).toBe(T0 * 1000 + 2_000);
    await pinClock(idle, T0 * 1000 + 5_000);
    await idle.ensureRunning();
    expect(await armedAlarm(idle)).toBe(first);
  });

  it('restores the fleet from its R2 checkpoint after losing its memory, rebuilding the plans from the checkpointed tracks; that tick says cold, the next warm', async () => {
    const { upstream } = scriptedUpstream([frame(T0, [tram('a', 't1a', '1', 400, T0 - 5)]), frame(T0 + 10, [tram('a', 't1a', '1', 500, T0 + 4)])]);
    setTwinUpstreamForTest(upstream);
    const stub = (await freshTwin());
    await pinClock(stub, T0 * 1000 + 2_000);
    await stub.publish();
    await pinClock(stub, (T0 + 10) * 1000 + 2_000);
    expect(await stub.tick()).toMatchObject({ outcome: 'ok', vehicles: 1 });
    // The 2-minute checkpoint, taken now rather than waited for: it carries the fleet.
    const receipt = await stub.checkpointNow();
    expect(receipt.key).toMatch(/^private\/twin\/checkpoints\/.+\.json\.gz$/);
    const stored = await testEnv.RECORDINGS!.get(CHECKPOINT_KEY);
    expect(stored).not.toBeNull();
    const saved = JSON.parse(new TextDecoder().decode(gunzipSync(new Uint8Array(await stored!.arrayBuffer())))) as { state: string | null };
    expect(Object.keys((JSON.parse(saved.state!) as { tracks: Record<string, unknown> }).tracks)).toEqual(['a']);

    await runInDurableObject(stub, (instance: TwinDO) => instance.forgetForTest());
    // The new life's first tick: the collector came back too, so no fetch
    // inside the floor; the fleet is the checkpoint's, re-planned.
    expect(await stub.tick()).toMatchObject({ outcome: 'deferred', cold: true, vehicles: 1 });
    const restored = await stub.publish();
    const a = pin(restored, 'a')!;
    expect((a.motion as PathMotion).path).toBe('1_0');
    expect(a.data).toMatchObject({ direction: 0, headsign: 'Kraj 1_0' });
    expect(evalPathPlan((a.motion as PathMotion).plan as [number, number][], 0)).toBeGreaterThan(450);
    await pinClock(stub, (T0 + 20) * 1000 + 2_000);
    expect(await stub.tick()).toMatchObject({ cold: false }); // the restoring tick was this life's cold one
  });

  // F8: a shapeless pattern runs the synthetic path built from its own stop
  // sequence, which the decoded index resolves once at load. Since the
  // storage rewrite (L5) the index has no SQLite copy: an evicted twin whose
  // index asset is unreadable joins nothing until the index comes back.
  it('carries the resolved path id in the decoded join, and joins nothing while the index is unreadable', async () => {
    const { upstream } = scriptedUpstream([
      frame(T0, [tram('a', 't9', '9', 400, T0 - 5)]),
      frame(T0 + 10, [tram('a', 't9', '9', 500, T0 + 4)]),
    ]);
    setTwinUpstreamForTest(upstream);
    const stub = (await freshTwin());
    await pinClock(stub, T0 * 1000 + 2_000);
    await stub.publish();

    const warm = await runInDurableObject(stub, (instance: TwinDO) => instance.joinsForTest(['t9']));
    expect(warm.t9).toMatchObject({ shapeId: null, pathId: 'path:9:0:abc', service: 'wd' });

    await runInDurableObject(stub, (instance: TwinDO) => instance.forgetForTest());
    setTwinIndexSourceForTest(async () => null);
    await pinClock(stub, (T0 + 10) * 1000 + 2_000);
    const report = await stub.tick();
    expect(report).toMatchObject({ indexLoaded: false, networkLoaded: true });
    expect(await runInDurableObject(stub, (instance: TwinDO) => instance.joinsForTest(['t9']))).toEqual({});
  });

  it('evicts a vehicle silent for more than three minutes', async () => {
    const { upstream } = scriptedUpstream([
      frame(T0, [tram('a', 't1a', '1', 400, T0 - 5), tram('b', 't1b', '1', 100, T0 - 5)]),
      frame(T0 + 320, [tram('a', 't1a', '1', 1400, T0 + 318)]),
    ]);
    setTwinUpstreamForTest(upstream);
    const stub = (await freshTwin());
    await pinClock(stub, T0 * 1000 + 2_000);
    let payload = await stub.publish();
    expect(pin(payload, 'b')).toBeDefined();
    await pinClock(stub, (T0 + 320) * 1000 + 2_000);
    expect((await stub.tick()).evicted).toBe(1);
    payload = await stub.publish();
    expect(pin(payload, 'b')).toBeUndefined();
  });

  it('gives an unknown trip on a known route a path from the route edges (R-TE22) and flags a mostly-unknown frame; without any network every vehicle rides a free plan', async () => {
    setTwinUpstreamForTest(scriptedUpstream([frame(T0, [tram('a', 'new-1', '1', 400, T0 - 5), tram('b', 'new-2', '1', 800, T0 - 5), tram('c', 't1a', '1', 1200, T0 - 5)])]).upstream);
    const stub = (await freshTwin());
    await pinClock(stub, T0 * 1000 + 2_000);
    const payload = await stub.publish();
    expect(await runInDurableObject(stub, (instance: TwinDO) => instance.lastReportForTest())).toMatchObject({ outcome: 'stale_index', unknownTrips: 2, vehicles: 3 });
    const a = pin(payload, 'a')!;
    expect(a.data).not.toHaveProperty('headsign');
    expect(a.motion && isPathMotion(a.motion as PathMotion)).toBe(true); // the route's own edges still carry it
    expect(pin(payload, 'c')!.data).toMatchObject({ direction: 0, headsign: 'Kraj 1_0' });

    setTwinNetworkSourceForTest(async () => null);
    setTwinUpstreamForTest(scriptedUpstream([frame(T0, [tram('a', 't1a', '1', 400, T0 - 5)]), frame(T0 + 10, [tram('a', 't1a', '1', 500, T0 + 5)])]).upstream);
    const blind = (await freshTwin());
    await pinClock(blind, T0 * 1000 + 2_000);
    await blind.publish();
    await pinClock(blind, (T0 + 10) * 1000 + 2_000);
    await blind.tick();
    const noGeometry = await blind.publish();
    const free = pin(noGeometry, 'a')!;
    expect(free.motion && isFreeMotion(free.motion as never)).toBe(true);
    expect(free.data).toMatchObject({ headsign: 'Kraj 1_0' }); // the join needs no geometry
    expect(await runInDurableObject(blind, (instance: TwinDO) => instance.lastReportForTest())).toMatchObject({ outcome: 'ok', networkLoaded: false, indexLoaded: true });
  });

  // The review's I5. The serialized state measured 1.42 MB at the morning
  // peak, and nothing in production ever saw the number. Since the storage
  // rewrite (L5) the state travels in the 2-minute checkpoint, and its size
  // there is logged once an hour, beside the hourly flush of the learned
  // partitions; the tick report carries the same number.
  it('logs how big the checkpointed state is on the hourly flush, the number the tick report carries', async () => {
    const script = [0, 1].map((k) => frame(T0 + 10 * k, [tram('a', 't1a', '1', 400 + 100 * k, T0 + 10 * k - 3)]));
    setTwinUpstreamForTest(scriptedUpstream(script).upstream);
    const stub = (await freshTwin());
    const logged = vi.spyOn(console, 'log');
    const sizeLines = () => logged.mock.calls.flat().map(String).filter((line) => line.includes('twin_state_size'));
    try {
      await pinClock(stub, T0 * 1000 + 2_000);
      await stub.publish();
      // The first alarm of a life only starts the hour.
      const tickAt = (T0 + 10) * 1000 + 2_000;
      await pinClock(stub, tickAt);
      await runInDurableObject(stub, (instance: TwinDO) => instance.alarm());
      // A standing sample in the hour, as a tick that saw one leaves it: in
      // the live aggregates and in the hour's pending evidence.
      await runInDurableObject(stub, (instance: TwinDO) => {
        const twin = instance as unknown as { state: TwinState; learned: LearnedAggregates };
        const bands = zagrebBands(tickAt / 1000);
        const key = stopKey('T600', bands.hourBand, bands.dayType);
        const sample = emptyHistogram();
        sample[1] = 1;
        twin.state.pendingLearned.stops[key] = [...sample];
        twin.learned.stops[key] = [...sample];
      });
      await stub.checkpointNow();
      expect(sizeLines()).toHaveLength(0);
      // The first alarm of the next hour flushes the hour, and the line goes with it.
      await pinClock(stub, (Math.floor(tickAt / HOUR_MS) + 1) * HOUR_MS + 2_000);
      await runInDurableObject(stub, (instance: TwinDO) => instance.alarm());
      const report = (await runInDurableObject(stub, (instance: TwinDO) => instance.lastReportForTest()))!;
      expect(report.learnedFlushed).toBe(true);
      const lines = sizeLines();
      expect(lines).toHaveLength(1);
      // With the last checkpoint's size, gzipped and raw (rework F9, risk R-2: how close the twin is to its 128 MB).
      expect(lines[0]).toMatch(/twin_state_size bytes=\d+ checkpointGz=[1-9]\d* checkpointRaw=[1-9]\d* vehicles=1 pins=1( |$)/);
      // The same number the tick report carries, so /stats and the log agree.
      expect(report.stateBytes).toBeGreaterThan(0);
      expect(lines[0]).toContain(`bytes=${report.stateBytes} `);
      // The vehicles held off the map and what the operator's last frame said
      // ride along (U1; worker/twin/operator.ts says they go to this line).
      expect(lines[0]).toMatch(/ pins=1 hidden=0 depot=0 parked=0 bed=0 noServiceAlerts=0 tripEntities=0 stopEntities=0 routeEntities=0 canceledUpdates=0 skippedStops=0 textAlerts=0$/);
    } finally {
      logged.mockRestore();
    }
  });
});
