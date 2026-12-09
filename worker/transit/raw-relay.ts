import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import type { R2Bucket } from '@cloudflare/workers-types';
import { decodeFeed } from '../twin/feed-decode';

const PREFIX = 'zet-rt/capture/';
const LOOKBACK_MS = 180_000, FRESH_MS = 30_000, BUDGET_MS = 3_000;
const LIST_LIMIT = 128, CANDIDATES = 3, MAX_PENDING = 2;
const RECEIPT_LIMIT = 16 * 1024, RAW_LIMIT = 2 * 1024 * 1024, WIRE_LIMIT = 3 * 1024 * 1024;
const DIGEST = /^[a-f0-9]{64}$/;
const RECEIPT_KEY = /^zet-rt\/capture\/(\d{4}\/\d{2}\/\d{2})\/(\d{1,16})-(\d{1,16})-([a-f0-9]{64})\.json$/;
let pending = 0;

interface StoredReceipt extends Record<string, unknown> {
  version: 1; sourceObjectId: string; sequence: number;
  attemptedAtMs: number; responseAtMs: number; receivedAtMs: number;
  httpStatus: 200; outcome: 'http_success'; nextFetchAtMs: number; retryAfterAtMs: number | null;
  artifactFeedVersion: string; rawKey: string; rawBytes: number; rawSha256: string; rawRecording: 'stored';
}
export interface RawRelayEnvelope {
  version: 1;
  kind: 'zet-raw-relay';
  acquisitionId: string;
  receipt: StoredReceipt;
  receiptSha256: string;
  frame: { encoding: 'base64'; data: string; rawBytes: number; rawSha256: string; sourceHeaderSec: number };
  servedAtMs: number;
  freshness: { receiptAgeMs: number; sourceAgeMs: number; stale: boolean };
}
export type RawRelayError = 'relay-unavailable' | 'relay-no-complete-frame' | 'relay-window-overflow';
export type RawRelayRead = { ok: true; envelope: RawRelayEnvelope; etag: string }
  | { ok: false; error: RawRelayError; servedAtMs: number };

class InvalidPair extends Error {}
class Unavailable extends Error {}
interface Budget { until: number; expired: boolean }
const digest = (bytes: Uint8Array | string): string => createHash('sha256').update(bytes).digest('hex');
const stamp = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0;
function check(budget: Budget): void {
  if (budget.expired || Date.now() >= budget.until) throw new Unavailable();
}
function utcDay(ms: number): string { return new Date(ms).toISOString().slice(0, 10).replaceAll('-', '/'); }
function failure(error: RawRelayError): RawRelayRead { return { ok: false, error, servedAtMs: Date.now() }; }

