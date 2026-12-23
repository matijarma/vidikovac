import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import type { Env } from '../../worker/env';
import { CITY_PREFIX } from '../../worker/city/catalogue';
import { STATS_SECURITY_HEADERS } from '../../worker/security-headers';
import { handleFetch, ROUTES } from '../../worker/router';

// The thin Worker's request budget (docs/rework-2026-12.md, "Architecture"): an edge hit costs no Durable Object
// call, a miss exactly one, and nothing a client adds to the URL or the headers reaches an object or the cache.
// Every Durable Object here is a fake namespace that counts its calls; each test reads through its own named cache.

const base = env as unknown as Env;
const ORIGIN = 'https://kajima.test';
const BYPASS = String(base.E2E_ADMIN_BYPASS);

interface FakeDo { namespace: DurableObjectNamespace; calls: Request[]; names: string[] }

function fakeDo(answer: (request: Request) => Response | Promise<Response>, rpc: Record<string, (...args: never[]) => unknown> = {}): FakeDo {
  const calls: Request[] = [];
  const names: string[] = [];
  const namespace = {
    idFromName: (name: string) => {
      names.push(name);
      return { name, toString: () => name };
    },
    get: () => ({
      fetch: async (input: RequestInfo, init?: RequestInit) => {
        const request = new Request(input, init);
        calls.push(request);
        return answer(request);
      },
      ...rpc,
    }),
  } as unknown as DurableObjectNamespace;
  return { namespace, calls, names };
}

function limiter(allow: number) {
  let used = 0;
  return { used: () => used, binding: { limit: async () => ({ success: ++used <= allow }) } };
}

const feedBody = (request: Request) => new Response(JSON.stringify({ path: new URL(request.url).pathname }), {
  headers: { 'content-type': 'application/json; charset=utf-8', 'x-kajima-ttl': '60' },
});

async function harness(over: Partial<Env> = {}) {
  const cache = await caches.open(`router-${crypto.randomUUID()}`);
  const testEnv = { ...base, RL_OPEN: limiter(Number.MAX_SAFE_INTEGER).binding, ...over } as Env;
  const get = async (path: string, init?: RequestInit, envOver: Partial<Env> = {}) => {
    const ctx = createExecutionContext();
    const response = await handleFetch(new Request(ORIGIN + path, init), { ...testEnv, ...envOver } as Env, ctx, { cache });
    await waitOnExecutionContext(ctx);
    return response;
  };
  return { get, cache };
}

describe('the evening the objects are refused', () => {
  const refused = fakeDo(() => { throw new Error('Exceeded allowed rows read or written in Durable Objects free tier.'); });

  it('answers with the last good copy, asks again after a minute, and never with old vehicles', async () => {
    const feedDo = fakeDo(feedBody), { get } = await harness({ FEED_DO: feedDo.namespace }), later = await harness({ FEED_DO: refused.namespace, TWIN_DO: refused.namespace });
    for (const path of ['/api/data/dhmz-now', '/api/city/live', '/open/']) {
      expect(await (await later.get(path)).json(), path).toEqual({ error: 'unavailable' });
      const good = await (await get(path)).text(), rescued = await later.get(path);
      expect(rescued.status, path).toBe(200);
      expect(await rescued.text(), path).toBe(good);
      expect(rescued.headers.get('cache-control'), path).toBe('public, max-age=60, s-maxage=60');
    }
    expect((await later.get('/api/data/zet-rt')).status).toBe(503);
  });
  it('keeps one copy in half an hour, and none of a failure', async () => {
    const puts: string[] = [], MAPS = { get: async () => null, put: async (key: string) => { puts.push(key); } } as unknown as R2Bucket;
    const { get, cache } = await harness({ FEED_DO: fakeDo(feedBody).namespace, MAPS });
    await get('/api/data/emsc');
    await cache.delete(new Request('https://edge.kajima.internal/k1/api/data/emsc'));
    await get('/api/data/emsc');
    expect(puts).toEqual(['last/api/data/emsc']);
    const failing = await harness({ FEED_DO: fakeDo(() => Response.json({ error: 'unavailable' }, { status: 503 })).namespace, MAPS });
    expect((await failing.get('/api/data/glasnik')).status).toBe(503);
    expect(puts).toHaveLength(1);
  });
  it('works out departures in the Worker when CityDO is refused', async () => {
    const { get } = await harness({ CITY_DO: refused.namespace });
    expect((await get('/api/city/manifest')).status).toBe(200);
    expect((await get('/api/city/departures?operator=zet&stop=106_1')).status).toBe(200);
  });
});

