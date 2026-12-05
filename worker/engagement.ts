// The optional first-party page-engagement collector: the signed one-document
// token, the request gates both engagement routes share, and the strict body
// parsers. Pure apart from WebCrypto, so the unit project loads it; the routes
// are worker/routes/engagement.ts and the store is MetricsDO.recordEngagement.
//
// What a token is. Six claims ({nonce, surface, cohort, issuedAt, notBefore,
// expiresAt}, shared/engagement.ts EngagementClaims), HMAC-signed with a key
// derived from SESSION_SECRET under its own domain (ENGAGEMENT_SIGNING_DOMAIN),
// so no other token this Worker signs (data tokens, DEV screen ids, quota keys)
// can ever verify as one, nor one of these as any of them. It names no room, no
// user, no address, no referrer, no device: a fresh 128-bit nonce per document,
// valid for one page view and never a visitor identifier. Its MAC is checked in
// constant time BEFORE its payload is parsed.
//
// What a token proves. That this Worker issued it for that surface and cohort,
// and (checked by the route and again by MetricsDO on their own clocks) that at
// least ENGAGEMENT_VISIBLE_MS of server time has passed since then and the token
// has not expired. That the page was in the foreground during those seconds is
// the client's word only and is NOT provable here.
//
// Who is not counted. Anything isBot catches (the coarse User-Agent rules plus
// Cloudflare's verified-bot signal, which only exists on zones with Bot
// Management: a request WITHOUT that metadata is not thereby a person), a
// speculative load, Do Not Track or Global Privacy Control, a request explicitly
// marked as DEV, test or monitor traffic (the x-engagement-exclude header, or a
// bare ?DEV query key on the route itself), and an operator Cloudflare Access has
// signed in. Unmarked owner or tester traffic that carries none of these signals
// cannot be told apart and is counted like anyone's; the counts are page views
// that passed these filters, not a measure of people.
import type { Env } from './env';
import { isBot, isSpeculative } from './open/http';
import { base64UrlDecode, base64UrlEncode, constantTimeEqual, hexEncode, hmacSha256, sha256, utf8 } from './crypto';
import { requireSecret } from './pairing/tokens';
import {
  ENGAGEMENT_TOKEN_TTL_MS,
  ENGAGEMENT_VISIBLE_MS,
  isEngagementCohort,
  isEngagementMilestone,
  isEngagementSurface,
  type EngagementClaims,
  type EngagementCohort,
  type EngagementEvent,
  type EngagementMilestone,
  type EngagementSurface,
} from '../shared/engagement';

/** The signing domain: the message the engagement key is derived under. Contains no `|` or `:`, so no message another
 *  signer in this Worker MACs with SESSION_SECRET (`roomId|expiresAt`, `dev-screen-id:...`, `screen-quota|...`) can be it. */
export const ENGAGEMENT_SIGNING_DOMAIN = 'engagement-v1';

/** The Durable Object table of live nonces (MetricsDO). Transient by design: every row expires with its token, and the
 *  MetricsDO alarm deletes it. A storage snapshot must leave out exactly this documented table (not unknown tables in
 *  general): see METRICS_SNAPSHOT_EXCLUDED_TABLES in worker/metrics-do.ts. */
export const ENGAGEMENT_NONCE_TABLE = 'engagement_nonces';

/** Random bytes in a nonce: 128 bits. Encoded as unpadded base64url, 22 characters. */
export const ENGAGEMENT_NONCE_BYTES = 16;
const NONCE_RE = /^[A-Za-z0-9_-]{22}$/;

/** Longest token accepted at all; a real one is about 270 characters. */
export const ENGAGEMENT_TOKEN_MAX_CHARS = 400;

/**
 * Explicit "do not count me" marker a page or a tool may send on both routes. Any non-empty value excludes the request
 * (204, no token); the values the product uses are ENGAGEMENT_EXCLUDE_VALUES. Not part of shared/engagement.ts yet:
 * proposed there for the client job (a DEV tab sends `dev`).
 */
