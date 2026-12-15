// The service worker's route table (app/src/sw/routes.ts): every path the app asks for maps to one strategy, and
// anything the table does not name is left to the network untouched. Plan W2 L10; review focus 3.
import { describe, expect, it, vi } from 'vitest';
import { cacheNames, LIVE_TIMEOUT_MS, routeFor, SHELL_TIMEOUT_MS, TILE_LIMIT, type Strategy } from '../../app/src/sw/routes';

const ORIGIN = 'https://kajima.example';

async function workerAtFetchBoundary() {
  vi.resetModules();
  vi.useFakeTimers();
  const posted: unknown[] = [];
  interface FetchBoundary {
    request: Request; clientId: string;
    respondWith(promise: Promise<Response>): void;
    waitUntil(promise: Promise<unknown>): void;
  }
  let handle: ((event: FetchBoundary) => void) | undefined;
  vi.stubGlobal('self', {
    location: { origin: ORIGIN },
    clients: { async get() { return { postMessage: (message: unknown) => posted.push(message) }; } },
    addEventListener(type: string, listener: (event: FetchBoundary) => void) { if (type === 'fetch') handle = listener; },
  });
  vi.stubGlobal('__KAJIMA_SW_BUILD__', 'test');
  vi.stubGlobal('__KAJIMA_SW_PRECACHE__', []);
  await import('../../app/src/sw/sw');
  async function request(path: string, init?: RequestInit) {
    let answer!: Promise<Response>;
    const wait: Promise<unknown>[] = [];
    handle!({ request: new Request(new URL(path, ORIGIN), init), clientId: 'tab', respondWith: r => { answer = r; }, waitUntil: p => { wait.push(p); } });
    const response = await answer;
    await Promise.all(wait);
    return response;
  }
  return { posted, request };
}

