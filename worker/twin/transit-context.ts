import { createHash } from 'node:crypto';
import type { GraphNetwork } from '../../shared/motion/network';
import type { TripIndex } from '../../shared/motion/trips';
import type { ObservationTimetable } from '../../shared/motion/observation-timetable';
import { observationTrip, observationTripsBetween, operates, type ObservationTrip } from '../../shared/motion/observation-timetable';
import {
  EPISODE_METHOD,
  gtfsServiceDate,
  type PlatformWindow,
  type CrossingTraversalLookup,
} from '../../shared/motion/episodes';
import { inDepot } from '../../shared/motion/depots';
import type { CrossingIndex } from '../../shared/motion/crossings';
import type { EpisodeContextResolver } from './transit-frames';
import type { ExpectedBoardingOccurrence } from '../../shared/motion/arrival-opportunities';
import { scheduleInstant } from '../city/schedules';
import { zagrebDate } from '../../shared/motion/episode-learning';

/** The ONE release seam for B: resolved only after loaded asset hashes are
 * verified. No release ID, pickup permission or scheduled time is invented. */
export interface ObservationRelease {
  releaseId: string;
  physicalVersion: string;
  continuityId: string;
  timetable: ObservationTimetable | null;
}
export function occurrenceKey(salt: string, trip: string, date: string, occurrence: number) {
  return createHash('sha256')
    .update(JSON.stringify([salt, trip, date, occurrence]))
    .digest('hex');
}
export function createProductionContext(
  net: GraphNetwork,
  index: TripIndex,
  release: ObservationRelease,
  salt = '',
): EpisodeContextResolver {
  const cache = new Map<string, PlatformWindow[]>();
  const keysByRun = new Map<string, string[]>();
  const dates = new Map<string, string | null>();
  // The trips on the road, asked for on every tick.
  const originals = new Map<string, ObservationTrip | undefined>();
  const originalOf = (tripId: string): ObservationTrip | undefined => {
    if (!release.timetable) return undefined;
    if (!originals.has(tripId)) {
      if (originals.size >= 512) originals.delete(originals.keys().next().value!);
      originals.set(tripId, observationTrip(release.timetable, tripId));
    }
    return originals.get(tripId);
  };
  return (raw, track, pathIdx) => {
    const trip = raw.tripId ? index.tripsById.get(raw.tripId) : undefined;
    const pattern = trip ? index.patterns[trip.pattern] : undefined,
      path = net.paths[pathIdx];
    if (
      track.kind !== 'tram' ||
      !trip ||
      !pattern ||
      !path ||
      path.route !== pattern.route ||
      (path.direction !== pattern.direction && path.direction !== -1) ||
      net.feedVersion !== index.feedVersion ||
      (pattern.direction !== 0 && pattern.direction !== 1)
    )
      return null;
    const original = raw.tripId ? originalOf(raw.tripId) : undefined;
    const originalValid =
      original?.stops.length === pattern.stops.length && original.stops.every((s, i) => s[0] === pattern.stops[i]);
    const key = JSON.stringify([trip.pattern, pathIdx, originalValid ? original!.stops.map((s) => s[3]) : null]);
    let platforms = cache.get(key);
    if (!platforms) {
      const served = net.stopsOnPath(pathIdx);
      let after = -1;
      const selected = pattern.stops
        .map((id, occurrence) => {
          const i = served.findIndex((s, i) => i > after && s.stop.id === id);
          if (i < 0) return null;
          after = i;
          return { s: served[i].s, id, occurrence };
        })
        .filter((v): v is NonNullable<typeof v> => v !== null);
      platforms = selected
        .map(
          (s, i): PlatformWindow => ({
            platformId: s.id,
            stopOccurrence: s.occurrence,
            entryS: Math.max(0, s.s - 25, i ? (selected[i - 1].s + s.s) / 2 : 0),
            exitS: Math.min(path.len, s.s + 25, i + 1 < selected.length ? (s.s + selected[i + 1].s) / 2 : path.len),
            terminal: s.occurrence === 0 ? 'outbound' : s.occurrence === pattern.stops.length - 1 ? 'inbound' : 'none',
            pickupAllowed: originalValid ? original!.stops[s.occurrence][3] : null,
            anchorS: s.s,
            includesPathEnd: s.s + 25 >= path.len && i === selected.length - 1,
          }),
        )
        .filter((w) => w.exitS > w.entryS);
      if (cache.size >= 256) cache.delete(cache.keys().next().value!);
      cache.set(key, platforms);
    }
    const dateKey = raw.startDate ?? '';
    if (!dates.has(dateKey)) {
      if (dates.size >= 32) dates.delete(dates.keys().next().value!);
      dates.set(dateKey, gtfsServiceDate(raw.startDate));
    }
    const date = dates.get(dateKey)!;
    let expectedKeys: string[] = [];
    if (date && raw.tripId) {
      const run = JSON.stringify([raw.tripId, date]);
      const cached = keysByRun.get(run);
      if (cached) expectedKeys = cached;
      else {
        expectedKeys = pattern.stops.map((_, i) => occurrenceKey(salt, raw.tripId!, date, i));
        if (keysByRun.size >= 1024) keysByRun.delete(keysByRun.keys().next().value!);
        keysByRun.set(run, expectedKeys);
      }
    }
    const serviceMatched = !!date && !!release.timetable && operates(release.timetable, trip.service, date);
    // Actual permission rows establish passenger service; depot headsigns do not.
    const revenue = originalValid
      ? original!.stops.some((s) => s[3] === true)
        ? true
        : original!.stops.every((s) => s[3] === false)
          ? false
          : null
      : null;
    return {
      mode: 'tram',
      routeId: pattern.route,
      direction: pattern.direction,
      serviceMatched,
      revenue,
      depot: inDepot(raw.lon, raw.lat) || track.bedTripId === raw.tripId,
      platforms,
      expectedKeys,
      serviceSpellId: JSON.stringify([pattern.route, pattern.direction, date]),
      epoch: {
        releaseId: release.releaseId,
        methodVersion: EPISODE_METHOD,
        compatibilityKey: release.physicalVersion,
        continuityId: release.continuityId,
      },
    };
  };
}
/** The D1 adapter owns all catalogue role/window interpretation. */
export function observationCrossings(index: CrossingIndex): CrossingTraversalLookup {
  const adapt = (t: ReturnType<CrossingIndex['traversalAt']>) => (t ? { ...t, terminal: t.betweenTrips } : null);
  const traversals = new Map<number, ReturnType<CrossingTraversalLookup['traversalsOnPath']>>();
  return {
    traversalsOnPath: (p) => {
      let list = traversals.get(p);
      if (!list) { list = index.traversalsOnPath(p).map((t) => adapt(t)!); traversals.set(p, list); }
      return list;
    },
    traversalAt: (p, s) => adapt(index.traversalAt(p, s)),
    standOwner: (p, from, to) => adapt(index.standOwner(p, from, to)),
    traversalsBetween: (p, a, b) => index.traversalsBetween(p, a, b).map((t) => adapt(t)!),
  };
}
export function expectedOpportunities(
  index: TripIndex,
  release: ObservationRelease,
  salt: string,
  fromMs: number,
  toMs: number,
): ExpectedBoardingOccurrence[] {
  const table = release.timetable;
  if (!table || table.feedVersion !== index.feedVersion) return [];
  const dates = [zagrebDate(fromMs - 86400000), zagrebDate(fromMs), zagrebDate(toMs - 1)];
  const out: ExpectedBoardingOccurrence[] = [];
  for (const date of new Set(dates)) {
    const midnightMs = scheduleInstant(date, 0);
    const calling = observationTripsBetween(table, (service) => operates(table, service, date), (fromMs - midnightMs) / 1000, (toMs - midnightMs) / 1000);
    for (const [id, original] of calling) {
      const trip = index.tripsById.get(id),
        pattern = trip ? index.patterns[trip.pattern] : undefined;
      if (!pattern || (pattern.direction !== 0 && pattern.direction !== 1)) continue;
      for (let i = 0; i < original.stops.length - 1; i++) {
        const [platformId, arrival, departure, pickup] = original.stops[i];
        if (pickup === false) continue;
        const at = scheduleInstant(date, i === 0 ? departure : arrival);
        if (at < fromMs || at >= toMs) continue;
        out.push({
          key: occurrenceKey(salt, id, date, i),
          scope: {
            platformId,
            routeId: pattern.route,
            direction: pattern.direction,
            mode: 'tram',
            proxy: i === 0 ? 'terminal-departure' : 'arrival',
          },
          serviceDate: date,
          serviceSpellId: JSON.stringify([pattern.route, pattern.direction, date]),
          epoch: {
            releaseId: release.releaseId,
            methodVersion: EPISODE_METHOD,
            compatibilityKey: release.physicalVersion,
            continuityId: release.continuityId,
          },
          originalScheduledMs: at,
          eventId: null,
          eligibility: pickup === true ? 'eligible' : 'unknown',
          observedService: false,
          trustedActiveTripNoService: false,
          genericCanceled: false,
        });
      }
    }
  }
  return out;
}