export const ENGAGEMENT_EXCLUDE_HEADER = 'x-engagement-exclude';
export const ENGAGEMENT_EXCLUDE_VALUES = ['dev', 'test', 'monitor'] as const;
/** The e2e bypass header (worker/access.ts): a request carrying it is test traffic, whatever the environment. */
const E2E_BYPASS_HEADER = 'x-e2e-admin-bypass';

/** The counter each milestone writes. */
export const MILESTONE_EVENT: Readonly<Record<EngagementMilestone, EngagementEvent>> = {
  visible: 'page_visible',
  engaged: 'page_engaged',
};

/** Milestone bits of a nonce row. `engaged` implies `visible`: reaching it sets both. */
export const MILESTONE_BITS: Readonly<Record<EngagementMilestone, number>> = { visible: 1, engaged: 3 };
export const VISIBLE_BIT = 1;
export const ENGAGED_BIT = 2;

const CLAIM_KEYS = ['cohort', 'expiresAt', 'issuedAt', 'nonce', 'notBefore', 'surface'] as const;

// ---- claims --------------------------------------------------------------------

/** The dashboard surface is counted under a session cohort, every other surface under `public`, and nothing else. */
export function isCohortForSurface(surface: EngagementSurface, cohort: EngagementCohort): boolean {
  return surface === 'dashboard' ? cohort === 'session-venue' || cohort === 'session-evaluation' : cohort === 'public';
}

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const own = Object.keys(value).sort();
  const wanted = [...keys].sort();
  return own.length === wanted.length && own.every((key, i) => key === wanted[i]);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * The claims, exactly, or null: the six keys and no other, a 128-bit nonce, a surface and cohort that belong together,
 * safe positive integer times with notBefore exactly ENGAGEMENT_VISIBLE_MS after issuedAt, a lifetime of at most
 * ENGAGEMENT_TOKEN_TTL_MS, and an expiry after notBefore. Says nothing about the current time (see engagementTiming).
 */
export function parseEngagementClaims(value: unknown): EngagementClaims | null {
  if (!isPlainObject(value) || !hasExactKeys(value, CLAIM_KEYS)) return null;
  const { nonce, surface, cohort, issuedAt, notBefore, expiresAt } = value;
  if (typeof nonce !== 'string' || !NONCE_RE.test(nonce)) return null;
  if (base64UrlDecode(nonce)?.length !== ENGAGEMENT_NONCE_BYTES) return null;
  if (!isEngagementSurface(surface) || !isEngagementCohort(cohort) || !isCohortForSurface(surface, cohort)) return null;
  if (!isPositiveSafeInteger(issuedAt) || !isPositiveSafeInteger(notBefore) || !isPositiveSafeInteger(expiresAt)) return null;
  if (notBefore !== issuedAt + ENGAGEMENT_VISIBLE_MS) return null;
  const lifetime = expiresAt - issuedAt;
  if (!(lifetime > 0 && lifetime <= ENGAGEMENT_TOKEN_TTL_MS)) return null;
  if (!(expiresAt > notBefore)) return null;
  return { nonce, surface, cohort, issuedAt, notBefore, expiresAt };
}

export type EngagementTiming = 'ok' | 'too-early' | 'expired';

/** Whether `now` (server ms) lies in [notBefore, expiresAt). */
export function engagementTiming(claims: Pick<EngagementClaims, 'notBefore' | 'expiresAt'>, now: number): EngagementTiming {
  if (now < claims.notBefore) return 'too-early';
  if (now >= claims.expiresAt) return 'expired';
  return 'ok';
}

/**
 * Fresh claims issued at `now`, or null when they could not outlive their notBefore: the token lives
 * ENGAGEMENT_TOKEN_TTL_MS, shortened to `ceiling` (a session's expiry) when that comes first.
 */
