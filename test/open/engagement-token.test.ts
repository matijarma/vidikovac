// The engagement token and the request gates (worker/engagement.ts): what a
// token may carry, who can sign one, when it counts, and which requests are
// refused or quietly not counted.
import { describe, expect, it } from 'vitest';
import type { Env } from '../../worker/env';
import {
  ENGAGEMENT_TOKEN_TTL_MS,
  ENGAGEMENT_VISIBLE_MS,
  type EngagementClaims,
} from '../../shared/engagement';
import {
  engagementNonceHash,
  engagementRequestRefusal,
  engagementTiming,
  isExcludedByHeaders,
  issueEngagementClaims,
  parseEngagementClaims,
  parseEventBody,
  parseStartBody,
  requireEngagementSecret,
  signEngagementToken,
  verifyEngagementToken,
} from '../../worker/engagement';
import { base64UrlDecode, base64UrlEncode, hmacSha256, utf8 } from '../../worker/crypto';

const env = { ENGAGEMENT_SECRET: 'unit-engagement-secret-0123456789' } as Env;
const otherEnv = { ENGAGEMENT_SECRET: 'another-engagement-secret-98765' } as Env;
const T = 1_790_000_000_000;
const ORIGIN = 'https://vidikovac.test';
const BROWSER_UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36';

function claims(overrides: Partial<EngagementClaims> = {}): EngagementClaims {
  const issued = issueEngagementClaims('statistika', 'public', T);
  return { ...issued, ...overrides };
}

function payloadOf(token: string): Record<string, unknown> {
  return JSON.parse(new TextDecoder().decode(base64UrlDecode(token.split('.')[0]!)!)) as Record<string, unknown>;
}

/** A token whose payload is anything at all, MACed the way a holder of the engagement key would. */
async function forged(payload: unknown, key: string | Uint8Array): Promise<string> {
  const body = base64UrlEncode(utf8(JSON.stringify(payload)));
  return `${body}.${base64UrlEncode(await hmacSha256(key, body))}`;
}

