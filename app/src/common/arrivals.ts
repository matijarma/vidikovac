// What comes next at one stop: whether an arrival row's words pass the
// external-text check, and the platforms a rider means. The merging is the
// shared module's (shared/city/arrivals.ts).
import type { ArrivalRow } from '../../../shared/city/arrivals';
import type { ScreenStop } from '../core/contracts';
import { vetExternal } from '../../../shared/kiosk/external-text-boundary';

export function vettedArrival(row: ArrivalRow): boolean {
  return vetExternal('headsign', row.routeName, 'row') !== null
    && vetExternal('headsign', row.headsign || row.routeName, 'row') !== null;
}

/**
 * Every platform id of the stop a rider means. A named stop has siblings --
 * "Trg bana J. Jelačića" is several platforms with their own ids -- and a
 * rider waiting there waits at the name, not at the id the tap happened to
 * carry; the boards of all of them are one list (shared/city/arrivals.ts
 * folds a trip that appears on several into one row).
 *
 * The name is the join, as it is everywhere else in this codebase
 * (transport/catalogue.ts groups platforms by it, stops.ts dedupes by it).
 * Without the catalogue in hand the stop's own id is the honest answer: one
 * platform's board is a partial truth, and inventing sibling ids from the id's
 * shape would be a guess.
 */
export function platformIds(stop: { id: string; name?: string }, stops?: readonly ScreenStop[] | null): readonly string[] {
  const name = (stop.name ?? stops?.find((s) => s.id === stop.id)?.name ?? '').trim();
  if (!name || !stops?.length) return [stop.id];
  const ids = stops.filter((s) => s.name.trim() === name).map((s) => s.id);
  if (ids.length === 0) return [stop.id];
  return ids.includes(stop.id) ? ids : [stop.id, ...ids];
}
