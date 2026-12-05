import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';
import type { Env } from '../../worker/env';
import type { ModuleId, ModuleSnapshot } from '../../worker/feed/schema';
import { MODULES } from '../../worker/feed/registry';
import { RADAR_CACHE_KEY, handleFeed } from '../../worker/routes/feed';
import { CALIBRATION, resetRadarMemo } from '../../worker/feed/modules/dhmz-radar';
import { decodePng, encodePng } from '../../worker/feed/png';
import { handleKiosk, SENTENCE_BODY_MAX_BYTES } from '../../worker/routes/kiosk';
import worker from '../../worker/index';

const testEnv = env as unknown as Env;
const NOW = new Date('2026-09-11T10:00:00.000Z');

describe('POST /api/kiosk/sentences', () => {
  const payload = () => ({ locale: 'hr', budget: 80, facts: [
    { id: 'closure:ilica', kind: 'radovi', text: 'Ilica je zatvorena do 18:00.', validUntil: Date.now() + 600_000 },
  ] });
  async function sentenceCall(body: unknown = payload(), init: RequestInit = {}, overrides: Partial<Env> = {}) {
    const url = new URL('https://vidikovac.test/api/kiosk/sentences');
    const ctx = createExecutionContext();
    const response = await handleKiosk(new Request(url, {
      method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' }, ...init,
    }), { ...testEnv, ...overrides }, ctx, url);
    await waitOnExecutionContext(ctx);
    if (!response) throw new Error('sentence route declined');
    return response;
  }
  it('is no longer wired into the Worker: the router has no model-written sentences (lane L8 deletes the route)', async () => {
    const ctx = createExecutionContext();
    const response = await worker.fetch(new Request('https://vidikovac.test/api/kiosk/sentences', { method: 'POST' }), testEnv, ctx);
    await waitOnExecutionContext(ctx);
    expect(response.status).toBe(404);
  });
  it('returns private, no-store 200 with zero AI calls under APP_ENV=test', async () => {
    const run = vi.fn(async () => { throw new Error('must never bill AI'); });
    const response = await sentenceCall(payload(), {}, { AI: { run } as unknown as Ai });
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(await response.json()).toEqual({ generatedAt: expect.any(String), sentences: [] });
    expect(run).not.toHaveBeenCalled();
  });
  it('enforces same-origin, but accepts requests with no Origin', async () => {
    expect((await sentenceCall(payload(), { headers: { origin: 'https://other.test' } })).status).toBe(403);
    expect((await sentenceCall()).status).toBe(200);
    expect((await sentenceCall(payload(), { headers: { origin: 'https://vidikovac.test' } })).status).toBe(200);
  });
  it('validates count, locale, budget, fact shape, unique IDs, text and finite expiry', async () => {
    const good = payload();
    for (const body of [
      null, [], {}, { ...good, locale: 'fr' }, { ...good, budget: 39 }, { ...good, budget: 81 }, { ...good, budget: 64.5 },
      { ...good, facts: Array.from({ length: 17 }, (_, n) => ({ ...good.facts[0], id: String(n) })) },
      { ...good, facts: [...good.facts, ...good.facts] }, { ...good, facts: [null] },
      { ...good, facts: [{ ...good.facts[0], kind: 'other' }] },
      { ...good, facts: [{ ...good.facts[0], text: 'x'.repeat(161) }] },
      { ...good, facts: [{ ...good.facts[0], validUntil: 'tomorrow' }] },
      { ...good, facts: [{ ...good.facts[0], id: 'bad|id' }] },
      { ...good, facts: [{ ...good.facts[0], text: 'Ilica\nu 18:00.' }] },
    ]) expect((await sentenceCall(body)).status, JSON.stringify(body)).toBe(400);
  });
  it('caps both declared and streamed UTF-8 bodies and rejects malformed JSON', async () => {
    expect((await sentenceCall(payload(), { body: '{' })).status).toBe(400);
    expect((await sentenceCall(payload(), { headers: { 'content-length': String(SENTENCE_BODY_MAX_BYTES + 1) } })).status).toBe(400);
    expect((await sentenceCall(payload(), { body: 'š'.repeat(SENTENCE_BODY_MAX_BYTES / 2 + 1) })).status).toBe(400);
  });
  it('limits paid inference by client IP and fails closed when the limiter fails', async () => {
    const limit = vi.fn(async () => ({ success: false }));
    const response = await sentenceCall(payload(), { headers: { 'cf-connecting-ip': '192.0.2.1' } }, { RL_OPEN: { limit } });
    expect(response.status).toBe(429);
    expect(limit).toHaveBeenCalledWith({ key: 'kiosk-sentences:192.0.2.1' });
    expect((await sentenceCall(payload(), {}, { RL_OPEN: { limit: async () => { throw new Error('limiter down'); } } })).status).toBe(429);
  });
  it('never bypasses a missing limiter binding to call AI or KV', async () => {
    const run = vi.fn(async () => ({ response: 'must not run' }));
    const get = vi.fn(async () => null);
    const response = await sentenceCall(payload(), {}, {
      APP_ENV: 'production', RL_OPEN: undefined, AI: { run } as unknown as Ai,
      FEED: { get } as unknown as KVNamespace,
    });
    expect(response.status).toBe(429);
    expect(run).not.toHaveBeenCalled();
    expect(get).not.toHaveBeenCalled();
  });
});

