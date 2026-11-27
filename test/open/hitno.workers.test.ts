import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';
import type { Env } from '../../worker/env';
import { metricsStub } from '../../worker/metrics';
import type { ModuleId, ModuleSnapshot } from '../../worker/feed/schema';
import { HITNO_TTL_SECONDS } from '../../worker/hitno/route';
import { handleOpen } from '../../worker/routes/open';
import { HITNO_SECURITY_HEADERS } from '../../worker/security-headers';
import { delayedMetrics, settlesSoon } from '../pairing/metrics-fake';

const baseEnv = env as unknown as Env;
const admitAll: Env['RL_OPEN'] = { limit: async () => ({ success: true }) };
const denyAll: Env['RL_OPEN'] = { limit: async () => ({ success: false }) };

function capSnapshot(title: string): ModuleSnapshot {
  return {
    module: 'dhmz-cap',
    tier: 'open',
    status: 'live',
    fetchedAt: new Date().toISOString(),
    attribution: { text: 'Izvor: DHMZ, Otvorena dozvola', url: 'https://meteo.hr/upozorenja/cap_hr_today.xml', licence: 'Otvorena dozvola' },
    items: [
      {
        id: 'w1',
        module: 'dhmz-cap',
        kind: 'warning',
        tier: 'open',
        title,
        severity: 'severe',
        at: new Date(Date.now() - 3_600_000).toISOString(),
        until: new Date(Date.now() + 3_600_000).toISOString(),
      },
    ],
  };
}

function fakeGetModules(snapshots: ModuleSnapshot[]) {
  const calls: ModuleId[][] = [];
  const fn = async (_env: Env, _ctx: ExecutionContext, ids: ModuleId[]): Promise<ModuleSnapshot[]> => {
    calls.push(ids);
    return snapshots;
  };
  return { fn, calls };
}

async function get(host: string, path: string, init: RequestInit = {}) {
  const request = new Request(`https://${host}${path}`, init);
  return { request, url: new URL(request.url) };
}

