// During coexistence only OLD collects from ZET. This private client reads an
// already-acquired frame; it cannot start a poll on OLD or discover another origin.
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { parseRetryAfter, UpstreamError } from '../feed/http';
import { decodeFeed } from './feed-decode';
import { acquisitionBase } from './record';

const ENDPOINT = 'https://zagreb.aningfilm.hr/api/admin/transit/raw/latest';
const RAW_LIMIT = 2 * 1024 * 1024;
const WIRE_LIMIT = 3 * 1024 * 1024;
const RECEIPT_LIMIT = 16 * 1024;
const MAX_AGE_MS = 30_000;
const LOOKBACK_MS = 180_000;
const TIMEOUT_MS = 5_000;
const HEX = /^[0-9a-f]{64}$/;
const sha = (value: string | Uint8Array): string => createHash('sha256').update(value).digest('hex');
type Bag = Record<string, unknown>;
const bag = (value: unknown): value is Bag => typeof value === 'object' && value !== null && !Array.isArray(value);
const stamp = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
const digest = (value: unknown): value is string => typeof value === 'string' && HEX.test(value);
const credential = (value: unknown): value is string => typeof value === 'string' && /^[!-~]{1,1024}$/.test(value);

type Credentials = { ZET_RELAY_ACCESS_CLIENT_ID?: string; ZET_RELAY_ACCESS_CLIENT_SECRET?: string };
export function rawRelayConfigured(env: Credentials): env is Required<Credentials> {
  return credential(env.ZET_RELAY_ACCESS_CLIENT_ID) && credential(env.ZET_RELAY_ACCESS_CLIENT_SECRET);
}

/** The old receipt (never rewritten to NEW’s clocks) and the independent relay envelope clocks. Private recording only. */
export interface RelayProvenance {
  acquisitionId: string;
  originalReceipt: Bag & { attemptedAtMs: number; receivedAtMs: number; artifactFeedVersion: string };
  originalReceiptSha256: string;
  sourceHeaderSec: number;
  servedAtMs: number;
}

export interface RelayRead {
  status: 200 | 304;
  etag: string;
  provenance: RelayProvenance;
  responseAtMs: number;
  receivedAtMs: number;
  usableUntilMs: number;
  fresh: boolean;
  bytes?: Uint8Array<ArrayBuffer>;
  decoded?: ReturnType<typeof decodeFeed>;
}

type Verified = Omit<RelayRead, 'fresh' | 'bytes' | 'decoded' | 'responseAtMs' | 'receivedAtMs' | 'status'> & { rawSha256: string };

// Cloudflare can add W/ when compressing the response. Only the exact digest is accepted either way.
const sameValidator = (actual: string | null, expected: string): boolean => actual === expected || actual === `W/${expected}`;

class RelayError extends Error {}
function fail(reason: string): never { throw new RelayError('relay ' + reason); }

async function readJson(response: Response, signal: AbortSignal): Promise<unknown> {
  const length = response.headers.get('content-length');
  if (length !== null && (!/^\d+$/.test(length) || Number(length) > WIRE_LIMIT)) fail('body too large');
  if (!response.body || response.headers.get('content-type')?.split(';')[0]?.trim() !== 'application/json') fail('unexpected body');
  const reader = response.body.getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', cancel, { once: true });
  let size = 0;
  const chunks: Uint8Array[] = [];
  try {
    for (;;) {
      signal.throwIfAborted();
      const { value, done } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      size += value.byteLength;
      if (size > WIRE_LIMIT) fail('body too large');
      chunks.push(value);
    }
    try { return JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(Buffer.concat(chunks, size))); }
    catch { return fail('invalid JSON'); }
  } finally {
    signal.removeEventListener('abort', cancel);
    cancel();
    reader.releaseLock();
  }
}