it('posts resource-scoped transport status and preserves Retry-After on a cached fallback', async () => {
  let status = 503;
  const at = '2026-12-05T13:02:00.000Z';
  vi.stubGlobal('fetch', async () => new Response(null, { status, headers: status === 503 ? { 'retry-after': '60' } : {} }));
  vi.stubGlobal('caches', { async match() { return Response.json({}, { headers: { 'x-kajima-cached-at': at } }); } });
  try {
    const { posted, request } = await workerAtFetchBoundary();
    const cached = await request('/api/city/departures?stop=101&operator=zet&search=private');
    status = 204;
    await request('/api/city/departures?operator=zet&stop=102');
    await request('/api/city/departures?operator=hz&stop=101');
    await request('/api/city/arrivals?direction=0&platform=106_1&route=11');
    await request('/api/data/zet-rt?ignored=true');
    await request('/api/data/dhmz-now');
    expect(posted).toEqual([
      { type: 'kajima-net', resource: '/api/city/departures?operator=zet&stop=101', ok: false, at },
      { type: 'kajima-net', resource: '/api/city/departures?operator=zet&stop=102', ok: true },
      { type: 'kajima-net', resource: '/api/city/departures?operator=hz&stop=101', ok: true },
      { type: 'kajima-net', resource: '/api/city/arrivals?platform=106_1&route=11&direction=0', ok: true },
      { type: 'kajima-net', resource: '/api/data/zet-rt', ok: true },
      { type: 'kajima-net', resource: '/api/data/dhmz-now', ok: true },
    ]);
    expect(cached.headers.get('x-kajima-stale')).toBe('1');
    expect(cached.headers.get('retry-after')).toBe('60');
  } finally {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it('revalidates hours through the network with no-cache and falls back to the artifact offline', async () => {
  let offline = false;
  const written: unknown[] = [];
  const cached = vi.fn(async () => Response.json({ version: 'old' }));
  vi.stubGlobal('fetch', async (request: Request) => {
    expect(request.cache).toBe('no-cache');
    if (offline) throw new Error('offline');
    const response = Response.json({ version: 'current' });
    return Object.defineProperty(response, 'type', { value: 'basic' });
  });
  vi.stubGlobal('caches', {
    match: cached,
    async open() { return { async put(_key: Request, response: Response) { written.push(await response.json()); } }; },
  });
  try {
    const { request } = await workerAtFetchBoundary();
    const hours = '/data/osm-hours.json';
    expect(await (await request(hours, { cache: 'no-cache' })).json()).toEqual({ version: 'current' });
    expect(cached).not.toHaveBeenCalled();
    expect(written).toEqual([{ version: 'current' }]);
    offline = true;
    expect(await (await request(hours, { cache: 'no-cache' })).json()).toEqual({ version: 'old' });
  } finally {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

const get = (path: string, mode: RequestMode = 'cors'): Strategy => routeFor(new URL(path, ORIGIN), { method: 'GET', mode, origin: ORIGIN });

describe('routeFor', () => {
  it('serves a navigation to / network-first, falling back to the cached shell', () => {
    expect(get('/', 'navigate')).toBe('network-first-shell');
    expect(get('/?DEV', 'navigate')).toBe('network-first-shell');
    expect(get('/index.html', 'navigate')).toBe('network-first-shell');
  });

  it('leaves every other page to the network', () => {
    for (const path of ['/statistika/', '/snimka/', '/prijava/', '/izvori/', '/o-aplikaciji/', '/dev/', '/privatnost/']) {
      expect(get(path, 'navigate'), path).toBe('pass-through');
    }
  });

  it('serves the hashed build assets cache-first', () => {
    expect(get('/assets/dashboard-AbC123.js')).toBe('cache-first');
    expect(get('/assets/dashboard-AbC123.css')).toBe('cache-first');
  });

  it('serves the live data network-first with the cached copy as the stale fallback', () => {
    expect(get('/api/data/zet-rt')).toBe('network-first-stale');
    expect(get('/api/data/dhmz-cap')).toBe('network-first-stale');
    expect(get('/api/city/departures?operator=zet&stop=106_1')).toBe('network-first-stale');
    expect(get('/api/city/arrivals')).toBe('network-first-stale');
    expect(get('/api/city/live')).toBe('network-first-stale');
    // The index the catalogue chunks are named in: without it the cached chunks are unreachable offline.
    expect(get('/api/city/manifest')).toBe('network-first-stale');
  });

  it('keeps the catalogue chunks cache-first per release', () => {
    expect(get('/api/city/chunks/0284697a2aa7b0256f1d5201fb54eb8cf416aefc08c6ca7af1579f02613a5eb9.json')).toBe('cache-first-release');
  });

  it('keeps visited map tiles cache-first in a bounded LRU', () => {
    expect(get('/maps/zagreb-v1/14/8943/5822.mvt')).toBe('cache-first-lru');
    expect(TILE_LIMIT).toBe(1500);
  });

  it('serves the static map glyphs and sprites, fonts and icons cache-first', () => {
    expect(get('/maps/fonts/Manrope%20Regular/0-255.pbf')).toBe('cache-first');
    expect(get('/maps/sprites/sprite.json')).toBe('cache-first');
    expect(get('/fonts/manrope-latin.woff2')).toBe('cache-first');
    expect(get('/icons/icon-192.png')).toBe('cache-first');
    expect(get('/favicon.svg')).toBe('cache-first');
    expect(get('/manifest.webmanifest')).toBe('cache-first');
  });

  it('serves the release data stale-while-revalidate', () => {
    expect(get('/data/stops.json')).toBe('stale-while-revalidate');
    expect(get('/data/lastrun/106_1.json')).toBe('stale-while-revalidate');
    expect(get('/data/zet-schema.json')).toBe('stale-while-revalidate');
  });

  it('never caches the operator page, the admin API or the engagement count', () => {
    expect(get('/api/admin/x')).toBe('pass-through');
    expect(get('/api/admin/twin/state')).toBe('pass-through');
    expect(get('/api/engagement/hit')).toBe('pass-through');
    expect(get('/stats')).toBe('pass-through');
    expect(get('/stats', 'navigate')).toBe('pass-through');
    expect(get('/stats/day.json')).toBe('pass-through');
  });

  it('passes through what the table does not name', () => {
    expect(get('/api/statistika/v2')).toBe('pass-through');
    expect(get('/api/city/air?station=1')).toBe('pass-through');
    expect(get('/api/radar/zagreb.png?v=1')).toBe('pass-through');
    expect(get('/api/health')).toBe('pass-through');
    expect(get('/open/')).toBe('pass-through');
    expect(get('/sw.js')).toBe('pass-through');
    // "/api/city/departures-x" is not the departures route; a prefix is not a match.
    expect(get('/api/city/departures-x')).toBe('pass-through');
  });

  it('passes through anything but a same-origin GET', () => {
    expect(routeFor(new URL('/api/data/zet-rt', ORIGIN), { method: 'POST', mode: 'cors', origin: ORIGIN })).toBe('pass-through');
    expect(routeFor(new URL('https://tile.openstreetmap.org/1/1/1.png'), { method: 'GET', mode: 'cors', origin: ORIGIN })).toBe('pass-through');
  });
});

describe('the timeouts and caches', () => {
  it('gives the shell 3 s and the live data 4 s before the cached copy', () => {
    expect(SHELL_TIMEOUT_MS).toBe(3_000);
    expect(LIVE_TIMEOUT_MS).toBe(4_000);
  });

  it('names the shell and the chunk caches per build, the rest across builds', () => {
    const a = cacheNames('aaa');
    const b = cacheNames('bbb');
    expect(a.shell).not.toBe(b.shell);
    expect(a.chunks).not.toBe(b.chunks);
    expect(a.live).toBe(b.live);
    expect(a.data).toBe(b.data);
    expect(a.tiles).toBe(b.tiles);
    expect(Object.values(a).every((name) => name.startsWith('kajima-'))).toBe(true);
  });
});
