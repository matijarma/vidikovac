import type { TransitReleaseState } from '../city/transit-release';
import type { GraphNetwork } from '../../shared/motion/network';
import type { TripIndex } from '../../shared/motion/trips';
import { vehicleReleaseId } from './transit-identity';
/** Identity of the verified release loaded by this collector. */
export function transitReleaseId(state: TransitReleaseState | null = null, index: TripIndex | null = null, net: GraphNetwork | null = null): string | null {
  return vehicleReleaseId(state, index, net);
}
