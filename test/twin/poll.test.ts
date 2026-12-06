import { describe, expect, it } from 'vitest';
import {
  AGE_INTERVAL_MS,
  BACKOFF_BASE_MS,
  BACKOFF_JITTER_SHARE,
  BACKOFF_MAX_MS,
  MIN_FETCH_INTERVAL_MS,
  beginPoll,
  emptyPollState,
  nextCollectorWakeAt,
  parsePollState,
  pollDue,
  pollFailed,
  pollSucceeded,
  DEFAULT_POLL_PHASE_MS,
  phaseAlignUp,
  phaseSlotStart,
  pollPhaseMs,
  pollIntervalMs,
  MAX_POLL_INTERVAL_MS,
  POLL_INTERVAL_STEP_MS,
  type PollState,
} from '../../worker/twin/poll';
import { collectorHealth, emptyCollectorState } from '../../worker/twin/collector-state';

const T0 = Date.UTC(2026, 10, 27, 12, 0, 0);

function failTimes(n: number, jitter = 0): PollState {
  let s = emptyPollState();
  let now = T0;
  for (let i = 0; i < n; i += 1) {
    s = beginPoll(s, now);
    s = pollFailed(s, 'network_error', now + 100, null, null, jitter);
    now = s.nextFetchAtMs;
  }
  return s;
}

