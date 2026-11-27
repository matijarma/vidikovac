// POST /api/engagement/start and POST /api/engagement/event: the optional
// first-party page-engagement collector (worker/engagement.ts says what a token
// is, proves and does not prove).
//
//   start  {surface} -> 200 {token, serverNow, notBefore, expiresAt}, or 204 with
//          no body for a request that is not counted (automation, DNT/GPC, an
//          explicit DEV/test/monitor marker, an operator, a DEV session, a
//          session with under ENGAGEMENT_VISIBLE_MS left).
//   event  {token, milestone} -> 204 once stored, a duplicate included: the
//          answer says nothing about counts.
//
// Both: POST only, exactly this origin in Origin (a missing one is refused),
// Fetch Metadata of an ordinary same-origin fetch when present, a JSON body of at
// most ENGAGEMENT_BODY_MAX_BYTES with no unknown field, RL_OPEN under its own key
// per route (a missing or failing limiter refuses, 429: telemetry is never worth
// failing open for). No CORS headers, no cookies, no redirects, Cache-Control:
// no-store on every answer. Nothing from the request (identity, headers, token,
// body, address) is stored or logged; a failure logs a constant slug and a
// constant reason only (never the caught throwable, its message or its stack)
// and answers a short generic error, and no failure here reaches any other route.
// An explicit ?DEV key on either path is excluded (204) like the header marker.
import {
  ENGAGEMENT_BODY_MAX_BYTES,
  ENGAGEMENT_EVENT_PATH,
  ENGAGEMENT_START_PATH,
  type EngagementCohort,
  type EngagementStartResponse,
} from '../../shared/engagement';
import { roomStub } from '../do/room-do';
import {
  engagementRequestRefusal,
  engagementTiming,
  isExcludedByHeaders,
  isExcludedByQuery,
  issueEngagementClaims,
  parseEventBody,
  parseStartBody,
  signEngagementToken,
  verifyEngagementToken,
} from '../engagement';
import type { Env } from '../env';
import { clientIp, json } from '../http';
import { logError } from '../log';
import { metricsStub } from '../metrics';
import type { EngagementWriteResult } from '../metrics-do';
import { verifyAccess } from '../pairing/access';
import { verifyDataToken } from '../pairing/tokens';
import { readCappedBody } from './pairing';

/** Test seams only; the dispatcher calls the handler with four arguments. */
export interface EngagementDeps {
  /** Server time in ms, read where the route decides; Date.now by default. */
  now?: () => number;
  verifyAccess?: (env: Env, request: Request) => Promise<boolean>;
}

/** RL_OPEN keys, one per route, so the two never share a budget with each other or with /hitno, /open and DEV. */
export const ENGAGEMENT_START_LIMIT_KEY = 'engagement-start';
export const ENGAGEMENT_EVENT_LIMIT_KEY = 'engagement-event';

/** What a failure logs, and all it logs: one of the two slugs and the one generic reason, constants all three. */
export const ENGAGEMENT_START_FAILED = 'engagement-start-failed';
export const ENGAGEMENT_EVENT_FAILED = 'engagement-event-failed';
export const ENGAGEMENT_FAILURE_REASON = 'engagement-unavailable';

const NO_STORE = { 'cache-control': 'no-store' } as const;

function refuse(status: number, error: string, headers: Record<string, string> = {}): Response {
  return json({ error }, status, headers);
}

function noContent(): Response {
  return new Response(null, { status: 204, headers: NO_STORE });
}

/**
 * True unless RL_OPEN admits this request under `key` and the client's address. A missing binding, a throw or any
 * answer but an explicit success refuses. The address is a key inside the call only, never stored or logged.
 */
export async function engagementRateLimited(env: Env, key: string, request: Request): Promise<boolean> {
  try {
    const limiter = env.RL_OPEN as Env['RL_OPEN'] | undefined;
    if (limiter === undefined || limiter === null || typeof limiter.limit !== 'function') return true;
    const outcome = await limiter.limit({ key: `${key}:${clientIp(request)}` });
    return outcome?.success !== true;
  } catch {
    return true;
  }
}

/** A dashboard's data token from `Authorization: Bearer` only (never the query: the URL is not read). */
function bearerToken(request: Request): string | null {
  const match = /^Bearer ([A-Za-z0-9_.-]{1,256})$/.exec(request.headers.get('authorization') ?? '');
  return match ? match[1]! : null;
}

