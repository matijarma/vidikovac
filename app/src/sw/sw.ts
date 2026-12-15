// The service worker (rework 2026-12, plan W2 L10), emitted as /sw.js by vite.config.ts with the build id and the
// precache list. It keeps the app shell, the catalogue chunks, visited map tiles, the release data and the last live
// answers, so the app opens offline and shows the last live data marked stale. The strategies per path are
// routes.ts's; this file only carries them out.
//
// Updates wait: a new build installs beside the old one and stays waiting until the page posts SKIP_WAITING, which
// it does only when the reader presses the update icon (core/sw-client.ts). No push, no background sync.
import {
  CACHED_AT_HEADER, cacheNames, LIVE_TIMEOUT_MS, routeFor, SHELL_KEY, SHELL_TIMEOUT_MS, STALE_HEADER, TILE_LIMIT,
} from './routes';
import { liveResourceKey, NET_MESSAGE, SKIP_WAITING, type NetMessage } from './messages';

// The few service-worker types used here. The app's tsconfig is a DOM program; the WebWorker lib cannot join it.
interface ExtendableEvent extends Event { waitUntil(promise: Promise<unknown>): void }
interface FetchEvent extends ExtendableEvent { request: Request; clientId: string; respondWith(response: Response | Promise<Response>): void }
interface MessageEventLike extends ExtendableEvent { data: unknown }
interface WindowClientLike { postMessage(message: unknown): void }
interface ServiceWorkerScope {
  location: Location;
  skipWaiting(): Promise<void>;
  clients: { claim(): Promise<void>; get(id: string): Promise<WindowClientLike | undefined> };
  addEventListener(type: 'install' | 'activate', cb: (event: ExtendableEvent) => void): void;
  addEventListener(type: 'fetch', cb: (event: FetchEvent) => void): void;
  addEventListener(type: 'message', cb: (event: MessageEventLike) => void): void;
}

declare const __KAJIMA_SW_BUILD__: string;
declare const __KAJIMA_SW_PRECACHE__: readonly string[];

const sw = self as unknown as ServiceWorkerScope;
const BUILD = __KAJIMA_SW_BUILD__;
const PRECACHE = __KAJIMA_SW_PRECACHE__;
const CACHES = cacheNames(BUILD);
const ORIGIN = sw.location.origin;
sw.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHES.shell).then((cache) => cache.addAll(PRECACHE.map((url) => new Request(url, { cache: 'reload' })))));
  // No skipWaiting here: a first install has nothing to wait for, and an update waits for the reader's press.
});

sw.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keep = new Set(Object.values(CACHES));
    for (const name of await caches.keys()) {
      if (name.startsWith('kajima-') && !keep.has(name)) await caches.delete(name);
    }
    await trimTiles();
    // The first install takes the open page over, so the visit that installed it is already kept for offline.
    await sw.clients.claim();
  })());
});

sw.addEventListener('message', (event) => {
  const data = event.data as { type?: unknown } | null;
  if (data?.type === SKIP_WAITING) event.waitUntil(sw.skipWaiting());
});

sw.addEventListener('fetch', (event) => {
  const request = event.request;
  const url = new URL(request.url);
  const strategy = routeFor(url, { method: request.method, mode: request.mode, origin: ORIGIN });
  switch (strategy) {
    case 'pass-through': return;
    case 'network-first-shell': event.respondWith(shell(event)); return;
    case 'cache-first': event.respondWith(cacheFirst(event, CACHES.shell)); return;
    case 'cache-first-release': event.respondWith(cacheFirst(event, CACHES.chunks)); return;
    case 'cache-first-lru': event.respondWith(tile(event)); return;
    case 'network-first-stale': event.respondWith(live(event, liveResourceKey(url))); return;
    case 'stale-while-revalidate': event.respondWith(staleWhileRevalidate(event)); return;
  }
});

/** event.waitUntil, where the event still takes it: once respondWith has settled and nothing else is pending the
 *  browser refuses (InvalidStateError), and the work then simply runs while the worker is alive. */
function keep(event: ExtendableEvent, work: Promise<unknown>): void {
  const quiet = work.catch(() => {});
  try { event.waitUntil(quiet); } catch { /* the event has finished */ }
}

const TIMEOUT = Symbol('timeout');
const after = (ms: number): Promise<typeof TIMEOUT> => new Promise((resolve) => setTimeout(() => resolve(TIMEOUT), ms));
/** A request the page sent past the HTTP cache (`cache: 'reload'`, as Karta's network after a deploy) skips the
 *  worker's cache too: the network first, the cached copy only when the network fails. */
const bypasses = (request: Request): boolean => request.cache === 'reload' || request.cache === 'no-cache';

/** The network's answer, stored under `key` when it is a plain 200. */
async function fetchAndStore(event: FetchEvent, cacheName: string, key: Request | string = event.request): Promise<Response> {
  const response = await fetch(event.request);
  if (response.status === 200 && response.type === 'basic' && !response.redirected) {
    const copy = response.clone();
    keep(event, caches.open(cacheName).then((cache) => cache.put(key, copy)));
  }
  return response;
}

/** A navigation to /: the network for SHELL_TIMEOUT_MS, then the cached shell (the network still refreshes it). */
async function shell(event: FetchEvent): Promise<Response> {
  const network = fetchAndStore(event, CACHES.shell, SHELL_KEY);
  // The refresh of the cached shell outlives an answer the cache gave first.
  keep(event, network);
  const first = await Promise.race([network.catch(() => null), after(SHELL_TIMEOUT_MS)]);
  if (first instanceof Response && first.status < 500) return first;
  const cached = await caches.match(SHELL_KEY, { cacheName: CACHES.shell }) ?? await caches.match(SHELL_KEY);
  if (cached) return cached;
  // Nothing cached: whatever the network says, when it says it.
  if (first instanceof Response) return first;
  return network;
}

