// The service worker's route table (rework 2026-12, plan W2 L10): which strategy answers which request. Pure, so the
// table is tested on its own (test/app/sw-routes.test.ts) and the worker (sw.ts) only carries the strategies out.
//
// Only a same-origin GET is ever answered from a cache. Everything the table does not name goes to the network as if
// there were no worker at all, and so do the operator page, the admin API and the engagement count, which are never
// cached.

export type Strategy =
  /** A navigation to /: the network for 3 s, then the cached shell. */
  | 'network-first-shell'
  /** Content-hashed build assets and the static files that never change under one name. */
  | 'cache-first'
  /** Live data: the network for 4 s, then the cached copy marked `x-kajima-stale: 1`. */
  | 'network-first-stale'
  /** The city catalogue's content-addressed chunks, kept per release. */
  | 'cache-first-release'
  /** Visited map tiles, at most TILE_LIMIT of them, the least recently used dropped first. */
  | 'cache-first-lru'
  /** The release's static data: the cached copy at once, refreshed behind it. */
  | 'stale-while-revalidate'
  /** No worker involvement: the request goes to the network untouched. */
  | 'pass-through';

export const SHELL_TIMEOUT_MS = 3_000;
export const LIVE_TIMEOUT_MS = 4_000;
export const TILE_LIMIT = 1_500;

/** Set on a response the worker answered from its cache after the network failed or ran out of time. */
export const STALE_HEADER = 'x-kajima-stale';
/** When the worker stored the copy it serves: the age of the data the page shows offline. */
export const CACHED_AT_HEADER = 'x-kajima-cached-at';
/** Where the shell (index.html) is kept, whatever query the navigation carried. */
export const SHELL_KEY = '/';

/** The worker's caches. The shell and the chunks are per build and dropped when a newer build takes over; the live
 *  copies, the data and the tiles outlive builds (each copy carries its own time, and the data revalidates). */
export function cacheNames(build: string): { shell: string; chunks: string; live: string; data: string; tiles: string } {
  return {
    shell: `kajima-shell-${build}`,
    chunks: `kajima-chunks-${build}`,
    live: 'kajima-live-v1',
    data: 'kajima-data-v1',
    tiles: 'kajima-tiles-v1',
  };
}

/** Never cached, even where a broader rule below would match. */
const NEVER = [/^\/stats(\/|$)/, /^\/api\/admin\//, /^\/api\/engagement(\/|$)/];
/** The live routes, by exact path: the departures, the arrivals, the city's live layer and its catalogue index. */
const LIVE_CITY = new Set(['/api/city/departures', '/api/city/arrivals', '/api/city/live', '/api/city/manifest']);
const STATIC_FILES = new Set(['/favicon.svg', '/favicon.ico', '/manifest.webmanifest']);

export interface RouteRequest {
  method: string;
  mode: RequestMode;
  /** The worker's own origin. */
  origin: string;
}

export function routeFor(url: URL, request: RouteRequest): Strategy {
  if (request.method !== 'GET' || url.origin !== request.origin) return 'pass-through';
  const path = url.pathname;
  if (NEVER.some((pattern) => pattern.test(path))) return 'pass-through';
  if (request.mode === 'navigate') return path === '/' || path === '/index.html' ? 'network-first-shell' : 'pass-through';
  if (path.startsWith('/assets/')) return 'cache-first';
  if (path.startsWith('/api/data/')) return 'network-first-stale';
  if (LIVE_CITY.has(path)) return 'network-first-stale';
  if (path.startsWith('/api/city/chunks/')) return 'cache-first-release';
  if (path.startsWith('/maps/zagreb-v1/')) return 'cache-first-lru';
  if (path.startsWith('/maps/') || path.startsWith('/fonts/') || path.startsWith('/icons/') || STATIC_FILES.has(path)) return 'cache-first';
  if (path.startsWith('/data/')) return 'stale-while-revalidate';
  return 'pass-through';
}
