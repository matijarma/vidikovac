// Expected-occurrence association is supplied by the pinned release adapter.
// This module neither guesses a trip match nor turns a GTFS CANCELED flag
// into evidence of non-operation. Its output remains processing-only.
import { ownsHeadway, prepareHeadwayEvidence, type WaitPartitionInput, type WaitCoverageSlice, type WaitExposureSlice } from '../passenger-wait';
import { epochsCompatible, projectBoardingProxy, resolveOperationOutcome, sameBoardingScope,
  validateTransitEpisode, type BoardingProxy, type BoardingScope, type ObservationEpoch, type StopVisit, type TimeWindow } from '../transit-observations';

export interface ExpectedBoardingOccurrence {
  /** PRIVATE resolved occurrence key, unique across original schedule rows. */
  key: string;
  scope: BoardingScope;
  serviceSpellId: string;
  serviceDate: string;
  epoch: ObservationEpoch;
  originalScheduledMs: number;
  /** Final associated event, if any. One event may resolve one expectation. */
  eventId: string | null;
  eligibility: 'eligible' | 'ineligible' | 'unknown';
  observedService: boolean;
  trustedActiveTripNoService: boolean;
  genericCanceled: boolean;
}
export interface ArrivalPartitionSource {
  scope: BoardingScope;
  methodVersion: string;
  compatibilityKey: string;
  query: TimeWindow;
  /** Includes predecessor + future guard and all intermediate possibilities. */
  episodes: readonly StopVisit[];
  expected: readonly ExpectedBoardingOccurrence[];
  exposure: readonly WaitExposureSlice[];
  coverage: readonly WaitCoverageSlice[];
  scheduleComplete: boolean;
}
export function arrivalPartition(source: ArrivalPartitionSource): WaitPartitionInput {
  const canonicalEpoch = { releaseId: 'comparison', methodVersion: source.methodVersion, compatibilityKey: source.compatibilityKey, continuityId: 'comparison' };
  const seen = new Map<string, StopVisit>();
  const guaranteed: BoardingProxy[] = [];
  const possible: WaitPartitionInput['possible'][number][] = [];
  for (const raw of source.episodes) {
    const e = validateTransitEpisode(raw) as StopVisit;
    const prior = seen.get(e.eventId);
    if (prior) {
      if (JSON.stringify(prior) !== JSON.stringify(e)) throw new TypeError('arrival opportunities: conflicting final episode');
      continue;
    }
    seen.set(e.eventId, e);
    const projection = projectBoardingProxy(e);
    if (projection.kind === 'excluded') continue;
    const p = projection.value;
    // Unknown mode/direction may be possible in this cohort, never guaranteed.
    if (p.scope.platformId !== source.scope.platformId || p.scope.routeId !== source.scope.routeId || p.scope.proxy !== source.scope.proxy
      || p.scope.mode !== null && p.scope.mode !== source.scope.mode || p.scope.direction !== null && p.scope.direction !== source.scope.direction) continue;
    if (projection.kind === 'guaranteed' && sameBoardingScope(projection.value.scope, source.scope)
      && epochsCompatible(projection.value.epoch, canonicalEpoch)) guaranteed.push(projection.value);
    else possible.push({ opportunityId: e.eventId, serviceSpellId: p.serviceSpellId, epoch: p.epoch, time: p.time });
  }
  const guaranteedById = new Map(guaranteed.map((g) => [g.eventId, g]));
  const expectedKeys = new Set<string>();
  const linkedEvents = new Set<string>();
  const schedule: WaitPartitionInput['schedule']['times'][number][] = [];
  let relevantExpected = 0;
  let observed = 0;
  let supportedNonOperation = 0;
  for (const expected of source.expected) {
    if (expectedKeys.has(expected.key)) throw new TypeError('arrival opportunities: duplicate original schedule occurrence');
    expectedKeys.add(expected.key);
    if (!sameBoardingScope(expected.scope, source.scope)) throw new TypeError('arrival opportunities: scope mismatch');
    if (expected.eventId !== null) {
      if (linkedEvents.has(expected.eventId)) throw new TypeError('arrival opportunities: multiply linked episode');
      linkedEvents.add(expected.eventId);
    }
    const matched = expected.eventId === null ? undefined : guaranteedById.get(expected.eventId);
    if (matched && (matched.serviceSpellId !== expected.serviceSpellId || matched.serviceDate !== expected.serviceDate
      || !epochsCompatible(matched.epoch, expected.epoch))) throw new TypeError('arrival opportunities: incompatible occurrence association');
    const outcome = resolveOperationOutcome({ eligibility: expected.eligibility, observedBoarding: matched !== undefined,
      observedService: expected.observedService || matched !== undefined,
      trustedActiveTripNoService: expected.trustedActiveTripNoService && epochsCompatible(expected.epoch, canonicalEpoch), genericCanceled: expected.genericCanceled });
    if (outcome === 'excluded') continue;
    // Keep the ORIGINAL planned opportunity even for supported non-operation.
    schedule.push({ atMs: expected.originalScheduledMs, serviceSpellId: expected.serviceSpellId, epoch: expected.epoch });
    // Observed owns by actual upper stamp; unresolved/non-operation owns by
    // original schedule. This assigns every expectation once across hours.
    const owner = matched?.time.upperMs ?? expected.originalScheduledMs;
    const owned = owner >= source.query.fromMs && owner < source.query.toMs;
    if (owned) {
      relevantExpected++;
      if (outcome === 'observed') observed++;
      if (outcome === 'supported-non-operation') supportedNonOperation++;
    }
    if (outcome === 'unresolved') {
      // Schedule time is NOT a bound on an unobserved actual passage. Do not
      // restrict possibilities to only the query owning the count.
      possible.push({ opportunityId: expected.key, serviceSpellId: expected.serviceSpellId, epoch: expected.epoch, time: null });
    }
  }
  guaranteed.sort((a, b) => a.time.upperMs - b.time.upperMs || a.eventId.localeCompare(b.eventId));
  let qualifiedHeadways = 0;
  const serviceDates = new Set<string>();
  // An uncovered scheduled hour can have only unbounded possible passages.
  // Its exposure/schedule still defines a valid unknown wait summary, but
  // there is no headway to index until two actual boarding endpoints exist.
  if (guaranteed.length >= 2) {
    const index = prepareHeadwayEvidence({ scope: source.scope, methodVersion: source.methodVersion,
      compatibilityKey: source.compatibilityKey, guaranteed, possible, coverage: source.coverage });
    for (let i = 1; i < guaranteed.length; i++) {
      const headway = index.qualify(guaranteed[i - 1], guaranteed[i]);
      if (headway.eligible && ownsHeadway(source.query, headway)) {
        qualifiedHeadways++;
        serviceDates.add(guaranteed[i].serviceDate);
      }
    }
  }
  return { scope: { ...source.scope }, methodVersion: source.methodVersion, compatibilityKey: source.compatibilityKey,
    query: { ...source.query }, exposure: source.exposure, coverage: source.coverage, guaranteed, possible,
    schedule: { complete: source.scheduleComplete, times: schedule },
    accounting: { qualifiedHeadways, serviceDates: [...serviceDates].sort(), relevantExpected, observed, supportedNonOperation } };
}
