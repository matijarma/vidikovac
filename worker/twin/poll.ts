// The twin collector's poll schedule, as pure data. No clock, no I/O: the
// caller passes `nowMs`, persists every returned state, and does the fetch.
//
// Spacing is measured from request start (lastAttemptAtMs), so a slow answer
// never shortens the gap the source sees. Failures back off exponentially
// with a small nonnegative jitter; a server's Retry-After always wins when it
// is later, even past the local 15 min cap.

/** The default poll interval, and the shortest the twin ever uses: ZET's own
 *  republish period. ZET_POLL_INTERVAL_MS (pollIntervalMs) may lengthen it. */
export const MIN_FETCH_INTERVAL_MS = 10_000;
/** The default ageing interval; the twin ages on the poll interval in force. */
export const AGE_INTERVAL_MS = MIN_FETCH_INTERVAL_MS;
export const BACKOFF_BASE_MS = 30_000;
export const BACKOFF_MAX_MS = 900_000;
export const BACKOFF_JITTER_SHARE = 0.1;
/** The default phase of the poll on the 10-second grid (rework L5, cutover
 *  step 6): every fetch and every ageing alarm falls on epoch % 10 000 ===
 *  phase, 5 s after the old collector's, so two collectors polling ZET in
 *  parallel never ask in the same second. With a longer interval the grid is
 *  epoch % interval === phase % interval; at an odd multiple of 5 s (15 s,
 *  25 s) every other slot of phase 5 000 lands on the old collector's second,
 *  so a twin polling beside it at those intervals sets ZET_POLL_PHASE_MS=2500
 *  (docs/free-plan-budget.md, the valves). */
export const DEFAULT_POLL_PHASE_MS = 5_000;
/** The longest poll interval ZET_POLL_INTERVAL_MS may set, and its step: the
 *  fallback valve of spikes S1 and S2 (docs/free-plan-budget.md). */
export const MAX_POLL_INTERVAL_MS = 30_000;
export const POLL_INTERVAL_STEP_MS = 5_000;

/** ZET_POLL_PHASE_MS as the twin uses it: an integer in [0, 10 000), else the default. */
export function pollPhaseMs(raw: unknown): number {
  const value = typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : typeof raw === 'number' ? raw : Number.NaN;
  return Number.isInteger(value) && value >= 0 && value < MIN_FETCH_INTERVAL_MS ? value : DEFAULT_POLL_PHASE_MS;
}

/**
 * ZET_POLL_INTERVAL_MS as the twin uses it: 10 000 to 30 000 in steps of
 * 5 000, unset meaning 10 000. Anything else is clamped to 10 000 and comes
 * back `rejected` (the twin logs that once), so a typo never slows the poll
 * nor speeds it past ZET's own period.
 */
export function pollIntervalMs(raw: unknown): { intervalMs: number; rejected: boolean } {
  if (raw === undefined || raw === null || (typeof raw === 'string' && raw.trim() === '')) {
    return { intervalMs: MIN_FETCH_INTERVAL_MS, rejected: false };
  }
  const value = typeof raw === 'string' ? Number(raw) : typeof raw === 'number' ? raw : Number.NaN;
  const ok = Number.isInteger(value) && value >= MIN_FETCH_INTERVAL_MS && value <= MAX_POLL_INTERVAL_MS && value % POLL_INTERVAL_STEP_MS === 0;
  return ok ? { intervalMs: value, rejected: false } : { intervalMs: MIN_FETCH_INTERVAL_MS, rejected: true };
}

/** The latest instant on the phased grid (epoch % interval === phase % interval) at or before `atMs`. */
export function phaseSlotStart(atMs: number, phaseMs: number, intervalMs = MIN_FETCH_INTERVAL_MS): number {
  const offset = (((atMs - phaseMs) % intervalMs) + intervalMs) % intervalMs;
  return atMs - offset;
}

/** The earliest instant on the phased grid at or after `atMs`. */
export function phaseAlignUp(atMs: number, phaseMs: number, intervalMs = MIN_FETCH_INTERVAL_MS): number {
  const start = phaseSlotStart(atMs, phaseMs, intervalMs);
  return start === atMs ? atMs : start + intervalMs;
}

/** The fetch floor: one interval after the request start, or with a phase, the next slot after the request's own. */
function floorAfter(startedAtMs: number, phaseMs: number | undefined, intervalMs: number): number {
  return phaseMs === undefined ? startedAtMs + intervalMs : phaseSlotStart(startedAtMs, phaseMs, intervalMs) + intervalMs;
}

/** A deadline as the collector keeps it: as is, or with a phase, on the grid (never earlier). */
function onGrid(atMs: number, phaseMs: number | undefined, intervalMs: number): number {
  return phaseMs === undefined ? atMs : phaseAlignUp(atMs, phaseMs, intervalMs);
}

