import { env, SELF, runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { gunzipSync } from 'node:zlib';
import type { Env } from '../../worker/env';
import { activeTwin } from './active-twin';
import { TwinDO, twinStub } from '../../worker/do/twin-do';
import { setTwinIndexSourceForTest, setTwinNetworkSourceForTest, setTwinUpstreamForTest, setTwinRecordingBucketForTest, setTwinRoutesSourceForTest } from '../../worker/twin/seams';
import { loadLearnedPartitions } from '../../worker/twin/learned-store';
import { RECORDING_PUT_TIMEOUT_MS } from '../../worker/twin/recording-batch';
import { RECORDING_BATCH_MS, RECORDING_V2_PREFIX, batchKey, decodeRecords } from '../../worker/twin/recording-format';
import { emptyHistogram, histogramCount, stopKey, type LearnedAggregates } from '../../shared/motion/learn';
import type { TwinState } from '../../worker/twin/state';
import { zagrebBands } from '../../shared/motion/times';
import { loadZetRoutes } from '../../worker/feed/modules/zet-routes';
import { acquisitionBase } from '../../worker/twin/record';
import { corridorIndex } from './engine-fixture';
import { frame } from './frames';
import { corridorSpec, lonLatOf, syntheticNetwork } from '../motion/synthetic-network';
import type { PathMotion } from '../../shared/motion/wire';

const e = env as unknown as Env;
const NET = syntheticNetwork(corridorSpec());
const INDEX = corridorIndex(NET, [{ tripId: 'trip', pathId: '1_0' }]);
// On the twin's default poll grid (worker/twin/poll.ts DEFAULT_POLL_PHASE_MS: epoch % 10 000 === 5 000),
// so every floor, backoff and Retry-After deadline below is already a grid instant.
const T = (Math.floor((Date.now() / 1000 + 86_400) / 10) * 10 + 5) * 1000;
const HOUR_MS = 3_600_000;
let sequence = 0;
const fresh = () => activeTwin(e, `collector-test-${++sequence}`);
const pinClock = (stub: DurableObjectStub<TwinDO>, at: number) => runInDurableObject(stub, (instance: TwinDO) => { vi.spyOn(instance, 'now').mockReturnValue(at); });
const frameAt = (at: number) => frame(Math.floor(at / 1000), [{ vehicleId: 'tram', tripId: 'trip', routeId: '1', ...lonLatOf({ x: 400, y: 0 }), at: Math.floor(at / 1000) }]);
/** The first 2-minute boundary after `ms`. */
const nextBoundary = (ms: number) => (Math.floor(ms / RECORDING_BATCH_MS) + 1) * RECORDING_BATCH_MS;

/** Fires the alarm just past the boundary after `firstMs`, which flushes the recording batch begun then; its records. */
async function flushedBatch(stub: DurableObjectStub<TwinDO>, firstMs: number, firstSequence = 1) {
  await pinClock(stub, nextBoundary(firstMs) + 1_000);
  await runInDurableObject(stub, (instance: TwinDO) => instance.alarm());
  const object = await e.RECORDINGS!.get(batchKey(firstMs, firstSequence));
  expect(object).not.toBeNull();
  return decodeRecords(gunzipSync(new Uint8Array(await object!.arrayBuffer())));
}

beforeEach(() => {
  setTwinIndexSourceForTest(async () => INDEX);
  setTwinNetworkSourceForTest(async () => NET);
  vi.spyOn(Math, 'random').mockReturnValue(0);
});
afterEach(async () => {
  setTwinUpstreamForTest(null); setTwinIndexSourceForTest(null); setTwinNetworkSourceForTest(null); setTwinRecordingBucketForTest(null); setTwinRoutesSourceForTest(null); vi.restoreAllMocks();
  // Every twin reads the one checkpoint key: a later test's fresh twin must not resume from this one's.
  for (const prefix of ['private/twin/', `${RECORDING_V2_PREFIX}/`]) {
    const listed = await e.RECORDINGS!.list({ prefix });
    if (listed.objects.length > 0) await e.RECORDINGS!.delete(listed.objects.map((object) => object.key));
  }
});

describe('the durable source collector', () => {
  it('honours a 15-minute 429 pause through a cold restore from the checkpoint while holding and evicting silent vehicles', async () => {
    let calls = 0;
    setTwinUpstreamForTest(async () => ++calls === 1 ? new Response(frameAt(T), { status: 200, headers: { etag: 'good' } })
      : new Response('rate limited', { status: 429, headers: { 'retry-after': '900' } }));
    const stub = (await fresh()); await pinClock(stub, T); await stub.publish();
    await pinClock(stub, T + 10_000); expect((await stub.tick()).outcome).toBe('error');
    const held = await stub.health();
    expect(held).toMatchObject({ state: 'backoff', lastHttpStatus: 429, consecutiveFailures: 1, nextFetchAtMs: T + 910_000,
      lastHttpSuccessAtMs: T, lastAcceptedHeaderSec: T / 1000 });
    // ZET's pause is counted, once.
    const paused = (await runInDurableObject(stub, (instance: TwinDO) => instance.countersForTest())).filter((r) => r.event === 'twin_poll_backoff');
    expect(paused.map((r) => [r.dim1, r.count])).toEqual([['429', 1]]);
    // The 2-minute checkpoint, taken now rather than waited for; then an eviction.
    await stub.checkpointNow();
    await runInDurableObject(stub, (instance: TwinDO) => instance.forgetForTest());
    await pinClock(stub, T + 45_000);
    await stub.ensureRunning();
    expect(await stub.health()).toMatchObject({ state: 'backoff', consecutiveFailures: 1, nextFetchAtMs: T + 910_000, lastHttpSuccessAtMs: T });
    const silent = await stub.publish();
    expect(calls).toBe(2);
    expect(await runInDurableObject(stub, (instance: TwinDO) => instance.lastReportForTest())).toMatchObject({ outcome: 'deferred', cold: true });
    const tram = silent.items.find(item => item.id === 'vehicle:tram')!;
    expect(tram).toBeDefined();
    expect(Math.max(...(tram.motion as PathMotion).plan.map(knot => knot[1]))).toBeLessThanOrEqual(601);
    for (let at = T + 60_000; at <= T + 900_000; at += 10_000) {
      await pinClock(stub, at);
      expect((await stub.tick()).outcome).toBe('deferred');
    }
    expect((await stub.publish()).items.some(item => item.id.startsWith('vehicle:'))).toBe(false);
    expect(calls).toBe(2);
    expect((await stub.health()).lastHttpSuccessAtMs).toBe(T);
    const alarm = await runInDurableObject(stub, (_instance: TwinDO, state) => state.storage.getAlarm());
    expect(alarm).toBeLessThanOrEqual(T + 910_000);
  }, 60_000);

  it('shares concurrent acquisition calls, keeps request-start spacing and lets health/watchdog read without fetching', async () => {
    let calls = 0, release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    setTwinUpstreamForTest(async () => { calls++; await gate; return new Response(frameAt(T), { status: 200 }); });
    const stub = (await fresh()); await pinClock(stub, T);
    expect((await stub.health()).sequence).toBe(0);
    expect(calls).toBe(0);
    const first = stub.tick(), second = stub.tick();
    await stub.ensureRunning();
    expect((await stub.health()).requestInFlight).toBe(true);
    expect(calls).toBe(1);
    release();
    await Promise.all([first, second]);
    await pinClock(stub, T + 9_999);
    expect((await stub.tick()).outcome).toBe('deferred');
    await stub.publish(); await stub.ensureRunning();
    expect(calls).toBe(1);
    await pinClock(stub, T + 10_000); await stub.tick();
    expect(calls).toBe(2);
  });

  it('honours an HTTP-date beyond the local backoff cap, and uses the local floor when Retry-After is malformed', async () => {
    const deadline = T + 1_200_000;
    setTwinUpstreamForTest(async () => new Response('', { status: 503, headers: { 'retry-after': new Date(deadline).toUTCString() } }));
    const long = (await fresh()); await pinClock(long, T); await long.tick();
    expect((await long.health()).nextFetchAtMs).toBe(deadline);
    expect((await long.health()).lastHttpSuccessAtMs).toBeNull();
    expect((await runInDurableObject(long, (instance: TwinDO) => instance.countersForTest())).filter((r) => r.event === 'twin_poll_backoff')
      .map((r) => [r.dim1, r.count])).toEqual([['503', 1]]);
    setTwinUpstreamForTest(async () => new Response('', { status: 429, headers: { 'retry-after': 'not-a-deadline' } }));
    const local = (await fresh()); await pinClock(local, T); await local.tick();
    expect((await local.health()).nextFetchAtMs).toBe(T + 30_000);
    // No deadline to wait out: nothing counted as ZET's pause.
    expect((await runInDurableObject(local, (instance: TwinDO) => instance.countersForTest())).some((r) => r.event === 'twin_poll_backoff')).toBe(false);
  });

  it('archives undecodable bytes and keeps HTTP success distinct from processing and data freshness', async () => {
    const bytes = new Uint8Array([255, 255, 255, 255]);
    setTwinUpstreamForTest(async () => new Response(bytes, { status: 200 }));
    const stub = (await fresh()); await pinClock(stub, T);
    expect(await stub.tick()).toMatchObject({ outcome: 'error', recorded: 'batched' });
    expect(await stub.health()).toMatchObject({ lastHttpStatus: 200, lastHttpSuccessAtMs: T, lastAcceptedHeaderSec: null,
      lastGoodProcessingAtMs: null, lastProcessingError: 'decode_error' });
    // The acquisition is one record of the 2-minute batch: the receipt, what processing made of it, the raw bytes.
    const records = await flushedBatch(stub, T);
    expect(records).toHaveLength(1);
    expect((await stub.health()).rawRecording).toBe('stored');
    const base = acquisitionBase({ sourceObjectId: stub.id.toString(), sequence: 1, attemptedAtMs: T });
    expect(Array.from(records[0].raw)).toEqual(Array.from(bytes));
    expect(records[0].entry.receipt).toMatchObject({ attemptedAtMs: T, receivedAtMs: T, httpStatus: 200, rawKey: `${base}.pb`,
      forecastMethod: 'legacy-v0-mixed-mode-feed-clock' });
    expect(records[0].entry.processing).toMatchObject({ outcome: 'decode_error', accepted: false });
    expect(records[0].entry.legacyKey).toBeNull();
  });

  it('captures raw data before a model-processing exception', async () => {
    const bytes = frameAt(T);
    setTwinUpstreamForTest(async () => new Response(bytes, { status: 200 }));
    const stub = (await fresh()); await pinClock(stub, T);
    await runInDurableObject(stub, (instance: TwinDO) => {
      vi.spyOn(instance as unknown as { advance: (...args: unknown[]) => unknown }, 'advance').mockImplementation(() => { throw new Error('injected-model-failure'); });
    });
    expect((await stub.tick()).outcome).toBe('error');
    expect(await stub.health()).toMatchObject({ lastHttpSuccessAtMs: T, lastProcessingError: 'engine_error', lastGoodProcessingAtMs: null });
    expect((await stub.publish()).items).toEqual([]);
    const records = await flushedBatch(stub, T);
    expect(records).toHaveLength(1);
    expect(Array.from(records[0].raw)).toEqual(Array.from(bytes));
    expect(records[0].entry.processing).toMatchObject({ outcome: 'engine_error', accepted: false });
    expect((await stub.health()).rawRecording).toBe('stored');
  });

  it('grows backoff across repeated body-read failures instead of treating HTTP headers as success', async () => {
    setTwinUpstreamForTest(async () => new Response(new ReadableStream({ start(controller) { controller.error(new Error('injected-body-read-failure')); } }), { status: 200 }));
    const stub = (await fresh()); await pinClock(stub, T); await stub.tick();
    expect(await stub.health()).toMatchObject({ consecutiveFailures: 1, lastHttpStatus: 200, lastHttpSuccessAtMs: null, nextFetchAtMs: T + 30_000 });
    await pinClock(stub, T + 30_000); await stub.tick();
    expect(await stub.health()).toMatchObject({ consecutiveFailures: 2, lastHttpSuccessAtMs: null, nextFetchAtMs: T + 90_000 });
  });

  it('stops waiting for a batch put that never settles after RECORDING_PUT_TIMEOUT_MS, keeps acquiring, flushes the next batch and ignores the late completion', async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const objects = new Map<string, Uint8Array>();
    const batchPuts: string[] = [];
    setTwinRecordingBucketForTest({
      get: async () => null,
      put: async (key: string, body: Uint8Array) => {
        if (key.startsWith(`${RECORDING_V2_PREFIX}/`)) {
          batchPuts.push(key);
          if (batchPuts.length === 1) await gate;
        }
        objects.set(key, new Uint8Array(body));
        return {};
      },
    } as unknown as R2Bucket);
    let at = T, calls = 0;
    setTwinUpstreamForTest(async () => { calls++; return new Response(frameAt(at), { status: 200 }); });
    const stub = (await fresh());
    const pin = async (ms: number) => { at = ms; await pinClock(stub, ms); };
    try {
      await pin(T); await stub.tick();
      // Past the boundary and the fetch floor: the alarm flushes the first batch, whose put never settles.
      const first = Math.max(nextBoundary(T), T + 10_000) + 1_000;
      await pin(first);
      await runInDurableObject(stub, (instance: TwinDO) => instance.alarm());
      expect(await stub.health()).toMatchObject({ sequence: 2, lastAcceptedHeaderSec: first / 1000, recordingIssue: 'timeout', rawRecording: 'failed' });
      expect(calls).toBe(2);
      // The next boundary's batch is put and settles.
      const second = nextBoundary(first) + 1_000;
      await pin(second);
      await runInDurableObject(stub, (instance: TwinDO) => instance.alarm());
      const flushed = await stub.health();
      expect(flushed).toMatchObject({ sequence: 3, lastAcceptedHeaderSec: second / 1000, recordingIssue: null, rawRecording: 'stored' });
      expect(calls).toBe(3);
      expect(batchPuts).toEqual([batchKey(T, 1), batchKey(first, 2)]);
      const records = decodeRecords(gunzipSync(objects.get(batchKey(first, 2))!));
      expect(records.map((record) => record.entry.receipt.sequence)).toEqual([2]);
      // The first put completing late changes nothing the twin reports.
      release();
      await new Promise(resolve => setTimeout(resolve, 10));
      expect(await stub.health()).toMatchObject({ sequence: flushed.sequence, lastAcceptedHeaderSec: flushed.lastAcceptedHeaderSec, recordingIssue: null, rawRecording: 'stored' });
    } finally { release(); }
  }, RECORDING_PUT_TIMEOUT_MS + 50_000);

  it('writes the hour\'s pending evidence once when an ageing call runs while the alarm awaits its batch put', async () => {
    let at = T;
    setTwinUpstreamForTest(async () => new Response(frameAt(at), { status: 200 }));
    const stub = (await fresh());
    const bands = zagrebBands(T / 1000), key = stopKey('T600', bands.hourBand, bands.dayType);
    await pinClock(stub, T);
    // The first alarm of a life starts the hour; its fetch opens a recording batch.
    await runInDurableObject(stub, (instance: TwinDO) => instance.alarm());
    const nextHour = (Math.floor(T / HOUR_MS) + 1) * HOUR_MS + 2_000;
    await runInDurableObject(stub, async (instance: TwinDO, state) => {
      const twin = instance as unknown as { state: TwinState; learned: LearnedAggregates };
      const stored = () => {
        const cell = loadLearnedPartitions(state.storage.sql).stops[key];
        return cell ? histogramCount(cell) : 0;
      };
      // A standing sample in the hour, as a tick that saw one leaves it.
      const sample = emptyHistogram(); sample[1] = 1;
      twin.state.pendingLearned.stops[key] = [...sample];
      twin.learned.stops[key] = [...sample];
      let entered!: () => void, release!: () => void;
      const atArchive = new Promise<void>(resolve => { entered = resolve; });
      const gate = new Promise<void>(resolve => { release = resolve; });
      setTwinRecordingBucketForTest({
        get: async () => null,
        put: async (name: string) => {
          if (name.startsWith(`${RECORDING_V2_PREFIX}/`)) { entered(); await gate; }
          return {};
        },
      } as unknown as R2Bucket);
      at = nextHour;
      vi.spyOn(instance, 'now').mockReturnValue(nextHour);
      const alarm = instance.alarm(); await atArchive;
      try {
        await instance.publish(); // ages the fleet while this same object's alarm awaits archival I/O
        expect(stored()).toBe(0);
      } finally { release(); }
      await alarm;
      expect(instance.lastReportForTest()?.learnedFlushed).toBe(true);
      expect(stored()).toBe(1);
      expect(twin.state.pendingLearned.stops[key]).toBeUndefined();
      at = nextHour + 70_000;
      vi.spyOn(instance, 'now').mockReturnValue(nextHour + 70_000);
      await instance.alarm();
      await instance.flushForTest();
      expect(stored()).toBe(1);
    });
  });

  it('does not replace an accepted frame when an older ageing call resumes after a dependency wait', async () => {
    let calls = 0;
    setTwinUpstreamForTest(async () => new Response(frameAt(calls++ === 0 ? T : T + 25_000), { status: 200 }));
    const stub = (await fresh()); await pinClock(stub, T); await stub.tick();
    await runInDurableObject(stub, async (instance: TwinDO) => {
      let entered!: () => void, release!: () => void, routeReads = 0;
      const blocked = new Promise<void>(resolve => { entered = resolve; });
      const gate = new Promise<void>(resolve => { release = resolve; });
      setTwinRoutesSourceForTest(async () => { if (++routeReads === 1) { entered(); await gate; } return loadZetRoutes(); });
      vi.spyOn(instance, 'now').mockReturnValue(T + 25_000);
      const olderAge = instance.publish(); await blocked;
      try {
        await instance.tick();
        expect((await instance.health()).lastAcceptedHeaderSec).toBe((T + 25_000) / 1000);
      } finally { release(); }
      const result = await olderAge;
      expect(result.sourceUpdatedAt).toBe(new Date(T + 25_000).toISOString());
      expect((await instance.health()).lastAcceptedHeaderSec).toBe((T + 25_000) / 1000);
    });
  });

  it('keeps the private health endpoint Access-gated and read-only', async () => {
    const url = 'https://vidikovac.test/api/admin/transit/health';
    expect((await SELF.fetch(url)).status).toBe(404);
    const headers = { 'x-e2e-admin-bypass': String(e.E2E_ADMIN_BYPASS) };
    const response = await SELF.fetch(url, { headers });
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toMatchObject({ deployment: { state: 'ready' }, collector: { version: 1, hindsightMethod: 'legacy-v0-mixed-mode-feed-clock' } });
    expect((await SELF.fetch(url, { method: 'POST', headers })).status).toBe(405);
  });
});