async function cacheFirst(event: FetchEvent, cacheName: string): Promise<Response> {
  if (!bypasses(event.request)) {
    const hit = await caches.match(event.request, { cacheName });
    if (hit) return hit;
  }
  try {
    return await fetchAndStore(event, cacheName);
  } catch (error) {
    const hit = await caches.match(event.request, { cacheName });
    if (hit) return hit;
    throw error;
  }
}

/** /data/*: the cached copy at once and a refresh behind it; the network first when the page asked past the cache. */
async function staleWhileRevalidate(event: FetchEvent): Promise<Response> {
  const hit = bypasses(event.request) ? undefined : await caches.match(event.request, { cacheName: CACHES.data });
  if (hit) {
    keep(event, fetchAndStore(event, CACHES.data));
    return hit;
  }
  try {
    return await fetchAndStore(event, CACHES.data);
  } catch (error) {
    const fallback = await caches.match(event.request, { cacheName: CACHES.data });
    if (fallback) return fallback;
    throw error;
  }
}

// --- live data --------------------------------------------------------------------------------------------------

/** Cache-write time only, never the time an underlying source observed its data. */
async function stamped(response: Response): Promise<Response> {
  const body = await response.arrayBuffer();
  const headers = new Headers(response.headers);
  headers.set(CACHED_AT_HEADER, new Date().toISOString());
  return new Response(body, { status: response.status, statusText: response.statusText, headers });
}

/** The cached copy, marked stale for the page (api.ts, city/boards.ts read the header). */
function markedStale(cached: Response, retryAfter?: string | null): Response {
  const headers = new Headers(cached.headers);
  headers.set(STALE_HEADER, '1');
  headers.delete('retry-after'); // Only the current network attempt can supply a deadline.
  if (retryAfter) headers.set('retry-after', retryAfter);
  return new Response(cached.body, { status: cached.status, statusText: cached.statusText, headers });
}

function tell(event: FetchEvent, message: Omit<NetMessage, 'type'>): void {
  if (!event.clientId || event.request.signal.aborted) return;
  keep(event, sw.clients.get(event.clientId).then((client) => {
    if (!event.request.signal.aborted) client?.postMessage({ type: NET_MESSAGE, ...message } satisfies NetMessage);
  }));
}

/** The live routes: the network for LIVE_TIMEOUT_MS, then the cached copy with x-kajima-stale: 1. A 5xx counts as no
 *  answer when a copy exists; anything else the network says is the answer (a 404 is not hidden by an old copy). */
async function live(event: FetchEvent, resource: string): Promise<Response> {
  const request = event.request;
  const network = fetch(request).then(async (response) => {
    if (response.status === 200) {
      const copy = await stamped(response.clone());
      keep(event, caches.open(CACHES.live).then((cache) => cache.put(request, copy)));
    }
    return response;
  });
  // A late answer still refreshes the cached copy after the stale one has been served.
  keep(event, network);
  const first = await Promise.race([network.catch(() => null), after(LIVE_TIMEOUT_MS)]);
  if (first instanceof Response && first.status > 0 && first.status < 500) {
    tell(event, { resource, ok: true });
    return first;
  }
  const cached = await caches.match(request, { cacheName: CACHES.live });
  if (cached) {
    const at = cached.headers.get(CACHED_AT_HEADER);
    tell(event, { resource, ok: false, ...(at !== null ? { at } : {}) });
    return markedStale(cached, first instanceof Response ? first.headers.get('retry-after') : null);
  }
  // Timed out with nothing cached: the network's answer whenever it comes.
  const answer = first instanceof Response ? first : await network.catch(() => null);
  tell(event, { resource, ok: !!answer && answer.status > 0 && answer.status < 500 });
  return answer ?? Response.error();
}

// --- map tiles --------------------------------------------------------------------------------------------------

/** Tiles refreshed in the LRU order this worker's life: one re-put per tile is enough to keep it off the trim's end. */
const touched = new Set<string>();
let insertsSinceTrim = 0;
let trimming: Promise<void> | null = null;

async function tile(event: FetchEvent): Promise<Response> {
  const cache = await caches.open(CACHES.tiles);
  const hit = await cache.match(event.request);
  if (hit) {
    // Cache.put moves an entry to the end of keys(): re-putting a used tile makes keys() least-recently-used first.
    if (!touched.has(event.request.url)) {
      touched.add(event.request.url);
      keep(event, cache.put(event.request, hit.clone()));
    }
    return hit;
  }
  const response = await fetch(event.request);
  if (response.status === 200) {
    const copy = response.clone();
    keep(event, cache.put(event.request, copy).then(() => {
      insertsSinceTrim += 1;
      return insertsSinceTrim >= 50 ? trimTiles() : undefined;
    }));
  }
  return response;
}

/** Drops the least recently used tiles beyond TILE_LIMIT; one trim at a time. */
function trimTiles(): Promise<void> {
  insertsSinceTrim = 0;
  trimming ??= (async () => {
    try {
      const cache = await caches.open(CACHES.tiles);
      const keys = await cache.keys();
      for (const key of keys.slice(0, Math.max(0, keys.length - TILE_LIMIT))) await cache.delete(key);
    } finally {
      trimming = null;
    }
  })();
  return trimming;
}

export {};