export type PollOutcome =
  | 'never'
  | 'in_flight'
  | 'http_success'
  | 'not_modified'
  | 'rate_limited'
  | 'http_error'
  | 'network_error'
  | 'timeout';

export interface PollState {
  version: 1;
  sequence: number;
  lastAttemptAtMs: number | null;
  lastResponseAtMs: number | null;
  lastHttpSuccessAtMs: number | null;
  lastHttpStatus: number | null;
  lastOutcome: PollOutcome;
  consecutiveFailures: number;
  nextFetchAtMs: number;
  backoffUntilMs: number | null;
  retryAfterAtMs: number | null;
}

type FailureOutcome = 'rate_limited' | 'http_error' | 'network_error' | 'timeout';

const OUTCOMES: readonly PollOutcome[] = [
  'never',
  'in_flight',
  'http_success',
  'not_modified',
  'rate_limited',
  'http_error',
  'network_error',
  'timeout',
];
const FAILURES: readonly PollOutcome[] = ['rate_limited', 'http_error', 'network_error', 'timeout'];
const KEYS = [
  'version',
  'sequence',
  'lastAttemptAtMs',
  'lastResponseAtMs',
  'lastHttpSuccessAtMs',
  'lastHttpStatus',
  'lastOutcome',
  'consecutiveFailures',
  'nextFetchAtMs',
  'backoffUntilMs',
  'retryAfterAtMs',
] as const;

export function emptyPollState(): PollState {
  return {
    version: 1,
    sequence: 0,
    lastAttemptAtMs: null,
    lastResponseAtMs: null,
    lastHttpSuccessAtMs: null,
    lastHttpStatus: null,
    lastOutcome: 'never',
    consecutiveFailures: 0,
    nextFetchAtMs: 0,
    backoffUntilMs: null,
    retryAfterAtMs: null,
  };
}

const count = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;
const stamp = (v: unknown): v is number | null => v === null || count(v);
const httpStatus = (v: unknown): v is number | null =>
  v === null || (Number.isInteger(v) && (v as number) >= 100 && (v as number) <= 599);

/** Strict v1 decode: exact key set, safe nonnegative integers, known outcome. Otherwise null. */
export function parsePollState(value: unknown): PollState | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  const keys = Object.keys(v);
  if (keys.length !== KEYS.length || !KEYS.every((k) => Object.prototype.hasOwnProperty.call(v, k))) return null;
  if (v.version !== 1) return null;
  if (!count(v.sequence) || !count(v.consecutiveFailures) || !count(v.nextFetchAtMs)) return null;
  if (!stamp(v.lastAttemptAtMs) || !stamp(v.lastResponseAtMs) || !stamp(v.lastHttpSuccessAtMs)) return null;
  if (!stamp(v.backoffUntilMs) || !stamp(v.retryAfterAtMs) || !httpStatus(v.lastHttpStatus)) return null;
  if (typeof v.lastOutcome !== 'string' || !OUTCOMES.includes(v.lastOutcome as PollOutcome)) return null;
  // With a phase the floor is the next slot after the attempt's own, so the
  // next fetch may be under one interval after it; never at or before it.
  if (typeof v.lastAttemptAtMs === 'number' && v.nextFetchAtMs <= v.lastAttemptAtMs) return null;
  return {
    version: 1,
    sequence: v.sequence,
    lastAttemptAtMs: v.lastAttemptAtMs,
    lastResponseAtMs: v.lastResponseAtMs,
    lastHttpSuccessAtMs: v.lastHttpSuccessAtMs,
    lastHttpStatus: v.lastHttpStatus,
    lastOutcome: v.lastOutcome as PollOutcome,
    consecutiveFailures: v.consecutiveFailures,
    nextFetchAtMs: v.nextFetchAtMs,
    backoffUntilMs: v.backoffUntilMs,
    retryAfterAtMs: v.retryAfterAtMs,
  };
}

export function pollDue(state: PollState, nowMs: number): boolean {
  return nowMs >= state.nextFetchAtMs;
}

/** Claims the next fetch. Persist the result synchronously, then fetch with no await in between. */
export function beginPoll(state: PollState, nowMs: number, phaseMs?: number, intervalMs = MIN_FETCH_INTERVAL_MS): PollState {
  if (!pollDue(state, nowMs)) throw new Error('poll-not-due');
  return {
    ...state,
    sequence: state.sequence + 1,
    lastAttemptAtMs: nowMs,
    lastOutcome: 'in_flight',
    nextFetchAtMs: Math.max(state.nextFetchAtMs, floorAfter(nowMs, phaseMs, intervalMs)),
  };
}

