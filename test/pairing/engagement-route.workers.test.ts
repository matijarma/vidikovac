// The engagement routes inside workerd: wired into the dispatcher, the real
// RL_OPEN binding, the real RoomDO scope and the real MetricsDO store.
import { SELF, createExecutionContext, env, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import type { EngagementStartResponse } from '../../shared/engagement';
import type { Env } from '../../worker/env';
import { metricsStub } from '../../worker/metrics';
import type { MetricsDO } from '../../worker/metrics-do';
import { base64UrlDecode, signDataToken } from '../../worker/pairing/tokens';
import { handleEngagement, type EngagementDeps } from '../../worker/routes/engagement';

const testEnv = env as unknown as Env;
const ORIGIN = 'https://example.com';
const BROWSER = {
  origin: ORIGIN,
  'content-type': 'application/json',
  'sec-fetch-site': 'same-origin',
  'sec-fetch-mode': 'cors',
  'sec-fetch-dest': 'empty',
  'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36',
};

function post(path: string, body: unknown, headers: Record<string, string> = {}): Request {
  return new Request(`${ORIGIN}${path}`, { method: 'POST', headers: { ...BROWSER, ...headers }, body: JSON.stringify(body) });
}

async function direct(request: Request, deps: EngagementDeps): Promise<Response> {
  const response = await handleEngagement(request, testEnv, createExecutionContext(), new URL(request.url), deps);
  if (response === null) throw new Error('route declined');
  return response;
}

async function pinMetricsClock(ms: number | null): Promise<void> {
  await runInDurableObject(metricsStub(testEnv), (instance: MetricsDO) => {
    instance.clock = ms === null ? () => Date.now() : () => ms;
  });
}

function count(rows: { event: string; dim1: string; dim2: string; count: number }[], event: string, dim1: string, dim2: string): number {
  return rows.filter((r) => r.event === event && r.dim1 === dim1 && r.dim2 === dim2).reduce((s, r) => s + r.count, 0);
}

describe('engagement routes in the Worker', () => {
  it('are dispatched, guarded and never redirected', async () => {
    const ok = await SELF.fetch(post('/api/engagement/start', { surface: 'landing' }));
    expect(ok.status).toBe(200);
    expect(ok.headers.get('cache-control')).toBe('no-store');
    expect(ok.headers.get('access-control-allow-origin')).toBeNull();
    expect(ok.headers.get('set-cookie')).toBeNull();
    expect(((await ok.json()) as EngagementStartResponse).token).toMatch(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/);

    const { origin: _o, ...noOrigin } = BROWSER;
    const forbidden = await SELF.fetch(new Request(`${ORIGIN}/api/engagement/start`, { method: 'POST', headers: noOrigin, body: '{"surface":"landing"}' }));
    expect(forbidden.status).toBe(403);
    await forbidden.arrayBuffer();

    const bot = await SELF.fetch(post('/api/engagement/start', { surface: 'landing' }, { 'user-agent': 'Mozilla/5.0 HeadlessChrome/130.0' }));
    expect(bot.status).toBe(204);
    expect(await bot.text()).toBe('');

    const slash = await SELF.fetch(post('/api/engagement/start/', { surface: 'landing' }), { redirect: 'manual' });
    expect(slash.status).toBe(404);
    await slash.arrayBuffer();
  });

  it('a public page view: one visible, one engaged, a duplicate changes nothing', async () => {
    const now = Date.now();
    const started = await direct(post('/api/engagement/start', { surface: 'snimka' }), { now: () => now, verifyAccess: async () => false });
    const { token, notBefore } = (await started.json()) as EngagementStartResponse;

    const early = await direct(post('/api/engagement/event', { token, milestone: 'visible' }), { now: () => notBefore - 1, verifyAccess: async () => false });
    expect(early.status).toBe(425);
    await early.arrayBuffer();

    await pinMetricsClock(notBefore + 1_000);
    try {
      const at = { now: () => notBefore + 1_000, verifyAccess: async () => false };
      for (const milestone of ['engaged', 'visible', 'engaged'] as const) {
        const response = await direct(post('/api/engagement/event', { token, milestone }), at);
        expect(response.status).toBe(204);
        expect(await response.text()).toBe('');
      }
      const rows = await metricsStub(testEnv).query('2000-01-01');
      expect(count(rows, 'page_visible', 'snimka', 'public')).toBe(1);
      expect(count(rows, 'page_engaged', 'snimka', 'public')).toBe(1);
    } finally {
      await pinMetricsClock(now + 3_600_000);
      await runDurableObjectAlarm(metricsStub(testEnv));
      await pinMetricsClock(null);
    }
  });

  it('a dashboard session is counted under its room scope, and the room is in neither token nor row', async () => {
    const roomId = 'ENGAGEMENTROOM01';
    const now = Date.now();
    const sessionEnds = now + 300_000;
    const dataToken = await signDataToken(testEnv, roomId, sessionEnds);
    const started = await direct(
      post('/api/engagement/start', { surface: 'dashboard' }, { authorization: `Bearer ${dataToken}` }),
      { now: () => now, verifyAccess: async () => false },
    );
    expect(started.status).toBe(200);
    const body = (await started.json()) as EngagementStartResponse;
    expect(body.expiresAt).toBe(sessionEnds);
    const claims = new TextDecoder().decode(base64UrlDecode(body.token.split('.')[0]!)!);
    expect(claims).not.toContain(roomId);
    expect(JSON.parse(claims).cohort).toBe('session-venue'); // a room with no screen record is a venue room (metricScope)

    await pinMetricsClock(body.notBefore);
    try {
      const response = await direct(post('/api/engagement/event', { token: body.token, milestone: 'visible' }), {
        now: () => body.notBefore,
        verifyAccess: async () => false,
      });
      expect(response.status).toBe(204);
      const rows = await metricsStub(testEnv).query('2000-01-01');
      expect(count(rows, 'page_visible', 'dashboard', 'session-venue')).toBe(1);
      expect(JSON.stringify(rows)).not.toContain(roomId);
    } finally {
      await pinMetricsClock(sessionEnds);
      await runDurableObjectAlarm(metricsStub(testEnv));
      await pinMetricsClock(null);
    }
  });
});
