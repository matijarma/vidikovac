// /api/statistika: the system report (sources and the tram model, no person in
// it). The router rate-limits, edge-caches per window and asks MetricsDO.fetch
// on a miss (test/budget/router.workers.test.ts owns those); here what
// MetricsDO answers (worker/stats/serve.ts serveMetrics over a fake store), and
// the whole Worker with the real MetricsDO.
import { SELF, env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { FORECAST_METHOD, type ForecastAccuracy, type ForecastMode } from '../../shared/forecast-measurement';
import type { LiveTables, PublicStats } from '../../shared/statistika';
import type { Env } from '../../worker/env';
import type { MetricsTotalRow } from '../../worker/metrics-rows';

import { DATA_SECURITY_HEADERS } from '../../worker/security-headers';
import { STATISTIKA_TTL_SECONDS, serveMetrics, type MetricsSource } from '../../worker/stats/serve';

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
interface Deps {
  calls: { usage: number };
  forward: (env: Env, request: Request) => Promise<Response>;
}

function deps(over: Over = {}): Deps {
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

async function call(host: string, path: string, d: Deps, init: RequestInit = {}): Promise<Response> {
  return d.forward(env as unknown as Env, new Request(`https://${host}${path}`, init));
}

describe('/api/statistika', () => {
  it('answers anyone, with the system report alone, edge-cacheable for five minutes', async () => {
    const response = (await call('st-a.test', '/api/statistika?dani=7', deps()))!;
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe(`public, max-age=0, s-maxage=${STATISTIKA_TTL_SECONDS}`);
    expect(response.headers.get('access-control-allow-origin')).toBe('*');
    expect(response.headers.get('x-kajima-ttl')).toBe(String(STATISTIKA_TTL_SECONDS));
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

  it('reads an absent or unsupported dani as the 90-day window, the one the router keys it under', async () => {
    const d = deps();
    const first = (await (await call('st-b.test', '/api/statistika?dani=31', d))!.json()) as PublicStats;
    const second = (await (await call('st-b.test', '/api/statistika', d))!.json()) as PublicStats;
    expect(first.window).toEqual({ days: 90, since: '2026-06-27', today: '2026-09-24', timeZone: 'Europe/Zagreb' });
    expect(second.window).toEqual(first.window);
    // Each answer: the window's totals and its per-day ticks, two reads.
    expect(d.calls.usage).toBe(4);
  });

  it('refuses methods other than GET and HEAD', async () => {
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

  it('keeps the report standing when the twin cannot answer', async () => {
    const body = (await (await call('st-f.test', '/api/statistika', deps({ loadLive: async () => null })))!.json()) as PublicStats;
    expect(body.system.live).toBeNull();
  });

  it('is public through the whole Worker and the real MetricsDO, with no Access header, and no router-only header', async () => {
    const response = await SELF.fetch('https://zagreb.aningfilm.hr/api/statistika?dani=7');
    expect(response.status).toBe(200);
    expect(response.headers.get('x-kajima-ttl')).toBeNull();
    for (const [name, value] of Object.entries(DATA_SECURITY_HEADERS)) expect(response.headers.get(name), name).toBe(value);
    const body = (await response.json()) as PublicStats;
    expect(body.version).toBe(1);
    expect(body.legacy).toBe(true);
    expect(body.days).toHaveLength(7);
  });
});
