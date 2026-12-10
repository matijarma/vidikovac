import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { RawRelay, rawRelayConfigured } from '../../worker/twin/raw-relay';
import { frame } from '../twin/frames';

const url = 'https://zagreb.aningfilm.hr/api/admin/transit/raw/latest';
const creds = { ZET_RELAY_ACCESS_CLIENT_ID: 'synthetic.access', ZET_RELAY_ACCESS_CLIENT_SECRET: 'synthetic-secret' };
const time = Date.parse('2026-12-09T21:00:00Z');
const sourceId = 'a'.repeat(64);
const digest = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');

function capture(at = time - 5_000, sequence = 1) {
  const acquisitionId = `zet-rt/capture/2026/12/09/${at}-${sequence}-${sourceId}`;
  const sourceHeaderSec = Math.floor((at - 1_000) / 1000);
  const bytes = frame(sourceHeaderSec, []);
  const rawSha256 = digest(bytes);
  const receipt = { version: 1, sourceObjectId: sourceId, sequence, attemptedAtMs: at, responseAtMs: at + 500,
    receivedAtMs: at + 1000, rawKey: acquisitionId + '.pb', rawBytes: bytes.byteLength, rawSha256,
    rawRecording: 'stored', httpStatus: 200, outcome: 'http_success', artifactFeedVersion: '000399',
    nextFetchAtMs: at + 10_000, retryAfterAtMs: null, retainedProperty: 'original' };
  const receiptSha256 = digest(JSON.stringify(receipt, null, 2));
  const etag = `"${digest(`zet-raw-relay-v1\n${acquisitionId}\n${receiptSha256}\n${rawSha256}`)}"`;
  function envelope(servedAtMs: number) {
    const receiptAgeMs = servedAtMs - receipt.receivedAtMs;
    const sourceAgeMs = servedAtMs - sourceHeaderSec * 1000;
    return { version: 1, kind: 'zet-raw-relay', acquisitionId, receipt: { ...receipt }, receiptSha256,
      frame: { encoding: 'base64', data: Buffer.from(bytes).toString('base64'), rawBytes: bytes.byteLength, rawSha256, sourceHeaderSec },
      servedAtMs, freshness: { receiptAgeMs, sourceAgeMs, stale: Math.max(receiptAgeMs, sourceAgeMs) > 30_000 } };
  }
  function answer(status: 200 | 304, servedAtMs = time, edit?: (body: ReturnType<typeof envelope>) => void) {
    const body = envelope(servedAtMs);
    const headers = {
      'content-type': 'application/json', etag, 'x-kajima-acquisition-id': acquisitionId, 'x-kajima-raw-sha256': rawSha256,
      'x-kajima-receipt-sha256': receiptSha256, 'x-kajima-received-at-ms': String(receipt.receivedAtMs),
      'x-kajima-source-header-sec': String(sourceHeaderSec), 'x-kajima-served-at-ms': String(servedAtMs),
      'x-kajima-receipt-age-ms': String(body.freshness.receiptAgeMs), 'x-kajima-source-age-ms': String(body.freshness.sourceAgeMs),
      'x-kajima-frame-stale': String(body.freshness.stale),
    };
    edit?.(body);
    return new Response(status === 304 ? null : JSON.stringify(body), { status, headers });
  }
  return { acquisitionId, receipt, receiptSha256, sourceHeaderSec, bytes, etag, answer };
}

