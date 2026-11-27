// POST /api/engagement/start and /event through the real route, with the
// signing, the gates and the data-token check real. The three Durable Object
// modules are mocked only because routes/pairing.ts (readCappedBody) imports
// them and they import 'cloudflare:workers', which this node project cannot
// load; MetricsDO is replaced at its binding and records what it was asked.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../../worker/env';
import { ENGAGEMENT_TOKEN_TTL_MS, ENGAGEMENT_VISIBLE_MS, type EngagementStartResponse } from '../../shared/engagement';
import { issueEngagementClaims, signEngagementToken } from '../../worker/engagement';
import type { EngagementWriteResult } from '../../worker/metrics-do';
import { base64UrlDecode, signDataToken } from '../../worker/pairing/tokens';
import { handleEngagement, type EngagementDeps } from '../../worker/routes/engagement';

const seams = vi.hoisted(() => ({
  scope: 'venue' as string,
  scopeCalls: [] as string[],
}));

vi.mock('../../worker/do/index-do', () => ({ indexStub: () => ({}) }));
vi.mock('../../worker/do/beacon-do', () => ({ BEACON_ID_SHAPE: /^[0-9A-HJKMNP-TV-Z]{8}$/, beaconStub: () => ({}) }));
vi.mock('../../worker/do/room-do', () => ({
  ROOM_ID_SHAPE: /^[0-9A-HJKMNP-TV-Z]{16}$/,
  roomStub: (_env: unknown, roomId: string) => ({
    scope: async () => {
      seams.scopeCalls.push(roomId);
      return seams.scope;
    },
  }),
}));

const ORIGIN = 'https://vidikovac.test';
const ROOM = 'ROOM000000000001';
const BROWSER_UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36';
const BROWSER = {
  origin: ORIGIN,
  'content-type': 'application/json',
  'sec-fetch-site': 'same-origin',
  'sec-fetch-mode': 'cors',
  'sec-fetch-dest': 'empty',
  'user-agent': BROWSER_UA,
  'CF-Connecting-IP': '198.51.100.7',
};
const ctx = { waitUntil: () => undefined, passThroughOnException: () => undefined } as unknown as ExecutionContext;

interface Store {
  calls: { token: string; milestone: string }[];
  answer: EngagementWriteResult | Error;
}

let store: Store;
let limiterKeys: string[];
let env: Env;

function makeEnv(overrides: Partial<Env> = {}): Env {
  const stub = {
    recordEngagement: async (token: string, milestone: string) => {
      store.calls.push({ token, milestone });
      if (store.answer instanceof Error) throw store.answer;
      return store.answer;
    },
  };
  return {
    SESSION_SECRET: 'unit-session-secret-0123456789',
    METRICS_DO: { idFromName: (name: string) => ({ name }), get: () => stub } as unknown as Env['METRICS_DO'],
    RL_OPEN: {
      limit: async ({ key }: { key: string }) => {
        limiterKeys.push(key);
        return { success: true };
      },
    },
    ...overrides,
  } as Env;
}

beforeEach(() => {
  store = { calls: [], answer: 'recorded' };
  limiterKeys = [];
  seams.scope = 'venue';
  seams.scopeCalls = [];
  env = makeEnv();
});

afterEach(() => vi.restoreAllMocks());

function post(path: string, body: string, headers: Record<string, string | null> = {}): Request {
  const merged: Record<string, string> = {};
  for (const [k, v] of Object.entries({ ...BROWSER, ...headers })) if (v !== null) merged[k] = v;
  return new Request(`${ORIGIN}${path}`, { method: 'POST', headers: merged, body });
}

async function call(request: Request, deps: EngagementDeps = {}, withEnv: Env = env): Promise<Response> {
  const response = await handleEngagement(request, withEnv, ctx, new URL(request.url), { verifyAccess: async () => false, ...deps });
  if (response === null) throw new Error('route declined');
  return response;
}

