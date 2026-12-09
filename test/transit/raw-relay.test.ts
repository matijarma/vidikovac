import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Gtfs from 'gtfs-realtime-bindings';
import type { R2Bucket } from '@cloudflare/workers-types';
import { readRawRelay } from '../../worker/transit/raw-relay';

const NOW = Date.UTC(2026, 11, 10, 0, 0, 15);
const SOURCE = 'a'.repeat(64);
const sha = (b: Uint8Array | string) => createHash('sha256').update(b).digest('hex');
function pair(age = 10_000, sequence = 7, headerSec = Math.floor((NOW - age) / 1000)) {
  const attemptedAtMs = NOW - age;
  const date = new Date(attemptedAtMs).toISOString().slice(0, 10).replaceAll('-', '/');
  const id = `zet-rt/capture/${date}/${attemptedAtMs}-${sequence}-${SOURCE}`;
  const raw = Gtfs.transit_realtime.FeedMessage.encode({ header: { gtfsRealtimeVersion: '2.0', timestamp: headerSec }, entity: [] }).finish();
  const receipt: Record<string, unknown> = { version: 1, sourceObjectId: SOURCE, sequence, attemptedAtMs,
    responseAtMs: attemptedAtMs + 1, receivedAtMs: attemptedAtMs + 2, httpStatus: 200, outcome: 'http_success',
    nextFetchAtMs: attemptedAtMs + 10_000, retryAfterAtMs: null, artifactFeedVersion: '000399',
    rawKey: `${id}.pb`, rawBytes: raw.length, rawSha256: sha(raw), rawRecording: 'stored',
    forecastMethod: 'legacy-v0-mixed-mode-feed-clock', extra: { deliberately: 'preserved' } };
  return { id, raw, receipt };
}
type Pair = ReturnType<typeof pair>;
function object(bytes: Uint8Array, size = bytes.byteLength, stream?: ReadableStream<Uint8Array>) {
  return { size, body: stream ?? new ReadableStream<Uint8Array>({ start(c) { c.enqueue(bytes); c.close(); } }) };
}
function fakeBucket(pairs: Pair[] = []) {
  const bodies = new Map<string, () => ReturnType<typeof object> | null>();
  for (const p of pairs) {
    bodies.set(`${p.id}.json`, () => object(new TextEncoder().encode(JSON.stringify(p.receipt, null, 1))));
    bodies.set(`${p.id}.pb`, () => object(p.raw));
  }
  const list = vi.fn(async (_options?: unknown) => ({ objects: [...bodies.keys()].sort().map(key => ({ key, size: 1 })), truncated: false }));
  const get = vi.fn(async (key: string) => bodies.get(key)?.() ?? null);
  const put = vi.fn(() => { throw new Error('relay must never write'); });
  const del = vi.fn(() => { throw new Error('relay must never delete'); });
  return { bucket: { list, get, put, delete: del } as unknown as R2Bucket, list, get, put, del, bodies };
}
beforeEach(() => { vi.useFakeTimers({ now: NOW }); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('existing R2 acquisitions, never another collection', () => {
  it('returns exactly the stored receipt and protobuf, hashes exact receipt bytes and fixes no original clock', async () => {
    const p = pair(), b = fakeBucket([p]);
    const result = await readRawRelay(b.bucket, NOW);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.error);
    expect(result.envelope).toEqual({ version: 1, kind: 'zet-raw-relay', acquisitionId: p.id, receipt: p.receipt,
      receiptSha256: sha(JSON.stringify(p.receipt, null, 1)),
      frame: { encoding: 'base64', data: Buffer.from(p.raw).toString('base64'), rawBytes: p.raw.length, rawSha256: sha(p.raw), sourceHeaderSec: (NOW - 10_000) / 1000 },
      servedAtMs: NOW, freshness: { receiptAgeMs: 9998, sourceAgeMs: 10_000, stale: false } });
    expect(result.etag).toBe(`"${sha(`zet-raw-relay-v1\n${p.id}\n${sha(JSON.stringify(p.receipt, null, 1))}\n${sha(p.raw)}`)}"`);
    expect(b.list).toHaveBeenCalledExactlyOnceWith({ prefix: 'zet-rt/capture/', startAfter: `zet-rt/capture/2026/12/09/${NOW - 180_000}`, limit: 128 });
    expect(b.put).not.toHaveBeenCalled(); expect(b.del).not.toHaveBeenCalled();
  });

  it('uses the newest complete pair, including one across UTC midnight', async () => {
    const newer = pair(5000, 9), older = pair(25_000, 8), b = fakeBucket([older, newer]);
    const r = await readRawRelay(b.bucket, NOW);
    expect(r.ok && r.envelope.acquisitionId).toBe(newer.id);
    expect(b.get.mock.calls.map(x => x[0])).toEqual([`${newer.id}.json`, `${newer.id}.pb`]);
  });

  it('skips processing JSON and a newest upstream304 without pretending it refreshed the previous raw receipt', async () => {
    const old = pair(40_000, 7), newer = pair(5000, 8); Object.assign(newer.receipt, { httpStatus: 304, outcome: 'not_modified', receivedAtMs: null, rawKey: null, rawBytes: 0, rawSha256: null, rawRecording: 'skipped' });
    const b = fakeBucket([old, newer]); b.bodies.delete(`${newer.id}.pb`);
    b.bodies.set(`${newer.id}.processing.json`, () => object(new TextEncoder().encode('{}')));
    const r = await readRawRelay(b.bucket, NOW);
    expect(r.ok && r.envelope.acquisitionId).toBe(old.id);
    expect(r.ok && r.envelope.freshness).toEqual({ receiptAgeMs: 39_998, sourceAgeMs: 40_000, stale: true });
    expect(b.get.mock.calls.some(([key]) => key.endsWith('.processing.json'))).toBe(false);
  });

  it('does not refresh old source time when a new200 receipt carries old source bytes', async () => {
    const p = pair(5000, 7, (NOW - 120_000) / 1000), b = fakeBucket([p]);
    const a = await readRawRelay(b.bucket, NOW);
    await vi.advanceTimersByTimeAsync(10_000);
    const later = await readRawRelay(b.bucket, NOW + 10_000);
    expect(a.ok && a.envelope.freshness).toEqual({ receiptAgeMs: 4998, sourceAgeMs: 120_000, stale: true });
    expect(later.ok && later.envelope.freshness).toEqual({ receiptAgeMs: 14998, sourceAgeMs: 130_000, stale: true });
    expect(a.ok && later.ok && a.etag === later.etag).toBe(true);
  });

  it('falls back from an unfinished raw write and is unavailable after the 180s lookback', async () => {
    const newest = pair(1000, 9), previous = pair(10_000, 8), b = fakeBucket([newest, previous]); b.bodies.delete(`${newest.id}.pb`);
    expect((await readRawRelay(b.bucket, NOW))).toMatchObject({ ok: true, envelope: { acquisitionId: previous.id } });
    await vi.advanceTimersByTimeAsync(181_000);
    expect(await readRawRelay(b.bucket, NOW + 181_000)).toEqual({ ok: false, error: 'relay-no-complete-frame', servedAtMs: NOW + 181_000 });
  });

  it('tries at most three listed receipts even when an older fourth is valid', async () => {
    const ps = [1,2,3,4].map(i => pair(i * 10_000, 10 - i)), b = fakeBucket(ps);
    for (const p of ps.slice(0,3)) b.bodies.delete(`${p.id}.pb`);
    expect(await readRawRelay(b.bucket, NOW)).toMatchObject({ ok: false, error: 'relay-no-complete-frame' });
    expect(b.get).toHaveBeenCalledTimes(6); expect(b.get.mock.calls.some(([key]) => key.startsWith(ps[3].id))).toBe(false);
  });

  it('refuses a truncated listing rather than returning an older pair as latest', async () => {
    const b = fakeBucket([pair()]); b.list.mockResolvedValueOnce({ objects: [], truncated: true });
    expect(await readRawRelay(b.bucket, NOW)).toMatchObject({ ok: false, error: 'relay-window-overflow' });
    expect(b.get).not.toHaveBeenCalled();
  });

  it.each([
    ['sequence mismatch', { sequence: 9 }], ['wrong source object', { sourceObjectId: 'b'.repeat(64) }],
    ['foreign raw key', { rawKey: 'private/recovery/snapshots/secret' }], ['wrong digest', { rawSha256: '0'.repeat(64) }],
    ['wrong length', { rawBytes: 500 }], ['incomplete raw', { rawRecording: 'failed' }],
    ['negative sequence', { sequence: -1 }], ['unknown version', { version: 2 }],
    ['future receipt', { receivedAtMs: NOW + 1 }], ['response after receipt', { responseAtMs: NOW }],
    ['response before attempt', { responseAtMs: NOW - 20_000 }], ['no received clock', { receivedAtMs: null }],
    ['noninteger clock', { responseAtMs: NOW - 9999.5 }], ['wrong outcome', { outcome: 'http_error' }],
  ] as const)('rejects %s without arbitrary key reads', async (_name, changes) => {
    const p = pair(); Object.assign(p.receipt, changes); const b = fakeBucket([p]);
    expect(await readRawRelay(b.bucket, NOW)).toMatchObject({ ok: false, error: 'relay-no-complete-frame' });
    expect(b.get.mock.calls.every(([key]) => key === `${p.id}.json` || key === `${p.id}.pb`)).toBe(true);
  });

  it('rejects a receipt whose key date disagrees with its attempt clock', async () => {
    const p = pair(), b = fakeBucket([p]); const saved = b.bodies.get(`${p.id}.json`)!;
    b.bodies.delete(`${p.id}.json`); b.bodies.set(`${p.id.replace('2026/12/10','2026/12/09')}.json`, saved);
    expect(await readRawRelay(b.bucket, NOW)).toMatchObject({ ok: false, error: 'relay-no-complete-frame' });
  });

  it.each([NOW / 1000 + 1, 0])('rejects unusable source header %s', async header => {
    const b = fakeBucket([pair(5000, 7, header)]);
    expect(await readRawRelay(b.bucket, NOW)).toMatchObject({ ok: false, error: 'relay-no-complete-frame' });
  });

  it('rejects malformed raw protobuf and malformed receipt JSON', async () => {
    const p = pair(); p.raw = new Uint8Array([255]); Object.assign(p.receipt, { rawBytes: 1, rawSha256: sha(p.raw) });
    const b = fakeBucket([p]); expect(await readRawRelay(b.bucket, NOW)).toMatchObject({ ok: false, error: 'relay-no-complete-frame' });
    b.bodies.set(`${p.id}.json`, () => object(new TextEncoder().encode('{')));
    expect(await readRawRelay(b.bucket, NOW)).toMatchObject({ ok: false, error: 'relay-no-complete-frame' });
  });

  it('rejects metadata oversize before opening a body, and actual oversized streams before buffering them', async () => {
    const p = pair(), b = fakeBucket([p]), getReader = vi.fn(() => { throw new Error('must not open oversized body'); });
    b.bodies.set(`${p.id}.json`, () => object(new Uint8Array(), 16385, { getReader } as unknown as ReadableStream<Uint8Array>));
    expect(await readRawRelay(b.bucket, NOW)).toMatchObject({ ok: false }); expect(getReader).not.toHaveBeenCalled();
    const cancel = vi.fn();
    b.bodies.set(`${p.id}.json`, () => object(new Uint8Array(), 16, new ReadableStream({ start(c) { c.enqueue(new Uint8Array(16385)); }, cancel })));
    expect(await readRawRelay(b.bucket, NOW)).toMatchObject({ ok: false }); expect(cancel).toHaveBeenCalledTimes(1);
  });

  it('rejects raw body above 2 MiB from receipt and storage metadata', async () => {
    const p = pair(); p.receipt.rawBytes = 2 * 1024 * 1024 + 1; const b = fakeBucket([p]);
    expect(await readRawRelay(b.bucket, NOW)).toMatchObject({ ok: false }); expect(b.get).toHaveBeenCalledTimes(1);
    p.receipt.rawBytes = p.raw.length;
    const getReader = vi.fn(() => { throw new Error('oversized raw must remain unread'); });
    b.bodies.set(`${p.id}.pb`, () => object(p.raw, 2 * 1024 * 1024 + 1, { getReader } as unknown as ReadableStream<Uint8Array>));
    expect(await readRawRelay(b.bucket, NOW)).toMatchObject({ ok: false }); expect(getReader).not.toHaveBeenCalled();
  });

  it('returns bounded unavailability without leaking a storage exception', async () => {
    expect(await readRawRelay(undefined, NOW)).toEqual({ ok: false, error: 'relay-unavailable', servedAtMs: NOW });
    const b = fakeBucket(); b.list.mockRejectedValueOnce(new Error('credential secret storage detail'));
    expect(await readRawRelay(b.bucket, NOW)).toEqual({ ok: false, error: 'relay-unavailable', servedAtMs: NOW });
  });

  it('ages a frame across the30s boundary during R2 reads without changing its receipt, source clock or ETag', async () => {
    const p = pair(29_000), b = fakeBucket([p]), initial = await readRawRelay(b.bucket, NOW);
    b.get.mockImplementation(async key => {
      if (key.endsWith('.pb')) await new Promise(resolve => setTimeout(resolve, 2000));
      return b.bodies.get(key)?.() ?? null;
    });
    const pending = readRawRelay(b.bucket, NOW);
    await vi.advanceTimersByTimeAsync(2000);
    const result = await pending;
    expect(result).toMatchObject({ ok: true, envelope: { servedAtMs: NOW + 2000, receipt: p.receipt,
      frame: { sourceHeaderSec: (NOW - 29_000) / 1000 }, freshness: { receiptAgeMs: 30_998, sourceAgeMs: 31_000, stale: true } } });
    expect(result.ok && initial.ok && result.etag === initial.etag).toBe(true);
    expect(b.list.mock.calls[1]?.[0]).toEqual({ prefix: 'zet-rt/capture/', startAfter: `zet-rt/capture/2026/12/09/${NOW - 180_000}`, limit: 128 });
  });

  it('refuses a pair that ages outside the180s window while its raw bytes are read', async () => {
    const b = fakeBucket([pair(179_000)]);
    b.get.mockImplementation(async key => {
      if (key.endsWith('.pb')) await new Promise(resolve => setTimeout(resolve, 2000));
      return b.bodies.get(key)?.() ?? null;
    });
    const result = readRawRelay(b.bucket, NOW);
    await vi.advanceTimersByTimeAsync(2000);
    expect(await result).toEqual({ ok: false, error: 'relay-no-complete-frame', servedAtMs: NOW + 2000 });
  });

  it('rechecks future clocks against response time if the wall clock moves backwards during a read', async () => {
    const b = fakeBucket([pair(1000)]);
    b.get.mockImplementation(async key => {
      if (key.endsWith('.pb')) vi.setSystemTime(NOW - 2000);
      return b.bodies.get(key)?.() ?? null;
    });
    expect(await readRawRelay(b.bucket, NOW)).toEqual({ ok: false, error: 'relay-no-complete-frame', servedAtMs: NOW - 2000 });
  });

  it('times out in 3s, stamps the actual failure time, caps stalled calls at two, and late resolution starts no further I/O', async () => {
    const b = fakeBucket([pair()]);
    let resolve!: (v: { objects: { key: string; size: number }[]; truncated: boolean }) => void;
    const stuck = new Promise<{ objects: { key: string; size: number }[]; truncated: boolean }>(r => { resolve = r; });
    b.list.mockImplementation(() => stuck);
    const a = readRawRelay(b.bucket, NOW), c = readRawRelay(b.bucket, NOW);
    await vi.advanceTimersByTimeAsync(3000);
    expect(await a).toEqual({ ok: false, error: 'relay-unavailable', servedAtMs: NOW + 3000 }); expect(await c).toMatchObject({ ok: false });
    expect(await readRawRelay(b.bucket, NOW)).toMatchObject({ ok: false }); expect(b.list).toHaveBeenCalledTimes(2);
    resolve({ objects: [{ key: `${pair().id}.json`, size: 1 }], truncated: false });
    await vi.advanceTimersByTimeAsync(1); expect(b.get).not.toHaveBeenCalled();
    b.list.mockResolvedValue({ objects: [], truncated: false });
    expect(await readRawRelay(b.bucket, NOW)).toMatchObject({ ok: false, error: 'relay-no-complete-frame' });
  });
});
