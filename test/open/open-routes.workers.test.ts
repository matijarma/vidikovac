// /open/* as FeedDO answers it (worker/open/route.ts openDataResponse, called by worker/do/feed-do.ts): the bodies,
// their cache lifetimes and `x-kajima-ttl`. The method gate, HEAD, RL_OPEN and the edge cache are the router's
// (test/budget/router.workers.test.ts); the whole path through the Worker is test/open/integration.workers.test.ts.
import { describe, expect, it } from 'vitest';
import type { ModuleId, ModuleSnapshot } from '../../worker/feed/schema';
import { openDataResponse } from '../../worker/open/route';

const NOW = () => new Date('2026-09-11T08:00:00Z');

function snapshot(module: ModuleId, tier: ModuleSnapshot['tier'] = 'open'): ModuleSnapshot {
  return {
    module,
    tier,
    status: 'live',
    fetchedAt: '2026-09-11T08:00:00Z',
    attribution: { text: `Izvor: ${module}`, url: `https://example.test/${module}`, licence: 'Otvorena dozvola' },
    items:
      module === 'prometnice'
        ? [
            {
              id: 'c1',
              module,
              kind: 'closure',
              tier,
              title: 'Ilica',
              geo: { type: 'LineString', coordinates: [[15.97, 45.81], [15.96, 45.81]] },
            },
          ]
        : [],
  };
}

function fake(...snapshots: ModuleSnapshot[]) {
  const calls: ModuleId[][] = [];
  const getModules = async (_e: unknown, _c: unknown, ids: ModuleId[]) => {
    calls.push(ids);
    return snapshots.filter((s) => ids.includes(s.module));
  };
  return { getModules, calls };
}

async function call(host: string, path: string, deps: { getModules: ReturnType<typeof fake>['getModules'] }) {
  return openDataResponse(new URL(`https://${host}${path}`), (ids) => deps.getModules(null, null, ids), NOW);
}

describe('/open/*', () => {
  it('serves catalog.json as JSON-LD with CORS and an hour at the edge', async () => {
    const { getModules, calls } = fake();
    const response = await call('open-cat.test', '/open/catalog.json', { getModules });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/json; charset=utf-8');
    expect(response.headers.get('cache-control')).toBe('public, max-age=0, s-maxage=3600');
    expect(response.headers.get('access-control-allow-origin')).toBe('*');
    const body = (await response.json()) as { '@type': string; '@id': string; 'dcat:dataset': unknown[] };
    expect(body['@type']).toBe('dcat:Catalog');
    expect(body['@id']).toBe('https://open-cat.test/open/catalog.json');
    expect(body['dcat:dataset']).toHaveLength(5);
    expect(calls).toHaveLength(0);
  });

  it('serves an open-tier module snapshot with s-maxage equal to its ttl', async () => {
    const { getModules, calls } = fake(snapshot('dhmz-cap'));
    const response = await call('open-cap.test', '/open/dhmz-cap.json', { getModules });
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('public, max-age=0, s-maxage=300');
    expect(response.headers.get('access-control-allow-origin')).toBe('*');
    const body = (await response.json()) as ModuleSnapshot;
    expect(body.module).toBe('dhmz-cap');
    expect(body.attribution.text).toBe('Izvor: dhmz-cap');
    expect(calls).toEqual([['dhmz-cap']]);
  });

  it('404s a module that is not in the catalogue without touching the feed', async () => {
    const { getModules, calls } = fake(snapshot('zet-rt', 'session'));
    const response = await call('open-zet.test', '/open/zet-rt.json', { getModules });
    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({ error: 'not-found' });
    expect(calls).toHaveLength(0);
  });

  it('404s when the registry says the module is session-tier after all', async () => {
    const { getModules } = fake(snapshot('emsc', 'session'));
    const response = await call('open-tier.test', '/open/emsc.json', { getModules });
    expect(response.status).toBe(404);
  });

  it('serves closures as GeoJSON with the prometnice ttl', async () => {
    const { getModules } = fake(snapshot('prometnice'));
    const response = await call('open-geo.test', '/open/prometnice.geojson', { getModules });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/geo+json; charset=utf-8');
    expect(response.headers.get('cache-control')).toBe('public, max-age=0, s-maxage=180');
    const body = (await response.json()) as { type: string; features: unknown[]; adapted: boolean };
    expect(body.type).toBe('FeatureCollection');
    expect(body.features).toHaveLength(1);
    expect(body.adapted).toBe(true);
  });

  it('serves a 503 with Retry-After when the feed layer throws', async () => {
    const getModules = async () => {
      throw new Error('kv down');
    };
    const response = await call('open-503.test', '/open/emsc.json', { getModules });
    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).toBe('60');
    await expect(response.json()).resolves.toEqual({ error: 'feed-unavailable' });
  });

  it('404s unknown paths under /open/', async () => {
    const { getModules } = fake();
    expect((await call('open-404.test', '/open/nesto', { getModules })).status).toBe(404);
    // R-09: the plan's literal path-traversal case (/open/../etc) normalises
    // away at URL-construction time before it ever reaches the dispatcher;
    // an unknown but well-formed module path is the real 404 case to prove.
    expect((await call('open-404.test', '/open/unknown.json', { getModules })).status).toBe(404);
  });

  it('tells the router how long the edge may keep each answer, and never to keep an error', async () => {
    const { getModules } = fake(snapshot('dhmz-cap'));
    expect((await call('open-ttl.test', '/open/catalog.json', { getModules })).headers.get('x-kajima-ttl')).toBe('3600');
    expect((await call('open-ttl.test', '/open/', { getModules })).headers.get('x-kajima-ttl')).toBe('3600');
    expect((await call('open-ttl.test', '/open/dhmz-cap.json', { getModules })).headers.get('x-kajima-ttl')).toBe('300');
    expect((await call('open-ttl.test', '/open/unknown.json', { getModules })).headers.get('x-kajima-ttl')).toBe('0');
    const failing = async () => { throw new Error('feed down'); };
    expect((await call('open-ttl.test', '/open/emsc.json', { getModules: failing })).headers.get('x-kajima-ttl')).toBe('0');
  });
});