function snapshot(module: ModuleId): ModuleSnapshot {
  const spec = MODULES[module];
  return {
    module,
    tier: spec.tier,
    status: 'live',
    fetchedAt: NOW.toISOString(),
    attribution: spec.attribution,
    items:
      module === 'zet-rt'
        ? [
            { id: 'vehicle:1', module, kind: 'vehicle', tier: spec.tier, title: 'Linija 12', geo: { type: 'Point', coordinates: [15.98, 45.81] } },
            { id: 'route:12', module, kind: 'vehicle', tier: spec.tier, title: 'Linija 12', data: { routeId: '12', routeShortName: '12', medianDelaySeconds: 0, vehicles: 1 } },
          ]
        : [{ id: `${module}-1`, module, kind: 'poi', tier: spec.tier, title: 'Stavka' }],
  };
}

function deps(over: Partial<Parameters<typeof handleFeed>[4]> = {}) {
  return {
    now: () => NOW,
    getModules: async (_e: Env, _c: ExecutionContext, ids: ModuleId[]) => ids.map(snapshot),
    ...over,
  };
}

async function call(path: string, init: RequestInit = {}, over = {}): Promise<Response> {
  const url = new URL(`https://vidikovac.test${path}`);
  const request = new Request(url, init);
  const ctx = createExecutionContext();
  const response = await handleFeed(request, testEnv, ctx, url, deps(over));
  await waitOnExecutionContext(ctx);
  if (!response) throw new Error(`handleFeed declined ${path}`);
  return response;
}

async function dispatch(path: string, init: RequestInit = {}): Promise<Response> {
  const ctx = createExecutionContext();
  const response = await worker.fetch(new Request(`https://vidikovac.test${path}`, init), testEnv, ctx);
  await waitOnExecutionContext(ctx);
  return response;
}

describe('the screen-era feed endpoints are gone', () => {
  it('GET /api/teaser is 404', async () => {
    const response = await dispatch('/api/teaser');
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: 'not-found' });
    const url = new URL('https://vidikovac.test/api/teaser');
    expect(await handleFeed(new Request(url), testEnv, createExecutionContext(), url, deps())).toBeNull();
  });

  it('GET /api/data (the aggregate) is 404, with or without a bearer', async () => {
    expect((await dispatch('/api/data')).status).toBe(404);
    expect((await dispatch('/api/data', { headers: { authorization: 'Bearer dobar-token' } })).status).toBe(404);
    const url = new URL('https://vidikovac.test/api/data');
    expect(await handleFeed(new Request(url), testEnv, createExecutionContext(), url, deps())).toBeNull();
  });
});

describe('GET /api/data/:module', () => {
  it('serves an open module without a token', async () => {
    const response = await call('/api/data/emsc');
    expect(response.status).toBe(200);
    const body = (await response.json()) as ModuleSnapshot;
    expect(body.module).toBe('emsc');
    expect(body.tier).toBe('open');
    expect(body.items).toHaveLength(1);
  });

  it('serves a session-tier module without any Authorization, the tier kept in the body', async () => {
    const response = await call('/api/data/dhmz-now');
    expect(response.status).toBe(200);
    const body = (await response.json()) as ModuleSnapshot;
    expect(body.module).toBe('dhmz-now');
    expect(body.tier).toBe('session');
  });

  it('serves every module without a token, and ignores a stale bearer or ?token=', async () => {
    for (const id of Object.keys(MODULES) as ModuleId[]) {
      const response = await call(`/api/data/${id}`);
      expect(response.status, id).toBe(200);
      expect(((await response.json()) as ModuleSnapshot).module, id).toBe(id);
    }
    expect((await call('/api/data/glasnik', { headers: { authorization: 'Bearer lose' } })).status).toBe(200);
    expect((await call('/api/data/glasnik?token=lose')).status).toBe(200);
  });

  it('404s an unknown module and declines paths that are not its own', async () => {
    const unknown = await call('/api/data/nepostojeci');
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toEqual({ error: 'not-found' });

    const url = new URL('https://vidikovac.test/api/scan');
    const ctx = createExecutionContext();
    expect(await handleFeed(new Request(url), testEnv, ctx, url, deps())).toBeNull();
    await waitOnExecutionContext(ctx);
  });

  it('answers 405 for a write method', async () => {
    const response = await call('/api/data/emsc', { method: 'POST' });
    expect(response.status).toBe(405);
    expect(response.headers.get('allow')).toBe('GET');
  });

  it('does not fail when the feed layer is down: getModules already degrades', async () => {
    const response = await call('/api/data/emsc', {}, {
      getModules: async (_e: Env, _c: ExecutionContext, ids: ModuleId[]) =>
        ids.map((id) => ({ ...snapshot(id), status: 'down' as const, items: [] })),
    });
    expect(response.status).toBe(200);
    expect(((await response.json()) as ModuleSnapshot).status).toBe('down');
  });
});