/** Reads at most the declared capped size. No arrayBuffer/text allocation on untrusted metadata. */
async function readObject(bucket: R2Bucket, key: string, maxBytes: number, budget: Budget): Promise<Uint8Array> {
  check(budget);
  const value = await bucket.get(key);
  // Keep this request's concurrency slot until any late body cancellation settles.
  if (budget.expired || Date.now() >= budget.until) {
    if (value) await value.body.cancel().catch(() => undefined);
    throw new Unavailable();
  }
  if (!value) throw new InvalidPair();
  if (!stamp(value.size) || value.size === 0 || value.size > maxBytes) {
    await value.body.cancel().catch(() => undefined);
    throw new InvalidPair();
  }
  const reader = value.body.getReader();
  const bytes = new Uint8Array(value.size);
  let size = 0, done = false;
  try {
    while (true) {
      check(budget);
      const chunk = await reader.read();
      check(budget);
      if (chunk.done) { done = true; break; }
      if (!(chunk.value instanceof Uint8Array) || chunk.value.byteLength > bytes.length - size) throw new InvalidPair();
      bytes.set(chunk.value, size); size += chunk.value.byteLength;
    }
    if (size !== value.size) throw new InvalidPair();
    return bytes;
  } finally {
    if (!done) await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

function validateReceipt(value: unknown, id: string, nowMs: number): StoredReceipt {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new InvalidPair();
  const r = value as Record<string, unknown>;
  if (r.version !== 1 || typeof r.sourceObjectId !== 'string' || !DIGEST.test(r.sourceObjectId)
    || !stamp(r.sequence) || r.sequence < 1 || !stamp(r.attemptedAtMs) || !stamp(r.responseAtMs) || !stamp(r.receivedAtMs)
    || r.attemptedAtMs > r.responseAtMs || r.responseAtMs > r.receivedAtMs || r.receivedAtMs > nowMs
    || r.attemptedAtMs < nowMs - LOOKBACK_MS || r.receivedAtMs < nowMs - LOOKBACK_MS
    || r.httpStatus !== 200 || r.outcome !== 'http_success' || r.rawRecording !== 'stored'
    || !stamp(r.nextFetchAtMs) || !(r.retryAfterAtMs === null || stamp(r.retryAfterAtMs))
    || typeof r.artifactFeedVersion !== 'string' || !r.artifactFeedVersion || r.artifactFeedVersion.length > 80
    || !stamp(r.rawBytes) || r.rawBytes === 0 || r.rawBytes > RAW_LIMIT
    || typeof r.rawSha256 !== 'string' || !DIGEST.test(r.rawSha256) || r.rawKey !== `${id}.pb`) throw new InvalidPair();
  if (id !== `${PREFIX}${utcDay(r.attemptedAtMs)}/${r.attemptedAtMs}-${r.sequence}-${r.sourceObjectId}`) throw new InvalidPair();
  return r as StoredReceipt;
}

async function readExisting(bucket: R2Bucket, nowMs: number, budget: Budget): Promise<RawRelayRead> {
  const cutoff = Math.max(0, nowMs - LOOKBACK_MS);
  check(budget);
  const listing = await bucket.list({ prefix: PREFIX, startAfter: `${PREFIX}${utcDay(cutoff)}/${cutoff}`, limit: LIST_LIMIT });
  check(budget);
  if (listing.truncated || listing.objects.length > LIST_LIMIT) return failure('relay-window-overflow');
  const candidates = listing.objects.flatMap(o => {
    const match = RECEIPT_KEY.exec(o.key), at = match ? Number(match[2]) : NaN;
    return stamp(at) && at >= cutoff && at <= nowMs ? [{ key: o.key, at }] : [];
  }).sort((a, b) => b.at - a.at || b.key.localeCompare(a.key)).slice(0, CANDIDATES);
  let storageError = false;
  for (const candidate of candidates) {
    check(budget);
    try {
      const id = candidate.key.slice(0, -5);
      const receiptBytes = await readObject(bucket, candidate.key, RECEIPT_LIMIT, budget);
      let value: unknown;
      try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(receiptBytes)); }
      catch { throw new InvalidPair(); }
      const receipt = validateReceipt(value, id, nowMs);
      const raw = await readObject(bucket, receipt.rawKey, RAW_LIMIT, budget);
      if (raw.byteLength !== receipt.rawBytes || digest(raw) !== receipt.rawSha256) throw new InvalidPair();
      let header: number | null;
      try { header = decodeFeed(raw).headerTs; } catch { throw new InvalidPair(); }
      if (!stamp(header) || header === 0 || !Number.isSafeInteger(header * 1000) || header * 1000 > nowMs) throw new InvalidPair();
      const receiptSha256 = digest(receiptBytes), data = Buffer.from(raw).toString('base64');
      const etag = `"${digest(`zet-raw-relay-v1\n${id}\n${receiptSha256}\n${receipt.rawSha256}`)}"`;
      // The admission clock bounds the LIST; response freshness must include the R2 work.
      const servedAtMs = Date.now();
      validateReceipt(receipt, id, servedAtMs);
      if (header * 1000 > servedAtMs) throw new InvalidPair();
      const receiptAgeMs = servedAtMs - receipt.receivedAtMs, sourceAgeMs = servedAtMs - header * 1000;
      const envelope: RawRelayEnvelope = { version: 1, kind: 'zet-raw-relay', acquisitionId: id, receipt, receiptSha256,
        frame: { encoding: 'base64', data, rawBytes: raw.byteLength, rawSha256: receipt.rawSha256, sourceHeaderSec: header },
        servedAtMs, freshness: { receiptAgeMs, sourceAgeMs, stale: receiptAgeMs > FRESH_MS || sourceAgeMs > FRESH_MS } };
      if (Buffer.byteLength(JSON.stringify(envelope), 'utf8') > WIRE_LIMIT) throw new InvalidPair();
      check(budget);
      return { ok: true, envelope, etag };
    } catch (error) {
      check(budget);
      if (!(error instanceof InvalidPair)) storageError = true;
    }
  }
  return failure(storageError ? 'relay-unavailable' : 'relay-no-complete-frame');
}

/** R2 evidence reader only. Timed-out underlying I/O retains its slot until settled; never starts acquisition. */
export async function readRawRelay(bucket: R2Bucket | undefined, nowMs: number): Promise<RawRelayRead> {
  if (!bucket || !stamp(nowMs) || pending >= MAX_PENDING) return failure('relay-unavailable');
  pending++;
  const budget: Budget = { until: Date.now() + BUDGET_MS, expired: false };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const work = Promise.resolve().then(() => readExisting(bucket, nowMs, budget))
    .catch(() => failure('relay-unavailable')).finally(() => { pending--; });
  const timeout = new Promise<RawRelayRead>(resolve => {
    timer = setTimeout(() => { budget.expired = true; resolve(failure('relay-unavailable')); }, BUDGET_MS);
  });
  try { return await Promise.race([work, timeout]); }
  finally { if (timer !== undefined) clearTimeout(timer); }
}
