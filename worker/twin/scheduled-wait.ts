import { arrivalPartition, type ArrivalPartitionSource, type ExpectedBoardingOccurrence } from '../../shared/motion/arrival-opportunities';
import type { WaitPartitionInput } from '../../shared/passenger-wait';
import type { ObservationEpoch } from '../../shared/transit-observations';
import { MAX_BOARDING_OCCURRENCES, type BoardingPlan, type PlannedBoarding } from '../stats/transit-timetable';

type Evidence = Pick<ExpectedBoardingOccurrence, 'eventId' | 'observedService' | 'trustedActiveTripNoService' | 'genericCanceled'> & {
  /** Only explicit, linked no-pickup/non-revenue evidence can exclude a run. */
  ineligible?: boolean;
};
/** Caller associates actual observations to original trip/date/sequence and
 * resolves service spells. Schedule data alone cannot make either claim. */
export interface ScheduledWaitSource extends Omit<ArrivalPartitionSource, 'expected' | 'scheduleComplete'> {
  plan: BoardingPlan;
  epoch: ObservationEpoch;
  link(occurrence: PlannedBoarding): { serviceSpellId: string; evidence?: Evidence } | null;
}

export function scheduledWaitPartition(source: ScheduledWaitSource): WaitPartitionInput {
  if (source.plan.occurrences.length > MAX_BOARDING_OCCURRENCES || source.episodes.length > MAX_BOARDING_OCCURRENCES
    || source.coverage.length > MAX_BOARDING_OCCURRENCES || source.exposure.length > 64) throw new RangeError('transit wait: evidence budget exceeded');
  if ((source.plan.releaseId !== null && source.plan.releaseId !== source.epoch.releaseId)
    || source.epoch.methodVersion !== source.methodVersion || source.epoch.compatibilityKey !== source.compatibilityKey) {
    throw new TypeError('transit wait: timetable compatibility mismatch');
  }
  const expected: ExpectedBoardingOccurrence[] = [];
  let complete = source.plan.complete && source.plan.releaseId !== null;
  for (const run of source.plan.occurrences) {
    const resolved = source.link(run);
    if (!resolved) { complete = false; continue; }
    expected.push({
      key: JSON.stringify([run.tripId, run.serviceDate, run.stopSequence]),
      scope: source.scope, serviceSpellId: resolved.serviceSpellId, serviceDate: run.serviceDate,
      epoch: source.epoch, originalScheduledMs: run.atMs, eligibility: resolved.evidence?.ineligible ? 'ineligible' : 'eligible',
      eventId: resolved.evidence?.eventId ?? null, observedService: resolved.evidence?.observedService ?? false,
      trustedActiveTripNoService: resolved.evidence?.trustedActiveTripNoService ?? false,
      genericCanceled: resolved.evidence?.genericCanceled ?? false,
    });
  }
  // With an incomplete ledger, additional runs may have occurred even inside
  // apparently fresh feed intervals, so those intervals cannot certify absence.
  const partition = arrivalPartition({ ...source, expected, scheduleComplete: complete, coverage: complete ? source.coverage : [] });
  return complete ? partition : { ...partition, accounting: null };
}