function attemptStart(state: PollState): number {
  if (state.lastAttemptAtMs === null) throw new Error('poll-not-started');
  return state.lastAttemptAtMs;
}

/** A 2xx or 304 answer: clears failures and backoff; next fetch stays one interval after request start. */
export function pollSucceeded(
  state: PollState,
  status: number,
  receivedAtMs: number,
  phaseMs?: number,
  intervalMs = MIN_FETCH_INTERVAL_MS,
): PollState {
  if (!(Number.isInteger(status) && ((status >= 200 && status <= 299) || status === 304))) {
    throw new Error('poll-status-not-success');
  }
  const startedAtMs = attemptStart(state);
  return {
    ...state,
    lastResponseAtMs: receivedAtMs,
    lastHttpSuccessAtMs: receivedAtMs,
    lastHttpStatus: status,
    lastOutcome: status === 304 ? 'not_modified' : 'http_success',
    consecutiveFailures: 0,
    nextFetchAtMs: Math.max(floorAfter(startedAtMs, phaseMs, intervalMs), onGrid(receivedAtMs, phaseMs, intervalMs)),
    backoffUntilMs: null,
    retryAfterAtMs: null,
  };
}

/** Local backoff for the nth consecutive failure (n >= 1), jitter included, never above the cap. */
function backoffDelayMs(failures: number, jitterUnit: number): number {
  const base = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** Math.max(0, failures - 1));
  const unit = Number.isFinite(jitterUnit) ? Math.min(1, Math.max(0, jitterUnit)) : 0;
  return Math.min(BACKOFF_MAX_MS, base + Math.floor(unit * BACKOFF_JITTER_SHARE * base));
}

/**
 * A failed attempt. `status` is the HTTP status for rate_limited/http_error
 * and null for network_error/timeout; only an HTTP answer updates the
 * response history. lastHttpSuccessAtMs is kept as it was.
 */
export function pollFailed(
  state: PollState,
  outcome: FailureOutcome,
  receivedAtMs: number,
  status: number | null,
  retryAfterAtMs: number | null,
  jitterUnit: number,
  phaseMs?: number,
  intervalMs = MIN_FETCH_INTERVAL_MS,
): PollState {
  if (!FAILURES.includes(outcome)) throw new Error('poll-outcome-not-failure');
  const answered = outcome === 'rate_limited' || outcome === 'http_error';
  if (answered ? status === null || !httpStatus(status) : status !== null) throw new Error('poll-status-mismatch');
  const startedAtMs = attemptStart(state);
  const failures = state.consecutiveFailures + 1;
  const backoffUntilMs = receivedAtMs + backoffDelayMs(failures, jitterUnit);
  const retryAt = count(retryAfterAtMs) ? retryAfterAtMs : null;
  return {
    ...state,
    lastResponseAtMs: answered ? receivedAtMs : state.lastResponseAtMs,
    lastHttpStatus: answered ? status : state.lastHttpStatus,
    lastOutcome: outcome,
    consecutiveFailures: failures,
    nextFetchAtMs: onGrid(Math.max(floorAfter(startedAtMs, phaseMs, intervalMs), backoffUntilMs, retryAt ?? 0), phaseMs, intervalMs),
    backoffUntilMs,
    retryAfterAtMs: retryAt,
  };
}

/**
 * When the collector's alarm should next fire: every poll interval
 * (AGE_INTERVAL_MS by default) for state ageing, earlier only for a fetch
 * deadline strictly inside that window. An already-due fetch is handled
 * inline by the current tick, so it does not pull the alarm to `now` (no busy
 * alarms). This is also the published validUntil (worker/twin/tick.ts), so a
 * longer interval lengthens the payload's life and its edge TTL with it.
 */
export function nextCollectorWakeAt(state: PollState, nowMs: number, phaseMs?: number, intervalMs = AGE_INTERVAL_MS): number {
  const ageAt = phaseMs === undefined ? nowMs + intervalMs : phaseSlotStart(nowMs, phaseMs, intervalMs) + intervalMs;
  const fetchAt = state.nextFetchAtMs;
  if (fetchAt > nowMs && fetchAt < ageAt) return Math.max(fetchAt, nowMs + 1);
  return ageAt;
}

/**
 * The address the twin polls: ZET's live feed, except under APP_ENV=test with ZET_RT_URL set, where a local stand-in
 * answers instead (scripts/replay-server.mjs replays a sealed recorded day). Production never reads ZET_RT_URL, so a
 * stray variable on a deployed Worker changes nothing.
 */
export function upstreamUrl(env: { APP_ENV?: string; ZET_RT_URL?: string } | undefined, live: string): string {
  const replay = env?.APP_ENV === 'test' ? env.ZET_RT_URL?.trim() : undefined;
  return replay ? replay : live;
}