describe('poll schedule', () => {
  it('exposes the agreed constants and an empty state', () => {
    expect([MIN_FETCH_INTERVAL_MS, AGE_INTERVAL_MS, BACKOFF_BASE_MS, BACKOFF_MAX_MS, BACKOFF_JITTER_SHARE]).toEqual([
      10_000, 10_000, 30_000, 900_000, 0.1,
    ]);
    expect(emptyPollState()).toEqual({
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
    });
    expect(pollDue(emptyPollState(), T0)).toBe(true);
  });

  it('beginPoll claims the slot immutably and refuses an early fetch', () => {
    const empty = emptyPollState();
    const started = beginPoll(empty, T0);
    expect(empty.sequence).toBe(0);
    expect(started).toMatchObject({ sequence: 1, lastAttemptAtMs: T0, lastOutcome: 'in_flight', nextFetchAtMs: T0 + 10_000 });
    expect(pollDue(started, T0 + 9_999)).toBe(false);
    expect(() => beginPoll(started, T0 + 9_999)).toThrow('poll-not-due');
    expect(beginPoll(started, T0 + 10_000).sequence).toBe(2);
  });

  it('spaces fetches from request start, not from response receipt', () => {
    const ok = pollSucceeded(beginPoll(emptyPollState(), T0), 200, T0 + 4_000);
    expect(ok.nextFetchAtMs).toBe(T0 + 10_000);
    // A response slower than the interval: next fetch may start once it is in.
    const slow = pollSucceeded(beginPoll(emptyPollState(), T0), 200, T0 + 12_000);
    expect(slow.nextFetchAtMs).toBe(T0 + 12_000);
  });

  it('success resets failures and backoff, records status and keeps history on begin', () => {
    const failed = failTimes(3);
    expect(failed.consecutiveFailures).toBe(3);
    const now = failed.nextFetchAtMs;
    const started = beginPoll(failed, now);
    expect(started.consecutiveFailures).toBe(3);
    expect(started.backoffUntilMs).toBe(failed.backoffUntilMs);
    const ok = pollSucceeded(started, 304, now + 50);
    expect(ok).toMatchObject({
      lastOutcome: 'not_modified',
      lastHttpStatus: 304,
      lastResponseAtMs: now + 50,
      lastHttpSuccessAtMs: now + 50,
      consecutiveFailures: 0,
      backoffUntilMs: null,
      retryAfterAtMs: null,
      nextFetchAtMs: now + 10_000,
    });
    // History survives the next claim.
    expect(beginPoll(ok, now + 10_000)).toMatchObject({ lastHttpSuccessAtMs: now + 50, lastHttpStatus: 304 });
    expect(pollSucceeded(beginPoll(ok, now + 10_000), 204, now + 10_001).lastOutcome).toBe('http_success');
    expect(() => pollSucceeded(started, 500, now)).toThrow();
    expect(() => pollSucceeded(started, 301, now)).toThrow();
    expect(() => pollSucceeded(emptyPollState(), 200, now)).toThrow('poll-not-started');
  });

  it('backs off exponentially to the 15 min cap, with bounded nonnegative jitter', () => {
    const delays = [1, 2, 3, 4, 5, 6, 7, 8].map((n) => {
      const s = failTimes(n);
      return s.backoffUntilMs! - (s.lastAttemptAtMs! + 100);
    });
    expect(delays).toEqual([30_000, 60_000, 120_000, 240_000, 480_000, 900_000, 900_000, 900_000]);
    for (const n of [1, 3, 5, 6, 12]) {
      const base = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** (n - 1));
      for (const jitter of [-5, 0, 0.5, 1, 7, Number.NaN, Infinity]) {
        const s = failTimes(n, jitter);
        const delay = s.backoffUntilMs! - (s.lastAttemptAtMs! + 100);
        expect(delay).toBeGreaterThanOrEqual(base);
        expect(delay).toBeLessThanOrEqual(Math.min(BACKOFF_MAX_MS, base * 1.1));
        expect(s.nextFetchAtMs).toBeGreaterThanOrEqual(s.lastAttemptAtMs! + 10_000);
      }
    }
    const s = failTimes(2, 1);
    expect(s.backoffUntilMs! - (s.lastAttemptAtMs! + 100)).toBe(66_000);
  });

  it('keeps the last success and request-start spacing on failure; network errors leave response history', () => {
    const ok = pollSucceeded(beginPoll(emptyPollState(), T0), 200, T0 + 10);
    const failed = pollFailed(beginPoll(ok, T0 + 10_000), 'timeout', T0 + 16_000, null, null, 0);
    expect(failed).toMatchObject({
      lastHttpSuccessAtMs: T0 + 10,
      lastResponseAtMs: T0 + 10,
      lastHttpStatus: 200,
      lastOutcome: 'timeout',
      consecutiveFailures: 1,
      nextFetchAtMs: T0 + 16_000 + 30_000,
    });
    const http = pollFailed(beginPoll(ok, T0 + 10_000), 'http_error', T0 + 10_500, 503, null, 0);
    expect(http).toMatchObject({ lastResponseAtMs: T0 + 10_500, lastHttpStatus: 503, lastHttpSuccessAtMs: T0 + 10 });
    expect(() => pollFailed(beginPoll(ok, T0 + 10_000), 'http_error', T0, null, null, 0)).toThrow();
    expect(() => pollFailed(beginPoll(ok, T0 + 10_000), 'timeout', T0, 504, null, 0)).toThrow();
    expect(() => pollFailed(beginPoll(ok, T0 + 10_000), 'not_modified' as never, T0, null, null, 0)).toThrow();
  });

  it('a later server Retry-After wins, even beyond the 15 min cap', () => {
    const started = beginPoll(emptyPollState(), T0);
    const later = T0 + 60 * 60_000;
    const limited = pollFailed(started, 'rate_limited', T0 + 200, 429, later, 1);
    expect(limited).toMatchObject({ nextFetchAtMs: later, retryAfterAtMs: later, lastHttpStatus: 429 });
    expect(limited.backoffUntilMs! - (T0 + 200)).toBeLessThanOrEqual(BACKOFF_MAX_MS);
    // An earlier Retry-After never shortens the local backoff.
    expect(pollFailed(started, 'rate_limited', T0 + 200, 429, T0 + 1_000, 0).nextFetchAtMs).toBe(T0 + 200 + 30_000);
    // An invalid one is dropped.
    expect(pollFailed(started, 'rate_limited', T0 + 200, 429, Number.NaN, 0).retryAfterAtMs).toBeNull();
  });

  it('round-trips through JSON so a cold restore keeps its deadline', () => {
    const limited = pollFailed(beginPoll(emptyPollState(), T0), 'rate_limited', T0 + 200, 429, T0 + 3_600_000, 0.3);
    const restored = parsePollState(JSON.parse(JSON.stringify(limited)));
    expect(restored).toEqual(limited);
    expect(pollDue(restored!, T0 + 3_599_999)).toBe(false);
    expect(() => beginPoll(restored!, T0 + 3_599_999)).toThrow('poll-not-due');
    expect(pollDue(restored!, T0 + 3_600_000)).toBe(true);
    const inFlight = parsePollState(JSON.parse(JSON.stringify(beginPoll(emptyPollState(), T0))));
    expect(inFlight?.lastOutcome).toBe('in_flight');
    expect(() => beginPoll(inFlight!, T0 + 1)).toThrow('poll-not-due');
  });

  it('rejects malformed persisted state without fabricating fields', () => {
    const good = emptyPollState();
    expect(parsePollState(good)).toEqual(good);
    expect(parsePollState(good)).not.toBe(good);
    const bad: unknown[] = [
      null,
      undefined,
      42,
      'state',
      [],
      {},
      { ...good, version: 2 },
      { ...good, sequence: -1 },
      { ...good, sequence: 1.5 },
      { ...good, sequence: Number.MAX_SAFE_INTEGER + 1 },
      { ...good, nextFetchAtMs: null },
      { ...good, nextFetchAtMs: Infinity },
      { ...good, lastAttemptAtMs: '2026-11-27' },
      // A next fetch at or before the attempt it follows. (Under 10 s after it is valid: with a
      // phase the floor is the next slot after the attempt's own.)
      { ...good, lastAttemptAtMs: T0, nextFetchAtMs: T0 },
      { ...good, lastAttemptAtMs: T0, nextFetchAtMs: T0 - 1 },
      { ...good, lastHttpStatus: 42 },
      { ...good, lastHttpStatus: 600 },
      { ...good, lastOutcome: 'exploded' },
      { ...good, consecutiveFailures: Number.NaN },
      { ...good, retryAfterAtMs: undefined },
      { ...good, extra: true },
    ];
    for (const value of bad) expect(parsePollState(value)).toBeNull();
    const { retryAfterAtMs: _dropped, ...missing } = good;
    expect(parsePollState(missing)).toBeNull();
  });

  it('wakes every 10 s during a 15 min backoff and only earlier for a deadline inside the window', () => {
    const backedOff = failTimes(6);
    let now = backedOff.lastAttemptAtMs! + 100;
    const wakes: number[] = [];
    while (now < backedOff.nextFetchAtMs) {
      const wake = nextCollectorWakeAt(backedOff, now);
      expect(wake - now).toBeGreaterThan(0);
      expect(wake - now).toBeLessThanOrEqual(AGE_INTERVAL_MS);
      wakes.push(wake);
      now = wake;
    }
    expect(now).toBe(backedOff.nextFetchAtMs);
    expect(wakes.length).toBe(90);
    // Deadline inside the window: wake exactly then.
    const s = { ...emptyPollState(), nextFetchAtMs: T0 + 3_000 };
    expect(nextCollectorWakeAt(s, T0)).toBe(T0 + 3_000);
    // Already due (or exactly now): no busy alarm, the inline tick fetches.
    expect(nextCollectorWakeAt(s, T0 + 3_000)).toBe(T0 + 13_000);
    expect(nextCollectorWakeAt(emptyPollState(), T0)).toBe(T0 + 10_000);
    // Sub-millisecond future deadline floors to 1 ms.
    expect(nextCollectorWakeAt({ ...emptyPollState(), nextFetchAtMs: T0 + 0.25 }, T0)).toBe(T0 + 1);
    // Exactly at the ageing boundary: ageing wake.
    expect(nextCollectorWakeAt({ ...emptyPollState(), nextFetchAtMs: T0 + 10_000 }, T0)).toBe(T0 + 10_000);
  });
});

