// /api/statistika: the system report (sources and the tram model, no person in
// it). The route rate-limits, edge-caches per window and forwards a miss to
// MetricsDO.fetch; here its forward is worker/stats/serve.ts serveMetrics over a
// fake store, except where the whole Worker and the real MetricsDO answer.
import { SELF, createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { FORECAST_METHOD, type ForecastAccuracy, type ForecastMode } from '../../shared/forecast-measurement';
import type { LiveTables, PublicStats } from '../../shared/statistika';
import type { Env } from '../../worker/env';
import type { MetricsTotalRow } from '../../worker/metrics-rows';
import { STATISTIKA_TTL_SECONDS, allowSameOriginFrame, handleStatistika, type StatistikaDeps } from '../../worker/routes/statistika';
import { APP_SECURITY_HEADERS, DATA_SECURITY_HEADERS } from '../../worker/security-headers';
import { serveMetrics, type MetricsSource } from '../../worker/stats/serve';

const allowAll = { limit: async () => ({ success: true }) };
const NOW = () => new Date('2026-09-24T10:00:00Z');

const SYSTEM: MetricsTotalRow[] = [
  { day: '', event: 'source_fetch', dim1: 'zet-rt', dim2: 'ok', count: 23 },
  { day: '', event: 'twin_tick', dim1: 'ok', dim2: 'warm', count: 900 },
];

interface Over {
  now?: () => Date;
  totals?: MetricsSource['totals'];
  loadLive?: (env: Env) => Promise<LiveTables | null>;
  loadForecastAccuracy?: (env: Env, mode: ForecastMode, since: string, until: string) => Promise<ForecastAccuracy>;
}

/** The route's forward, answered by serveMetrics over a fake store; `calls.usage` counts store reads. */
function deps(over: Over = {}): StatistikaDeps & { calls: { usage: number } } {
  const calls = { usage: 0 };
  const unused = async (): Promise<never> => {
    throw new Error('not read by /api/statistika');
  };
  const source: MetricsSource = {
    totals: async (since, events, byDay) => {
      calls.usage += 1;
      if (over.totals) return over.totals(since, events, byDay);
      return byDay ? [] : SYSTEM;
    },
    summary: unused, page: unused, observationHours: unused, usageCells: unused, engagementMeter: unused, importLegacy: unused,
  };
  return {
    calls,
    forward: (e, request) => serveMetrics(request, e, {
      source,
      now: over.now ?? NOW,
      loadLive: over.loadLive ?? (async () => null),
      loadForecastAccuracy: over.loadForecastAccuracy ?? (async () => { throw new Error('no twin'); }),
    }),
  };
}

async function call(host: string, path: string, d: StatistikaDeps, init: RequestInit = {}, rl: Env['RL_OPEN'] = allowAll as unknown as Env['RL_OPEN']) {
  const testEnv = { ...(env as unknown as Env), RL_OPEN: rl } as Env;
  const request = new Request(`https://${host}${path}`, init);
  const ctx = createExecutionContext();
  const response = await handleStatistika(request, testEnv, ctx, new URL(request.url), d);
  await waitOnExecutionContext(ctx);
  return response;
}

describe('/api/statistika', () => {
  it('answers anyone, with the system report alone, edge-cacheable for five minutes', async () => {
    const response = (await call('st-a.test', '/api/statistika?dani=7', deps()))!;
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe(`public, max-age=0, s-maxage=${STATISTIKA_TTL_SECONDS}`);
    expect(response.headers.get('access-control-allow-origin')).toBe('*');
    for (const [name, value] of Object.entries(DATA_SECURITY_HEADERS)) expect(response.headers.get(name), name).toBe(value);
    const body = (await response.json()) as PublicStats;
    expect(body.window).toEqual({ days: 7, since: '2026-09-18', today: '2026-09-24', timeZone: 'Europe/Zagreb' });
    expect(body.system.sources).toEqual([{ module: 'zet-rt', ok: 23, partial: 0, stale: 0, error: 0 }]);
    // No number about people (rework L9): no venues, temporary screens, /hitno or publication rule.
    expect(Object.keys(body).sort()).toEqual(['days', 'generatedAt', 'legacy', 'system', 'version', 'window']);
  });

  it('keeps issued forecasts tram-only and labels the old mixed series separately', async () => {
    for (const mode of ['tram', 'bus'] as const) {
      const response = await call(`st-forecast-${mode}.test`, '/api/statistika', deps({
        loadForecastAccuracy: async (_env, _m, sinceDay, untilDay) => ({
          mode, sinceDay, untilDay, measurementVersion: FORECAST_METHOD, daysWithEvidence: [], cells: [],
        }) as unknown as ForecastAccuracy,
      }));
      const body = await response!.json<PublicStats>();
      expect(body.system.hindsightMethod).toBe('legacy-v0-mixed-mode-feed-clock');
      if (mode === 'tram') expect(body.system.tramForecastAccuracy).toMatchObject({ mode, measurementVersion: FORECAST_METHOD });
      else expect(body.system.tramForecastAccuracy).toBeNull();
    }
  });

  it('counts the window in calendar days across a DST change', async () => {
    // Sun 25 October 2026, 23:30 CET: the last hour of the 25-hour day.
    const body = (await (await call('st-dst.test', '/api/statistika?dani=7', deps({ now: () => new Date('2026-10-25T22:30:00Z') })))!.json()) as PublicStats;
    expect(body.window).toEqual({ days: 7, since: '2026-10-19', today: '2026-10-25', timeZone: 'Europe/Zagreb' });
    expect(body.days).toHaveLength(7);
  });

  it('uses the same 90-day cache entry for an absent or unsupported dani', async () => {
    const d = deps();
    const first = (await (await call('st-b.test', '/api/statistika?dani=31', d))!.json()) as PublicStats;
    const second = (await (await call('st-b.test', '/api/statistika', d))!.json()) as PublicStats;
    expect(first.window).toEqual({ days: 90, since: '2026-06-27', today: '2026-09-24', timeZone: 'Europe/Zagreb' });
    expect(second.window).toEqual(first.window);
    // One miss: the window's totals and its per-day ticks, two reads of one forward.
    expect(d.calls.usage).toBe(2);
  });

  it('says 429 with Retry-After when the per-IP budget is spent, and never reads the counters', async () => {
    const d = deps();
    const response = (await call('st-c.test', '/api/statistika', d, {}, { limit: async () => ({ success: false }) } as unknown as Env['RL_OPEN']))!;
    expect(response.status).toBe(429);
    expect(response.headers.get('retry-after')).toBe('60');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(d.calls.usage).toBe(0);
  });

  it('answers HEAD without a body and refuses other methods', async () => {
    const head = (await call('st-d.test', '/api/statistika', deps(), { method: 'HEAD' }))!;
    expect(head.status).toBe(200);
    expect(await head.text()).toBe('');
    const post = (await call('st-d.test', '/api/statistika', deps(), { method: 'POST' }))!;
    expect(post.status).toBe(405);
    expect(post.headers.get('allow')).toBe('GET, HEAD');
  });

  it('says 503 and caches nothing when the counters cannot be read', async () => {
    let fail = true;
    const d = deps({
      totals: async () => {
        if (fail) throw new Error('storage down');
        return [];
      },
    });
    const down = (await call('st-e.test', '/api/statistika', d))!;
    expect(down.status).toBe(503);
    expect(down.headers.get('cache-control')).toBe('no-store');
    fail = false;
    expect((await call('st-e.test', '/api/statistika', d))!.status).toBe(200);
  });

  it('says 503 when MetricsDO cannot be reached at all', async () => {
    const down = (await call('st-h.test', '/api/statistika', { forward: async () => { throw new Error('unreachable'); } }))!;
    expect(down.status).toBe(503);
    expect(down.headers.get('cache-control')).toBe('no-store');
  });

  it('keeps the report standing when the twin cannot answer', async () => {
    const body = (await (await call('st-f.test', '/api/statistika', deps({ loadLive: async () => null })))!.json()) as PublicStats;
    expect(body.system.live).toBeNull();
  });

  it('is public through the whole Worker and the real MetricsDO, with no Access header, and no router-only header', async () => {
    const response = await SELF.fetch('https://zagreb.aningfilm.hr/api/statistika?dani=7');
    expect(response.status).toBe(200);
    expect(response.headers.get('x-kajima-ttl')).toBeNull();
    const body = (await response.json()) as PublicStats;
    expect(body.version).toBe(1);
    expect(body.legacy).toBe(true);
    expect(body.days).toHaveLength(7);
  });

  it('leaves every other path to the next handler', async () => {
    expect(await call('st-g.test', '/api/statistika/x', deps())).toBeNull();
    expect(await call('st-g.test', '/stats', deps())).toBeNull();
  });
});

describe('/statistika/, the one page this site may frame', () => {
  it('turns the app policy frame-ancestors none into self, and DENY into SAMEORIGIN', () => {
    const asset = new Response('<!doctype html>', { headers: { 'content-type': 'text/html', ...APP_SECURITY_HEADERS } });
    const out = allowSameOriginFrame(asset);
    expect(out.headers.get('content-security-policy')).toBe(APP_SECURITY_HEADERS['Content-Security-Policy'].replace("frame-ancestors 'none'", "frame-ancestors 'self'"));
    expect(out.headers.get('content-security-policy')).not.toContain("frame-ancestors 'none'");
    expect(out.headers.get('x-frame-options')).toBe('SAMEORIGIN');
    expect(out.headers.get('strict-transport-security')).toBe(APP_SECURITY_HEADERS['Strict-Transport-Security']);
  });

  it('serves the asset through that rewrite, and leaves non-HTML answers alone', async () => {
    const html = new Response('<!doctype html>', { headers: { 'content-type': 'text/html; charset=utf-8', ...APP_SECURITY_HEADERS } });
    const assets = { fetch: async () => html.clone() } as unknown as Fetcher;
    const testEnv = { ...(env as unknown as Env), ASSETS: assets } as Env;
    const request = new Request('https://zagreb.aningfilm.hr/statistika/');
    const page = (await handleStatistika(request, testEnv, createExecutionContext(), new URL(request.url)))!;
    expect(page.headers.get('x-frame-options')).toBe('SAMEORIGIN');
    const redirect = { fetch: async () => new Response(null, { status: 307, headers: { location: '/statistika/', 'x-frame-options': 'DENY' } }) } as unknown as Fetcher;
    const bare = new Request('https://zagreb.aningfilm.hr/statistika');
    const moved = (await handleStatistika(bare, { ...testEnv, ASSETS: redirect } as Env, createExecutionContext(), new URL(bare.url)))!;
    expect(moved.status).toBe(307);
    expect(moved.headers.get('x-frame-options')).toBe('DENY');
  });
});
