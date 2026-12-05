/// <reference types="vite/client" />
// The feed paths through the whole Worker (worker/router.ts): the router sends /api/data/:id and the radar crop to
// FeedDO (the object's own behaviour is test/feed/feed-do.workers.test.ts), and /api/data/zet-rt to the twin
// (test/budget/router.workers.test.ts). What is pinned here is what a browser sees.
import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { afterEach, describe, expect, it } from 'vitest';
import type { Env } from '../../worker/env';
import type { ModuleId, ModuleSnapshot } from '../../worker/feed/schema';
import { MODULES, MODULE_IDS, clearFetcherOverrides, setFetcherForTest } from '../../worker/feed/registry';
import worker from '../../worker/index';

const testEnv = env as unknown as Env;

async function dispatch(path: string, init: RequestInit = {}): Promise<Response> {
  const ctx = createExecutionContext();
  const response = await worker.fetch(new Request(`https://vidikovac.test${path}`, init), testEnv, ctx);
  await waitOnExecutionContext(ctx);
  return response;
}

function snapshot(module: ModuleId, now: Date): ModuleSnapshot {
  const spec = MODULES[module];
  return {
    module,
    tier: spec.tier,
    status: 'live',
    fetchedAt: now.toISOString(),
    attribution: spec.attribution,
    items: [{ id: `${module}-1`, module, kind: 'poi', tier: spec.tier, title: 'Stavka' }],
  };
}

afterEach(() => clearFetcherOverrides());

// Rework, December 2026: model-written sentences (Workers AI) are gone. The header sentence is the page's own
// template (app/src/city/sentence.ts); nothing on the Worker answers for it and nothing binds Workers AI.
describe('POST /api/kiosk/sentences is gone, and so is Workers AI', () => {
  it('answers 404 through the Worker', async () => {
    const response = await dispatch('/api/kiosk/sentences', {
      method: 'POST', body: JSON.stringify({ locale: 'hr', budget: 80, facts: [] }), headers: { 'content-type': 'application/json' },
    });
    expect(response.status).toBe(404);
    expect((await dispatch('/api/kiosk/sentences')).status).toBe(404);
  });

  it('binds no AI and no KV, and no Worker source reads either', async () => {
    expect(testEnv).not.toHaveProperty('AI');
    expect(testEnv).not.toHaveProperty('FEED');
    const sources = import.meta.glob('../../worker/**/*.ts', { query: '?raw', import: 'default', eager: true }) as Record<string, string>;
    expect(Object.keys(sources).length).toBeGreaterThan(50);
    for (const [path, source] of Object.entries(sources)) {
      expect(source, path).not.toMatch(/\benv\.AI\b|\bAI\?: Ai\b|\.run\(['"]@cf\//);
      expect(source, path).not.toMatch(/\benv\.FEED\b|KVNamespace/);
    }
  });
});

describe('the screen-era feed endpoints are gone', () => {
  it('GET /api/teaser is 404', async () => {
    const response = await dispatch('/api/teaser');
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: 'not-found' });
  });

  it('GET /api/data (the aggregate) is 404, with or without a bearer', async () => {
    expect((await dispatch('/api/data')).status).toBe(404);
    expect((await dispatch('/api/data', { headers: { authorization: 'Bearer dobar-token' } })).status).toBe(404);
  });
});

describe('GET /api/data/:module through the Worker', () => {
  it('serves every FeedDO module to anyone, the tier kept in the body, x-kajima-ttl turned into the edge lifetime', async () => {
    const feedModules = MODULE_IDS.filter((id) => !MODULES[id].twin);
    expect(feedModules).not.toContain('zet-rt');
    for (const id of feedModules) setFetcherForTest(id, async (ctx) => snapshot(id, ctx.now()));
    for (const id of feedModules) {
      // A stale bearer or ?token= changes nothing: the router asks FeedDO with a fresh GET of the keyed URL.
      const response = await dispatch(`/api/data/${id}?token=lose`, { headers: { authorization: 'Bearer lose' } });
      expect(response.status, id).toBe(200);
      expect(response.headers.get('x-kajima-ttl'), id).toBeNull();
      expect(response.headers.get('cache-control'), id).toMatch(/^public, max-age=\d+, s-maxage=\d+$/);
      const body = (await response.json()) as ModuleSnapshot;
      expect(body.module, id).toBe(id);
      expect(body.tier, id).toBe(MODULES[id].tier);
    }
  });

  it('404s an unknown module, uncached, and 405s a write method', async () => {
    const unknown = await dispatch('/api/data/nepostojeci');
    expect(unknown.status).toBe(404);
    expect(unknown.headers.get('cache-control')).toBe('no-store');
    expect(await unknown.json()).toEqual({ error: 'not-found' });
    const post = await dispatch('/api/data/emsc', { method: 'POST' });
    expect(post.status).toBe(405);
    expect(post.headers.get('allow')).toBe('GET, HEAD');
  });
});