describe('the poll phase (rework L5, cutover step 6)', () => {
  // T0 is a whole minute, so T0 % 10 000 === 0; the grid of phase 5 000 is T0 + 5 000 + k * 10 000.
  const P = DEFAULT_POLL_PHASE_MS;
  const onGrid = (t: number) => ((t - P) % 10_000 + 10_000) % 10_000 === 0;

  it('reads ZET_POLL_PHASE_MS as an integer in [0, 10 000), else 5 000', () => {
    expect(DEFAULT_POLL_PHASE_MS).toBe(5_000);
    expect(pollPhaseMs(undefined)).toBe(5_000);
    expect(pollPhaseMs('2500')).toBe(2_500);
    expect(pollPhaseMs('0')).toBe(0);
    for (const bad of ['', ' ', '10000', '-1', '2.5', 'soon', null, {}]) expect(pollPhaseMs(bad)).toBe(5_000);
    expect(phaseSlotStart(T0 + 4_999, P)).toBe(T0 - 5_000);
    expect(phaseSlotStart(T0 + 5_000, P)).toBe(T0 + 5_000);
    expect(phaseAlignUp(T0 + 5_000, P)).toBe(T0 + 5_000);
    expect(phaseAlignUp(T0 + 5_001, P)).toBe(T0 + 15_000);
  });

  it('puts every alarm and every fetch on the grid, one alarm and one fetch per 10 s however late each runs', () => {
    let s = emptyPollState();
    // The first tick of a life runs off the grid (a viewer's request); everything after it is on the grid.
    let now = T0 + 1_234;
    const fetches: number[] = [];
    const alarms: number[] = [];
    for (let i = 0; i < 30; i += 1) {
      expect(pollDue(s, now)).toBe(true);
      fetches.push(now);
      // A real tick: the request starts a little after the alarm, the answer comes later still.
      s = beginPoll(s, now + 7, P);
      s = pollSucceeded(s, 200, now + 7 + 340, P);
      const wake = nextCollectorWakeAt(s, now, P);
      alarms.push(wake);
      // The alarm is armed once, at entry; it fires a little late.
      now = wake + 45;
    }
    expect(alarms.every(onGrid)).toBe(true);
    for (let i = 1; i < alarms.length; i += 1) expect(alarms[i] - alarms[i - 1]).toBe(10_000);
    // Every alarm fetched: never a second, short alarm to reach a floor measured from a late request start.
    expect(fetches).toHaveLength(30);
    expect(fetches.slice(1).every((t) => onGrid(t - 45))).toBe(true);
  });

  it('honours Retry-After on a 429 or 503: the next fetch waits at least that long, on the grid', () => {
    for (const [outcome, status] of [['rate_limited', 429], ['http_error', 503]] as const) {
      const started = beginPoll(emptyPollState(), T0 + 5_010, P);
      // ZET asks for 37 s, beyond the 30 s local backoff.
      const paused = pollFailed(started, outcome, T0 + 5_200, status, T0 + 5_200 + 37_000, 0, P);
      expect(paused.retryAfterAtMs).toBe(T0 + 42_200);
      expect(paused.nextFetchAtMs).toBe(T0 + 45_000);
      expect(onGrid(paused.nextFetchAtMs)).toBe(true);
      expect(pollDue(paused, T0 + 35_000)).toBe(false);
      expect(pollDue(paused, T0 + 45_000)).toBe(true);
      // The ageing alarm keeps the grid while the pause runs.
      expect(nextCollectorWakeAt(paused, T0 + 5_300, P)).toBe(T0 + 15_000);
    }
    // A Retry-After shorter than the local backoff: the backoff (30 s) governs, still on the grid.
    const started = beginPoll(emptyPollState(), T0 + 5_010, P);
    const short = pollFailed(started, 'rate_limited', T0 + 5_200, 429, T0 + 8_000, 0, P);
    expect(short.nextFetchAtMs).toBe(T0 + 45_000);
    // Without a phase, as before: 10 s after the request start.
    expect(pollSucceeded(beginPoll(emptyPollState(), T0 + 7), 200, T0 + 100).nextFetchAtMs).toBe(T0 + 10_007);
  });
});