function verifyClocks(headers: Headers, provenance: RelayProvenance, rawSha256: string): void {
  const { acquisitionId, originalReceipt, originalReceiptSha256, sourceHeaderSec, servedAtMs } = provenance;
  const receiptAge = servedAtMs - originalReceipt.receivedAtMs;
  const sourceAge = servedAtMs - sourceHeaderSec * 1000;
  if (!stamp(servedAtMs) || receiptAge < 0 || receiptAge > LOOKBACK_MS || sourceAge < 0) fail('invalid source clocks');
  const expected = {
    'acquisition-id': acquisitionId, 'raw-sha256': rawSha256, 'receipt-sha256': originalReceiptSha256,
    'received-at-ms': String(originalReceipt.receivedAtMs), 'source-header-sec': String(sourceHeaderSec), 'served-at-ms': String(servedAtMs),
    'receipt-age-ms': String(receiptAge), 'source-age-ms': String(sourceAge), 'frame-stale': String(Math.max(receiptAge, sourceAge) > MAX_AGE_MS),
  };
  for (const [header, value] of Object.entries(expected)) if (headers.get(`x-kajima-${header}`) !== value) fail('inconsistent response identity or clocks');
}

function verifyPair(body: unknown, headers: Headers): Verified & Pick<RelayRead, 'bytes' | 'decoded'> {
  if (!bag(body) || body.version !== 1 || body.kind !== 'zet-raw-relay' || !bag(body.receipt) || !bag(body.frame)
    || !bag(body.freshness) || !digest(body.receiptSha256) || !stamp(body.servedAtMs)) fail('invalid envelope');
  const receipt = body.receipt;
  if (Buffer.byteLength(JSON.stringify(receipt)) > RECEIPT_LIMIT) fail('receipt too large');
  if (receipt.version !== 1 || typeof receipt.sourceObjectId !== 'string' || !HEX.test(receipt.sourceObjectId) || !stamp(receipt.sequence)
    || !stamp(receipt.attemptedAtMs) || !stamp(receipt.responseAtMs) || !stamp(receipt.receivedAtMs)
    || receipt.attemptedAtMs > receipt.responseAtMs || receipt.responseAtMs > receipt.receivedAtMs
    || receipt.httpStatus !== 200 || receipt.outcome !== 'http_success' || receipt.rawRecording !== 'stored'
    || typeof receipt.artifactFeedVersion !== 'string' || !/^[A-Za-z0-9_-]{1,40}$/.test(receipt.artifactFeedVersion)) fail('invalid receipt');
  const acquisitionId = acquisitionBase({ sourceObjectId: receipt.sourceObjectId, sequence: receipt.sequence, attemptedAtMs: receipt.attemptedAtMs });
  if (body.acquisitionId !== acquisitionId || receipt.rawKey !== `${acquisitionId}.pb`) fail('invalid acquisition identity');
  const { rawSha256, rawBytes, sourceHeaderSec, data } = body.frame;
  if (body.frame.encoding !== 'base64' || typeof data !== 'string' || !stamp(rawBytes) || rawBytes > RAW_LIMIT
    || data.length !== 4 * Math.ceil(rawBytes / 3) || receipt.rawBytes !== rawBytes || !digest(rawSha256)
    || rawSha256 !== receipt.rawSha256 || !stamp(sourceHeaderSec) || !stamp(sourceHeaderSec * 1000)) fail('invalid frame');
  // The upstream hashes its exact stored receipt bytes; JSON reserialization here cannot reproduce that hash.
  // Authenticate the relay, bind its receipt-hash claim to the strong validator, and verify the actual frame bytes.
  const etag = `"${sha(`zet-raw-relay-v1\n${acquisitionId}\n${body.receiptSha256}\n${rawSha256}`)}"`;
  if (!sameValidator(headers.get('etag'), etag)) fail('invalid etag');
  const provenance: RelayProvenance = { acquisitionId, originalReceipt: receipt as RelayProvenance['originalReceipt'],
    originalReceiptSha256: body.receiptSha256, sourceHeaderSec, servedAtMs: body.servedAtMs };
  verifyClocks(headers, provenance, rawSha256);
  const receiptAge = body.servedAtMs - receipt.receivedAtMs, sourceAge = body.servedAtMs - sourceHeaderSec * 1000;
  if (body.freshness.receiptAgeMs !== receiptAge || body.freshness.sourceAgeMs !== sourceAge
      || body.freshness.stale !== (Math.max(receiptAge, sourceAge) > MAX_AGE_MS)) fail('inconsistent envelope freshness');
  const decodedBytes = Buffer.from(data, 'base64');
  if (decodedBytes.length !== rawBytes || decodedBytes.toString('base64') !== data || sha(decodedBytes) !== rawSha256) fail('invalid raw digest or encoding');
  const bytes = new Uint8Array(decodedBytes);
  let decoded: ReturnType<typeof decodeFeed>;
  try { decoded = decodeFeed(bytes); } catch { return fail('invalid protobuf'); }
  if (decoded.headerTs !== sourceHeaderSec) fail('protobuf source clock mismatch');
  return { etag, provenance, rawSha256, usableUntilMs: Math.min(receipt.receivedAtMs, sourceHeaderSec * 1000) + MAX_AGE_MS, bytes, decoded };
}

