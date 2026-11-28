import { durationCell } from '../../shared/motion/transit-history';
import type { ExpectedBoardingOccurrence } from '../../shared/motion/arrival-opportunities';
import type { BoardingScope, CrossingVisit, StopVisit } from '../../shared/transit-observations';
import { zagrebDay } from '../../worker/open/time';

export const selection: BoardingScope = { mode: 'tram', platformId: 'platform', routeId: '17', direction: 0, proxy: 'arrival' };
const epoch = { releaseId: 'release', methodVersion: 'observations', compatibilityKey: 'compat', continuityId: 'private-continuity' };
const versions = { learningVersion: 'restored', catalogueVersion: 'catalogue' };

export function visit(at: number, id: string, overrides: Partial<StopVisit> = {}): StopVisit {
  return {
    ...selection, kind: 'stop', version: 1, eventId: `private-event-${id}`,
    vehicleId: 'private-vehicle', tripId: 'private-trip', serviceSpellId: 'private-spell', epoch,
    serviceDate: zagrebDay(new Date(at)), serviceMatched: true, status: 'complete', stopOccurrence: 1,
    evidenceThroughMs: at + 30_000, observations: 4, maxObservationGapMs: 10_000,
    arrival: { lowerMs: at, upperMs: at + 10_000 }, departure: { lowerMs: at + 20_000, upperMs: at + 30_000 },
    dwell: { lowerSec: 10, upperSec: 30 }, terminal: 'none', pickupAllowed: true, revenue: true, ...overrides,
  };
}

export function expected(at: number, scope = selection): ExpectedBoardingOccurrence {
  return { key: JSON.stringify([scope, at]), scope, originalScheduledMs: at, epoch, serviceDate: zagrebDay(new Date(at)),
    serviceSpellId: 'private-spell', eventId: null, eligibility: 'eligible', observedService: false,
    trustedActiveTripNoService: false, genericCanceled: false };
}

export function stopDwell(at: number, lowerSec: number, upperSec: number | null, routeId = selection.routeId) {
  return durationCell(visit(at, 'dwell', { routeId, dwell: { lowerSec, upperSec },
    ...(upperSec === null ? { status: 'censored', departure: null } : {}) }), versions)!;
}

export function crossingWait(at: number, canonicalCrossingId: string, approachId: string, lowerSec: number) {
  const e: CrossingVisit = {
    ...visit(at, canonicalCrossingId), kind: 'crossing', canonicalCrossingId, approachId,
    enter: { lowerMs: at, upperMs: at + 10_000 }, exit: { lowerMs: at + 20_000, upperMs: at + 30_000 },
    wait: { lowerSec, upperSec: Math.max(10, lowerSec) }, stopped: lowerSec > 0,
  };
  return durationCell(e, versions)!;
}
