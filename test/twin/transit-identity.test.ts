import { describe, expect, it } from 'vitest';
import type { GraphNetwork } from '../../shared/motion/network';
import type { TripIndex } from '../../shared/motion/trips';
import type { TransitRelease } from '../../shared/transit-release';
import type { TransitReleaseState } from '../../worker/city/transit-release';
import { tripOccurrence } from '../../worker/twin/publish';
import { twinTransitIdentity, vehicleReleaseId } from '../../worker/twin/transit-identity';
import { serviceDayStartSec } from '../../shared/motion/bands';

const RELEASE_ID = '000398-0123456789abcdef';
const release = { releaseId: RELEASE_ID, feedVersion: '000398', graphHash: '58bec3e1a395efce' } as TransitRelease;
const deployed: TransitReleaseState = { mode: 'release', release };
const index = (feedVersion: string) => ({ feedVersion }) as TripIndex;
const net = (graphHash: string) => ({ graphHash }) as GraphNetwork;

describe('the twin under a transit release', () => {
  it('stamps vehicles with the release only when the loaded index and network are the release\'s own', () => {
    expect(vehicleReleaseId(deployed, index('000398'), net('58bec3e1a395efce'))).toBe(RELEASE_ID);
    expect(vehicleReleaseId(deployed, index('000396'), net('58bec3e1a395efce'))).toBeNull();
    expect(vehicleReleaseId(deployed, index('000398'), net('ffffffffffffffff'))).toBeNull();
    expect(vehicleReleaseId(deployed, null, net('58bec3e1a395efce'))).toBeNull();
    expect(vehicleReleaseId({ mode: 'legacy' }, index('000398'), net('58bec3e1a395efce'))).toBeNull();
    expect(vehicleReleaseId({ mode: 'invalid', error: 'transit-release-json' }, index('000398'), net('58bec3e1a395efce'))).toBeNull();
    expect(vehicleReleaseId(null, index('000398'), net('58bec3e1a395efce'))).toBeNull();
  });

  it('answers the readiness contract with the deployment\'s release, unless what it loaded is another feed or graph', () => {
    expect(twinTransitIdentity('v1', deployed, null, null)).toEqual({ apiVersion: 1, deploymentId: 'v1', mode: 'release', releaseId: RELEASE_ID,
      feedVersion: '000398', graphHash: '58bec3e1a395efce', loaded: null, consistent: true });
    expect(twinTransitIdentity('v1', deployed, index('000398'), net('58bec3e1a395efce'))).toMatchObject({ releaseId: RELEASE_ID, consistent: true });
    expect(twinTransitIdentity('v1', deployed, index('000396'), null)).toMatchObject({ releaseId: null, consistent: false, error: 'twin-loaded-other-release' });
    expect(twinTransitIdentity('v1', deployed, null, net('ffffffffffffffff'))).toMatchObject({ releaseId: null, consistent: false });
    // No release deployed: release 0, whatever the twin loaded.
    expect(twinTransitIdentity('v1', { mode: 'legacy' }, index('000396'), net('aaaaaaaaaaaaaaaa'))).toMatchObject({ mode: 'legacy', releaseId: null, consistent: true });
    expect(twinTransitIdentity(null, { mode: 'invalid', error: 'transit-release-motion-trips-sha256' }, null, null))
      .toMatchObject({ mode: 'invalid', releaseId: null, error: 'transit-release-motion-trips-sha256' });
  });

  it('names the trip occurrence: the service date of the realtime start date, also for a night trip and across the DST change', () => {
    const occurrence = (startDate: string, startSec: number) => tripOccurrence(RELEASE_ID, { tripStartSec: serviceDayStartSec(startDate)! + startSec }, { startSec }, undefined, undefined);
    expect(occurrence('20261127', 5 * 3600)).toEqual({ releaseId: RELEASE_ID, serviceDate: '2026-11-27' });
    // A trip starting at 25:10 belongs to the day it was scheduled on, not the calendar day it runs in.
    expect(occurrence('20261127', 25 * 3600 + 600)).toEqual({ releaseId: RELEASE_ID, serviceDate: '2026-11-27' });
    // The nights the clocks move: 29 Mar and 25 Oct 2026.
    expect(occurrence('20260329', 4 * 3600).serviceDate).toBe('2026-03-29');
    expect(occurrence('20261025', 24 * 3600 + 1800).serviceDate).toBe('2026-10-25');
    // Without the realtime start date (tripStartSec null) or the index's start, no service date.
    expect(tripOccurrence(RELEASE_ID, { tripStartSec: null }, { startSec: 3600 }, undefined, undefined)).toEqual({ releaseId: RELEASE_ID });
    expect(tripOccurrence(RELEASE_ID, { tripStartSec: 1_800_000_000 }, {}, undefined, undefined)).toEqual({ releaseId: RELEASE_ID });
  });

  it('carries the stop sequence only when ZET\'s update names the very stop on the wire', () => {
    const track = { tripStartSec: null };
    expect(tripOccurrence(RELEASE_ID, track, {}, '101_1', { stopId: '101_1', seq: 7 }).nextStopSequence).toBe(7);
    expect(tripOccurrence(RELEASE_ID, track, {}, '101_1', { stopId: '102_1', seq: 8 }).nextStopSequence).toBeUndefined();
    expect(tripOccurrence(RELEASE_ID, track, {}, '101_1', { stopId: '101_1', seq: null }).nextStopSequence).toBeUndefined();
    expect(tripOccurrence(RELEASE_ID, track, {}, undefined, { stopId: '101_1', seq: 7 }).nextStopSequence).toBeUndefined();
    expect(tripOccurrence(RELEASE_ID, track, {}, '101_1', { stopId: '101_1', seq: -1 }).nextStopSequence).toBeUndefined();
  });
});
