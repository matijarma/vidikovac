// The last good answer of a route, outside every Durable Object. When the account's free database day is spent,
// Cloudflare turns away requests to all of its SQLite objects until 00:00 UTC, whatever their code would do (seen on
// 22 December 2026, CityDO among them, which stores nothing). The router then answers from here: yesterday evening's
// weather with its own time on it is better than nothing. Never for vehicles, whose old positions would mislead.
import type { Env } from './env';
import { logError } from './log';

const PREFIX = 'last/';
/** A copy is renewed at most this often per place that serves (its marker sits in the edge cache). */
const KEEP_EVERY_S = 1800;
const MAX_AGE_MS = 26 * 3_600_000;
/** How long a copy is served before the object is asked again. */
const SERVE_S = 60;

export async function keepCopy(env: Env, cache: Cache, marker: Request, key: string, response: Response, now: number): Promise<void> {
  try {
    if (!env.MAPS || await cache.match(marker)) { await response.body?.cancel(); return; }
    await cache.put(marker, new Response('kept', { headers: { 'cache-control': `public, max-age=${KEEP_EVERY_S}` } }));
    await env.MAPS.put(PREFIX + key.slice(1), await response.arrayBuffer(), {
      httpMetadata: { contentType: response.headers.get('content-type') ?? 'application/json' }, customMetadata: { at: String(now) } });
  } catch (error) { logError('last_copy_not_kept', error, { key }); }
}

export async function lastCopy(env: Env, key: string, now: number): Promise<Response | null> {
  try {
    const kept = await env.MAPS?.get(PREFIX + key.slice(1));
    if (!kept) return null;
    if (now - Number(kept.customMetadata?.at) > MAX_AGE_MS) { await kept.body.cancel(); return null; }
    return new Response(kept.body, { headers: { 'content-type': kept.httpMetadata?.contentType ?? 'application/json', 'cache-control': `public, max-age=${SERVE_S}` } });
  } catch (error) {
    logError('last_copy_unreadable', error, { key });
    return null;
  }
}
