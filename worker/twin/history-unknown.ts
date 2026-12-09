// Operational archive refusal handling. The frozen evidence kernel is unchanged.
import { PassengerWaitInputError, type WaitPartitionInput } from '../../shared/passenger-wait';
import { passengerWaitCell, HOUR_MS, type HistoryVersions } from '../../shared/motion/transit-history';
import type { ExpectedBoardingOccurrence } from '../../shared/motion/arrival-opportunities';
import type { BoardingScope } from '../../shared/transit-observations';

export const OVERLAPPING_SERVICE_SPELLS = 'overlapping-service-spells';
export function knownHistoryRefusal(error: unknown): boolean {
  return error instanceof PassengerWaitInputError
    && (error.message === 'input: evidence of different service spells overlaps in time'
      || error.message === 'evidence: evidence of different service spells overlaps in time');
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
    coverage: [{ ...window, serviceSpellId, epoch, status: 'unknown', fresh: false, joined: false, reason: OVERLAPPING_SERVICE_SPELLS }],
    guaranteed: [], possible: owned.map(e => ({ opportunityId: e.key, time: null, serviceSpellId, epoch })),
    schedule: { complete: false, times: [] },
    accounting: { qualifiedHeadways: 0, serviceDates: [], relevantExpected: owned.length, observed: 0, supportedNonOperation: 0 },
  };
  return passengerWaitCell(input, versions, window.toMs);
}
