import { routeType } from './stops';

/** The mode a route number is drawn in: tram, bus, or the plain badge for a route the table does not know. */
export function kindOfRoute(routeId: string): 'tram' | 'bus' | 'other' {
  const type = routeType(routeId);
  return type === 0 ? 'tram' : type === 3 ? 'bus' : 'other';
}