describe('engagement claims', () => {
  it('issues exactly six claims, a 128-bit nonce, 10 s notBefore and a 15 min lifetime', () => {
    const c = issueEngagementClaims('statistika', 'public', T)!;
    expect(Object.keys(c).sort()).toEqual(['cohort', 'expiresAt', 'issuedAt', 'nonce', 'notBefore', 'surface']);
    expect(base64UrlDecode(c.nonce)).toHaveLength(16);
    expect(c.notBefore).toBe(T + ENGAGEMENT_VISIBLE_MS);
    expect(c.expiresAt).toBe(T + ENGAGEMENT_TOKEN_TTL_MS);
    expect(issueEngagementClaims('statistika', 'public', T)!.nonce).not.toBe(c.nonce);
  });

  it('gives every token the full lifetime: no session ceiling is left to shorten it', () => {
    expect(issueEngagementClaims('dashboard', 'public', T).expiresAt).toBe(T + ENGAGEMENT_TOKEN_TTL_MS);
    expect(issueEngagementClaims.length).toBe(3);
  });

  it('refuses every cohort but public, and the screen-era surfaces', () => {
    expect(parseEngagementClaims(claims({ surface: 'dashboard', cohort: 'public' }))).not.toBeNull();
    expect(parseEngagementClaims(claims({ surface: 'about', cohort: 'public' }))).not.toBeNull();
    expect(parseEngagementClaims(claims({ surface: 'dashboard', cohort: 'session-venue' as never }))).toBeNull();
    expect(parseEngagementClaims(claims({ surface: 'dashboard', cohort: 'session-evaluation' as never }))).toBeNull();
    for (const surface of ['landing', 'code-entry', 'kiosk-setup']) {
      expect(parseEngagementClaims(claims({ surface: surface as never })), surface).toBeNull();
    }
  });

  it('refuses unsafe or inconsistent times', () => {
    const big = Number.MAX_SAFE_INTEGER;
    const bad: Partial<EngagementClaims>[] = [
      { issuedAt: big + 1, notBefore: big + 1 + ENGAGEMENT_VISIBLE_MS, expiresAt: big + 1 + ENGAGEMENT_TOKEN_TTL_MS },
      { issuedAt: T + 0.5 },
      { issuedAt: -1, notBefore: -1 + ENGAGEMENT_VISIBLE_MS, expiresAt: ENGAGEMENT_TOKEN_TTL_MS },
      { notBefore: T + ENGAGEMENT_VISIBLE_MS - 1 },
      { notBefore: T + ENGAGEMENT_VISIBLE_MS + 1 },
      { expiresAt: T + ENGAGEMENT_TOKEN_TTL_MS + 1 },
      { expiresAt: T + ENGAGEMENT_VISIBLE_MS },
      { expiresAt: T },
      { issuedAt: Number.NaN },
      { expiresAt: Number.POSITIVE_INFINITY },
      { issuedAt: String(T) as never },
    ];
    for (const overrides of bad) expect(parseEngagementClaims(claims(overrides)), JSON.stringify(overrides)).toBeNull();
  });

  it('refuses a missing, extra or malformed field', () => {
    const { nonce: _nonce, ...withoutNonce } = claims();
    expect(parseEngagementClaims(withoutNonce)).toBeNull();
    expect(parseEngagementClaims({ ...claims(), roomId: 'ROOM' })).toBeNull();
    expect(parseEngagementClaims({ ...claims(), nonce: 'short' })).toBeNull();
    expect(parseEngagementClaims({ ...claims(), nonce: '='.repeat(22) })).toBeNull();
    expect(parseEngagementClaims([claims()])).toBeNull();
    expect(parseEngagementClaims(null)).toBeNull();
  });

  it('judges the window on the server clock: [notBefore, expiresAt)', () => {
    const c = claims();
    expect(engagementTiming(c, c.notBefore - 1)).toBe('too-early');
    expect(engagementTiming(c, c.notBefore)).toBe('ok');
    expect(engagementTiming(c, c.expiresAt - 1)).toBe('ok');
    expect(engagementTiming(c, c.expiresAt)).toBe('expired');
  });
});

