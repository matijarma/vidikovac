import { SELF, createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { CROSSINGS_PATH, CROSSINGS_VERSION } from '../../shared/motion/crossings';
import { TRAM_ROUTE_TYPE } from '../../shared/motion/expect';
import { publicTransitTodayProblems, STATISTIKA_V2_TODAY_PATH, type PublicTransitToday } from '../../shared/statistika-v2-today';
import { HistoryDO, historyStub } from '../../worker/do/history-do';
import type { Env } from '../../worker/env';
import { handleStatistikaV2, type StatistikaV2Deps } from '../../worker/routes/statistika-v2';
import { buildTransitToday } from '../../worker/stats/transit-today';
import { readTransitToday } from '../../worker/twin/history-reader';
import { expected, selection, visit } from '../twin/history-today-fixture';

// The router sends this path to the current month's HistoryDO.fetch (worker/router.ts), which lane L6 adds; until it
// lands on this branch, the whole-Worker case has no object to answer it and waits.
const HISTORY_PENDING = !('fetch' in HistoryDO.prototype);

const ENV = env as unknown as Env;
const stamp = Date.parse('2026-11-28T12:00:00Z');
const now = () => new Date(stamp);
const params = '?platform=platform&route=17&direction=0&proxy=arrival&mode=tram';
const backwards = '?mode=tram&proxy=arrival&direction=0&route=17&platform=platform';
const catalogue: Awaited<ReturnType<NonNullable<StatistikaV2Deps['catalogue']>>> = {
  catalogueVersion: 'test-catalogue', releaseId: null, crossings: [],
  platforms: [{ id: 'platform', name: 'Trg', platformName: null, lat: 45.8, lon: 16, routeDirections: [
    { routeId: '17', direction: 0, proxy: 'arrival', terminalRole: 'none', headsign: 'Prečko', pickupAllowed: true, revenue: null },
    { routeId: '17', direction: 1, proxy: 'arrival', terminalRole: 'inbound', headsign: 'Trg', pickupAllowed: false, revenue: null },
  ] }],
  routes: [{ id: '17', mode: 'tram', name: '17', shortName: '17' }],
};

async function api(host: string, query = params, deps: StatistikaV2Deps = {}, init?: RequestInit) {
  const req = new Request(`https://${host}.test${STATISTIKA_V2_TODAY_PATH}${query}`, init);
  const ctx = createExecutionContext();
  const out = await handleStatistikaV2(req, ENV, ctx, new URL(req.url), { now, catalogue: async () => catalogue, ...deps });
  await waitOnExecutionContext(ctx);
  expect(out).not.toBeNull();
  return out!;
}

describe('/api/statistika/v2/today', () => {
  it('is routed through the Worker and uses the same asset catalogue as the catalogue route', async () => {
    const base = 'https://today-deployed.test';
    if (!HISTORY_PENDING) {
      // The router keeps `days` out of the key and the request (review focus 5): no selection is left, a 400.
      const invalid = await SELF.fetch(base + STATISTIKA_V2_TODAY_PATH + '?days=7');
      expect(invalid.status).toBe(400);
    }
    const assets: Record<string, unknown> = {
      '/data/zet-network.json': { version: 3, feedVersion: 'feed', graphHash: 'graph', origin: [16, 45.8], scale: 1e-5,
        routes: { id: ['17'], short: ['17'], type: [TRAM_ROUTE_TYPE] },
        stops: { id: ['origin', 'platform', 'end'], name: ['Origin', 'Platform', 'End'], p: [[0, 0], [1, 1], [2, 2]] } },
      '/data/zet-trips.json': { version: 1, feedVersion: 'feed', headsigns: ['End'],
        patterns: { route: ['17'], direction: [0], headsign: [0], stops: [['origin', 'platform', 'end']], pickup: [[true, true, false]] } },
      [CROSSINGS_PATH]: { version: CROSSINGS_VERSION, graphHash: 'graph', crossings: [] },
    };
    const assetEnv = { ...ENV, ASSETS: { fetch: async (request: Request) => {
      const body = assets[new URL(request.url).pathname];
      return body ? Response.json(body) : new Response(null, { status: 404 });
    } } as Fetcher };
    const ctx = createExecutionContext();
    const get = async (path: string) => {
      const url = new URL(base + path);
      return (await handleStatistikaV2(new Request(url), assetEnv, ctx, url, { now }))!;
    };
    const cat = await get('/api/statistika/v2/catalogue');
    expect(cat.status).toBe(200);
    expect(await cat.json()).toMatchObject({
      platforms: expect.arrayContaining([expect.objectContaining({ id: 'platform',
        routeDirections: [{ routeId: '17', direction: 0, proxy: 'arrival', terminalRole: 'none', headsign: 'End', pickupAllowed: true, revenue: null }] })]),
    });
    const response = await get(STATISTIKA_V2_TODAY_PATH + params);
    expect(response.status).toBe(200);
    const body = await response.json<PublicTransitToday>();
    expect(publicTransitTodayProblems(body)).toEqual([]);
    expect(body.reasons).not.toContain('selection-unknown');
    await waitOnExecutionContext(ctx);
  });

  it('serves real history, caches sorted selections for a minute, and supports conditional GET and HEAD', async () => {
    const first = stamp - 1_000_000, last = stamp - 500_000;
    const through = stamp - 10_000;
    await historyStub(ENV, '2026-11').ingest({
      version: 1, source: 'd'.repeat(64), sequence: 1, month: '2026-11',
      visits: [visit(first, 'first'), visit(last, 'last')], expected: [expected(first), expected(last)], cells: [],
      coverage: [{ fromMs: through - 10_000, toMs: through, sourceThroughMs: through, fresh: true, joined: true }],
    });
    let reads = 0;
    const today: NonNullable<StatistikaV2Deps['today']> = (e, scope, at) => { reads++; return readTransitToday(e, scope, at); };
    const host = 'today-cached';
    const response = await api(host, params, { today });
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('public, max-age=0, s-maxage=60');
    expect(response.headers.get('access-control-allow-origin')).toBe('*');
    expect(response.headers.get('access-control-expose-headers')).toBe('etag');
    const body = await response.json<PublicTransitToday>();
    expect(publicTransitTodayProblems(body)).toEqual([]);
    expect(body).toMatchObject({
      status: 'ready', reasons: [], observedThroughMs: through, observedSinceMs: first + 30_000,
      selection, passages: { observed: 2, scheduled: 2, firstAtMs: first, lastAtMs: last + 10_000 },
    });
    const tag = response.headers.get('etag')!;
    expect(tag).toMatch(/^W\/"[0-9a-f]{64}"$/);
    const key = new Request(`https://${host}.test${STATISTIKA_V2_TODAY_PATH}`
      + `?direction=0&mode=tram&platform=platform&proxy=arrival&route=17&minute=${Math.floor(stamp / 60_000)}`);
    expect(await caches.default.match(key)).toBeDefined();
    const conditional = await api(host, backwards, { today }, { headers: { 'if-none-match': '"prior", ' + tag.slice(2) } });
    expect(conditional.status).toBe(304);
    expect(await conditional.text()).toBe('');
    const head = await api(host, params, { today }, { method: 'HEAD' });
    expect(head.status).toBe(200);
    expect(head.headers.get('etag')).toBe(tag);
    expect(await head.text()).toBe('');
    expect(reads).toBe(1);
    const next = await api(host, backwards, { today, now: () => new Date(stamp + 60_000) });
    expect(next.headers.get('etag')).toBe(tag);
    expect((await next.json<PublicTransitToday>()).generatedAtMs).toBe(stamp + 60_000);
    expect(reads).toBe(2);
  });

  it.each([
    [params + '&days=90', 'unknown-parameter'],
    [params.replace('direction=0', 'direction=2'), 'invalid-direction'],
    [params.replace('platform=platform', 'platform='), 'invalid-platform'],
    [params.replace('&mode=tram', ''), 'missing-mode'],
    [params + '&mode=tram', 'duplicate-mode'],
  ])('rejects invalid queries before loading the catalogue (%s)', async (query, error) => {
    let reads = 0;
    const response = await api('today-invalid', query, { catalogue: async () => { reads++; return catalogue; } });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error });
    expect(reads).toBe(0);
  });

  it('rejects unknown, non-pickup or mismatched catalogue selections without reading history', async () => {
    let reads = 0;
    const today = async () => { reads++; throw new Error('unexpected read'); };
    for (const [field, value] of [['platform', 'unknown'], ['direction', '1'], ['proxy', 'terminal-departure'], ['mode', 'bus']] as const) {
      const query = new URLSearchParams(params);
      query.set(field, value);
      const response = await api('today-unknown', `?${query}`, { today });
      expect(response.status).toBe(200);
      const body = await response.json<PublicTransitToday>();
      expect(publicTransitTodayProblems(body)).toEqual([]);
      expect(body).toMatchObject({ status: 'unavailable', reasons: ['selection-unknown'], passages: { scheduled: null } });
    }
    expect(reads).toBe(0);
  });

  it('answers a reader failure as a typed 503 and a malformed body as a 500, both without caching', async () => {
    const host = 'today-retry';
    const failed = await api(host, params, { today: async () => { throw new Error('history binding not ready'); } });
    expect(failed.status).toBe(503);
    expect(failed.headers.get('cache-control')).toBe('no-store');
    expect(failed.headers.get('etag')).toBeNull();
    const body = await failed.json<PublicTransitToday>();
    expect(publicTransitTodayProblems(body)).toEqual([]);
    expect(body).toMatchObject({ status: 'unavailable', reasons: ['history-unavailable'] });
    const malformed = await api(host, params, { today: async () => ({ ...body, truncated: true }) });
    expect(malformed.status).toBe(500);
    expect(malformed.headers.get('cache-control')).toBe('no-store');
    expect(await malformed.json()).toEqual({ error: 'invalid-today-response' });
    const recovered = await api(host, params, { today: async () => buildTransitToday(selection, stamp, {
      toMs: body.window.fromMs, observedSinceMs: null, observedThroughMs: null, passageBounds: [], scheduled: null,
      dwell: null, crossings: [], truncated: false,
    }) });
    expect(recovered.status).toBe(200);
  });

  it('uses the shared statistics rate limit and rejects other methods', async () => {
    const request = new Request(`https://today-rate.test${STATISTIKA_V2_TODAY_PATH}${params}`, { headers: { 'cf-connecting-ip': '192.0.2.10' } });
    const keys: string[] = [];
    const RL_OPEN = { limit: async ({ key }: { key: string }) => { keys.push(key); return { success: false }; } };
    const response = await handleStatistikaV2(request, { ...ENV, RL_OPEN }, createExecutionContext(), new URL(request.url));
    expect(response?.status).toBe(429);
    expect(keys).toEqual(['statistika:192.0.2.10']);
    const method = await api('today-post', params, {}, { method: 'POST' });
    expect(method.status).toBe(405);
    expect(method.headers.get('allow')).toBe('GET, HEAD');
  });
});