describe('the statistics page', () => {
  it('reads files and never an object, whatever is asked and whether or not the file is there', async () => {
    const never = fakeDo(() => { throw new Error('a statistics address asked a Durable Object'); });
    const { get } = await harness({ FEED_DO: never.namespace, CITY_DO: never.namespace, TWIN_DO: never.namespace, HISTORY_DO: never.namespace, METRICS_DO: never.namespace, CATALOGUE_DO: never.namespace } as Partial<Env>);
    const files: [string, string][] = [['/api/statistika', 'stats/page.json'], ['/api/statistika/sada', 'stats/now.json'], ['/api/statistika/aplikacija', 'stats/app.json'], ['/api/statistika/model', 'stats/model.json'], ['/api/statistika/krizanja', 'stats/crossings.json'], ['/api/statistika/dan/2026-12-03', 'stats/days/2026-12-03.json']];
    for (const [path] of files) expect((await get(path)).status, path).toBe(404);
    for (const [path, key] of files) {
      await base.MAPS!.put(key, JSON.stringify({ key }));
      const response = await get(`${path}?dani=${crypto.randomUUID()}`);
      expect(response.status, path).toBe(200);
      expect(await response.json()).toEqual({ key });
      expect(response.headers.get('access-control-allow-origin')).toBe('*');
      await base.MAPS!.delete(key);
      expect((await get(path)).status, `${path} from the edge`).toBe(200);
    }
    for (const path of ['/api/statistika/dan/2026-12-3', '/api/statistika/dan/../page', '/api/statistika/dan/', '/api/statistika/nesto', '/api/statistika/v2', '/api/statistika/v2/usage?days=90', '/api/statistika/v2/catalogue']) expect((await get(path)).status, path).toBe(404);
    expect(never.calls).toHaveLength(0);
  });
});

