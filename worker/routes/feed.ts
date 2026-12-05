import type { Env } from '../env';
import type { FetchContext, ModuleId } from '../feed/schema';
import { json } from '../http';
import { CACHE_ORIGIN, getModules } from '../feed/cache';
import { makeFetchContext } from '../feed/http';
import { RADAR_IMAGE_PATH, RADAR_MAX_AGE_MS, radarCrop, radarTimestamp } from '../feed/modules/dhmz-radar';
import { isModuleId } from '../feed/registry';

// GET /api/data/:module serves any module's snapshot to anyone, with no credential: the app at / is public. The
// snapshot keeps its `tier` field, which /open/ reads to decide what it republishes. The radar crop is the other
// endpoint here.

export interface FeedDeps {
  getModules?: typeof getModules;
  now?: () => Date;
  /** The radar route's upstream context; the feed's own (User-Agent, 6 s) by default. */
  radarContext?: () => FetchContext;
}

/** DHMZ's composite around Zagreb, the 120-pixel crop (R3). */
export const RADAR_PATH = RADAR_IMAGE_PATH;
/** The edge copy of the crop, under the feed's synthetic origin (worker/feed/cache.ts). */
export const RADAR_CACHE_KEY = `${CACHE_ORIGIN}/radar/zagreb.png`;
export const RADAR_CACHE_CONTROL = 'public, max-age=300';

/**
 * GET /api/radar/zagreb.png: the crop of DHMZ's latest composite around Zagreb, cached five minutes at the edge and in
 * the browser, credited in a header. Any failure (no composite, an old one, one of another size, a decode error) is a
 * 503 that nothing caches: no image is served from an old composite (R3 D-C). The `?v=` query only keys the copies.
 */
export async function handleRadar(request: Request, ctx: ExecutionContext, deps: FeedDeps = {}): Promise<Response> {
  if (request.method !== 'GET') return json({ error: 'method-not-allowed' }, 405, { allow: 'GET' });
  const cache = (globalThis as unknown as { caches?: { default?: Cache } }).caches?.default;
  const key = new Request(RADAR_CACHE_KEY);
  try {
    const now = deps.now ?? (() => new Date());
    const cached = cache ? await cache.match(key) : undefined;
    if (cached) {
      try {
        const at = radarTimestamp(cached.headers.get('last-modified') ?? '', now());
        const headers = new Headers(cached.headers);
        headers.set('cache-control', `public, max-age=${Math.max(0, Math.min(300, Math.floor((at + RADAR_MAX_AGE_MS - now().getTime()) / 1000)))}`);
        return new Response(cached.body, { status: cached.status, headers });
      } catch { await cache?.delete(key); }
    }
    const context = deps.radarContext?.() ?? makeFetchContext(now);
    const { png, lastModified } = await radarCrop(context);
    const at = radarTimestamp(lastModified, now());
    const maxAge = Math.max(0, Math.min(300, Math.floor((at + RADAR_MAX_AGE_MS - now().getTime()) / 1000)));
    const response = new Response(png, {
      headers: {
        'content-type': 'image/png',
        'cache-control': maxAge === 300 ? RADAR_CACHE_CONTROL : `public, max-age=${maxAge}`,
        'x-attribution': 'Izvor: DHMZ',
        'last-modified': lastModified,
      },
    });
    if (cache && maxAge > 0) ctx.waitUntil(cache.put(key, response.clone()));
    return response;
  } catch {
    return json({ error: 'radar-unavailable' }, 503, { 'cache-control': 'no-store' });
  }
}

export async function handleFeed(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  url: URL,
  deps: FeedDeps = {},
): Promise<Response | null> {
  const path = url.pathname;
  if (path === RADAR_PATH) return handleRadar(request, ctx, deps);
  if (!path.startsWith('/api/data/')) return null;
  if (request.method !== 'GET') return json({ error: 'method-not-allowed' }, 405, { allow: 'GET' });
  const id = path.slice('/api/data/'.length);
  if (!isModuleId(id)) return json({ error: 'not-found' }, 404);
  const [snapshot] = await (deps.getModules ?? getModules)(env, ctx, [id as ModuleId]);
  return json(snapshot);
}
