import { env, runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../../worker/env';
import { activeTwin } from './active-twin';
import { TwinDO, twinStub } from '../../worker/do/twin-do';
import type { TransitReleaseState } from '../../worker/city/transit-release';
import { setTwinIndexSourceForTest, setTwinNetworkSourceForTest, setTwinTransitReleaseForTest, setTwinUpstreamForTest } from '../../worker/twin/seams';
import type { TransitRelease } from '../../shared/transit-release';
import { corridorIndex } from './engine-fixture';
import { frame } from './frames';
import { corridorSpec, lonLatOf, syntheticNetwork } from '../motion/synthetic-network';

// The twin consumes the deployed transit release (Wave 2): its id, with the
// trip occurrence, rides on every joined vehicle while the loaded index and
// network are the release's own, and nowhere else.
const testEnv = env as unknown as Env;
const NET = syntheticNetwork(corridorSpec());
const INDEX = corridorIndex(NET, [{ tripId: 't1a', pathId: '1_0' }]);
const RELEASE_ID = 'corridor-0123456789abcdef';
const T0 = Math.floor(Date.now() / 1000) + 86_400;
let seq = 0;
const fresh = () => activeTwin(testEnv, `transit-release-test-${++seq}`);
const releaseState = (feedVersion: string): TransitReleaseState => ({ mode: 'release', release: { releaseId: RELEASE_ID, feedVersion, graphHash: NET.graphHash } as TransitRelease });

async function published(state: TransitReleaseState | null) {
  // null: no release deployed (release 0), stated explicitly rather than read from whatever app/dist holds.
  setTwinTransitReleaseForTest(async () => state ?? { mode: 'legacy' });
  const { lon, lat } = lonLatOf({ x: 400, y: 0 });
  setTwinUpstreamForTest(async () => new Response(frame(T0, [{ vehicleId: 'a', tripId: 't1a', routeId: '1', lon, lat, at: T0 - 5 }]), { status: 200, headers: { etag: 'x' } }));
  const stub = (await fresh());
  await runInDurableObject(stub, (instance: TwinDO) => { vi.spyOn(instance, 'now').mockReturnValue(T0 * 1000 + 2000); });
  const payload = await stub.publish();
  const item = payload.items.find((i) => i.id === 'vehicle:a') as { data?: Record<string, unknown> } | undefined;
  return { data: item?.data ?? {}, identity: await stub.transitIdentity() };
}

beforeEach(() => { setTwinIndexSourceForTest(async () => INDEX); setTwinNetworkSourceForTest(async () => NET); });
afterEach(() => { setTwinUpstreamForTest(null); setTwinIndexSourceForTest(null); setTwinNetworkSourceForTest(null); setTwinTransitReleaseForTest(null); vi.restoreAllMocks(); });

describe('the twin under a deployed transit release', () => {
  it('stamps each joined vehicle with the release and its service date, and names the release in its identity', async () => {
    const { data, identity } = await published(releaseState('corridor'));
    // frames.ts dates every trip 2026-09-16; the corridor index starts each at service midnight.
    expect(data).toMatchObject({ tripId: 't1a', releaseId: RELEASE_ID, serviceDate: '2026-09-16' });
    expect(identity).toMatchObject({ mode: 'release', releaseId: RELEASE_ID, consistent: true, loaded: { feedVersion: 'corridor', graphHash: NET.graphHash } });
  });

  it('stamps nothing when the loaded index is another feed than the release\'s, and says so', async () => {
    const { data, identity } = await published(releaseState('000398'));
    expect(data.tripId).toBe('t1a');
    expect(data).not.toHaveProperty('releaseId');expect(data).not.toHaveProperty('serviceDate');
    expect(identity).toMatchObject({ releaseId: null, consistent: false, error: 'twin-loaded-other-release' });
  });

  it('stamps nothing with no release deployed (release 0): the wire is as before', async () => {
    const { data, identity } = await published(null);
    expect(data.tripId).toBe('t1a');
    expect(data).not.toHaveProperty('releaseId');expect(data).not.toHaveProperty('serviceDate');expect(data).not.toHaveProperty('nextStopSequence');
    expect(identity).toMatchObject({ mode: 'legacy', releaseId: null, consistent: true });
  });
});