describe('the production raw relay client', () => {
  it('requests only the fixed OLD endpoint using the relay identity, and keeps original evidence separate from receipt/issuance clocks', async () => {
    const source = capture();
    const get = vi.fn(async () => source.answer(200));
    const relay = new RawRelay();
    const result = await relay.read(creds, source.etag, () => time + 400, get);
    expect(get).toHaveBeenCalledOnce();
    const [target, init] = (get.mock.calls as unknown as [string, RequestInit][])[0]!;
    expect(target).toBe(url);
    expect(init).toMatchObject({ method: 'GET', redirect: 'manual' });
    const headers = new Headers(init.headers);
    expect(headers.get('cf-access-client-id')).toBe('synthetic.access');
    expect(headers.get('cf-access-client-secret')).toBe('synthetic-secret');
    expect(headers.has('if-none-match')).toBe(false); // A checkpoint tag alone isn't a verified cached pair.
    expect(result).toMatchObject({ status: 200, etag: source.etag, receivedAtMs: time + 400, usableUntilMs: time + 24_000,
      provenance: { originalReceipt: source.receipt, originalReceiptSha256: source.receiptSha256, acquisitionId: source.acquisitionId,
        sourceHeaderSec: source.sourceHeaderSec, servedAtMs: time } });
    expect(result.bytes).toEqual(new Uint8Array(source.bytes));
    expect(result.decoded?.headerTs).toBe(source.sourceHeaderSec);
  });

  it('accepts a Cloudflare-compressed representation only when its weakened validator still binds the exact evidence', async () => {
    const source = capture();
    const old = source.answer(200);
    old.headers.set('etag', 'W/' + source.etag);
    const relay = new RawRelay();
    expect((await relay.read(creds, null, () => time, async () => old)).etag).toBe(source.etag);
    const forged = source.answer(304);
    forged.headers.set('etag', 'W/"' + '1'.repeat(64) + '"');
    await expect(relay.read(creds, source.etag, () => time, async () => forged)).rejects.toThrow('relay validator mismatch');
  });

  it('304 reuses original clocks only with a known matching pair and ages out even if the relay responds', async () => {
    const source = capture();
    let now = time;
    const get = vi.fn<typeof fetch>();
    get.mockResolvedValueOnce(source.answer(200)).mockResolvedValueOnce(source.answer(304, time + 10_000))
      .mockResolvedValueOnce(source.answer(304, time + 24_000));
    const relay = new RawRelay();
    await relay.read(creds, null, () => now, get);
    now += 10_000;
    const unchanged = await relay.read(creds, source.etag, () => now, get);
    expect(new Headers(get.mock.calls[1]![1]!.headers).get('if-none-match')).toBe(source.etag);
    expect(unchanged).toMatchObject({ status: 304, fresh: true,
      provenance: { originalReceipt: source.receipt, sourceHeaderSec: source.sourceHeaderSec, servedAtMs: now } });
    expect(unchanged.bytes).toBeUndefined();
    now = time + 24_001; // One ms past source expiry locally despite the relay's fresh bit at transmission.
    expect(await relay.read(creds, source.etag, () => now, get)).toMatchObject({ status: 304, fresh: false });
    await expect(new RawRelay().read(creds, source.etag, () => now, async () => source.answer(304)))
      .rejects.toThrow('relay validator mismatch');
  });

  it('does not send credentials for an absent, incomplete or invalid configured identity', async () => {
    const get = vi.fn<typeof fetch>();
    for (const config of [{}, { ZET_RELAY_ACCESS_CLIENT_ID: 'id' }, { ...creds, ZET_RELAY_ACCESS_CLIENT_SECRET: 'bad\nvalue' }]) {
      expect(rawRelayConfigured(config)).toBe(false);
      await expect(new RawRelay().read(config, null, () => time, get)).rejects.toThrow('relay identity not configured');
    }
    expect(get).not.toHaveBeenCalled();
  });

  it('rejects redirects and never follows or retries after an Access or relay failure', async () => {
    for (const status of [301, 302, 303, 307, 308, 401, 403, 503]) {
      const get = vi.fn(async () => new Response(null, { status, headers: { location: 'https://elsewhere.test/', 'retry-after': '10' } }));
      await expect(new RawRelay().read(creds, null, () => time, get)).rejects.toMatchObject({ status, retryAfterAtMs: time + 10_000 });
      expect(get).toHaveBeenCalledOnce();
    }
  });

  it.each([
    ['digest mismatch', (b: any) => { b.frame.data = Buffer.alloc(b.frame.rawBytes).toString('base64'); }],
    ['foreign receipt sibling', (b: any) => { b.receipt.rawKey = '../private/file.pb'; }],
    ['unknown receipt format', (b: any) => { b.receipt.version = 2; }],
    ['forged clock', (b: any) => { b.receipt.receivedAtMs = b.servedAtMs + 1; }],
    ['inconsistent freshness', (b: any) => { b.freshness.stale = !b.freshness.stale; }],
    ['oversized receipt', (b: any) => { b.receipt.newField = 'a'.repeat(16 * 1024); }],
    ['invalid base64', (b: any) => { b.frame.data = '!!!!'; }],
    ['oversized raw declaration', (b: any) => { b.frame.rawBytes = 2 * 1024 * 1024 + 1; }],
  ] as const)('rejects %s before accepting raw evidence', async (_case, edit) => {
    await expect(new RawRelay().read(creds, null, () => time, async () => capture().answer(200, time, edit)))
      .rejects.toThrow('relay');
  });

  it('does not accept a regressing acquisition or a different receipt on a 304', async () => {
    const relay = new RawRelay();
    const source = capture();
    await relay.read(creds, null, () => time, async () => source.answer(200));
    await expect(relay.read(creds, null, () => time, async () => capture(time - 6_000).answer(200)))
      .rejects.toThrow('relay acquisition regressed');
    await expect(relay.read(creds, source.etag, () => time, async () => capture(time - 4_000, 2).answer(304)))
      .rejects.toThrow('relay validator mismatch');
  });

  it('caps actual streamed bytes even when no Content-Length is present', async () => {
    const stream = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new Uint8Array(3 * 1024 * 1024 + 1)); c.close(); } });
    await expect(new RawRelay().read(creds, null, () => time, async () => new Response(stream, { headers: { 'content-type': 'application/json' } })))
      .rejects.toThrow('relay body too large');
  });
});