const start = (body: unknown, headers: Record<string, string | null> = {}, deps: EngagementDeps = {}, withEnv?: Env) =>
  call(post('/api/engagement/start', typeof body === 'string' ? body : JSON.stringify(body), headers), deps, withEnv);
const event = (body: unknown, headers: Record<string, string | null> = {}, deps: EngagementDeps = {}, withEnv?: Env) =>
  call(post('/api/engagement/event', typeof body === 'string' ? body : JSON.stringify(body), headers), deps, withEnv);

function claimsOf(token: string): Record<string, unknown> {
  return JSON.parse(new TextDecoder().decode(base64UrlDecode(token.split('.')[0]!)!)) as Record<string, unknown>;
}

function expectNoCors(response: Response): void {
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(response.headers.get('access-control-allow-origin')).toBeNull();
  expect(response.headers.get('set-cookie')).toBeNull();
  expect(response.headers.get('location')).toBeNull();
}

async function publicToken(now: number): Promise<string> {
  return signEngagementToken(env, issueEngagementClaims('landing', 'public', now)!);
}

describe('engagement routes: shape of the exchange', () => {
  it('declines other paths and answers only POST, with no CORS preflight', async () => {
    const other = new Request(`${ORIGIN}/api/engagement/start/`, { method: 'POST' });
    expect(await handleEngagement(other, env, ctx, new URL(other.url))).toBeNull();
    for (const method of ['GET', 'OPTIONS', 'PUT']) {
      const request = new Request(`${ORIGIN}/api/engagement/start`, { method, headers: { origin: ORIGIN } });
      const response = await call(request);
      expect(response.status, method).toBe(405);
      expectNoCors(response);
    }
  });

  it('issues a public token: no room, cohort public, server times only', async () => {
    const now = Date.now();
    const response = await start({ surface: 'landing' }, { authorization: 'Bearer something' }, { now: () => now });
    expect(response.status).toBe(200);
    expectNoCors(response);
    const body = (await response.json()) as EngagementStartResponse;
    expect(Object.keys(body).sort()).toEqual(['expiresAt', 'notBefore', 'serverNow', 'token']);
    expect(body.serverNow).toBe(now);
    expect(body.notBefore).toBe(now + ENGAGEMENT_VISIBLE_MS);
    expect(body.expiresAt).toBe(now + ENGAGEMENT_TOKEN_TTL_MS);
    const claims = claimsOf(body.token);
    expect(claims.cohort).toBe('public');
    expect(claims.surface).toBe('landing');
    expect(seams.scopeCalls).toEqual([]);
  });
});

describe('engagement routes: refusals before anything is read', () => {
  it('refuses a missing or foreign Origin and non-fetch Fetch Metadata', async () => {
    for (const headers of <Record<string, string | null>[]>[
      { origin: null },
      { origin: 'https://evil.test' },
      { 'sec-fetch-site': 'cross-site' },
      { 'sec-fetch-mode': 'navigate' },
      { 'sec-fetch-dest': 'iframe' },
      { 'sec-fetch-mode': 'no-cors' },
    ]) {
      for (const send of [start, event]) {
        const response = await send({ surface: 'landing' }, headers);
        expect(response.status, JSON.stringify(headers)).toBe(403);
        expect(await response.json()).toEqual({ error: 'forbidden' });
      }
    }
    expect(limiterKeys).toEqual([]);
  });

  it('refuses a non-JSON body type, an oversize body, malformed JSON and unknown fields', async () => {
    expect((await start({ surface: 'landing' }, { 'content-type': 'text/plain' })).status).toBe(415);
    expect((await start(`{"surface":"landing","pad":"${'x'.repeat(520)}"}`)).status).toBe(413);
    expect((await start('{"surface":')).status).toBe(400);
    expect((await start({ surface: 'landing', cohort: 'session-venue' })).status).toBe(400);
    expect((await start({ surface: 'dashboard', cohort: 'session-evaluation' })).status).toBe(400);
    expect((await start({ surface: 'elsewhere' })).status).toBe(400);
    expect((await event({ token: 'a.b', milestone: 'visible', count: 3 })).status).toBe(400);
    expect((await event({ token: 'a.b', milestone: 'visible', surface: 'landing' })).status).toBe(400);
    expect(store.calls).toEqual([]);
  });
});

