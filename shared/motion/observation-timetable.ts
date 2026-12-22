/** Source-built permission and ORIGINAL occurrence ledger. Missing legacy
 * columns remain unknown. No pattern medians are scheduled opportunities.
 *
 * Every tram trip of the archive with its own times. Version 2 stores what
 * trips share once: 32,242 trips of feed 000400 run on 90 stop lists and 316
 * running-time profiles, so its file is 1.4 MB where version 1 (a stop list
 * per trip) was 22 MB, parsed whole inside an isolate that has 128 MB. Both
 * versions say the same; read a trip through observationTrip(). */
interface ObservationTimetableHead {
  feedVersion: string;
  sourceSha256: string;
  services: Record<string, { start: string; end: string; weekdays: number[]; exceptions: Record<string, boolean> }>;
}
export type ObservationStop = [id: string, arrivalSec: number, departureSec: number, pickup: boolean | null];
export interface ObservationTrip { service: string; stops: ObservationStop[] }
export interface ObservationTimetableV1 extends ObservationTimetableHead {
  version: 1;
  trips: Record<string, ObservationTrip>;
}
export interface ObservationTimetableV2 extends ObservationTimetableHead {
  version: 2;
  /** Stop ids in calling order. */
  patterns: string[][];
  /** One character per stop: '1' boarding, '0' none, '?' unknown. */
  pickups: string[];
  /** Seconds after the trip's start: arrivals, and departures or null where each equals its arrival. */
  profiles: [arrivals: number[], departures: number[] | null][];
  trips: Record<string, [service: string, pattern: number, pickup: number, profile: number, startSec: number]>;
}
export type ObservationTimetable = ObservationTimetableV1 | ObservationTimetableV2;

/** The layouts this code reads. */
export const OBSERVATION_TIMETABLE_VERSIONS: readonly unknown[] = [1, 2];

const PICKUP: Readonly<Record<string, boolean | null>> = { '1': true, '0': false, '?': null };

/** One trip as the source archive lists it, or undefined. */
export function observationTrip(table: ObservationTimetable, id: string): ObservationTrip | undefined {
  if (!Object.hasOwn(table.trips, id)) return undefined;
  if (table.version === 1) return table.trips[id];
  const [service, pattern, pickup, profile, start] = table.trips[id];
  const flags = table.pickups[pickup], [arrivals, departures] = table.profiles[profile];
  return {
    service,
    stops: table.patterns[pattern].map((stop, i): ObservationStop => [stop, start + arrivals[i], start + (departures ?? arrivals)[i], PICKUP[flags[i]] ?? null]),
  };
}

/** The first and last second any call of the trip falls on, without building its stops. */
function span(table: ObservationTimetable, id: string, profileSpans: Map<number, [number, number]>): [number, number] {
  if (table.version === 1) {
    const times = table.trips[id].stops.flatMap((stop) => [stop[1], stop[2]]);
    return [Math.min(...times), Math.max(...times)];
  }
  const [, , , profile, start] = table.trips[id];
  let known = profileSpans.get(profile);
  if (!known) {
    const offsets = table.profiles[profile].flatMap((part) => part ?? []);
    known = [Math.min(...offsets), Math.max(...offsets)];
    profileSpans.set(profile, known);
  }
  return [start + known[0], start + known[1]];
}

/** Every trip whose service `runs` and that has a call at or after `fromSec` and before `toSec`. */
export function* observationTripsBetween(
  table: ObservationTimetable, runs: (service: string) => boolean, fromSec: number, toSec: number,
): Generator<[id: string, trip: ObservationTrip]> {
  const profileSpans = new Map<number, [number, number]>(), running = new Map<string, boolean>();
  for (const id of Object.keys(table.trips)) {
    const row = table.trips[id], service = Array.isArray(row) ? row[0] : row.service;
    let operating = running.get(service);
    if (operating === undefined) running.set(service, operating = runs(service));
    if (!operating) continue;
    const [first, last] = span(table, id, profileSpans);
    if (last >= fromSec && first < toSec) yield [id, observationTrip(table, id)!];
  }
}

export function operates(table: ObservationTimetable, service: string, date: string): boolean {
  const s = table.services[service];
  if (!s) return false;
  if (date in s.exceptions) return s.exceptions[date];
  return date >= s.start && date <= s.end && s.weekdays.includes(new Date(date + 'T12:00:00Z').getUTCDay());
}