export function issueEngagementClaims(
  surface: EngagementSurface,
  cohort: EngagementCohort,
  now: number,
  ceiling: number = Number.POSITIVE_INFINITY,
): EngagementClaims | null {
  if (!isPositiveSafeInteger(now)) throw new Error('engagement-bad-clock');
  const notBefore = now + ENGAGEMENT_VISIBLE_MS;
  const expiresAt = Math.min(now + ENGAGEMENT_TOKEN_TTL_MS, ceiling);
  if (!(expiresAt > notBefore)) return null;
  const nonce = base64UrlEncode(crypto.getRandomValues(new Uint8Array(ENGAGEMENT_NONCE_BYTES)));
  const claims = parseEngagementClaims({ nonce, surface, cohort, issuedAt: now, notBefore, expiresAt });
  if (claims === null) throw new Error('engagement-bad-claims');
  return claims;
}

// ---- the token ---------------------------------------------------------------------

async function signingKey(env: Env): Promise<Uint8Array> {
  return hmacSha256(requireSecret(env, 'SESSION_SECRET'), ENGAGEMENT_SIGNING_DOMAIN);
}

/** `base64url(JSON claims) + '.' + base64url(HMAC-SHA256(derived key, that base64url))`. Throws on invalid claims. */
export async function signEngagementToken(env: Env, claims: EngagementClaims): Promise<string> {
  const checked = parseEngagementClaims(claims);
  if (checked === null) throw new Error('engagement-bad-claims');
  // Fixed key order, so equal claims always make the same payload.
  const payload = base64UrlEncode(
    utf8(JSON.stringify({
      nonce: checked.nonce,
      surface: checked.surface,
      cohort: checked.cohort,
      issuedAt: checked.issuedAt,
      notBefore: checked.notBefore,
      expiresAt: checked.expiresAt,
    })),
  );
  const mac = await hmacSha256(await signingKey(env), payload);
  return `${payload}.${base64UrlEncode(mac)}`;
}

/**
 * The token's claims when its MAC is this Worker's (constant-time) and its claims are well formed; null for anything
 * else, never a throw for bad input. Does not look at the clock: call engagementTiming with the server's time.
 * Throws only when SESSION_SECRET is missing, which is the deployment's fault, not the caller's.
 */
export async function verifyEngagementToken(env: Env, token: unknown): Promise<EngagementClaims | null> {
  if (typeof token !== 'string' || token.length === 0 || token.length > ENGAGEMENT_TOKEN_MAX_CHARS) return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [payload, macText] = parts as [string, string];
  if (payload.length === 0) return null;
  const mac = base64UrlDecode(macText);
  if (mac === null || mac.length !== 32) return null;
  const key = await signingKey(env);
  const expected = await hmacSha256(key, payload);
  if (!constantTimeEqual(expected, mac)) return null;
  const bytes = base64UrlDecode(payload);
  if (bytes === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes));
  } catch {
    return null;
  }
  return parseEngagementClaims(parsed);
}

/** What MetricsDO stores for a nonce: SHA-256 of it under the signing domain, hex. The nonce itself is never stored. */
export async function engagementNonceHash(nonce: string): Promise<string> {
  return hexEncode(await sha256(`${ENGAGEMENT_SIGNING_DOMAIN}:${nonce}`));
}

export const NONCE_HASH_RE = /^[0-9a-f]{64}$/;

// ---- the request gates both routes share -----------------------------------------------

export interface Refusal {
  status: number;
  error: string;
}

/** Fetch Metadata, when the browser sends it: an ordinary same-origin fetch(), not a navigation, a frame or a no-cors load. */
export function fetchMetadataAllowed(request: Request): boolean {
  const site = request.headers.get('sec-fetch-site');
  const mode = request.headers.get('sec-fetch-mode');
  const dest = request.headers.get('sec-fetch-dest');
  if (site !== null && site.toLowerCase() !== 'same-origin') return false;
  if (mode !== null && mode.toLowerCase() !== 'same-origin' && mode.toLowerCase() !== 'cors') return false;
  if (dest !== null && dest.toLowerCase() !== 'empty') return false;
  // Only a user-activated navigation sends Sec-Fetch-User.
  return request.headers.get('sec-fetch-user') === null;
}

