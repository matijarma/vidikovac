import { env, SELF, runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../../worker/env';
import { TwinDO, twinStub } from '../../worker/do/twin-do';
import { setTwinIndexSourceForTest, setTwinNetworkSourceForTest, setTwinUpstreamForTest, setTwinRecordingBucketForTest, setTwinRoutesSourceForTest } from '../../worker/twin/seams';
import { markLearnFlushed } from '../../worker/twin/persist';
import { emptyHistogram, stopKey } from '../../shared/motion/learn';
import type { TwinState } from '../../worker/twin/state';
import { zagrebBands } from '../../shared/motion/times';
import { loadZetRoutes } from '../../worker/feed/modules/zet-routes';
import { acquisitionBase, recordingKey } from '../../worker/twin/record';
import { corridorIndex } from './engine-fixture';
import { frame } from './frames';
import { corridorSpec, lonLatOf, syntheticNetwork } from '../motion/synthetic-network';
import type { PathMotion } from '../../shared/motion/wire';

const e = env as unknown as Env;
const NET = syntheticNetwork(corridorSpec());
const INDEX = corridorIndex(NET, [{ tripId: 'trip', pathId: '1_0' }]);
const T = (Math.floor(Date.now() / 1000) + 86_400) * 1000;
let sequence = 0;
const fresh = () => twinStub(e, `collector-test-${++sequence}`);
const pinClock = (stub: DurableObjectStub<TwinDO>, at: number) => runInDurableObject(stub, (instance: TwinDO) => { vi.spyOn(instance, 'now').mockReturnValue(at); });
const frameAt = (at: number) => frame(Math.floor(at / 1000), [{ vehicleId: 'tram', tripId: 'trip', routeId: '1', ...lonLatOf({ x: 400, y: 0 }), at: Math.floor(at / 1000) }]);

beforeEach(() => {
  setTwinIndexSourceForTest(async () => INDEX);
  setTwinNetworkSourceForTest(async () => NET);
  vi.spyOn(Math, 'random').mockReturnValue(0);
});
afterEach(() => {
  setTwinUpstreamForTest(null); setTwinIndexSourceForTest(null); setTwinNetworkSourceForTest(null); setTwinRecordingBucketForTest(null); setTwinRoutesSourceForTest(null); vi.restoreAllMocks();
});

describe('the durable source collector', () => {
  it('persists an OLD-only pause and drains the last request with its final Retry-After', async () => {
    let calls = 0, release!: () => void;
    const signal = new Promise<void>(resolve => { release = resolve; });
    setTwinUpstreamForTest(async () => {
      calls++;
      await signal;
      return new Response('wait', { status: 429, headers: { 'retry-after': '900' } });
    });
    const stub = fresh();
    await pinClock(stub, T);
    const inflight = stub.tick();
    expect((await stub.health()).requestInFlight).toBe(true);
    const pending = (stub as unknown as { pauseCollectionForCutover(): Promise<unknown> }).pauseCollectionForCutover();
    release();
    await inflight;
    expect(await pending).toMatchObject({ paused: true, requestInFlight: false, lastAttemptAtMs: T, retryAfterAtMs: T + 900_000 });
    await runInDurableObject(stub, async (_active, ctx) => {
      const restored = new TwinDO(ctx, e);
      await restored.ensureRunning();
      await restored.alarm();
      await restored.publish();
      expect(await ctx.storage.getAlarm()).toBeNull();
    });
    expect(calls).toBe(1);
  });
  it('honours a15-minute429 pause through cold restore while holding and evicting silent vehicles', async () => {
    let calls = 0;
    setTwinUpstreamForTest(async () => ++calls === 1 ? new Response(frameAt(T), { status: 200, headers: { etag: 'good' } })
      : new Response('rate limited', { status: 429, headers: { 'retry-after': '900' } }));
    const stub = fresh(); await pinClock(stub, T); await stub.publish();
    await pinClock(stub, T + 10_000); expect((await stub.tick()).outcome).toBe('error');
    const held = await stub.health();
    expect(held).toMatchObject({ state: 'backoff', lastHttpStatus: 429, consecutiveFailures: 1, nextFetchAtMs: T + 910_000,
      lastHttpSuccessAtMs: T, lastAcceptedHeaderSec: T / 1000 });
    await runInDurableObject(stub, (instance: TwinDO) => instance.forgetForTest());
    await pinClock(stub, T + 45_000);
    await stub.ensureRunning();
    const silent = await stub.publish();
    expect(calls).toBe(2);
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
    const stub = fresh(); await pinClock(stub, T);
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
    const long = fresh(); await pinClock(long, T); await long.tick();
    expect((await long.health()).nextFetchAtMs).toBe(deadline);
    expect((await long.health()).lastHttpSuccessAtMs).toBeNull();
    setTwinUpstreamForTest(async () => new Response('', { status: 429, headers: { 'retry-after': 'not-a-deadline' } }));
    const local = fresh(); await pinClock(local, T); await local.tick();
    expect((await local.health()).nextFetchAtMs).toBe(T + 30_000);
  });

  it('archives undecodable bytes and keeps HTTP success distinct from processing and data freshness', async () => {
    const bytes = new Uint8Array([255, 255, 255, 255]);
    setTwinUpstreamForTest(async () => new Response(bytes, { status: 200 }));
    const stub = fresh(); await pinClock(stub, T); await stub.tick();
    expect(await stub.health()).toMatchObject({ lastHttpStatus: 200, lastHttpSuccessAtMs: T, lastAcceptedHeaderSec: null,
      lastGoodProcessingAtMs: null, lastProcessingError: 'decode_error', rawRecording: 'stored' });
    const base = acquisitionBase({ sourceObjectId: stub.id.toString(), sequence: 1, attemptedAtMs: T });
    expect(Array.from(new Uint8Array(await (await e.RECORDINGS!.get(`${base}.pb`))!.arrayBuffer()))).toEqual(Array.from(bytes));
    const receipt = await (await e.RECORDINGS!.get(`${base}.json`))!.json<Record<string, unknown>>();
    expect(receipt).toMatchObject({ attemptedAtMs: T, receivedAtMs: T, httpStatus: 200, forecastMethod: 'legacy-v0-mixed-mode-feed-clock' });
    expect(await (await e.RECORDINGS!.get(`${base}.processing.json`))!.json()).toMatchObject({ outcome: 'decode_error', accepted: false });
  });

  it('captures raw data before a model-processing exception', async () => {
    const bytes = frameAt(T);
    setTwinUpstreamForTest(async () => new Response(bytes, { status: 200 }));
    const stub = fresh(); await pinClock(stub, T);
    await runInDurableObject(stub, (instance: TwinDO) => {
      vi.spyOn(instance as unknown as { advance: (...args: unknown[]) => unknown }, 'advance').mockImplementation(() => { throw new Error('injected-model-failure'); });
    });
    expect((await stub.tick()).outcome).toBe('error');
    expect(await stub.health()).toMatchObject({ lastHttpSuccessAtMs: T, lastProcessingError: 'engine_error', rawRecording: 'stored', lastGoodProcessingAtMs: null });
    const base = acquisitionBase({ sourceObjectId: stub.id.toString(), sequence: 1, attemptedAtMs: T });
    expect(Array.from(new Uint8Array(await (await e.RECORDINGS!.get(`${base}.pb`))!.arrayBuffer()))).toEqual(Array.from(bytes));
    expect((await stub.publish()).items).toEqual([]);
  });

  it('grows backoff across repeated body-read failures instead of treating HTTP headers as success', async () => {
    setTwinUpstreamForTest(async () => new Response(new ReadableStream({ start(controller) { controller.error(new Error('injected-body-read-failure')); } }), { status: 200 }));
    const stub = fresh(); await pinClock(stub, T); await stub.tick();
    expect(await stub.health()).toMatchObject({ consecutiveFailures: 1, lastHttpStatus: 200, lastHttpSuccessAtMs: null, nextFetchAtMs: T + 30_000 });
    await pinClock(stub, T + 30_000); await stub.tick();
    expect(await stub.health()).toMatchObject({ consecutiveFailures: 2, lastHttpSuccessAtMs: null, nextFetchAtMs: T + 90_000 });
  });

  it('continues acquisitions with bounded outstanding archive work when R2 never settles, ignoring late completions', async () => {
    let writes = 0, release!: () => void, calls = 0;
    const gate = new Promise<void>(resolve => { release = resolve; });
    setTwinRecordingBucketForTest({ put: async () => { writes++; await gate; return {}; } } as unknown as R2Bucket);
    setTwinUpstreamForTest(async () => new Response(frameAt(T + 10_000 * calls++), { status: 200 }));
    const stub = fresh(); await pinClock(stub, T);
    try {
      await stub.tick();
      expect((await stub.health()).recordingIssue).toBe('timeout');
      await pinClock(stub, T + 10_000); await stub.tick();
      const latest = await stub.health();
      expect(latest).toMatchObject({ sequence: 2, lastAcceptedHeaderSec: (T + 10_000) / 1000, recordingIssue: 'busy', rawRecording: 'skipped' });
      expect(calls).toBe(2);
      expect(writes).toBe(2); // one capture and one compatibility write, no unbounded retained buffers
      release();
      await new Promise(resolve => setTimeout(resolve, 10));
      expect(await stub.health()).toMatchObject({ sequence: latest.sequence, lastAcceptedHeaderSec: latest.lastAcceptedHeaderSec, recordingIssue: 'busy', rawRecording: 'skipped' });
    } finally { release(); }
  });

  it('does not replay an already-flushed pending minute when ageing runs during archival I/O', async () => {
    let callNumber = 0;
    const stamps = [T, T + 70_000, T + 140_000];
    setTwinUpstreamForTest(async () => new Response(frameAt(stamps[Math.min(callNumber++, 2)]), { status: 200 }));
    const stub = fresh(); await pinClock(stub, T); await stub.tick();
    const bands = zagrebBands(T / 1000), key = stopKey('T600', bands.hourBand, bands.dayType);
    await runInDurableObject(stub, async (instance: TwinDO, state) => {
      const pending = emptyHistogram(); pending[1] = 1;
      (instance as unknown as { state: TwinState }).state.pendingLearned.stops[key] = pending;
      markLearnFlushed(state.storage.sql, T);
      let entered!: () => void, release!: () => void;
      const atArchive = new Promise<void>(resolve => { entered = resolve; });
      const gate = new Promise<void>(resolve => { release = resolve; });
      const expected = recordingKey((T + 70_000) / 1000);
      const bucket = (instance as unknown as { env: Env }).env.RECORDINGS!;
      setTwinRecordingBucketForTest({ put: async (...args: Parameters<R2Bucket['put']>) => {
        if (args[0] === expected) { entered(); await gate; }
        return bucket.put(...args);
      } } as unknown as R2Bucket);
      vi.spyOn(instance, 'now').mockReturnValue(T + 70_000);
      const pendingTick = instance.tick(); await atArchive;
      try {
        await instance.publish(); // flushes while this same actor's acquisition awaits archival I/O
        expect(state.storage.sql.exec<{ n: number }>('SELECT n FROM stop_dwell WHERE stop = ? AND band = ? AND daytype = ?', 'T600', bands.hourBand, bands.dayType).one().n).toBe(1);
        expect((instance as unknown as { state: TwinState }).state.pendingLearned.stops[key]).toBeUndefined();
      } finally { release(); }
      await pendingTick;
      vi.spyOn(instance, 'now').mockReturnValue(T + 140_000); await instance.tick();
      expect(state.storage.sql.exec<{ n: number }>('SELECT n FROM stop_dwell WHERE stop = ? AND band = ? AND daytype = ?', 'T600', bands.hourBand, bands.dayType).one().n).toBe(1);
    });
  });

  it('does not replace an accepted frame when an older ageing call resumes after a dependency wait', async () => {
    let calls = 0;
    setTwinUpstreamForTest(async () => new Response(frameAt(calls++ === 0 ? T : T + 25_000), { status: 200 }));
    const stub = fresh(); await pinClock(stub, T); await stub.tick();
    await runInDurableObject(stub, async (instance: TwinDO) => {
      let entered!: () => void, release!: () => void, routeReads = 0;
      const blocked = new Promise<void>(resolve => { entered = resolve; });
      const gate = new Promise<void>(resolve => { release = resolve; });
      setTwinRoutesSourceForTest(async () => { if (++routeReads === 1) { entered(); await gate; } return loadZetRoutes(); });
      vi.spyOn(instance, 'now').mockReturnValue(T + 25_000);
      const olderAge = instance.publish(); await blocked;
      try {
        await instance.tick();
        expect(instance.health().lastAcceptedHeaderSec).toBe((T + 25_000) / 1000);
      } finally { release(); }
      const result = await olderAge;
      expect(result.sourceUpdatedAt).toBe(new Date(T + 25_000).toISOString());
      expect(instance.health().lastAcceptedHeaderSec).toBe((T + 25_000) / 1000);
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