describe('engagement routes: the rate limit fails closed', () => {
  it('uses distinct start and event keys on RL_OPEN', async () => {
    await start({ surface: 'landing' });
    await event({ token: await publicToken(Date.now() - 11_000), milestone: 'visible' });
    expect(limiterKeys).toEqual(['engagement-start:198.51.100.7', 'engagement-event:198.51.100.7']);
  });

  it('answers 429 when the limiter refuses, is missing or throws', async () => {
    const refusing = makeEnv({ RL_OPEN: { limit: async () => ({ success: false }) } });
    const missing = makeEnv({ RL_OPEN: undefined as unknown as Env['RL_OPEN'] });
    const throwing = makeEnv({ RL_OPEN: { limit: async () => { throw new Error('limiter down'); } } });
    const odd = makeEnv({ RL_OPEN: { limit: async () => ({}) as { success: boolean } } });
    for (const withEnv of [refusing, missing, throwing, odd]) {
      expect((await start({ surface: 'landing' }, {}, {}, withEnv)).status).toBe(429);
      expect((await event({ token: 'a.b', milestone: 'visible' }, {}, {}, withEnv)).status).toBe(429);
    }
    expect(store.calls).toEqual([]);
  });
});

describe('engagement routes: exclusions answer 204 with no token', () => {
  it('can pause ingestion without changing the cleanup capability', async () => {
    const disabled = makeEnv({ ENGAGEMENT_ENABLED: 'off' });
    expect((await start({ surface: 'landing' }, {}, {}, disabled)).status).toBe(204);
    expect((await event({ token: await publicToken(Date.now() - 20_000), milestone: 'visible' }, {}, {}, disabled)).status).toBe(204);
    expect(store.calls).toEqual([]);
  });
  async function expectExcluded(response: Response): Promise<void> {
    expect(response.status).toBe(204);
    expect(await response.text()).toBe('');
    expectNoCors(response);
  }

  it('excludes bots, DNT, GPC and DEV/test/monitor markers on both routes', async () => {
    const token = await publicToken(Date.now() - 11_000);
    for (const headers of <Record<string, string | null>[]>[
      { 'user-agent': null },
      { 'user-agent': 'Mozilla/5.0 HeadlessChrome/130.0' },
      { dnt: '1' },
      { 'sec-gpc': '1' },
      { 'x-engagement-exclude': 'dev' },
      { 'x-engagement-exclude': 'test' },
      { 'x-engagement-exclude': 'monitor' },
    ]) {
      await expectExcluded(await start({ surface: 'landing' }, headers));
      await expectExcluded(await event({ token, milestone: 'visible' }, headers));
    }
    expect(store.calls).toEqual([]);
  });

  it('excludes an explicit ?DEV on either path: 204, no token minted, nothing stored, no room asked', async () => {
    const token = await publicToken(Date.now() - 11_000);
    const session = await signDataToken(env, ROOM, Date.now() + 600_000);
    for (const query of ['?DEV', '?DEV=1', '?DEV=', '?x=1&DEV']) {
      await expectExcluded(await call(post(`/api/engagement/start${query}`, '{"surface":"landing"}')));
      await expectExcluded(
        await call(post(`/api/engagement/start${query}`, '{"surface":"dashboard"}', { authorization: `Bearer ${session}` })),
      );
      await expectExcluded(await call(post(`/api/engagement/event${query}`, JSON.stringify({ token, milestone: 'visible' }))));
      await expectExcluded(await call(post(`/api/engagement/event${query}`, JSON.stringify({ token, milestone: 'engaged' }))));
    }
    expect(store.calls).toEqual([]);
    expect(seams.scopeCalls).toEqual([]);
  });

  it('reads only the DEV key: other query values change nothing, and a query token is never accepted', async () => {
    // Case-sensitive like app DEV routing: a lower-case key is not the marker.
    const counted = await call(post('/api/engagement/start?dev', '{"surface":"landing"}'));
    expect(counted.status).toBe(200);
    const session = await signDataToken(env, ROOM, Date.now() + 600_000);
    const viaQuery = await call(post(`/api/engagement/start?token=${session}&surface=dashboard`, '{"surface":"dashboard"}'));
    expect(viaQuery.status).toBe(401);
    expect(seams.scopeCalls).toEqual([]);
  });

  it('excludes a Cloudflare-verified bot', async () => {
    const request = post('/api/engagement/start', '{"surface":"landing"}');
    Object.defineProperty(request, 'cf', { value: { botManagement: { verifiedBot: true } } });
    await expectExcluded(await call(request));
  });

  it('excludes an operator Access has signed in, by the existing boolean check', async () => {
    const seen: Request[] = [];
    const verifyAccess = async (_env: Env, request: Request) => {
      seen.push(request);
      return true;
    };
    await expectExcluded(await start({ surface: 'statistika' }, {}, { verifyAccess }));
    await expectExcluded(await event({ token: await publicToken(Date.now() - 11_000), milestone: 'visible' }, {}, { verifyAccess }));
    expect(seen).toHaveLength(2);
    expect(store.calls).toEqual([]);
  });
});