describe('GET /hitno', () => {
  it('renders the warning from the snapshot, edge-cacheable for 60 s', async () => {
    const { fn } = fakeGetModules([capSnapshot('Narančasto upozorenje za olujni vjetar')]);
    const ctx = createExecutionContext();
    const { request, url } = await get('hitno-a.test', '/hitno');
    const response = await handleOpen(request, { ...baseEnv, RL_OPEN: admitAll }, ctx, url, { getModules: fn });
    await waitOnExecutionContext(ctx);

    expect(response).not.toBeNull();
    expect(response!.status).toBe(200);
    expect(response!.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(response!.headers.get('cache-control')).toBe(`public, max-age=0, s-maxage=${HITNO_TTL_SECONDS}`);
    expect(response!.headers.get('content-language')).toBe('hr');
    const html = await response!.text();
    expect(html).toContain('Narančasto upozorenje za olujni vjetar');
    expect(html).toContain('<span class="sev sev-severe">narančasto upozorenje</span>');
    expect(html).toContain('Izvor: DHMZ, Otvorena dozvola');
    expect(html).not.toContain('<script');
  });

  it('serves the second request of the same minute from the edge cache without calling the feed', async () => {
    const first = fakeGetModules([capSnapshot('Prvo upozorenje')]);
    const ctx1 = createExecutionContext();
    const a = await get('hitno-cache.test', '/hitno');
    await handleOpen(a.request, { ...baseEnv, RL_OPEN: admitAll }, ctx1, a.url, { getModules: first.fn });
    await waitOnExecutionContext(ctx1);

    const second = fakeGetModules([capSnapshot('Drugo upozorenje')]);
    const ctx2 = createExecutionContext();
    const b = await get('hitno-cache.test', '/hitno?x=1');
    const response = await handleOpen(b.request, { ...baseEnv, RL_OPEN: admitAll }, ctx2, b.url, { getModules: second.fn });
    await waitOnExecutionContext(ctx2);

    expect(second.calls).toHaveLength(0);
    expect(await response!.text()).toContain('Prvo upozorenje');
  });

  it('answers 429 in Croatian when RL_OPEN denies the IP, and does not touch the feed', async () => {
    const { fn, calls } = fakeGetModules([]);
    const ctx = createExecutionContext();
    const { request, url } = await get('hitno-429.test', '/hitno', { headers: { 'cf-connecting-ip': '203.0.113.9' } });
    const response = await handleOpen(request, { ...baseEnv, RL_OPEN: denyAll }, ctx, url, { getModules: fn });
    expect(response!.status).toBe(429);
    expect(response!.headers.get('retry-after')).toBe('60');
    expect(response!.headers.get('cache-control')).toBe('no-store');
    expect(await response!.text()).toContain('Previše zahtjeva');
    expect(calls).toHaveLength(0);
  });

  it('rejects methods other than GET and HEAD with 405', async () => {
    const { fn, calls } = fakeGetModules([]);
    const ctx = createExecutionContext();
    const { request, url } = await get('hitno-405.test', '/hitno', { method: 'POST' });
    const response = await handleOpen(request, { ...baseEnv, RL_OPEN: admitAll }, ctx, url, { getModules: fn });
    expect(response!.status).toBe(405);
    expect(response!.headers.get('allow')).toBe('GET, HEAD');
    expect(calls).toHaveLength(0);
  });

  it('renders every panel as unavailable, uncached, when the feed layer throws', async () => {
    const ctx = createExecutionContext();
    const { request, url } = await get('hitno-down.test', '/hitno');
    const response = await handleOpen(request, { ...baseEnv, RL_OPEN: admitAll }, ctx, url, {
      getModules: async () => {
        throw new Error('kv-unavailable');
      },
    });
    await waitOnExecutionContext(ctx);
    expect(response!.status).toBe(200);
    expect(response!.headers.get('cache-control')).toBe('no-store');
    const html = await response!.text();
    expect(html).toContain('Izvor trenutačno nedostupan');
    expect(html).toContain('href="tel:112"');
  });

  it('ignores paths that are not /hitno or /open', async () => {
    const ctx = createExecutionContext();
    const { request, url } = await get('hitno-null.test', '/nesto-drugo');
    expect(await handleOpen(request, baseEnv, ctx, url)).toBeNull();
  });
});

// The hitno_view counter inside workerd: the real ExecutionContext, the real
// Cache API, a real `request.cf`, and MetricsDO replaced at its binding by a
// write that lands only when the test says so (test/pairing/metrics-fake.ts).
// What is counted is a coarse cut of the requests, not a count of people.
describe('GET /hitno: the hitno_view counter', () => {
  const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
  const NAVIGATION: Record<string, string> = { 'user-agent': BROWSER_UA, 'sec-fetch-dest': 'document', 'sec-fetch-mode': 'navigate' };

  it('writes the new method into a separate real counter cell and leaves legacy cells intact', async () => {
    const store = metricsStub(baseEnv);
    const before = await store.query('2000-01-01');
    const sum = (rows: typeof before, method: string) => rows
      .filter((r) => r.event === 'hitno_view' && r.dim1 === 'page' && r.dim2 === method)
      .reduce((total, r) => total + r.count, 0);
    await store.record('hitno_view', 'page', ''); // A pre-cutover row, retained as recorded.
    const ctx = createExecutionContext();
    const request = new Request('https://hitno-method-boundary.test/hitno', { headers: NAVIGATION });
    const response = await handleOpen(request, { ...baseEnv, RL_OPEN: admitAll }, ctx, new URL(request.url), {
      getModules: fakeGetModules([]).fn,
    });
    await response!.arrayBuffer();
    await waitOnExecutionContext(ctx);
    const after = await store.query('2000-01-01');
    expect(sum(after, '')).toBe(sum(before, '') + 1);
    expect(sum(after, 'filtered-v2')).toBe(sum(before, 'filtered-v2') + 1);
  });

  /** One request through handleOpen; every write it sends lands, and the count is how many there were. */
  async function writesFor(host: string, init: { method?: string; headers?: Record<string, string>; search?: string; cf?: unknown } = {}): Promise<number> {
    const { binding, writes } = delayedMetrics();
    const ctx = createExecutionContext();
    const request = new Request(`https://${host}/hitno${init.search ?? ''}`, {
      method: init.method ?? 'GET',
      headers: init.headers ?? NAVIGATION,
      ...(init.cf === undefined ? {} : { cf: init.cf as IncomingRequestCfProperties }),
    });
    const response = await handleOpen(request, { ...baseEnv, RL_OPEN: admitAll, METRICS_DO: binding }, ctx, new URL(request.url), {
      getModules: fakeGetModules([capSnapshot('Upozorenje')]).fn,
    });
    expect(response!.status).toBe(request.method === 'POST' ? 405 : 200);
    await response!.arrayBuffer();
    for (const write of writes) write.land();
    await waitOnExecutionContext(ctx);
    expect(writes.every((write) => write.committed && write.event === 'hitno_view' && write.dim1 === 'page' && write.dim2 === 'filtered-v2')).toBe(true);
    return writes.length;
  }

  it('the page goes out before the write lands, and waiting on ctx waits through the write', async () => {
    // Prime the edge cache, so the second request's ctx holds the counter write and nothing else.
    expect(await writesFor('hitno-count-wait.test')).toBe(1);

    const { binding, writes } = delayedMetrics();
    const ctx = createExecutionContext();
    const { request, url } = await get('hitno-count-wait.test', '/hitno', { headers: NAVIGATION });
    const response = await handleOpen(request, { ...baseEnv, RL_OPEN: admitAll, METRICS_DO: binding }, ctx, url, { getModules: fakeGetModules([]).fn });
    expect(response!.status).toBe(200);
    expect(await response!.text()).not.toContain('<script');
    for (const [k, v] of Object.entries(HITNO_SECURITY_HEADERS)) expect(response!.headers.get(k)).toBe(v);
    expect(writes).toHaveLength(1);
    expect(writes[0]!.committed).toBe(false);

    const waited = waitOnExecutionContext(ctx);
    expect(await settlesSoon(waited, 20)).toBe(false);
    writes[0]!.land();
    await waited;
    expect(writes[0]!.committed).toBe(true);
  });

  it('a write MetricsDO rejects: the page is the same, waiting on ctx still ends, and the failure is logged once', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const { binding, writes } = delayedMetrics();
      const ctx = createExecutionContext();
      const { request, url } = await get('hitno-count-fail.test', '/hitno', { headers: NAVIGATION });
      const response = await handleOpen(request, { ...baseEnv, RL_OPEN: admitAll, METRICS_DO: binding }, ctx, url, { getModules: fakeGetModules([]).fn });
      expect(response!.status).toBe(200);
      expect(await response!.text()).toContain('href="tel:112"');
      writes[0]!.fail(new Error('MetricsDO overloaded'));
      await waitOnExecutionContext(ctx);
      const failures = consoleError.mock.calls.map(([line]) => String(line)).filter((line) => line.includes('metrics-write-failed'));
      expect(failures).toHaveLength(1);
      expect(failures[0]).toContain('hitno_view');
    } finally {
      consoleError.mockRestore();
    }
  });

  it('counts a document GET, rendered or from the cache, and one from a browser that sends no Fetch Metadata', async () => {
    expect(await writesFor('hitno-count-doc.test')).toBe(1);
    expect(await writesFor('hitno-count-doc.test', { search: '?x=1' })).toBe(1);
    expect(await writesFor('hitno-count-doc.test', { headers: { 'user-agent': BROWSER_UA } })).toBe(1);
    expect(await writesFor('hitno-count-doc.test', { cf: { botManagement: { verifiedBot: false } } })).toBe(1);
  });

  it('counts none of HEAD, prefetch, prerender, a framed load, a fetch(), known bots and monitors, an empty User-Agent, a verified bot, DEV', async () => {
    const host = 'hitno-count-none.test';
    expect(await writesFor(host, { method: 'HEAD' })).toBe(0);
    expect(await writesFor(host, { headers: { ...NAVIGATION, 'sec-purpose': 'prefetch' } })).toBe(0);
    expect(await writesFor(host, { headers: { ...NAVIGATION, 'sec-purpose': 'prefetch;prerender' } })).toBe(0);
    expect(await writesFor(host, { headers: { ...NAVIGATION, purpose: 'prefetch' } })).toBe(0);
    expect(await writesFor(host, { headers: { ...NAVIGATION, 'sec-fetch-dest': 'iframe' } })).toBe(0);
    expect(await writesFor(host, { headers: { ...NAVIGATION, 'sec-fetch-dest': 'empty', 'sec-fetch-mode': 'cors' } })).toBe(0);
    for (const ua of [
      'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
      'Mozilla/5.0 (compatible; CensysInspect/1.1; +https://about.censys.io/)',
      'facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)',
      'curl/8.5.0',
      'python-requests/2.31.0',
      'Wget/1.21.4',
      '',
    ]) {
      expect(await writesFor(host, { headers: { ...NAVIGATION, 'user-agent': ua } }), ua || 'empty User-Agent').toBe(0);
    }
    expect(await writesFor(host, { cf: { botManagement: { verifiedBot: true } } })).toBe(0);
    expect(await writesFor(host, { search: '?DEV' })).toBe(0);
    // And the control on the same host: a plain document GET still counts.
    expect(await writesFor(host)).toBe(1);
  });

  it('counts neither a 405 nor a 429', async () => {
    expect(await writesFor('hitno-count-405.test', { method: 'POST' })).toBe(0);
    const { binding, writes } = delayedMetrics();
    const ctx = createExecutionContext();
    const { request, url } = await get('hitno-count-429.test', '/hitno', { headers: NAVIGATION });
    const response = await handleOpen(request, { ...baseEnv, RL_OPEN: denyAll, METRICS_DO: binding }, ctx, url, { getModules: fakeGetModules([]).fn });
    expect(response!.status).toBe(429);
    await waitOnExecutionContext(ctx);
    expect(writes).toEqual([]);
  });
});
