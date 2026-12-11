import { env, runInDurableObject } from 'cloudflare:test';
import { afterEach, expect, it, vi } from 'vitest';
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import type { TransitRelease } from '../../shared/transit-release';
import type { Env } from '../../worker/env';
import { twinStub, type TwinDO } from '../../worker/do/twin-do';
import { batchKey, decodeRecords } from '../../worker/twin/recording-format';
import { setTwinIndexSourceForTest, setTwinNetworkSourceForTest, setTwinTransitReleaseForTest } from '../../worker/twin/seams';
import { corridorSpec, lonLatOf, syntheticNetwork } from '../motion/synthetic-network';
import { corridorIndex } from '../twin/engine-fixture';
import { frame } from '../twin/frames';

const base = env as unknown as Env;
const at = Date.parse('2030-01-01T00:01:05Z');
const oldReceivedAtMs = at - 2_000;
const header = (at - 6_000) / 1000;
const proto = frame(header, [{ vehicleId: 'relay-tram', tripId: 't1a', routeId: '1', ...lonLatOf({ x: 380, y: 0 }), at: header - 1 }]);
const sha = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex');
const oldObject = 'a'.repeat(64), acquisitionId = `zet-rt/capture/2030/01/01/${at - 3000}-1-${oldObject}`;
const receipt = { version: 1, sourceObjectId: oldObject, sequence: 1, attemptedAtMs: at - 3_000, responseAtMs: at - 2_050,
  receivedAtMs: oldReceivedAtMs, httpStatus: 200, outcome: 'http_success', artifactFeedVersion: 'corridor',
  nextFetchAtMs: at + 7000, retryAfterAtMs: null, rawKey: acquisitionId + '.pb', rawBytes: proto.length, rawSha256: sha(proto), rawRecording: 'stored' };
const receiptSha256 = sha(JSON.stringify(receipt));
const etag = `"${sha(`zet-raw-relay-v1\n${acquisitionId}\n${receiptSha256}\n${receipt.rawSha256}`)}"`;
const relayURL = 'https://zagreb.aningfilm.hr/api/admin/transit/raw/latest';

function relayResponse(status: 200 | 304, servedAtMs: number) {
  const receiptAgeMs = servedAtMs - oldReceivedAtMs, sourceAgeMs = servedAtMs - header * 1000;
  const stale = Math.max(receiptAgeMs, sourceAgeMs) > 30_000;
  const headers = { etag, 'content-type': 'application/json', 'x-kajima-acquisition-id': acquisitionId,
    'x-kajima-raw-sha256': receipt.rawSha256, 'x-kajima-receipt-sha256': receiptSha256, 'x-kajima-received-at-ms': String(oldReceivedAtMs),
    'x-kajima-source-header-sec': String(header), 'x-kajima-served-at-ms': String(servedAtMs), 'x-kajima-receipt-age-ms': String(receiptAgeMs),
    'x-kajima-source-age-ms': String(sourceAgeMs), 'x-kajima-frame-stale': String(stale) };
  const body = { version: 1, kind: 'zet-raw-relay', acquisitionId, receipt, receiptSha256,
    frame: { encoding: 'base64', rawSha256: receipt.rawSha256, rawBytes: proto.length, sourceHeaderSec: header, data: Buffer.from(proto).toString('base64') },
    servedAtMs, freshness: { receiptAgeMs, sourceAgeMs, stale } };
  return new Response(status === 200 ? JSON.stringify(body) : null, { status, headers });
}

afterEach(() => {
  vi.restoreAllMocks();
  setTwinIndexSourceForTest(null);
  setTwinNetworkSourceForTest(null);
  setTwinTransitReleaseForTest(null);
});

async function configure(name: string, feedVersion = 'corridor', source = 'old-raw-relay') {
  const graph = syntheticNetwork(corridorSpec());
  const index = corridorIndex(graph, [{ tripId: 't1a', pathId: '1_0' }]);
  setTwinIndexSourceForTest(async () => index);
  setTwinNetworkSourceForTest(async () => graph);
  setTwinTransitReleaseForTest(async () => ({ mode: 'release', release: { feedVersion, graphHash: graph.graphHash,
    releaseId: `${feedVersion}-0123456789abcdef` } as TransitRelease }));
  let now = at;
  const stub = twinStub(base, name);
  await runInDurableObject(stub, (instance: TwinDO) => {
    const object = instance as unknown as { env: Env };
    object.env = { ...object.env, APP_ENV: 'production', ZET_ACQUISITION_SOURCE: source,
      ZET_RELAY_ACCESS_CLIENT_ID: 'fixture.access', ZET_RELAY_ACCESS_CLIENT_SECRET: 'synthetic-secret' } as Env;
    vi.spyOn(instance, 'now').mockImplementation(() => now);
    expect(instance.setAcquisition(true, source === 'old-raw-relay' ? source : undefined)).toEqual({ on: source === 'old-raw-relay' });
  });
  return { stub, clock: (next: number) => { now = next; } };
}