describe('engagement routes: the dashboard cohort', () => {
  const dashboard = (token: string | null, deps: EngagementDeps = {}) =>
    start({ surface: 'dashboard' }, token === null ? {} : { authorization: `Bearer ${token}` }, deps);

  it('requires a valid Bearer data token', async () => {
    expect((await dashboard(null)).status).toBe(401);
    expect((await dashboard('not-a-token')).status).toBe(401);
    const expired = await signDataToken(env, ROOM, Date.now() - 1);
    expect((await dashboard(expired)).status).toBe(401);
    const query = await signDataToken(env, ROOM, Date.now() + 600_000);
    const viaQuery = post(`/api/engagement/start?token=${query}`, '{"surface":"dashboard"}');
    expect((await call(viaQuery)).status).toBe(401);
    expect(seams.scopeCalls).toEqual([]);
  });

  it('derives the cohort from the room scope, asked exactly once, and never puts the room in the token', async () => {
    const session = await signDataToken(env, ROOM, Date.now() + 600_000);
    for (const [scope, cohort] of [['venue', 'session-venue'], ['evaluation', 'session-evaluation']] as const) {
      seams.scope = scope;
      seams.scopeCalls = [];
      const response = await dashboard(session);
      expect(response.status).toBe(200);
      const { token } = (await response.json()) as EngagementStartResponse;
      expect(seams.scopeCalls).toEqual([ROOM]);
      expect(claimsOf(token).cohort).toBe(cohort);
      expect(JSON.stringify(claimsOf(token))).not.toContain(ROOM);
      expect(token).not.toContain(ROOM);
    }
  });

  it('counts nothing for a DEV session', async () => {
    seams.scope = 'dev';
    const response = await dashboard(await signDataToken(env, ROOM, Date.now() + 600_000));
    expect(response.status).toBe(204);
    expect(await response.text()).toBe('');
  });

  it('ends the token with the session, and issues none with 10 s or less left', async () => {
    const now = Date.now();
    const ends = now + 120_000;
    const response = await dashboard(await signDataToken(env, ROOM, ends), { now: () => now });
    expect(((await response.json()) as EngagementStartResponse).expiresAt).toBe(ends);
    const short = await dashboard(await signDataToken(env, ROOM, now + 9_000), { now: () => now });
    expect(short.status).toBe(204);
  });

  it('does not let a public surface reach a session cohort, whatever it carries', async () => {
    const session = await signDataToken(env, ROOM, Date.now() + 600_000);
    const response = await start({ surface: 'landing' }, { authorization: `Bearer ${session}` });
    const { token } = (await response.json()) as EngagementStartResponse;
    expect(claimsOf(token).cohort).toBe('public');
    expect(seams.scopeCalls).toEqual([]);
  });
});

