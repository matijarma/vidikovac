import { describe, expect, it } from 'vitest';
import { newTrack } from '../../shared/motion/track';
import { emptyState } from '../../worker/twin/state';
import { matchedTransitFrames } from '../../worker/twin/transit-runtime';
import type { DecodedFeed, RawFix } from '../../worker/twin/feed-decode';
import { context, START } from '../motion/episode-fixture';

function input(raw: Partial<RawFix> = {}) {
  const vehicle: RawFix = { vehicleId: 'private-vehicle', tripId: 'private-trip', routeId: '3', startDate: '20261122', lon: 16, lat: 45.8, atSec: START / 1000, ...raw };
  const state = emptyState();
  const track = newTrack(vehicle.vehicleId, '3', 'private-trip', 'tram');
  track.fixes = [{ x: 0, y: 0, lon: 16, lat: 45.8, atSec: START / 1000, arc: { key: 'p0', s: 140, atStop: false } }];
  state.tracks[track.id] = track;
  const feed: DecodedFeed = { headerTs: START / 1000, vehicles: [vehicle], tripUpdates: [], alerts: [] };
  return { state, feed };
}
describe('matched source adapter', () => {
  it('uses the actual source witness and original overnight service date', () => {
    const { state, feed } = input();
    const frames = matchedTransitFrames(state, feed, START + 1000, () => context());
    expect(frames).toHaveLength(1);
    expect(frames[0].reports[0]).toMatchObject({ sourceAtMs: START, context: { serviceDate: '2026-11-22', pathIdx: 0 } });
    expect(JSON.stringify(frames)).not.toContain('private-vehicle');
    expect(JSON.stringify(frames)).not.toContain('private-trip');
  });
  it.each([{ atSec: null }, { atSec: START / 1000 + 1 }, { lon: 17 }, { tripId: 'another-trip' }])('does not certify a header fallback or mismatched report %j', (raw) => {
    const { state, feed } = input(raw);
    expect(matchedTransitFrames(state, feed, START + 1000, () => context())).toEqual([]);
  });
  it('does not default unresolved permissions or service context', () => {
    const { state, feed } = input();
    expect(matchedTransitFrames(state, feed, START + 1000, () => null)).toEqual([]);
    expect(matchedTransitFrames(state, null, START + 1000, () => context())).toEqual([]);
  });
});