/** The header gates, the rate limit and the capped body, in that order; the body text or the refusal. */
async function admit(request: Request, env: Env, url: URL, limitKey: string): Promise<{ text: string } | { response: Response }> {
  if (request.method !== 'POST') return { response: refuse(405, 'method-not-allowed', { allow: 'POST' }) };
  const refusal = engagementRequestRefusal(request, url);
  if (refusal) return { response: refuse(refusal.status, refusal.error) };
  if (await engagementRateLimited(env, limitKey, request)) return { response: refuse(429, 'rate-limited', { 'retry-after': '60' }) };
  const text = await readCappedBody(request, ENGAGEMENT_BODY_MAX_BYTES);
  if (text === null) return { response: refuse(413, 'too-large') };
  return { text };
}

/** The explicit ?DEV key and the header exclusions first (no network), then the Access check for operators. */
async function excluded(request: Request, env: Env, url: URL, deps: EngagementDeps): Promise<boolean> {
  if (env.ENGAGEMENT_ENABLED === 'off') return true;
  if (isExcludedByQuery(url)) return true;
  if (isExcludedByHeaders(request)) return true;
  return (deps.verifyAccess ?? verifyAccess)(env, request);
}

async function start(request: Request, env: Env, url: URL, deps: EngagementDeps): Promise<Response> {
  const admitted = await admit(request, env, url, ENGAGEMENT_START_LIMIT_KEY);
  if ('response' in admitted) return admitted.response;
  const body = parseStartBody(admitted.text);
  if (body === null) return refuse(400, 'bad-request');
  if (await excluded(request, env, url, deps)) return noContent();

  let cohort: EngagementCohort = 'public';
  let ceiling = Number.POSITIVE_INFINITY;
  if (body.surface === 'dashboard') {
    const bearer = bearerToken(request);
    const session = bearer === null ? null : await verifyDataToken(env, bearer);
    if (session === null) return refuse(401, 'unauthorized');
    // The room is asked once, for its scope only; its id goes no further than this call.
    const scope = await roomStub(env, session.roomId).scope();
    if (scope === 'dev') return noContent();
    if (scope !== 'venue' && scope !== 'evaluation') throw new Error('engagement-unknown-scope');
    cohort = scope === 'evaluation' ? 'session-evaluation' : 'session-venue';
    ceiling = session.expiresAt;
  }

  // The authoritative issue time: read after every check above has finished.
  const issuedAt = (deps.now ?? Date.now)();
  const claims = issueEngagementClaims(body.surface, cohort, issuedAt, ceiling);
  if (claims === null) return noContent();
  const token = await signEngagementToken(env, claims);
  const answer: EngagementStartResponse = { token, serverNow: issuedAt, notBefore: claims.notBefore, expiresAt: claims.expiresAt };
  return json(answer, 200);
}

const WRITE_ANSWER: Record<EngagementWriteResult, () => Response> = {
  recorded: noContent,
  duplicate: noContent,
  'too-early': () => refuse(425, 'too-early'),
  expired: () => refuse(410, 'expired'),
  invalid: () => refuse(400, 'bad-request'),
  unavailable: () => refuse(503, 'unavailable'),
};

async function event(request: Request, env: Env, url: URL, deps: EngagementDeps): Promise<Response> {
  const admitted = await admit(request, env, url, ENGAGEMENT_EVENT_LIMIT_KEY);
  if ('response' in admitted) return admitted.response;
  const body = parseEventBody(admitted.text);
  if (body === null) return refuse(400, 'bad-request');
  if (await excluded(request, env, url, deps)) return noContent();
  const claims = await verifyEngagementToken(env, body.token);
  if (claims === null) return refuse(400, 'bad-request');
  const timing = engagementTiming(claims, (deps.now ?? Date.now)());
  if (timing !== 'ok') return WRITE_ANSWER[timing]();
  // Awaited: the answer is sent only once MetricsDO has stored (or refused) the milestone. It re-verifies the token
  // and re-judges its window on its own clock.
  const result = await metricsStub(env).recordEngagement(body.token, body.milestone);
  return (WRITE_ANSWER[result] ?? WRITE_ANSWER.unavailable)();
}

export async function handleEngagement(
  request: Request,
  env: Env,
  _ctx: ExecutionContext,
  url: URL,
  deps: EngagementDeps = {},
): Promise<Response | null> {
  const path = url.pathname;
  if (path !== ENGAGEMENT_START_PATH && path !== ENGAGEMENT_EVENT_PATH) return null;
  try {
    return path === ENGAGEMENT_START_PATH ? await start(request, env, url, deps) : await event(request, env, url, deps);
  } catch {
    // The throwable is deliberately not bound: a dependency's message or stack may quote the token, the body, the
    // address or a room, so only the constant slug and the constant reason are logged.
    logError(path === ENGAGEMENT_START_PATH ? ENGAGEMENT_START_FAILED : ENGAGEMENT_EVENT_FAILED, ENGAGEMENT_FAILURE_REASON);
    return refuse(503, 'unavailable');
  }
}
