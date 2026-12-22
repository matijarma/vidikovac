import { describe, expect, it } from 'vitest';
import {
  createProductionContext,
  expectedOpportunities,
  type ObservationRelease,
} from '../../worker/twin/transit-context';
import type { ObservationTimetable, ObservationTimetableV1 } from '../../shared/motion/observation-timetable';
import { compactTrips } from '../../scripts/build-observation-timetable.mjs';
import { corridorIndex } from './engine-fixture';
import { corridorSpec, syntheticNetwork } from '../motion/synthetic-network';
import { newTrack } from '../../shared/motion/track';
import { scheduleInstant } from '../../worker/city/schedules';
import { zagrebMidnight } from '../../worker/twin/history-batch';
const net = syntheticNetwork(corridorSpec());
const index = corridorIndex(net, [{ tripId: 'trip', pathId: '1_0' }]);
index.feedVersion = net.feedVersion;
const pattern = index.patterns[index.tripsById.get('trip')!.pattern];
const table: ObservationTimetableV1 = {
  version: 1,
  feedVersion: net.feedVersion,
  sourceSha256: 'a'.repeat(64),
  services: { wd: { start: '2026-01-01', end: '2026-12-31', weekdays: [1, 2, 3, 4, 5], exceptions: {} } },
  trips: {
    trip: { service: 'wd', stops: pattern.stops.map((id, i) => [id, 8 * 3600 + i * 60, 8 * 3600 + i * 60, true]) },
  },
};
const release: ObservationRelease = {
  releaseId: 'verified-release',
  physicalVersion: 'platform-v1',
  continuityId: 'continuity',
  timetable: table,
};
const raw = {
  vehicleId: 'vehicle',
  tripId: 'trip',
  routeId: pattern.route,
  startDate: '20261123',
  lon: 16,
  lat: 45.8,
  atSec: 1795420800,
};
const track = newTrack('vehicle', pattern.route, 'trip', 'tram');
describe('production observation context', () => {
  it('joins route/direction, served occurrence, windows and original source permissions', () => {
    const ctx = createProductionContext(net, index, release, 'salt')(raw, track, 0)!;
    expect(ctx).toMatchObject({
      routeId: pattern.route,
      direction: pattern.direction,
      serviceMatched: true,
      revenue: true,
      depot: false,
    });
    expect(ctx.platforms.map((p) => p.platformId)).toEqual(pattern.stops);
    expect(ctx.platforms[0].terminal).toBe('outbound');
    expect(ctx.platforms.at(-1)!.terminal).toBe('inbound');
    ctx.platforms.forEach((p, i) => {
      expect(p.exitS).toBeGreaterThan(p.entryS);
      if (i) expect(p.entryS).toBeGreaterThanOrEqual(ctx.platforms[i - 1].exitS);
    });
  });
  it('leaves legacy pickup/revenue and service eligibility unknown without original timetable rows', () => {
    const ctx = createProductionContext(net, index, { ...release, timetable: null })(raw, track, 0)!;
    expect(ctx.revenue).toBeNull();
    expect(ctx.serviceMatched).toBe(false);
    expect(ctx.platforms.every((p) => p.pickupAllowed === null)).toBe(true);
  });
  it('does not infer non-revenue from a depot headsign; resolves actual no-pickup rows', () => {
    const original = pattern.headsign;
    pattern.headsign = 'Spr. Trešnj.';
    expect(createProductionContext(net, index, release)(raw, track, 0)!.revenue).toBe(true);
    pattern.headsign = original;
    const denied = structuredClone(table);
    denied.trips.trip.stops.forEach((s) => (s[3] = false));
    expect(createProductionContext(net, index, { ...release, timetable: denied })(raw, track, 0)!.revenue).toBe(false);
  });
  it('uses original schedule times and links the same salted occurrence identity', () => {
    const start = scheduleInstant('2026-11-23', 8 * 3600),
      expected = expectedOpportunities(index, release, 'salt', start, start + 3600000);
    const ctx = createProductionContext(net, index, release, 'salt')(raw, track, 0)!;
    expect(expected.length).toBe(pattern.stops.length - 1);
    expect(expected[0].originalScheduledMs).toBe(start);
    expect(expected[0].key).toBe(ctx.expectedKeys![0]);
    expect(expected[0].eventId).toBeNull();
    expect(expected[0].trustedActiveTripNoService).toBe(false);
  });
  it('says the same from the compact layout, whatever the window', () => {
    const { trips, ...head } = table;
    const compact: ObservationTimetable = { ...head, version: 2, ...compactTrips(trips) };
    const start = scheduleInstant('2026-11-23', 8 * 3600), minute = 60_000;
    for (const [from, to] of [[0, 60], [1, 2], [-30, 0], [-30, 1], [pattern.stops.length, 60]] as const) {
      const window = [start + from * minute, start + to * minute] as const;
      expect(expectedOpportunities(index, { ...release, timetable: compact }, 'salt', ...window))
        .toEqual(expectedOpportunities(index, release, 'salt', ...window));
    }
    expect(createProductionContext(net, index, { ...release, timetable: compact }, 'salt')(raw, track, 0))
      .toEqual(createProductionContext(net, index, release, 'salt')(raw, track, 0));
  });
  it('preserves GTFS overnight dates and civil-day DST export boundaries', () => {
    const overnight = structuredClone(table);
    overnight.trips.trip.stops.forEach((s) => {
      s[1] += 17 * 3600;
      s[2] += 17 * 3600;
    });
    const start = scheduleInstant('2026-11-23', 25 * 3600);
    const expected = expectedOpportunities(index, { ...release, timetable: overnight }, 'salt', start, start + 3600000);
    expect(expected[0].serviceDate).toBe('2026-11-23');
    expect(expected[0].originalScheduledMs).toBe(start);
    expect(zagrebMidnight('2026-03-30') - zagrebMidnight('2026-03-29')).toBe(23 * 3600000);
    expect(zagrebMidnight('2026-10-26') - zagrebMidnight('2026-10-25')).toBe(25 * 3600000);
  });
});