describe('engagement token', () => {
  it('round-trips, and carries nothing but the six claims', async () => {
    const c = issueEngagementClaims('dashboard', 'public', T);
    const token = await signEngagementToken(env, c);
    expect(await verifyEngagementToken(env, token)).toEqual(c);
    expect(Object.keys(payloadOf(token)).sort()).toEqual(['cohort', 'expiresAt', 'issuedAt', 'nonce', 'notBefore', 'surface']);
  });

  it('refuses any change to the payload or the MAC, and another secret', async () => {
    const token = await signEngagementToken(env, claims());
    const [payload, mac] = token.split('.') as [string, string];
    const changed = base64UrlEncode(utf8(JSON.stringify({ ...payloadOf(token), surface: 'snimka' })));
    expect(await verifyEngagementToken(env, `${changed}.${mac}`)).toBeNull();
    const flipped = mac.slice(0, -2) + (mac.at(-2) === 'A' ? 'B' : 'A') + mac.at(-1);
    expect(await verifyEngagementToken(env, `${payload}.${flipped}`)).toBeNull();
    expect(await verifyEngagementToken(env, `${payload}.`)).toBeNull();
    expect(await verifyEngagementToken(env, `${payload}.${mac}.x`)).toBeNull();
    expect(await verifyEngagementToken(otherEnv, token)).toBeNull();
    expect(await verifyEngagementToken(env, 'x'.repeat(401))).toBeNull();
    expect(await verifyEngagementToken(env, 42)).toBeNull();
  });

  it('MACs with the derived key, never with ENGAGEMENT_SECRET itself', async () => {
    // Signed with ENGAGEMENT_SECRET directly rather than the engagement key: refused.
    expect(await verifyEngagementToken(env, await forged(claims(), env.ENGAGEMENT_SECRET!))).toBeNull();
  });

  it('needs ENGAGEMENT_SECRET of at least 16 characters, and never falls back to the retired SESSION_SECRET', async () => {
    expect(requireEngagementSecret(env)).toBe('unit-engagement-secret-0123456789');
    for (const broken of [{}, { ENGAGEMENT_SECRET: '' }, { ENGAGEMENT_SECRET: 'x'.repeat(15) }, { SESSION_SECRET: 'unit-session-secret-0123456789' }]) {
      expect(() => requireEngagementSecret(broken as Env), JSON.stringify(broken)).toThrow(/ENGAGEMENT_SECRET/);
      await expect(signEngagementToken(broken as Env, claims())).rejects.toThrow(/ENGAGEMENT_SECRET/);
    }
  });

  it('refuses a correctly MACed payload whose claims are wrong', async () => {
    const key = await hmacSha256(env.ENGAGEMENT_SECRET!, 'engagement-v1');
    expect(await verifyEngagementToken(env, await forged(claims(), key))).not.toBeNull();
    expect(await verifyEngagementToken(env, await forged({ ...claims(), expiresAt: T + ENGAGEMENT_TOKEN_TTL_MS * 4 }, key))).toBeNull();
    expect(await verifyEngagementToken(env, await forged({ ...claims(), cohort: 'session-venue' }, key))).toBeNull();
    expect(await verifyEngagementToken(env, await forged({ ...claims(), surface: 'landing' }, key))).toBeNull();
    expect(await verifyEngagementToken(env, await forged({ ...claims(), count: 9 }, key))).toBeNull();
  });

  it('will not sign claims it would refuse', async () => {
    await expect(signEngagementToken(env, claims({ notBefore: T }))).rejects.toThrow();
    await expect(signEngagementToken(env, claims({ cohort: 'session-venue' as never }))).rejects.toThrow();
  });

  it('stores a SHA-256 of the nonce, never the nonce', async () => {
    const c = claims();
    const hash = await engagementNonceHash(c.nonce);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hash).not.toContain(c.nonce);
    expect(await engagementNonceHash(c.nonce)).toBe(hash);
    expect(await engagementNonceHash(claims().nonce)).not.toBe(hash);
  });
});