describe('the poll interval (rework F5: the S1/S2 fallback valve)', () => {
  const P = DEFAULT_POLL_PHASE_MS;
  const I = 15_000;
  // T0 is a whole minute, so T0 % 15 000 === 0; the 15 s grid of phase 5 000 is T0 + 5 000 + k * 15 000.
  const onGrid15 = (t: number) => ((t - P) % I + I) % I === 0;

  it('reads ZET_POLL_INTERVAL_MS as 10 000 to 30 000 in steps of 5 000; unset is 10 000, anything else is clamped to 10 000 and rejected', () => {
    expect([MAX_POLL_INTERVAL_MS, POLL_INTERVAL_STEP_MS]).toEqual([30_000, 5_000]);
    for (const unset of [undefined, null, '', '  ']) expect(pollIntervalMs(unset)).toEqual({ intervalMs: 10_000, rejected: false });
    for (const [raw, ms] of [['10000', 10_000], ['15000', 15_000], [' 20000 ', 20_000], ['25000', 25_000], ['30000', 30_000], [15_000, 15_000]] as const) {
      expect(pollIntervalMs(raw)).toEqual({ intervalMs: ms, rejected: false });
    }
    for (const bad of ['5000', '9999', '12000', '15000.5', '35000', '-15000', '0', '1e4x', 'slow', {}, 17_500, Number.NaN]) {
      expect(pollIntervalMs(bad), String(bad)).toEqual({ intervalMs: 10_000, rejected: true });
    }
  });

  it('keeps the 10 s grid byte for byte when the interval is passed as its default', () => {
    for (const at of [T0, T0 + 4_999, T0 + 5_000, T0 + 5_001, T0 + 123_456]) {
      expect(phaseSlotStart(at, P, 10_000)).toBe(phaseSlotStart(at, P));
      expect(phaseAlignUp(at, P, 10_000)).toBe(phaseAlignUp(at, P));
      expect(nextCollectorWakeAt(emptyPollState(), at, P, 10_000)).toBe(nextCollectorWakeAt(emptyPollState(), at, P));
    }
  });

  it('puts the 15 s grid on epoch % 15 000 === phase % 15 000', () => {
    expect(phaseSlotStart(T0 + 4_999, P, I)).toBe(T0 - 10_000);
    expect(phaseSlotStart(T0 + 5_000, P, I)).toBe(T0 + 5_000);
    expect(phaseSlotStart(T0 + 19_999, P, I)).toBe(T0 + 5_000);
    expect(phaseAlignUp(T0 + 5_001, P, I)).toBe(T0 + 20_000);
    // Unphased, one interval after the request start.
    expect(pollSucceeded(beginPoll(emptyPollState(), T0 + 7, undefined, I), 200, T0 + 100, undefined, I).nextFetchAtMs).toBe(T0 + 15_007);
    expect(nextCollectorWakeAt(emptyPollState(), T0, undefined, I)).toBe(T0 + 15_000);
  });

  it('at 15 s: one alarm and one fetch per 15 s on the grid however late each runs; 5 760 a day', () => {
    let s = emptyPollState();
    let now = T0 + 1_234;
    const fetches: number[] = [];
    const alarms: number[] = [];
    for (let i = 0; i < 40; i += 1) {
      expect(pollDue(s, now)).toBe(true);
      fetches.push(now);
      s = beginPoll(s, now + 7, P, I);
      s = pollSucceeded(s, 200, now + 7 + 340, P, I);
      // After the first (off-grid) tick of a life, the next fetch is a whole 15 s slot away.
      if (i > 0) expect(s.nextFetchAtMs - (now - 45)).toBe(15_000);
      const wake = nextCollectorWakeAt(s, now, P, I);
      alarms.push(wake);
      now = wake + 45;
    }
    expect(alarms.every(onGrid15)).toBe(true);
    for (let i = 1; i < alarms.length; i += 1) expect(alarms[i] - alarms[i - 1]).toBe(15_000);
    expect(fetches.slice(1).every((t) => onGrid15(t - 45))).toBe(true);
    expect(((alarms.length - 1) * 86_400_000) / (alarms[alarms.length - 1] - alarms[0])).toBe(5_760);
  });

  it('at 15 s: Retry-After and the local backoff still win, and land on the 15 s grid', () => {
    const started = beginPoll(emptyPollState(), T0 + 5_010, P, I);
    const paused = pollFailed(started, 'rate_limited', T0 + 5_200, 429, T0 + 5_200 + 37_000, 0, P, I);
    expect(paused.nextFetchAtMs).toBe(T0 + 50_000);
    expect(onGrid15(paused.nextFetchAtMs)).toBe(true);
    expect(nextCollectorWakeAt(paused, T0 + 5_300, P, I)).toBe(T0 + 20_000);
    const failed = pollFailed(started, 'timeout', T0 + 6_000, null, null, 0, P, I);
    expect(failed.nextFetchAtMs).toBe(T0 + 50_000);
  });

  it('scales the collector health: stale past three intervals, unavailable at 180 s', () => {
    const at = (ageS: number, intervalMs?: number) => {
      const c = { ...emptyCollectorState(), lastAcceptedHeaderSec: T0 / 1000 - ageS };
      return collectorHealth(c, T0, false, null, intervalMs).state;
    };
    expect([at(30), at(31)]).toEqual(['fresh', 'stale']);
    expect([at(30, 10_000), at(31, 10_000)]).toEqual(['fresh', 'stale']);
    expect([at(45, 15_000), at(46, 15_000)]).toEqual(['fresh', 'stale']);
    expect([at(90, 30_000), at(91, 30_000), at(180, 30_000)]).toEqual(['fresh', 'stale', 'unavailable']);
  });
});
