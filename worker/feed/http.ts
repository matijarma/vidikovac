import type { FetchContext } from './schema';
import { SITE } from '../../shared/site';

// Every upstream request in this project goes through upstreamFetch. Two global
// constraints live here and nowhere else: the identifying User-Agent (so a data
// owner can see who is calling and reach us) and the 6 s ceiling (a Worker
// request must never hang on a slow source).

/** shared/site.json's: the app's address and its repository, where its issues are. */
export const USER_AGENT = SITE.userAgent;
export const UPSTREAM_TIMEOUT_MS = 6000;

export type UpstreamErrorKind = 'http' | 'network' | 'timeout';

/**
 * A structured upstream failure. Carries only what a poll schedule needs:
 * never request or response headers, never tokens. The message keeps the
 * historical text (`upstream <status> <statusText> for <url>` for HTTP), and
 * a network or timeout failure keeps the original error as `cause`.
 */
export class UpstreamError extends Error {
  readonly kind: UpstreamErrorKind;
  readonly status: number | null;
  readonly retryAfterAtMs: number | null;
  readonly attemptedAtMs: number;
  readonly receivedAtMs: number;

  constructor(
    message: string,
    fields: {
      kind: UpstreamErrorKind;
      status: number | null;
      retryAfterAtMs: number | null;
      attemptedAtMs: number;
      receivedAtMs: number;
      cause?: unknown;
    },
  ) {
    super(message, fields.cause === undefined ? undefined : { cause: fields.cause });
    this.name = 'UpstreamError';
    this.kind = fields.kind;
    this.status = fields.status;
    this.retryAfterAtMs = fields.retryAfterAtMs;
    this.attemptedAtMs = fields.attemptedAtMs;
    this.receivedAtMs = fields.receivedAtMs;
  }
}

const IMF_FIXDATE = /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} GMT$/;

/**
 * Retry-After (RFC 9110 §10.2.3) as an absolute deadline in epoch ms: either
 * nonnegative integral delta-seconds or an IMF-fixdate HTTP date. A date in
 * the past means "now"; the result is never before `nowMs`. Anything
 * malformed, overflowing or nonfinite is null.
 */
export function parseRetryAfter(value: string | null, nowMs: number): number | null {
  if (value === null || !Number.isFinite(nowMs)) return null;
  const text = value.trim();
  if (/^\d+$/.test(text)) {
    const deadline = nowMs + Number(text) * 1000;
    return Number.isFinite(deadline) && deadline <= Number.MAX_SAFE_INTEGER ? deadline : null;
  }
  if (!IMF_FIXDATE.test(text)) return null;
  const dateMs = Date.parse(text);
  // Round-trip rejects calendar rollovers (31 Feb) and a wrong weekday.
  if (!Number.isFinite(dateMs) || new Date(dateMs).toUTCString() !== text) return null;
  return Math.max(nowMs, dateMs);
}

function timeoutReason(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { name?: unknown }).name === 'TimeoutError';
}

async function identifiedFetch(
  url: string,
  init: RequestInit,
  extraHeaders: Record<string, string>,
  attemptedAtMs: number,
): Promise<Response> {
  const headers = new Headers(init.headers as HeadersInit | undefined);
  headers.set('user-agent', USER_AGENT);
  for (const [name, value] of Object.entries(extraHeaders)) headers.set(name, value);
  const signal = init.signal ?? AbortSignal.timeout(UPSTREAM_TIMEOUT_MS);
  try {
    return await fetch(url, { ...init, headers, signal });
  } catch (error) {
    const callerSignal = init.signal ?? null;
    // An abort the caller asked for is not an upstream failure; hand it back untouched.
    if (callerSignal?.aborted && !timeoutReason(callerSignal.reason)) throw error;
    const timedOut = timeoutReason(error) || (callerSignal === null && signal.aborted);
    const detail = error instanceof Error ? error.message : String(error);
    throw new UpstreamError(
      timedOut
        ? `upstream timeout for ${url}: ${detail}`
        : `upstream network error for ${url}: ${detail}`,
      { kind: timedOut ? 'timeout' : 'network', status: null, retryAfterAtMs: null, attemptedAtMs, receivedAtMs: Date.now(), cause: error },
    );
  }
}

function httpError(url: string, response: Response, attemptedAtMs: number): UpstreamError {
  const receivedAtMs = Date.now();
  return new UpstreamError(`upstream ${response.status} ${response.statusText} for ${url}`, {
    kind: 'http',
    status: response.status,
    retryAfterAtMs: parseRetryAfter(response.headers.get('retry-after'), receivedAtMs),
    attemptedAtMs,
    receivedAtMs,
  });
}

/** Whether the caller sent a conditional header itself (the radar's If-Modified-Since, R3). */
function conditional(init: RequestInit): boolean {
  const headers = new Headers(init.headers as HeadersInit | undefined);
  return Boolean(headers.get('if-modified-since')?.trim() || headers.get('if-none-match')?.trim());
}

export async function upstreamFetch(url: string, init: RequestInit = {}): Promise<Response> {
  const attemptedAtMs = Date.now();
  const response = await identifiedFetch(url, init, {}, attemptedAtMs);
  // A module fetcher must throw on any upstream failure (worker/feed/schema.ts),
  // so the cache layer can fall back to the KV last-good copy. A 304 is the
  // answer to a conditional request the caller made, not a failure: the caller
  // holds the body it names.
  if (!response.ok && !(response.status === 304 && conditional(init))) {
    throw httpError(url, response, attemptedAtMs);
  }
  return response;
}

/**
 * The conditional form the twin polls with (R-TE8): sends `If-None-Match`
 * when an ETag is known and lets a 304 through as the answer it is, so ten
 * seconds of nothing new costs the source a header, not a body. Same
 * User-Agent, same 6 s ceiling; every other non-2xx still throws.
 */
export async function upstreamFetchConditional(url: string, etag: string | null, init: RequestInit = {}): Promise<Response> {
  const attemptedAtMs = Date.now();
  const response = await identifiedFetch(url, init, etag ? { 'if-none-match': etag } : {}, attemptedAtMs);
  if (!response.ok && response.status !== 304) {
    throw httpError(url, response, attemptedAtMs);
  }
  return response;
}

/** The only FetchContext modules ever see: identified, time-boxed, injectable
 *  clock, and, for the module the twin feeds, the twin's payload (R-TE8). */
export function makeFetchContext(
  now: () => Date = () => new Date(),
  twin?: FetchContext['twin'],
): FetchContext {
  return {
    fetch: (url, init) => upstreamFetch(url, init),
    now,
    ...(twin ? { twin } : {}),
  };
}