it('keeps the live input relay-only, preserves source time on 304, and archives original and new clocks separately', async () => {
  const requests: { url: string; tag: string | null }[] = [];
  const now = [at, at + 10_000, at + 30_000];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = typeof input === 'string' ? input : input.toString();
    requests.push({ url, tag: new Headers(init?.headers).get('if-none-match') });
    // Use workerd's Request parser, not only a mocked fetch. The edge runtime does not implement 'error'.
    expect(new Request(url, init).redirect).toBe('manual');
    if (requests.length > now.length) return new Response(null, { status: 503 });
    return relayResponse(requests.length === 1 ? 200 : 304, now[requests.length - 1]!);
  });
  const { stub, clock } = await configure('production-relay-matched');
  expect((await stub.tick()).outcome).toBe('ok');
  expect((await stub.publish()).items.some((item) => item.id === 'vehicle:relay-tram')).toBe(true);
  clock(at + 10_000);
  expect((await stub.tick()).outcome).toBe('unchanged');
  expect(await stub.health()).toMatchObject({ lastHttpSuccessAtMs: oldReceivedAtMs, lastReceivedAtMs: at, lastAcceptedHeaderSec: header, lastHttpStatus: 304 });
  clock(at + 30_000);
  expect((await stub.tick()).outcome).toBe('error');
  expect(await stub.health()).toMatchObject({ lastHttpSuccessAtMs: oldReceivedAtMs, lastAcceptedHeaderSec: header });
  clock(Date.parse('2030-01-01T00:02:05Z'));
  await runInDurableObject(stub, (instance: TwinDO) => instance.alarm());
  const object = await base.RECORDINGS!.get(batchKey(at, 1));
  const records = decodeRecords(gunzipSync(new Uint8Array(await object!.arrayBuffer())));
  expect(records[0]!.entry.receipt).toMatchObject({ acquisitionSource: 'old-raw-relay', receivedAtMs: at,
    relay: { originalReceipt: receipt, originalReceiptSha256: receiptSha256, servedAtMs: at, sourceHeaderSec: header } });
  expect([...records[0]!.raw]).toEqual([...proto]);
  expect(requests.slice(0, 3)).toEqual([{ url: relayURL, tag: null }, { url: relayURL, tag: etag }, { url: relayURL, tag: etag }]);
  expect(requests.every(({ url }) => url === relayURL)).toBe(true);
});

it('requires explicit direct-source enable and uses only fixed ZET with no Access headers', async () => {
  const captured: Request[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    captured.push(request);
    return new Response(proto, { headers: { etag: '"direct-1"' } });
  });
  const { stub, clock } = await configure('production-direct-source', 'corridor', 'direct-zet');
  expect((await stub.tick()).outcome).toBe('deferred');
  expect(captured).toHaveLength(0);
  await runInDurableObject(stub, (instance) => {
    const object = instance as unknown as { env: Env };
    object.env = { ...object.env, ZET_RT_URL: 'https://invalid.example/replay' } as Env;
    const set = instance.setAcquisition.bind(instance) as (on: boolean, source: string) => { on: boolean };
    expect(set(true, 'old-raw-relay')).toEqual({ on: false });
    expect(set(true, 'direct-zet')).toEqual({ on: true });
  });
  expect((await stub.tick()).outcome).toBe('ok');
  expect(await stub.health()).toMatchObject({ acquisitionSource: 'direct-zet', acquisitionEnabled: true, lastAcceptedHeaderSec: header });
  expect(captured[0]!.url).toBe('https://www.zet.hr/gtfs-rt-protobuf');
  expect(captured[0]!.redirect).toBe('manual');
  expect(captured[0]!.headers.get('if-none-match')).toBeNull();
  expect(captured[0]!.headers.has('cf-access-client-id')).toBe(false);
  expect(captured[0]!.headers.has('cf-access-client-secret')).toBe(false);
  clock(at + 10_000);
  expect((await stub.tick()).outcome).toBe('unchanged');
  expect(captured[1]!.headers.get('if-none-match')).toBe('"direct-1"');
});

it('will not accept a raw frame under a different deployed schedule release', async () => {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async () => relayResponse(200, at));
  const { stub } = await configure('production-relay-mismatch', 'another-feed');
  expect((await stub.tick()).outcome).toBe('stale_index');
  expect((await stub.publish()).items).toEqual([]);
  expect((await stub.health()).lastAcceptedHeaderSec).toBeNull();
});