describe('the edge cache in front of every Durable Object', () => {
  it('a miss makes exactly 1 DO call, with the canonical URL and none of the client headers', async () => {
    const feed = fakeDo(feedBody);
    const { get } = await harness({ FEED_DO: feed.namespace });
    const response = await get('/api/data/dhmz-now', { headers: { cookie: 'a=b', authorization: 'Bearer x', 'cf-access-jwt-assertion': 'jwt' } });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ path: '/api/data/dhmz-now' });
    expect(feed.calls).toHaveLength(1);
    const forwarded = feed.calls[0]!;
    expect(forwarded.method).toBe('GET');
    expect(new URL(forwarded.url).search).toBe('');
    for (const name of ['cookie', 'authorization', 'cf-access-jwt-assertion']) expect(forwarded.headers.get(name), name).toBeNull();
  });

  it('an edge hit makes 0 DO calls', async () => {
    const feed = fakeDo(feedBody);
    const { get } = await harness({ FEED_DO: feed.namespace });
    await (await get('/api/data/dhmz-now')).arrayBuffer();
    for (let i = 0; i < 3; i++) {
      const hit = await get('/api/data/dhmz-now');
      expect(hit.status).toBe(200);
      expect(await hit.json()).toEqual({ path: '/api/data/dhmz-now' });
    }
    expect(feed.calls).toHaveLength(1);
  });

  it('query noise does not reach a DO: ?x=<random> on /api/data/dhmz-now uses the same key and makes no second DO call', async () => {
    const feed = fakeDo(feedBody);
    const { get } = await harness({ FEED_DO: feed.namespace });
    for (let i = 0; i < 5; i++) {
      const response = await get(`/api/data/dhmz-now?x=${crypto.randomUUID()}`);
      expect(response.status).toBe(200);
      await response.arrayBuffer();
    }
    expect(feed.calls).toHaveLength(1);
    expect(new URL(feed.calls[0]!.url).search).toBe('');
  });

  it('keys every public route on its path and its own parameters only', () => {
    const samples = [
      '/api/data/zet-rt', '/api/data/dhmz-now', '/api/radar/zagreb.png', '/api/city/live', '/api/city/air?station=158',
      '/open', '/open/', '/open/catalog.json', '/api/city/manifest', '/api/city/departures?operator=zet&stop=106_1',
      '/api/city/arrivals?platform=106_1&route=6&direction=0', '/api/statistika', '/api/statistika/aplikacija', '/api/statistika/dan/2026-12-20', `/api/city/chunks/${'a'.repeat(64)}.json`,
    ];
    for (const sample of samples) {
      const clean = new URL(ORIGIN + sample);
      const noisy = new URL(ORIGIN + sample);
      noisy.searchParams.set('x', crypto.randomUUID());
      noisy.searchParams.set('_', '1');
      const route = ROUTES.find((r) => r.match(clean));
      expect(route, sample).toBeDefined();
      expect(route!.ttl, sample).not.toBe(0);
      expect(route!.key(noisy), sample).toBe(route!.key(clean));
      // Parameter order does not make a second copy either.
      const reordered = new URL(ORIGIN + clean.pathname);
      for (const [k, v] of [...clean.searchParams].reverse()) reordered.searchParams.append(k, v);
      expect(route!.key(reordered), sample).toBe(route!.key(clean));
    }
  });

  it('x-kajima-ttl never reaches the client; it becomes the edge s-maxage', async () => {
    const feed = fakeDo(feedBody);
    const { get } = await harness({ FEED_DO: feed.namespace });
    const miss = await get('/api/city/live');
    const hit = await get('/api/city/live');
    for (const response of [miss, hit]) {
      expect(response.headers.get('x-kajima-ttl')).toBeNull();
      expect(response.headers.get('cache-control')).toBe('public, max-age=0, s-maxage=60');
      await response.arrayBuffer();
    }
    expect(feed.calls).toHaveLength(1);
  });

  it('does not cache a DO answer without a ttl, nor an error, and strips what a DO must not hand to a browser', async () => {
    let status = 503;
    const feed = fakeDo(() => new Response('{}', { status, headers: { 'content-type': 'application/json', 'x-kajima-ttl': '60', 'set-cookie': 'leak=1', 'x-kajima-debug': 'internal' } }));
    const { get } = await harness({ FEED_DO: feed.namespace });
    expect((await get('/api/data/emsc')).status).toBe(503);
    expect((await get('/api/data/emsc')).status).toBe(503);
    expect(feed.calls).toHaveLength(2);
    status = 200;
    const fresh = await get('/api/data/emsc');
    const cached = await get('/api/data/emsc');
    for (const response of [fresh, cached]) {
      expect(response.headers.get('set-cookie')).toBeNull();
      expect(response.headers.get('x-kajima-debug')).toBeNull();
      await response.arrayBuffer();
    }
    expect(feed.calls).toHaveLength(3);
    const untimed = fakeDo(() => new Response('{}', { headers: { 'content-type': 'application/json' } }));
    const second = await harness({ FEED_DO: untimed.namespace });
    await (await second.get('/api/data/glasnik')).arrayBuffer();
    await (await second.get('/api/data/glasnik')).arrayBuffer();
    expect(untimed.calls).toHaveLength(2);
  });

  it('never caches a no-store or private answer, whatever x-kajima-ttl or the route says', async () => {
    for (const directive of ['no-store', 'private, max-age=60']) {
      const feed = fakeDo(() => new Response('{}', { headers: { 'content-type': 'application/json', 'x-kajima-ttl': '60', 'cache-control': directive } }));
      const city = fakeDo(() => new Response('{}', { headers: { 'content-type': 'application/json', 'cache-control': directive } }));
      const { get } = await harness({ FEED_DO: feed.namespace, CITY_DO: city.namespace });
      for (let i = 0; i < 2; i++) {
        for (const path of ['/api/data/emsc', '/api/city/manifest']) {
          const response = await get(path);
          expect(response.status, path).toBe(200);
          expect(response.headers.get('cache-control'), `${directive} ${path}`).toBe('no-store');
          await response.arrayBuffer();
        }
      }
      expect(feed.calls, directive).toHaveLength(2);
      expect(city.calls, directive).toHaveLength(2);
    }
  });

  it('replaces an unexpected upstream 5xx body with a generic one, and keeps a deliberate typed 503', async () => {
    let answer = () => new Response('Error: boom at FeedDO.secret (feed-do.ts:42)', { status: 500, headers: { 'content-type': 'text/plain', 'x-kajima-ttl': '60' } });
    const feed = fakeDo(() => answer());
    const { get } = await harness({ FEED_DO: feed.namespace });
    for (const make of [
      answer,
      () => new Response('{"stack":"secret"}', { status: 500, headers: { 'content-type': 'application/json' } }),
      () => new Response('Not Implemented', { status: 501 }),
      () => new Response('<html>secret</html>', { status: 503, headers: { 'content-type': 'text/html' } }),
    ]) {
      answer = make;
      const response = await get('/api/city/air?station=158');
      expect(response.status).toBe(503);
      expect(response.headers.get('cache-control')).toBe('no-store');
      const text = await response.text();
      expect(text).toBe('{"error":"unavailable"}');
    }
    answer = () => Response.json({ status: 'unavailable', reasons: ['history-unavailable'] }, { status: 503, headers: { 'retry-after': '60' } });
    const typed = await get('/api/city/air?station=158');
    expect(typed.status).toBe(503);
    expect(await typed.json()).toEqual({ status: 'unavailable', reasons: ['history-unavailable'] });
  });

  it('answers HEAD and a matching If-None-Match from the edge copy', async () => {
    const city = fakeDo(() => new Response('{"a":1}', { headers: { 'content-type': 'application/json', etag: 'W/"abc"' } }));
    const { get } = await harness({ CITY_DO: city.namespace });
    await (await get('/api/city/arrivals?platform=106_1&route=6&direction=0')).arrayBuffer();
    const head = await get('/api/city/arrivals?platform=106_1&route=6&direction=0', { method: 'HEAD' });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe('');
    const conditional = await get('/api/city/arrivals?platform=106_1&route=6&direction=0', { headers: { 'if-none-match': 'W/"abc"' } });
    expect(conditional.status).toBe(304);
    expect(city.calls).toHaveLength(1);
    expect((await get('/api/city/arrivals?platform=106_1&route=6&direction=0', { method: 'POST' })).status).toBe(405);
    expect(city.calls).toHaveLength(1);
  });
});

