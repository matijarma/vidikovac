// GET /api/statistika/v2/usage through the real Worker and a real MetricsDO:
// public page openings per surface, folded where the rows live, completed
// Zagreb days only, cacheable for five minutes, and an outage as a typed 503.
import { SELF, createExecutionContext, env, runInDurableObject, waitOnExecutionContext } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { publicUsageReportProblems, publicTransitReportProblems, type PublicTransitReport, type PublicUsageReport } from '../../shared/statistika-v2';
import type { Env } from '../../worker/env';
import type { MetricsDO } from '../../worker/metrics-do';
import { handleStatistikaV2, STATISTIKA_V2_USAGE_API, type StatistikaV2Deps } from '../../worker/routes/statistika-v2';
import { serveMetrics, type MetricsSource } from '../../worker/stats/serve';

const ENV = env as unknown as Env;
const now = () => new Date('2026-11-27T12:00:00Z');

function metrics(name: string): DurableObjectStub<MetricsDO> {
  const namespace = ENV.METRICS_DO as DurableObjectNamespace<MetricsDO>;
  return namespace.get(namespace.idFromName(name));
}

async function api(host: string, query: string, deps: StatistikaV2Deps = {}, init?: RequestInit) {
  const req = new Request(`https://${host}.test${STATISTIKA_V2_USAGE_API}${query}`, init);
  const ctx = createExecutionContext();
  const out = await handleStatistikaV2(req, ENV, ctx, new URL(req.url), { now, ...deps });
  await waitOnExecutionContext(ctx);
  return out!;
}

describe('/api/statistika/v2/usage', () => {
  it('is public through the whole Worker, and an empty store publishes no count rather than zeros', async () => {
    const response = await SELF.fetch('https://usage-empty.test/api/statistika/v2/usage');
    expect(response.status).toBe(200);
    expect(response.headers.get('access-control-allow-origin')).toBe('*');
    const body = await response.json<PublicUsageReport>();
    expect(publicUsageReportProblems(body)).toEqual([]);
    expect(body).toMatchObject({ version: 2, status: 'ready', window: { days: 90, completedDaysOnly: true }, rules: { minCell: 10, roundTo: 5 } });
    expect(body.cohorts.map((c) => c.cohort)).toEqual(['public']);
    expect(body.cohorts.every((c) => c.qualified.total === null && c.interacted.total === null)).toBe(true);
    expect(body.surfaces.every((c) => c.qualified.total === null && c.interacted.total === null)).toBe(true);
    expect(body.pausedDay).toBeNull();
    expect(response.headers.get('x-kajima-ttl')).toBeNull();
  });

  it('folds the real public counters, ignores the retired session cohorts, leaves the current day out, and caches with an ETag', async () => {
    const stub = metrics(`usage-${crypto.randomUUID()}`);
    await runInDurableObject(stub, (_i: MetricsDO, state) => {
      const put = (day: string, event: string, dim1: string, dim2: string, n: number) =>
        state.storage.sql.exec('INSERT INTO metrics_hourly (day, hour, event, dim1, dim2, count) VALUES (?, ?, ?, ?, ?, ?)', day, 10, event, dim1, dim2, n);
      put('2026-11-26', 'page_visible', 'statistika', 'public', 42);
      put('2026-11-26', 'page_engaged', 'statistika', 'public', 17);
      put('2026-11-25', 'page_visible', 'dashboard', 'session-venue', 12);
      put('2026-11-25', 'page_visible', 'dashboard', 'session-evaluation', 3);
      put('2026-11-27', 'page_visible', 'statistika', 'public', 90);
      put('2026-11-26', 'hitno_view', 'filtered-v2', '', 200);
    });
    let reads = 0;
    // The real object's store, read by MetricsDO.fetch's own code (serveMetrics) on the test's clock.
    const usage = async (e: Env, request: Request) => {
      reads++;
      return serveMetrics(request, e, { source: stub as unknown as MetricsSource, now });
    };
    const response = await api('usage-cells', '?days=7', { usage });
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('public, max-age=0, s-maxage=300');
    const body = await response.json<PublicUsageReport>();
    expect(publicUsageReportProblems(body)).toEqual([]);
    expect(body.window).toEqual({ days: 7, fromDay: '2026-11-20', throughDay: '2026-11-26', timeZone: 'Europe/Zagreb', completedDaysOnly: true });
    expect(body.cohorts.map((c) => c.cohort)).toEqual(['public']);
    const [pub] = body.cohorts;
    expect(pub).toMatchObject({ qualified: { total: 40 }, interacted: { total: 15 } });
    expect(pub!.qualified.daily.at(-1)).toBe(40);
    const statistika = body.surfaces.find((r) => r.surface === 'statistika')!;
    expect(statistika).toMatchObject({ qualified: { total: 40 }, interacted: { total: 15 } });
    expect(body.surfaces.find((r) => r.surface === 'dashboard')!.qualified.total).toBeNull();
    expect(JSON.stringify(body)).not.toContain('session-');
    // Request traffic (hitno_view) and today's 90 never enter it.
    expect(JSON.stringify(body)).not.toMatch(/90|200|hitno/);
    const tag = response.headers.get('etag')!;
    expect(tag).toMatch(/^W\/"[0-9a-f]{64}"$/);
    const again = await api('usage-cells', '?days=7', { usage }, { headers: { 'if-none-match': tag } });
    expect(again.status).toBe(304);
    expect(reads).toBe(1);
  });

  it('refuses an unknown or invalid query before reading, and answers an outage with a typed, uncached 503', async () => {
    const usage = async () => { throw new Error('must not read'); };
    for (const q of ['?days=14', '?dani=30', '?days=7&days=30']) {
      const r = await api('usage-invalid', q, { usage });
      expect(r.status, q).toBe(400);
      expect(await r.json()).toEqual({ error: 'invalid-usage-query' });
    }
    const down = await api('usage-down', '', { usage });
    expect(down.status).toBe(503);
    expect(down.headers.get('cache-control')).toBe('no-store');
    const body = await down.json<PublicUsageReport>();
    expect(body).toMatchObject({ status: 'unavailable', reasons: ['usage-unavailable'], cohorts: [], surfaces: [], pausedDay: null });
    expect(publicUsageReportProblems(body)).toEqual([]);
  });

  it('the transit report through the whole Worker conforms to the closed vocabularies', async () => {
    const response = await SELF.fetch('https://x3a-report.test/api/statistika/v2?days=7&platform=106_1&route=6&direction=0&proxy=arrival&mode=tram');
    expect(response.status).toBe(200);
    expect(publicTransitReportProblems(await response.json<PublicTransitReport>())).toEqual([]);
  });
});
