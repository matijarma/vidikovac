import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { afterEach, describe, expect, it } from 'vitest';
import type { Env } from '../../worker/env';
import type { ModuleSnapshot } from '../../worker/feed/schema';
import { clearFetcherOverrides, setFetcherForTest } from '../../worker/feed/registry';
import worker from '../../worker/index';
import { APP_SECURITY_HEADERS, DATA_SECURITY_HEADERS, PAGE_SECURITY_HEADERS, STATS_SECURITY_HEADERS, sameOriginFramed } from '../../worker/security-headers';

const testEnv = { ...(env as unknown as Env), RL_OPEN: { limit: async () => ({ success: true }) } } as Env;

const CAP = (now: Date): ModuleSnapshot => ({
  module: 'dhmz-cap',
  tier: 'open',
  status: 'live',
  fetchedAt: now.toISOString(),
  attribution: { text: 'Izvor: DHMZ', url: 'https://meteo.hr', licence: 'Otvorena dozvola' },
  items: [],
});

/** /open* through the whole Worker: the router asks FeedDO and puts the security set on the answer. */
async function open(host: string, path: string) {
  setFetcherForTest('dhmz-cap', async (ctx) => CAP(ctx.now()));
  const ctx = createExecutionContext();
  const response = await worker.fetch(new Request(`https://${host}${path}`), testEnv, ctx);
  await waitOnExecutionContext(ctx);
  return response;
}

afterEach(() => clearFetcherOverrides());

function expectHeaders(response: Response, set: Readonly<Record<string, string>>): void {
  for (const [name, value] of Object.entries(set)) expect(response.headers.get(name), name).toBe(value);
}

describe('security headers on Worker responses', () => {
  it('replaces competing home frame policies and preserves asset validation for GET, HEAD and 304', async () => {
    const declared = sameOriginFramed(APP_SECURITY_HEADERS);
    const seen: string[] = [];
    const assets = { fetch: async (request: Request) => {
      const url = new URL(request.url);
      seen.push(request.method + ' ' + url.pathname + url.search);
      const headers = new Headers({ 'content-type': 'text/html; charset=utf-8', 'cache-control': 'public, max-age=0, must-revalidate', etag: '"home-v1"' });
      headers.append('x-frame-options', 'SAMEORIGIN');
      headers.append('x-frame-options', 'DENY');
      headers.append('content-security-policy', declared['Content-Security-Policy']);
      headers.append('content-security-policy', APP_SECURITY_HEADERS['Content-Security-Policy']);
      const status = request.headers.has('if-none-match') ? 304 : 200;
      return new Response(request.method === 'HEAD' || status === 304 ? null : '<!doctype html><title>fixture</title>', { status, headers });
    } } as Fetcher;
    const ctx = createExecutionContext();
    const scoped = { ...testEnv, ASSETS: assets };
    for (const [method, conditional, status] of [['GET', false, 200], ['HEAD', false, 200], ['GET', true, 304]] as const) {
      const response = await worker.fetch(new Request('https://root.test/?DEV', { method, headers: conditional ? { 'if-none-match': '"home-v1"' } : {} }), scoped, ctx);
      expect(response.status).toBe(status);
      expectHeaders(response, declared);
      expect(response.headers.get('etag')).toBe('"home-v1"');
      expect(response.headers.get('cache-control')).toBe('public, max-age=0, must-revalidate, no-transform');
      expect(await response.text()).toBe(method === 'GET' && !conditional ? '<!doctype html><title>fixture</title>' : '');
    }
    expect(seen).toEqual(['GET /?DEV', 'HEAD /?DEV', 'GET /?DEV']);
    await waitOnExecutionContext(ctx);
  });

  it('the /open/ index carries the page set, DENY and frame-ancestors none', async () => {
    const response = await open('sec-open.test', '/open/');
    expect(response.status).toBe(200);
    expectHeaders(response, PAGE_SECURITY_HEADERS);
    expect(response.headers.get('x-frame-options')).toBe('DENY');
  });

  it('/open/*.json carries the data set and keeps CORS', async () => {
    const response = await open('sec-data.test', '/open/dhmz-cap.json');
    expect(response.status).toBe(200);
    expectHeaders(response, DATA_SECURITY_HEADERS);
    expect(response.headers.get('access-control-allow-origin')).toBe('*');
  });

  it('/open 404s carry the data set too', async () => {
    const response = await open('sec-404.test', '/open/nepoznato.json');
    expect(response.status).toBe(404);
    expectHeaders(response, DATA_SECURITY_HEADERS);
  });

  it('/stats carries the stats set on the fail-closed 404 and on the page, through the whole Worker', async () => {
    const call = async (headers: Record<string, string>) => {
      const ctx = createExecutionContext();
      const response = await worker.fetch(new Request('https://zagreb.aningfilm.hr/stats?days=7', { headers }), testEnv, ctx);
      await waitOnExecutionContext(ctx);
      return response;
    };
    const r404 = await call({});
    expect(r404.status).toBe(404);
    expectHeaders(r404, STATS_SECURITY_HEADERS);
    // The router lets the test bypass through (APP_ENV=test) and MetricsDO.fetch renders the page.
    const r200 = await call({ 'x-e2e-admin-bypass': String(testEnv.E2E_ADMIN_BYPASS) });
    expect(r200.status).toBe(200);
    expectHeaders(r200, STATS_SECURITY_HEADERS);
    expect(r200.headers.get('set-cookie')).toBeNull();
  });

});
