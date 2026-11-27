import { describe, expect, it } from 'vitest';
import { causalFeed, eligibility, inspectPlan, issueFrame, nearestTruth } from '../../scripts/qualification/evaluate';
import { emptyOutput, type CandidateFrame, type PlannerCandidate } from '../../scripts/qualification/candidates';
import type { RawFix } from '../../worker/twin/feed-decode';

const raw: RawFix = { vehicleId: 'v', tripId: 't', routeId: '17', atSec: 100, lon: 15.97, lat: 45.81 };
const frame = (sec: number): CandidateFrame => ({ day: '2026-11-27', releaseId: 'r', receivedAtMs: sec * 1000,
  feed: { headerTs: sec, vehicles: [{ ...raw, atSec: sec }], tripUpdates: [] }, observations: [] });

describe('receipt-time causal boundary', () => {
  it('gives each candidate only the received frame, independent immutable views', () => {
    const clocks: number[] = [], views: CandidateFrame[] = [];
    const spy: PlannerCandidate = { id: 'spy', available: true, modelVersion: 'test', onFrame(f) {
      clocks.push(f.receivedAtMs); views.push(f);
      expect(f.feed!.vehicles.every(v => v.atSec! * 1000 <= f.receivedAtMs)).toBe(true);
      expect(Object.isFrozen(f.feed!.vehicles[0])).toBe(true);
      return emptyOutput();
    } };
    issueFrame(frame(100), [spy, { ...spy, id: 'other' }]);
    expect(clocks).toEqual([100000, 100000]);
    expect(views[0]).not.toBe(views[1]);
    issueFrame(frame(110), [spy]);
    expect(views[0].feed!.vehicles[0].atSec).toBe(100);
  });
  it('refuses future reports before running any candidate', () => {
    const f = frame(100); f.feed!.vehicles[0].atSec = 101;
    expect(() => issueFrame(f, [])).toThrow('future-report');
  });
  it('withholds foreign-day and future reports during overlapping overnight service', () => {
    const f = frame(100).feed!;
    f.vehicles = [{ ...raw, startDate: '20261127' }, { ...raw, startDate: '20261128' }, { ...raw, startDate: '20261127', atSec: 101 }, raw];
    f.tripUpdates = [{ tripId: 'same', atSec: 100, stops: [] }, { tripId: 'next', atSec: 99, stops: [] }];
    const result = causalFeed({ feed: f, updateServiceDates: ['20261127', '20261128'], receivedAtMs: 100000 }, '2026-11-27');
    expect(result.vehicles).toEqual([f.vehicles[0]]);
    expect(result.tripUpdates).toEqual([f.tripUpdates[0]]);
  });
  it('uses receipt time for eligibility and never fills a missing source time', () => {
    expect(eligibility(raw, 100000, true)).toBeNull();
    expect(eligibility(raw, 99000, true)).toBe('future-report');
    expect(eligibility(raw, 281000, true)).toBe('stale-report');
    expect(eligibility({ ...raw, atSec: null }, 100000, true)).toBe('invalid-report');
    expect(eligibility(raw, 100000, false)).toBe('not-tram');
    expect(eligibility({ ...raw, lon: 16.04, lat: 45.82 }, 100000, true)).toBe('depot');
  });
  it('grades only later raw GPS from the same trip, with a fixed tolerance', () => {
    const truth = [100, 129, 131, 150].map(t => ({ raw: { ...raw, atSec: t }, point: { x: t, y: 0 }, observedAtMs: t * 1000, receivedAtMs: (t + 2) * 1000, day: '2026-11-27', releaseId: 'r' }));
    expect(nearestTruth(truth, 130000, 100000, 't', '17', 'r')?.raw.atSec).toBe(129);
    expect(nearestTruth(truth, 130000, 132000, 't', '17', 'r')).toBeNull();
    expect(nearestTruth(truth, 140000, 100000, 't', '17', 'r')).toBeNull();
    expect(nearestTruth(truth, 130000, 100000, 'other', '17', 'r')).toBeNull();
    expect(nearestTruth(truth, 130000, 100000, 't', '14', 'r')).toBeNull();
    expect(nearestTruth(truth, 130000, 100000, 't', '17', 'other')).toBeNull();
    const late = { ...truth[2], receivedAtMs: 315_001 };
    expect(nearestTruth([late], 130_000, 100_000, 't', '17', 'r')).toBeNull();
  });
  it('finds backward motion and repeated stops from plan knots without seeing truth', () => {
    expect(inspectPlan({ pathIdx: 0, knots: [[100, 20], [110, 20], [114, 20], [120, 50]] }, 100)).toEqual({ backward: false, duplicateStop: false });
    expect(inspectPlan({ pathIdx: 0, knots: [[100, 20], [110, 20], [120, 50], [125, 20], [130, 20]] }, 100)).toEqual({ backward: true, duplicateStop: true });
  });
});
