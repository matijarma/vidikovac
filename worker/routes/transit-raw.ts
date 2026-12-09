import type { Env } from '../env';
import { json } from '../http';
import { readRawRelay } from '../transit/raw-relay';

const PATH = '/api/admin/transit/raw/latest';
const PRIVATE = { 'cache-control': 'private, no-store', vary: 'If-None-Match', 'x-content-type-options': 'nosniff' };

/** GET validators use weak comparison. Parse the complete list, including commas inside opaque tags. */
function matchesValidator(value: string | null, etag: string): boolean {
  if (value === null || value.length > 8192) return false;
  value = value.trim();
  if (value === '*') return true;
  const token = /[ \t]*(?:W\/)?("[\x21\x23-\x7e\x80-\xff]*")[ \t]*(?:,|$)/y;
  let at = 0, matches = false;
  while (at < value.length) {
    token.lastIndex = at;
    const next = token.exec(value);
    if (!next || token.lastIndex <= at) return false;
    matches ||= next[1] === etag;
    at = token.lastIndex;
  }
  return matches;
}

/** Called ONLY after the existing Access gate. Reads private acquisition evidence, never the live Twin. */
export async function handleAuthorizedTransitRaw(request: Request, env: Env, url: URL): Promise<Response | null> {
  if (url.pathname !== PATH) return null;
  if (request.method !== 'GET') return json({ version: 1, error: 'method-not-allowed' }, 405, { ...PRIVATE, allow: 'GET' });
  if (url.search) return json({ version: 1, error: 'relay-query-not-supported' }, 400, PRIVATE);
  const result = await readRawRelay(env.RECORDINGS, Date.now());
  if (!result.ok) return json({ version: 1, error: result.error, servedAtMs: result.servedAtMs }, 503, { ...PRIVATE, 'retry-after': '10' });
  const body = result.envelope;
  const headers = { ...PRIVATE, etag: result.etag,
    'x-kajima-acquisition-id': body.acquisitionId,
    'x-kajima-raw-sha256': body.frame.rawSha256,
    'x-kajima-receipt-sha256': body.receiptSha256,
    'x-kajima-received-at-ms': String(body.receipt.receivedAtMs),
    'x-kajima-source-header-sec': String(body.frame.sourceHeaderSec),
    'x-kajima-served-at-ms': String(body.servedAtMs),
    'x-kajima-receipt-age-ms': String(body.freshness.receiptAgeMs),
    'x-kajima-source-age-ms': String(body.freshness.sourceAgeMs),
    'x-kajima-frame-stale': String(body.freshness.stale) };
  if (matchesValidator(request.headers.get('if-none-match'), result.etag)) return new Response(null, { status: 304, headers });
  return json(body, 200, headers);
}