// R3: DHMZ's composite around Zagreb. The composite here is built in the test (720 × 751, the calibration's size, one
// marked pixel at the inset's top-left corner): workerd reads no file of the host, and the codec has its own tests on the
// saved composite (test/feed/png.test.ts, test/feed/dhmz-radar.test.ts).
describe('GET /api/radar/zagreb.png', () => {
  const LAST_MODIFIED = new Date(NOW.getTime() - 4 * 60_000).toUTCString();
  async function composite(): Promise<Uint8Array> {
    const [width, height] = CALIBRATION.imageSize;
    const data = new Uint8Array(width * height * 3).fill(0xd6);
    const [x0, y0] = CALIBRATION.inset.rect;
    data.set([255, 0, 0], (y0 * width + x0) * 3);
    return encodePng({ width, height, data });
  }
  async function radarCall(fetchImpl: () => Promise<Response>, init: RequestInit = {}) {
    resetRadarMemo();
    await caches.default.delete(new Request(RADAR_CACHE_KEY));
    const url = new URL('https://vidikovac.test/api/radar/zagreb.png?v=1790820250');
    const ctx = createExecutionContext();
    const response = await handleFeed(new Request(url, init), testEnv, ctx, url, deps({
      radarContext: () => ({ now: () => NOW, fetch: fetchImpl }),
    }));
    await waitOnExecutionContext(ctx);
    return response!;
  }

  it('serves the 120-pixel crop around Zagreb as a PNG, cached five minutes, with the DHMZ credit', async () => {
    const body = await composite();
    const response = await radarCall(async () => new Response(body, { headers: { 'last-modified': LAST_MODIFIED } }));
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('image/png');
    expect(response.headers.get('cache-control')).toBe('public, max-age=300');
    expect(response.headers.get('x-attribution')).toBe('Izvor: DHMZ');
    expect(response.headers.get('last-modified')).toBe(LAST_MODIFIED);
    const crop = await decodePng(new Uint8Array(await response.arrayBuffer()));
    expect([crop.width, crop.height]).toEqual([120, 120]);
    expect([...crop.data.subarray(0, 6)]).toEqual([255, 0, 0, 0xd6, 0xd6, 0xd6]);
  });

  it('answers 503 that nothing caches when the composite cannot be had or is old', async () => {
    const down = await radarCall(async () => { throw new Error('upstream 500'); });
    expect(down.status).toBe(503);
    expect(down.headers.get('cache-control')).toBe('no-store');
    expect(await down.json()).toEqual({ error: 'radar-unavailable' });
    const body = await composite();
    const old = await radarCall(async () => new Response(body, { headers: { 'last-modified': new Date(NOW.getTime() - 31 * 60_000).toUTCString() } }));
    expect(old.status).toBe(503);
  });

  it('answers 405 to anything but GET', async () => {
    const response = await radarCall(async () => new Response(null), { method: 'POST' });
    expect(response.status).toBe(405);
  });

  it('R3 review: rejects an over-age edge image and refetches instead of returning the cached body', async () => {
    resetRadarMemo();
    const key = new Request(RADAR_CACHE_KEY);
    await caches.default.put(key, new Response('old image', { headers: {
      'content-type': 'image/png', 'cache-control': 'public, max-age=300',
      'last-modified': new Date(NOW.getTime() - 31 * 60_000).toUTCString(),
    } }));
    const body = await composite();
    const fetch = vi.fn(async () => new Response(body, { headers: { 'last-modified': LAST_MODIFIED } }));
    const url = new URL('https://vidikovac.test/api/radar/zagreb.png');
    const ctx = createExecutionContext();
    const response = await handleFeed(new Request(url), testEnv, ctx, url, deps({ radarContext: () => ({ now: () => NOW, fetch }) }));
    await waitOnExecutionContext(ctx);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(response!.status).toBe(200);
    expect(response!.headers.get('last-modified')).toBe(LAST_MODIFIED);
    expect((await decodePng(new Uint8Array(await response!.arrayBuffer()))).width).toBe(120);
  });

  it('R3 review: never caches a near-expiry composite past the existing thirty-minute limit', async () => {
    const body = await composite();
    const response = await radarCall(async () => new Response(body, { headers: {
      'last-modified': new Date(NOW.getTime() - 29 * 60_000).toUTCString(),
    } }));
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('public, max-age=60');
  });

  it('R3 review: does not store an edge response with no freshness lifetime remaining', async () => {
    const body = await composite();
    const response = await radarCall(async () => new Response(body, { headers: {
      'last-modified': new Date(NOW.getTime() - 30 * 60_000).toUTCString(),
    } }));
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('public, max-age=0');
    expect(await caches.default.match(new Request(RADAR_CACHE_KEY))).toBeUndefined();
  });
});
