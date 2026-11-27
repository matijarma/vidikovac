// The transit release the twin runs on (Wave 2). The twin reads its trip index
// and network from the same ASSETS binding the release manifest names by
// SHA-256 (worker/city/transit-release.ts verifies those bytes), so once a
// release is deployed the twin's identity is that release, as long as what it
// actually loaded states the release's feed and graph. That identity rides on
// every vehicle it publishes (worker/twin/publish.ts) and is what lets a
// release-tagged departure board accept the vehicle's ETA
// (shared/city/arrivals.ts): no identity, no live time on such a board.

import type { GraphNetwork } from '../../shared/motion/network';
import type { TripIndex } from '../../shared/motion/trips';
import { transitIdentityOf, type TransitIdentity, type TransitReleaseState } from '../city/transit-release';

/** The twin's answer to the readiness contract (worker/routes/transit-health.ts). */
export interface TwinTransitIdentity extends TransitIdentity {
  /** What the twin has loaded this life, null before its first asset load. */
  loaded: { feedVersion: string | null; graphHash: string | null } | null;
  /** False when a release is deployed and what the twin loaded states another feed or graph. */
  consistent: boolean;
}

/** The release the loaded artefacts belong to, or null: no release deployed,
 *  an unreadable one, nothing loaded yet, or artefacts of another feed/graph. */
export function vehicleReleaseId(state: TransitReleaseState | null, index: TripIndex | null, net: GraphNetwork | null): string | null {
  if (!state || state.mode !== 'release' || !index || !net) return null;
  const { release } = state;
  return index.feedVersion === release.feedVersion && net.graphHash === release.graphHash ? release.releaseId : null;
}

export function twinTransitIdentity(deploymentId: string | null, state: TransitReleaseState, index: TripIndex | null, net: GraphNetwork | null): TwinTransitIdentity {
  const base = transitIdentityOf(deploymentId, state);
  const loaded = index || net ? { feedVersion: index?.feedVersion ?? null, graphHash: net?.graphHash ?? null } : null;
  if (state.mode !== 'release' || loaded === null) return { ...base, loaded, consistent: true };
  // A half-loaded twin (index without network or the reverse) is judged on what it has.
  const consistent = (loaded.feedVersion === null || loaded.feedVersion === state.release.feedVersion)
    && (loaded.graphHash === null || loaded.graphHash === state.release.graphHash);
  return consistent ? { ...base, loaded, consistent } : { ...base, releaseId: null, loaded, consistent, error: 'twin-loaded-other-release' };
}