/** Single validator cache per collector life: never retain a second raw-frame buffer to handle 304. */
export class RawRelay {
  private cached: Verified | null = null;

  async read(env: Credentials, etag: string | null, now: () => number, get: typeof fetch = fetch): Promise<RelayRead> {
    if (!rawRelayConfigured(env)) fail('identity not configured');
    const known = etag && etag === this.cached?.etag ? this.cached : null;
    const attemptedAtMs = now();
    const signal = AbortSignal.timeout(TIMEOUT_MS);
    const requestHeaders = new Headers({ accept: 'application/json', 'cf-access-client-id': env.ZET_RELAY_ACCESS_CLIENT_ID,
      'cf-access-client-secret': env.ZET_RELAY_ACCESS_CLIENT_SECRET });
    if (known) requestHeaders.set('if-none-match', known.etag);
    let response: Response | undefined;
    let responseAtMs: number;
    let pair: Verified & Pick<RelayRead, 'bytes' | 'decoded'>;
    try {
      // Workers only supports 'follow' and 'manual'. Never follow with the scoped OLD identity:
      // handle redirects as unsuccessful HTTP statuses below without reading their Location.
      response = await get(ENDPOINT, { method: 'GET', redirect: 'manual', cache: 'no-store', headers: requestHeaders, signal });
      responseAtMs = now();
      if (response.redirected || (response.url && response.url !== ENDPOINT)) fail('unexpected origin');
      if (response.status !== 200 && response.status !== 304) {
        throw new UpstreamError('relay HTTP ' + response.status, { kind: 'http', status: response.status,
          retryAfterAtMs: parseRetryAfter(response.headers.get('retry-after'), responseAtMs), attemptedAtMs, receivedAtMs: responseAtMs });
      }
      if (response.status === 304) {
        if (!known || !sameValidator(response.headers.get('etag'), known.etag)) fail('validator mismatch');
        const rawServedAt = response.headers.get('x-kajima-served-at-ms');
        const servedAtMs = rawServedAt !== null && /^\d+$/.test(rawServedAt) ? Number(rawServedAt) : NaN;
        if (servedAtMs < known.provenance.servedAtMs) fail('response clock regressed');
        pair = { ...known, provenance: { ...known.provenance, servedAtMs } };
        verifyClocks(response.headers, pair.provenance, pair.rawSha256);
      } else {
        pair = verifyPair(await readJson(response, signal), response.headers);
        const prev = this.cached;
        if (prev && (pair.provenance.originalReceipt.attemptedAtMs < prev.provenance.originalReceipt.attemptedAtMs
          || pair.provenance.sourceHeaderSec < prev.provenance.sourceHeaderSec)) fail('acquisition regressed');
      }
      signal.throwIfAborted();
    } catch (error) {
      // Never include a fetcher's exception/headers/body (may carry a credential or Access page) in logs.
      if (error instanceof UpstreamError || error instanceof RelayError) throw error;
      throw new UpstreamError(signal.aborted ? 'relay timeout' : 'relay request failed', { kind: signal.aborted ? 'timeout' : 'network',
        status: null, retryAfterAtMs: null, attemptedAtMs, receivedAtMs: now() });
    } finally {
      if (response?.body && !response.bodyUsed) void response.body.cancel().catch(() => {});
    }
    const receivedAtMs = now();
    if (pair.provenance.originalReceipt.receivedAtMs > receivedAtMs || pair.provenance.sourceHeaderSec * 1000 > receivedAtMs
      || pair.provenance.servedAtMs > receivedAtMs + 2_000) fail('future relay evidence');
    const { bytes, decoded, ...metadata } = pair;
    this.cached = metadata;
    return { ...metadata, status: response.status as 200 | 304, responseAtMs, receivedAtMs,
      fresh: Math.max(receivedAtMs, metadata.provenance.servedAtMs) <= metadata.usableUntilMs, bytes, decoded };
  }
}
