import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { decodeNetwork } from '../../shared/motion/network';
import { decodeTripIndex } from '../../shared/motion/trips';
import { decodeTransitRelease } from '../../shared/transit-release';
import builderVersion from '../../scripts/transit-builder-version.json';
import routes from '../../app/src/data/zet-routes.json';

const asset = (name: string) => readFileSync(new URL(`../../app/public/data/${name}`, import.meta.url), 'utf8');
const network = decodeNetwork(JSON.parse(asset('zet-network.json')));
const trips = decodeTripIndex(JSON.parse(asset('zet-trips.json')));
const expectations = JSON.parse(asset('zet-expect.json')) as { feedVersion: string; routes: { id: string[]; type: number[] } };
const observation = JSON.parse(asset('zet-observation-timetable.json')) as {
  feedVersion: string; sourceSha256: string; trips: Record<string, unknown>;
};
const release = decodeTransitRelease(JSON.parse(asset('transit-release.json')));

describe('the Sarajevska extension release', () => {
  it('publishes the new endpoint and consistent tram classification without changing buses', () => {
    // ZET writes the dash with or without spaces, depending on the feed.
    expect(routes['8'].longName).toMatch(/^Mihaljevac ?- ?Hrelić$/);
    expect(routes['35'].longName).toBe('Kvaternikov trg-Hrelić');
    for (const [route, type] of [['8', 0], ['35', 0], ['101', 3]] as const) {
      expect(routes[route].type, `route catalogue ${route}`).toBe(type);
      expect(network.routes.get(route)?.type, `network ${route}`).toBe(type);
      const index = expectations.routes.id.indexOf(route);
      expect(index, `expectations contain ${route}`).toBeGreaterThanOrEqual(0);
      expect(expectations.routes.type[index], `expectations ${route}`).toBe(type);
    }
  });

  it('includes every scheduled line-35 trip in tram observations and excludes bus 101', () => {
    const idsFor = (route: string) => [...trips.tripsById]
      .filter(([, trip]) => trips.patterns[trip.pattern].route === route)
      .map(([id]) => id);
    const nightTrams = idsFor('35');
    const buses = idsFor('101');
    expect(nightTrams.length).toBeGreaterThan(0);
    expect(buses.length).toBeGreaterThan(0);
    expect(nightTrams.every((id) => Object.hasOwn(observation.trips, id))).toBe(true);
    expect(buses.some((id) => Object.hasOwn(observation.trips, id))).toBe(false);
  });

  it('binds the corrected motion artifacts and timetable to one release', () => {
    expect(release.builderVersion).toBe(builderVersion.version);
    expect([network.feedVersion, trips.feedVersion, expectations.feedVersion, observation.feedVersion])
      .toEqual(Array(4).fill(release.feedVersion));
    expect(observation.sourceSha256).toBe(release.sourceZipSha256);
    const files = {
      networkSha256: 'zet-network.json',
      tripsSha256: 'zet-trips.json',
      expectSha256: 'zet-expect.json',
      crossingsSha256: 'zet-crossings.json',
      observationTimetableSha256: 'zet-observation-timetable.json',
    } as const;
    for (const [field, file] of Object.entries(files)) {
      expect(createHash('sha256').update(asset(file)).digest('hex'), file)
        .toBe(release.motion[field as keyof typeof files]);
    }
  });
});