describe('the rate limit, charged on a miss only', () => {
  it('a cold-cache burst beyond the limit gets 429 and makes no extra DO call', async () => {
    const city = fakeDo(() => Response.json({ ok: true }));
    const rl = limiter(3);
    const { get } = await harness({ CITY_DO: city.namespace, RL_OPEN: rl.binding });
    const statuses: number[] = [];
    for (let i = 0; i < 6; i++) {
      const response = await get(`/api/city/departures?operator=zet&stop=s${i}`);
      statuses.push(response.status);
      if (response.status === 429) {
        expect(response.headers.get('retry-after')).toBe('60');
        expect(response.headers.get('cache-control')).toBe('no-store');
      }
      await response.arrayBuffer();
    }
    expect(statuses).toEqual([200, 200, 200, 429, 429, 429]);
    expect(city.calls).toHaveLength(3);
  });

  it('a hit never consumes the limit', async () => {
    const city = fakeDo(() => Response.json({ ok: true }));
    const { get } = await harness({ CITY_DO: city.namespace });
    await (await get('/api/city/manifest')).arrayBuffer();
    const closed = limiter(0);
    for (let i = 0; i < 10; i++) {
      const response = await get(`/api/city/manifest?bust=${i}`, undefined, { RL_OPEN: closed.binding });
      expect(response.status).toBe(200);
      await response.arrayBuffer();
    }
    expect(closed.used()).toBe(0);
    expect(city.calls).toHaveLength(1);
  });
});

