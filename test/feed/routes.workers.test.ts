/// <reference types="vite/client" />
import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import type { Env } from '../../worker/env';
import type { ModuleId, ModuleSnapshot } from '../../worker/feed/schema';
import { MODULES } from '../../worker/feed/registry';
import { handleFeed } from '../../worker/routes/feed';
import worker from '../../worker/index';

const testEnv = env as unknown as Env;
const NOW = new Date('2026-09-11T10:00:00.000Z');

// Rework, December 2026: model-written sentences (Workers AI) are gone. The header sentence is the page's own
// template (app/src/city/sentence.ts); nothing on the Worker answers for it and nothing binds Workers AI.
describe('POST /api/kiosk/sentences is gone, and so is Workers AI', () => {
  it('answers 404 through the Worker dispatcher', async () => {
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

// Without a stand-in the route asks FeedDO: the answer is the object's, minus its edge-lifetime header.
describe('GET /api/data/:module through FeedDO', () => {
  it('forwards to FeedDO and never hands x-kajima-ttl to the browser', async () => {
    const { setFetcherForTest, clearFetcherOverrides } = await import('../../worker/feed/registry');
    setFetcherForTest('emsc', async (ctx) => ({ ...snapshot('emsc'), fetchedAt: ctx.now().toISOString() }));
    try {
      const response = await dispatch('/api/data/emsc');
      expect(response.status).toBe(200);
      expect(response.headers.get('x-kajima-ttl')).toBeNull();
      expect(response.headers.get('cache-control')).toBe('no-store');
      const body = (await response.json()) as ModuleSnapshot;
      expect(body.module).toBe('emsc');
      expect(body.status).toBe('live');
    } finally {
      clearFetcherOverrides();
    }
  });
});
