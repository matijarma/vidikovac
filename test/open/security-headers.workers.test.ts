import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { afterEach, describe, expect, it } from 'vitest';
import type { Env } from '../../worker/env';
import type { ModuleSnapshot } from '../../worker/feed/schema';
import { clearFetcherOverrides, setFetcherForTest } from '../../worker/feed/registry';
import worker from '../../worker/index';
import { summarizeRows } from '../../worker/metrics-rows';
import { handleStats } from '../../worker/routes/stats';
import { DATA_SECURITY_HEADERS, PAGE_SECURITY_HEADERS, STATS_SECURITY_HEADERS } from '../../worker/security-headers';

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

  it('/stats carries the stats set on the fail-closed 404 and on the page', async () => {
    const denied = new Request('https://zagreb.aningfilm.hr/stats');
    const r404 = await handleStats(denied, testEnv, createExecutionContext(), new URL(denied.url), { verify: async () => false });
    expect(r404!.status).toBe(404);
    expectHeaders(r404!, STATS_SECURITY_HEADERS);

    const allowed = new Request('https://zagreb.aningfilm.hr/stats?days=7');
    const r200 = await handleStats(allowed, testEnv, createExecutionContext(), new URL(allowed.url), {
      verify: async () => true,
      loadSummary: async (_env, since, until) => summarizeRows([], since, until),
      loadTwin: async () => null,
    });
    expect(r200!.status).toBe(200);
    expectHeaders(r200!, STATS_SECURITY_HEADERS);
    expect(r200!.headers.get('set-cookie')).toBeNull();
  });
});