describe('engagement request gates', () => {
  const url = new URL(`${ORIGIN}/api/engagement/start`);
  const request = (headers: Record<string, string>) => new Request(url, { method: 'POST', headers });
  const good = { origin: ORIGIN, 'content-type': 'application/json', 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty' };

  it('wants exactly this origin', () => {
    expect(engagementRequestRefusal(request(good), url)).toBeNull();
    const { origin: _o, ...noOrigin } = good;
    expect(engagementRequestRefusal(request(noOrigin), url)?.status).toBe(403);
    expect(engagementRequestRefusal(request({ ...good, origin: 'null' }), url)?.status).toBe(403);
    expect(engagementRequestRefusal(request({ ...good, origin: 'https://evil.test' }), url)?.status).toBe(403);
    expect(engagementRequestRefusal(request({ ...good, origin: 'http://vidikovac.test' }), url)?.status).toBe(403);
    expect(engagementRequestRefusal(request({ ...good, origin: `${ORIGIN}:8443` }), url)?.status).toBe(403);
  });

  it('accepts an ordinary same-origin fetch and refuses navigations, frames, no-cors and other sites', () => {
    expect(engagementRequestRefusal(request({ ...good, 'sec-fetch-mode': 'same-origin' }), url)).toBeNull();
    const { 'sec-fetch-site': _s, 'sec-fetch-mode': _m, 'sec-fetch-dest': _d, ...noMetadata } = good;
    expect(engagementRequestRefusal(request(noMetadata), url)).toBeNull();
    for (const bad of <Record<string, string>[]>[
      { 'sec-fetch-site': 'same-site' },
      { 'sec-fetch-site': 'cross-site' },
      { 'sec-fetch-site': 'none' },
      { 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' },
      { 'sec-fetch-dest': 'iframe' },
      { 'sec-fetch-mode': 'no-cors' },
      { 'sec-fetch-user': '?1' },
    ]) {
      expect(engagementRequestRefusal(request({ ...good, ...bad }), url)?.status, JSON.stringify(bad)).toBe(403);
    }
  });

  it('wants a JSON body', () => {
    expect(engagementRequestRefusal(request({ ...good, 'content-type': 'application/json; charset=utf-8' }), url)).toBeNull();
    for (const type of ['text/plain', 'application/x-www-form-urlencoded', 'multipart/form-data', 'application/json; charset=latin1', 'application/jsonp']) {
      expect(engagementRequestRefusal(request({ ...good, 'content-type': type }), url)?.status, type).toBe(415);
    }
    const { 'content-type': _t, ...noType } = good;
    expect(engagementRequestRefusal(request(noType), url)?.status).toBe(415);
  });

  it('does not count automation, speculation, DNT, GPC or explicitly marked traffic', () => {
    const browser = { ...good, 'user-agent': BROWSER_UA };
    // Passing these filters is not evidence of a person: it only means none of them caught the request.
    expect(isExcludedByHeaders(request(browser))).toBe(false);
    const verified = new Request(url, { method: 'POST', headers: browser });
    Object.defineProperty(verified, 'cf', { value: { botManagement: { verifiedBot: true } } });
    expect(isExcludedByHeaders(verified)).toBe(true);
    for (const extra of <Record<string, string>[]>[
      { 'user-agent': '' },
      { 'user-agent': 'Mozilla/5.0 HeadlessChrome/130.0' },
      { 'user-agent': 'UptimeRobot/2.0 monitor' },
      { 'sec-purpose': 'prefetch;prerender' },
      { dnt: '1' },
      { 'sec-gpc': '1' },
      { 'x-engagement-exclude': 'dev' },
      { 'x-engagement-exclude': 'monitor' },
      { 'x-e2e-admin-bypass': 'anything' },
    ]) {
      expect(isExcludedByHeaders(request({ ...browser, ...extra })), JSON.stringify(extra)).toBe(true);
    }
    expect(isExcludedByHeaders(request({ ...browser, dnt: '0' }))).toBe(false);
  });
});

describe('engagement bodies', () => {
  it('start takes {surface} and nothing else', () => {
    expect(parseStartBody('{"surface":"statistika"}')).toEqual({ surface: 'statistika' });
    expect(parseStartBody('{"surface":"about"}')).toEqual({ surface: 'about' });
    expect(parseStartBody('{"surface":"dashboard"}')).toEqual({ surface: 'dashboard' });
    for (const text of [
      '',
      'null',
      '[]',
      '"landing"',
      '{"surface":"nowhere"}',
      '{"surface":"landing"}',
      '{"surface":"code-entry"}',
      '{"surface":"kiosk-setup"}',
      '{"surface":"landing","cohort":"session-venue"}',
      '{"surface":"dashboard","cohort":"session-evaluation"}',
      '{"surface":"landing","roomId":"ROOM000000000001"}',
      '{"surface":"landing","__proto__":{"cohort":"session-venue"}}',
      '{"surface":"landing"',
    ]) {
      expect(parseStartBody(text), text).toBeNull();
    }
  });

  it('event takes {token, milestone} and nothing else', () => {
    expect(parseEventBody('{"token":"a.b","milestone":"engaged"}')).toEqual({ token: 'a.b', milestone: 'engaged' });
    for (const text of [
      '{"token":"a.b"}',
      '{"milestone":"visible"}',
      '{"token":"a.b","milestone":"scrolled"}',
      '{"token":1,"milestone":"visible"}',
      '{"token":"","milestone":"visible"}',
      '{"token":"a.b","milestone":"visible","count":5}',
      '{"token":"a.b","milestone":"visible","surface":"landing"}',
      '{"token":"a.b","milestone":"visible","cohort":"public"}',
      '{"token":"a.b","milestone":"visible","at":1790000000000}',
      `{"token":"${'x'.repeat(401)}","milestone":"visible"}`,
    ]) {
      expect(parseEventBody(text), text).toBeNull();
    }
  });
});