describe('the old operator page', () => {
  // One opening read 105,000 database rows; sixty of them took the app's other parts down on 22 December 2026.
  it('redirects to the public page and asks no Durable Object, with or without an Access login', async () => {
    const asked = fakeDo(() => new Response('never'));
    const every = Object.fromEntries(['METRICS_DO', 'TWIN_DO', 'HISTORY_DO', 'CATALOGUE_DO', 'FEED_DO', 'CITY_DO'].map((name) => [name, asked.namespace]));
    const { get } = await harness(every);
    for (const path of ['/stats', '/stats/', '/stats/data.json', '/stats/export.csv?days=365']) {
      for (const headers of [{}, { 'x-e2e-admin-bypass': BYPASS }] as Record<string, string>[]) {
        const response = await get(path, { headers });
        expect(response.status, path).toBe(302);
        expect(response.headers.get('location')).toBe('/statistika/');
        expect(response.headers.get('cache-control')).toBe('no-store');
        for (const [k, v] of Object.entries(STATS_SECURITY_HEADERS)) expect(response.headers.get(k), `${path} ${k}`).toBe(v);
      }
    }
    expect(asked.calls).toHaveLength(0);
  });
});

describe('Cloudflare Access in front of /api/admin', () => {
  it('without an Access JWT returns 404 with no DO call', async () => {
    const city = fakeDo(() => Response.json({ ready: true }));
    const { get } = await harness({ CITY_DO: city.namespace });
    for (const path of ['/api/admin/transit/health', '/api/admin/metrics/import', '/api/admin/nepoznato']) {
      const response = await get(path, { headers: { 'cf-access-jwt-assertion': 'not.a.jwt' } });
      expect(response.status, path).toBe(404);
      expect(await response.json()).toEqual({ error: 'not-found' });
    }
    expect(city.calls).toHaveLength(0);
    // The control: past the gate, the owning object answers, uncached.
    const health = await get('/api/admin/transit/health', { headers: { 'x-e2e-admin-bypass': BYPASS, 'x-kajima-front-deployment': 'forged' } });
    expect(health.status).toBe(200);
    expect(health.headers.get('cache-control')).toBe('no-store');
    expect(city.calls).toHaveLength(1);
    expect(city.calls[0]!.headers.get('x-kajima-front-deployment')).not.toBe('forged');
  });
});

describe('one header filter on every way out', () => {
  const leaky = (body: BodyInit | null, init: ResponseInit = {}) => {
    const headers = new Headers(init.headers);
    headers.append('set-cookie', 'session=leak');
    headers.set('x-kajima-ttl', '60');
    headers.set('x-kajima-internal', 'secret');
    return new Response(body, { ...init, headers });
  };
  const clean = async (response: Response) => {
    expect(response.headers.get('set-cookie')).toBeNull();
    expect([...response.headers.keys()].filter((name) => name.startsWith('x-kajima-'))).toEqual([]);
    await response.arrayBuffer();
  };

  it('strips Set-Cookie and x-kajima-* behind Access, on zero-TTL routes, from ASSETS, on 304s and on errors', async () => {
    const city = fakeDo(() => leaky('{"ready":false}', { status: 503, headers: { 'content-type': 'application/json' } }));
    const feed = fakeDo(() => leaky('{}', { headers: { 'content-type': 'application/json', etag: '"t"' } }));
    const assets = { fetch: async () => leaky('<!doctype html>', { headers: { 'content-type': 'text/html' } }) } as unknown as Fetcher;
    const { get } = await harness({ CITY_DO: city.namespace, FEED_DO: feed.namespace, ASSETS: assets });
    const admin = { headers: { 'x-e2e-admin-bypass': BYPASS } };
    await clean(await get('/stats', admin));
    const readiness = await get('/api/admin/transit/health', admin);
    expect(readiness.status).toBe(503);
    expect(await readiness.clone().json()).toEqual({ ready: false });
    await clean(readiness);
    await clean(await get('/maps/fonts/Noto%20Sans%20Regular/0-255.pbf'));
    await clean(await get('/o-aplikaciji/'));
    await clean(await get('/api/data/emsc'));
    const notModified = await get('/api/data/emsc', { headers: { 'if-none-match': '"t"' } });
    expect(notModified.status).toBe(304);
    await clean(notModified);
    const failing = fakeDo(() => leaky('boom', { status: 500 }));
    await clean(await (await harness({ FEED_DO: failing.namespace })).get('/api/data/emsc'));
  });
});