describe('engagement routes: event', () => {
  it('stores a milestone after 10 s of server time and answers 204 with no body, duplicates alike', async () => {
    const now = Date.now();
    const token = await publicToken(now);
    const at = { now: () => now + ENGAGEMENT_VISIBLE_MS };
    const first = await event({ token, milestone: 'visible' }, {}, at);
    expect(first.status).toBe(204);
    expect(await first.text()).toBe('');
    store.answer = 'duplicate';
    const again = await event({ token, milestone: 'visible' }, {}, at);
    expect(again.status).toBe(204);
    expect(await again.text()).toBe('');
    expect(store.calls).toEqual([{ token, milestone: 'visible' }, { token, milestone: 'visible' }]);
  });

  it('refuses early, expired and tampered tokens without asking the store', async () => {
    const now = Date.now();
    const token = await publicToken(now);
    expect((await event({ token, milestone: 'visible' }, {}, { now: () => now + ENGAGEMENT_VISIBLE_MS - 1 })).status).toBe(425);
    expect((await event({ token, milestone: 'visible' }, {}, { now: () => now + ENGAGEMENT_TOKEN_TTL_MS })).status).toBe(410);
    const [payload, mac] = token.split('.') as [string, string];
    expect((await event({ token: `${payload}x.${mac}`, milestone: 'visible' })).status).toBe(400);
    expect(store.calls).toEqual([]);
  });

  it('answers only after the store has answered', async () => {
    const now = Date.now();
    const token = await publicToken(now);
    let release: (r: EngagementWriteResult) => void = () => undefined;
    const pending = makeEnv();
    (pending.METRICS_DO as unknown as { get: () => unknown }).get = () => ({
      recordEngagement: () => new Promise<EngagementWriteResult>((resolve) => { release = resolve; }),
    });
    let settled = false;
    const answer = event({ token, milestone: 'engaged' }, {}, { now: () => now + 11_000 }, pending).then((r) => {
      settled = true;
      return r;
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(settled).toBe(false);
    release('recorded');
    expect((await answer).status).toBe(204);
  });

  it('keeps a store failure inside the route: a generic answer, and only the constant slug and reason in the log', async () => {
    const sinks = (['error', 'warn', 'log', 'info', 'debug'] as const).map((level) =>
      vi.spyOn(console, level).mockImplementation(() => undefined),
    );
    const now = Date.now();
    const token = await publicToken(now);
    const body = JSON.stringify({ token, milestone: 'visible' });
    // A dependency error that quotes everything it must never leak: the whole token, the client address, the raw
    // body, a marker of its own; in the message, the stack and a cause alike.
    const leak = `sqlite-exploded-MARKER ip=198.51.100.7 token=${token} body=${body}`;
    const failure = new Error(leak, { cause: new Error(leak) });
    failure.stack = `Error: ${leak}\n    at recordEngagement (${token})`;
    store.answer = failure;
    const response = await event(body, {}, { now: () => now + 11_000 });
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'unavailable' });
    expect(store.calls).toHaveLength(1);
    const logged = sinks.flatMap((sink) => sink.mock.calls.map((c) => c.map((part) => String(part)).join(' '))).join('\n');
    expect(logged).toContain('engagement-event-failed');
    expect(logged).toContain('engagement-unavailable');
    for (const secret of [token, token.split('.')[0]!, token.split('.')[1]!, '198.51.100.7', 'MARKER', 'sqlite', '"milestone"', 'recordEngagement']) {
      expect(logged, secret).not.toContain(secret);
    }
    store.answer = 'unavailable';
    expect((await event({ token, milestone: 'visible' }, {}, { now: () => now + 11_000 })).status).toBe(503);
  });

  it('answers 503, not a token, when the signing secret is missing', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const response = await start({ surface: 'landing' }, {}, {}, makeEnv({ SESSION_SECRET: undefined }));
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'unavailable' });
  });
});
