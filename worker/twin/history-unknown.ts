// Operational archive refusal handling. The frozen evidence kernel is unchanged.
import { createHash } from 'node:crypto';
import { PassengerWaitInputError, type WaitPartitionInput } from '../../shared/passenger-wait';
import { passengerWaitCell, HOUR_MS, type HistoryVersions } from '../../shared/motion/transit-history';
import type { ExpectedBoardingOccurrence } from '../../shared/motion/arrival-opportunities';
import type { BoardingScope } from '../../shared/transit-observations';

export const WAIT_ESTIMATE_REFUSED = 'waiting-estimate-refused';
export const OVERLAPPING_SERVICE_SPELLS = 'overlapping-service-spells';
type RefusalSubtype = typeof OVERLAPPING_SERVICE_SPELLS | 'unbounded-service-spell' | 'other-input-refusal';
export interface HistoryRefusal {
  subtype: RefusalSubtype;
  fingerprint: string;
}
export interface HistoryRefusalCounter {
  reason: typeof WAIT_ESTIMATE_REFUSED | typeof OVERLAPPING_SERVICE_SPELLS;
  count: number;
  firstHourMs: number;
  lastHourMs: number;
  bySubtype?: Record<RefusalSubtype, number>;
}

/** Only use at the WAIT construction/validation boundary, never around storage
 * or the conservative fallback. The class, not message wording, is the contract. */
export function knownHistoryRefusal(error: unknown): error is PassengerWaitInputError {
  return error instanceof PassengerWaitInputError;
}

export function describeHistoryRefusal(error: PassengerWaitInputError): HistoryRefusal {
  let subtype: RefusalSubtype = 'other-input-refusal';
  if (error.message === 'input: evidence of different service spells overlaps in time'
    || error.message === 'evidence: evidence of different service spells overlaps in time') subtype = OVERLAPPING_SERVICE_SPELLS;
  else if (error.message === 'input: a null-time possible opportunity lies in a service spell with no bounded evidence'
    || error.message === 'evidence: a null-time possible opportunity lies in a service spell with no bounded evidence') subtype = 'unbounded-service-spell';
  // Keep only a fixed-length fingerprint; raw error text can contain identifiers.
  return { subtype, fingerprint: createHash('sha256').update(error.message).digest('hex') };
}

export function countHistoryRefusal(previous: HistoryRefusalCounter | null, refusal: HistoryRefusal, fromMs: number):
  HistoryRefusalCounter & { lastSubtype: RefusalSubtype; lastFingerprint: string } {
  // Three fixed counters and one latest fingerprint, never a growing message map.
  // Upgrade the deployed overlap-only row lazily without reclassifying its count.
  const bySubtype: Record<RefusalSubtype, number> = {
    'overlapping-service-spells': previous?.bySubtype?.['overlapping-service-spells']
      ?? (previous?.reason === OVERLAPPING_SERVICE_SPELLS ? previous.count : 0),
    'unbounded-service-spell': previous?.bySubtype?.['unbounded-service-spell'] ?? 0,
    'other-input-refusal': previous?.bySubtype?.['other-input-refusal'] ?? 0,
  };
  const count = previous?.count ?? 0;
  if (!Number.isSafeInteger(count + 1) || count < 0
    || Object.values(bySubtype).some(n => !Number.isSafeInteger(n) || n < 0)
    || Object.values(bySubtype).reduce((a, b) => a + b, 0) !== count
    || (previous && (!Number.isFinite(previous.firstHourMs) || !Number.isFinite(previous.lastHourMs))))
    throw new Error('history: invalid refusal diagnostic');
  bySubtype[refusal.subtype]++;
  return { reason: WAIT_ESTIMATE_REFUSED, count: count + 1,
    firstHourMs: Math.min(previous?.firstHourMs ?? fromMs, fromMs),
    lastHourMs: Math.max(previous?.lastHourMs ?? fromMs, fromMs),
    bySubtype, lastSubtype: refusal.subtype, lastFingerprint: refusal.fingerprint };
}

/** Whole-hour non-assertion: no guaranteed boarding, no positive coverage and
 * no timetable comparison. Original rows stay untouched in the private archive.
 * The private synthetic spell only owns this unknown mask; it makes no assertion
 * about a vehicle's actual service spell or departure time. */
export function unknownHistoryWait(scope: BoardingScope, fromMs: number, versions: HistoryVersions,
  expected: readonly ExpectedBoardingOccurrence[]) {
  const first = expected.find(e => e.originalScheduledMs >= fromMs && e.originalScheduledMs < fromMs + HOUR_MS) ?? expected[0];
  if (!first || first.epoch.compatibilityKey === null) throw new Error('history: unknown hour has no identity');
  const epoch = first.epoch;
  const serviceSpellId = `unresolved-hour:${fromMs}`;
  const window = { fromMs, toMs: fromMs + HOUR_MS };
  const owned = expected.filter(e => e.eligibility !== 'ineligible'
    && e.originalScheduledMs >= window.fromMs && e.originalScheduledMs < window.toMs);
  const input: WaitPartitionInput = {
    scope, methodVersion: epoch.methodVersion, compatibilityKey: epoch.compatibilityKey!, query: window,
    exposure: [{ ...window, serviceSpellId, epoch }],
    coverage: [{ ...window, serviceSpellId, epoch, status: 'unknown', fresh: false, joined: false, reason: WAIT_ESTIMATE_REFUSED }],
    guaranteed: [], possible: owned.map(e => ({ opportunityId: e.key, time: null, serviceSpellId, epoch })),
    schedule: { complete: false, times: [] },
    accounting: { qualifiedHeadways: 0, serviceDates: [], relevantExpected: owned.length, observed: 0, supportedNonOperation: 0 },
  };
  return passengerWaitCell(input, versions, window.toMs);
}