describe('the targets', () => {
  it('serves /api/data/zet-rt from TwinDO.publishBytes until its validUntil, at most 60 s', async () => {
    let publishes = 0;
    let validUntilMs = Date.now() + 20_000;
    const twin = fakeDo(() => new Response(null, { status: 500 }), {
      publishBytes: async () => {
        publishes++;
        return { body: new TextEncoder().encode('{"module":"zet-rt"}'), validUntilMs };
      },
    });
    const { get } = await harness({ TWIN_DO: twin.namespace });
    const first = await get('/api/data/zet-rt?t=1');
    expect(first.status).toBe(200);
    expect(first.headers.get('content-type')).toBe('application/json; charset=utf-8');
    const maxAge = Number(/s-maxage=(\d+)/.exec(first.headers.get('cache-control') ?? '')?.[1]);
    expect(maxAge).toBeGreaterThanOrEqual(18);
    expect(maxAge).toBeLessThanOrEqual(20);
    expect(await first.text()).toBe('{"module":"zet-rt"}');
    await (await get('/api/data/zet-rt?t=2')).arrayBuffer();
    expect(publishes).toBe(1);
    expect(twin.calls).toHaveLength(0);
    validUntilMs = Date.now() + 600_000;
    const other = await harness({ TWIN_DO: twin.namespace });
    expect((await other.get('/api/data/zet-rt')).headers.get('cache-control')).toBe('public, max-age=0, s-maxage=60');
  });

  it('streams a stored city chunk from R2 with no limiter charge and no DO call; only a missing one reaches CityDO', async () => {
    const city = fakeDo(() => Response.json({ error: 'not-found' }, { status: 404 }));
    const rl = limiter(Number.MAX_SAFE_INTEGER);
    const { get } = await harness({ CITY_DO: city.namespace, RL_OPEN: rl.binding });
    const stored = 'd'.repeat(64);
    await base.MAPS!.put(`${CITY_PREFIX}chunks/${stored}.json`, '{"schema":1}');
    for (const path of [`/api/city/chunks/${stored}.json`, `/api/city/chunks/${stored}`, `/api/city/chunks/${stored}.json?v=2`]) {
      const response = await get(path);
      expect(response.status, path).toBe(200);
      expect(response.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
      expect(await response.text()).toBe('{"schema":1}');
    }
    expect(rl.used()).toBe(0);
    expect(city.calls).toHaveLength(0);
    const missing = 'e'.repeat(64);
    expect((await get(`/api/city/chunks/${missing}.json`)).status).toBe(404);
    expect(rl.used()).toBe(1);
    expect(city.calls.map((r) => new URL(r.url).pathname)).toEqual([`/api/city/chunks/${missing}.json`]);
    expect((await get('/api/city/chunks/not-a-hash.json')).status).toBe(404);
    expect(city.calls).toHaveLength(1);
  });

  it('answers unknown API paths and malformed IDs itself, with no DO call', async () => {
    const feed = fakeDo(feedBody);
    const city = fakeDo(feedBody);
    const { get } = await harness({ FEED_DO: feed.namespace, CITY_DO: city.namespace });
    for (const path of ['/api/nothing', '/api/data', '/api/data/', '/api/data/a%2Fb', '/api/data/UPPER', '/api/kiosk/sentences',
      '/api/city/nepoznato', '/open/a/b/c', '/open/.hidden']) {
      const response = await get(path);
      expect(response.status, path).toBe(404);
      await response.arrayBuffer();
    }
    expect(feed.calls).toHaveLength(0);
    expect(city.calls).toHaveLength(0);
  });

  it('answers /api/health inline', async () => {
    const { get } = await harness();
    const response = await get('/api/health');
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toMatchObject({ ok: true });
  });
});