/** `application/json`, optionally with `charset=utf-8` and nothing else. */
export function isJsonMediaType(value: string | null): boolean {
  if (value === null) return false;
  const [type, ...params] = value.split(';').map((part) => part.trim().toLowerCase());
  if (type !== 'application/json') return false;
  return params.every((param) => param === 'charset=utf-8' || param === 'charset="utf-8"');
}

/**
 * The header-only gates, cheapest first, or null when the request may proceed to the rate limit: exactly this origin
 * in `Origin` (a missing Origin is refused: these are browser-only routes), Fetch Metadata of a same-origin fetch, and
 * a JSON body. The method has already been checked.
 */
export function engagementRequestRefusal(request: Request, url: URL): Refusal | null {
  const origin = request.headers.get('origin');
  if (origin === null || origin !== url.origin) return { status: 403, error: 'forbidden' };
  if (!fetchMetadataAllowed(request)) return { status: 403, error: 'forbidden' };
  if (!isJsonMediaType(request.headers.get('content-type'))) return { status: 415, error: 'unsupported-media-type' };
  return null;
}

/**
 * The exclusions a request's own headers decide: automation (isBot), a speculative load, Do Not Track, Global Privacy
 * Control, and an explicit DEV/test/monitor marker. Operators (Access) are decided by the route. Headers are tested
 * and dropped, never stored or logged.
 */
export function isExcludedByHeaders(request: Request): boolean {
  if (isBot(request) || isSpeculative(request)) return true;
  if (request.headers.get('dnt')?.trim() === '1') return true;
  if (request.headers.get('sec-gpc')?.trim() === '1') return true;
  const marker = request.headers.get(ENGAGEMENT_EXCLUDE_HEADER);
  if (marker !== null && marker.trim() !== '') return true;
  return request.headers.get(E2E_BYPASS_HEADER) !== null;
}

/** The DEV query key (`?DEV`, `&DEV`, `?DEV=1`; case-sensitive), the same rule as app DEV routing. */
const DEV_QUERY_KEY = 'DEV';

/**
 * An explicit `?DEV` on either engagement path: excluded like the header marker (worker/hitno/dev.ts isDevRequest and
 * app/src/core/dev-mode.ts hasDevFlag use the same rule). Only the key's presence is tested: no query value is read,
 * kept or passed on, and nothing in the query (a token least of all) is ever accepted as input.
 */
export function isExcludedByQuery(url: URL): boolean {
  return url.searchParams.has(DEV_QUERY_KEY);
}

// ---- the bodies -------------------------------------------------------------------------

function parseObject(text: string, keys: readonly string[]): Record<string, unknown> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isPlainObject(parsed) || !hasExactKeys(parsed, keys)) return null;
  return parsed;
}

/** `{surface}` and nothing else. */
export function parseStartBody(text: string): { surface: EngagementSurface } | null {
  const body = parseObject(text, ['surface']);
  if (body === null || !isEngagementSurface(body.surface)) return null;
  return { surface: body.surface };
}

/** `{token, milestone}` and nothing else; the token's shape only (verifyEngagementToken decides the rest). */
export function parseEventBody(text: string): { token: string; milestone: EngagementMilestone } | null {
  const body = parseObject(text, ['milestone', 'token']);
  if (body === null || !isEngagementMilestone(body.milestone)) return null;
  if (typeof body.token !== 'string' || body.token.length === 0 || body.token.length > ENGAGEMENT_TOKEN_MAX_CHARS) return null;
  return { token: body.token, milestone: body.milestone };
}
