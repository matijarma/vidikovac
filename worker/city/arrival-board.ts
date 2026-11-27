// The timetable side of /api/city/arrivals: one ZET platform's calls from the
// departure shard the city serves (the deployed release's, verified byte for
// byte, or release 0 with none deployed), with the exact passenger clock and
// passage kind the shard's boarding tail carries.
//
// Bounded work: a shard is one to two megabytes of JSON, so it is read,
// verified and parsed once per isolate per release and platform; only that
// platform's runs are kept (a small LRU), never the whole shard.
import type { Env } from '../env';
import type { PlatformRouteDirection, TransitRoute } from '../../shared/statistika-v2';
import type { TransitDirection } from '../../shared/transit-observations';
import type { ScheduledCall } from '../../shared/city/arrival-evidence';
import { CITY_PREFIX, readManifest } from './catalogue';
import { DEPARTURES_PAST_WINDOW_MS, scheduleInstant, stopShard, type SchedulePart, type ScheduleStop } from './schedules';
import { releaseDepartureWindow, releaseSchedulePart, type TransitReleaseState } from './transit-release';

/** Calls further ahead than this are not "next". */
export const ARRIVAL_LOOKAHEAD_MS = 24 * 3_600_000;
const STOP_CACHE_MAX = 64;

/** One platform's part of a shard. */
export interface StopSchedule {
  days: readonly string[];
  validUntil: string;
  releaseId: string | null;
  /** Null when the shard has no row for the platform (nothing departs there). */
  stop: ScheduleStop | null;
}

export type StopScheduleResult =
  | { kind: 'ok'; schedule: StopSchedule }
  | { kind: 'expired' }
  | { kind: 'unavailable'; reason: 'arrivals-unavailable' | 'catalogue-pending' };

const stops = new Map<string, Promise<StopSchedule | null>>();

/** Shared per key while it settles; a failure or a refusal is never remembered. */
function cached(key: string, load: () => Promise<StopSchedule | null>): Promise<StopSchedule | null> {
  const hit = stops.get(key);
  if (hit) {
    stops.delete(key);
    stops.set(key, hit);
    return hit;
  }
  const promise = load().then((value) => {
    if (value === null) stops.delete(key);
    return value;
  }, (error: unknown) => {
    stops.delete(key);
    throw error;
  });
  stops.set(key, promise);
  while (stops.size > STOP_CACHE_MAX) stops.delete(stops.keys().next().value!);
  return promise;
}

/** Tests only: forget every cached platform. */
export function clearStopScheduleCache(): void {
  stops.clear();
}

async function chunkText(env: Pick<Env, 'MAPS' | 'ASSETS'>, hash: string): Promise<string | null> {
  const stored = await env.MAPS?.get(`${CITY_PREFIX}chunks/${hash}.json`);
  if (stored) return await stored.text();
  const response = await env.ASSETS.fetch(new Request(`https://catalogue.internal/data/city/chunks/${hash}.json`));
  if (!response.ok) {
    await response.body?.cancel();
    return null;
  }
  return await response.text();
}

function extract(part: SchedulePart, stopId: string): StopSchedule {
  return { days: part.days, validUntil: part.validUntil, releaseId: part.releaseId ?? null, stop: part.stops[stopId] ?? null };
}

function legacyPart(body: string): SchedulePart | null {
  let part: SchedulePart;
  try { part = JSON.parse(body) as SchedulePart; } catch { return null; }
  if (typeof part !== 'object' || part === null || part.schema !== 1 || part.operator !== 'zet' || !Array.isArray(part.days) || part.days.length < 1
    || typeof part.validUntil !== 'string' || typeof part.stops !== 'object' || part.stops === null) return null;
  return part;
}

/** The platform's schedule under the deployed release state, or why there is none. */
export async function loadStopSchedule(env: Env, stopId: string, release: TransitReleaseState, nowMs: number): Promise<StopScheduleResult> {
  const unavailable = { kind: 'unavailable', reason: 'arrivals-unavailable' } as const;
  // A deployed release that cannot be read or verified owns the ZET timetable all the same: nothing older is borrowed.
  if (release.mode === 'invalid') return { kind: 'unavailable', reason: 'catalogue-pending' };
  if (release.mode === 'release') {
    const window = releaseDepartureWindow(release.release, nowMs);
    if (window === 'expired') return { kind: 'expired' };
    if (window === 'not-yet-valid') return { kind: 'unavailable', reason: 'catalogue-pending' };
    const hash = release.release.zet.chunks.find((c) => c.part === stopShard(stopId))?.hash;
    if (!hash) return unavailable;
    const schedule = await cached(`${release.release.releaseId}|${hash}|${stopId}`, async () => {
      const body = await chunkText(env, hash);
      const part = body === null ? null : await releaseSchedulePart(release, hash, body, nowMs);
      return part ? extract(part, stopId) : null;
    });
    return schedule ? { kind: 'ok', schedule } : unavailable;
  }
  // Release 0: the stored catalogue's ZET entry, exactly as /api/city/departures reads it.
  const manifest = await readManifest(env, release, nowMs);
  const source = manifest.sources.find((s) => s.id === 'zet-schedule');
  const hash = source && source.status !== 'down' ? source.chunks.find((c) => c.part === stopShard(stopId))?.hash : undefined;
  if (!hash) return unavailable;
  const schedule = await cached(`legacy|${hash}|${stopId}`, async () => {
    const body = await chunkText(env, hash);
    const part = body === null ? null : legacyPart(body);
    return part ? extract(part, stopId) : null;
  });
  if (!schedule) return unavailable;
  if (!(nowMs < Date.parse(schedule.validUntil))) return { kind: 'expired' };
  if (nowMs < scheduleInstant(schedule.days[0]!, 0)) return unavailable;
  return { kind: 'ok', schedule };
}

/** What the catalogue says about one platform, for calls a shard row leaves open. */
export interface PlatformFacts {
  routeDirections: readonly PlatformRouteDirection[];
  routes: ReadonlyMap<string, TransitRoute>;
}

/** The direction a route/headsign has at this platform, when the catalogue knows exactly one. */
function directionOf(facts: PlatformFacts, routeId: string, headsign: string): TransitDirection | null {
  const found = new Set(facts.routeDirections.filter((rd) => rd.routeId === routeId && rd.headsign === headsign).map((rd) => rd.direction));
  return found.size === 1 ? [...found][0]! : null;
}

/** True when every catalogue pattern of this route/direction/headsign starts its trip here. */
function startsHere(facts: PlatformFacts, routeId: string, direction: TransitDirection | null, headsign: string): boolean {
  const matching = facts.routeDirections.filter((rd) => rd.routeId === routeId && rd.headsign === headsign && (direction === null || rd.direction === direction));
  return matching.length > 0 && matching.every((rd) => rd.terminalRole === 'outbound');
}

/**
 * The platform's calls from a quarter of an hour ago (a late tram is still
 * coming) to a day ahead. A row's boarding tail (ZET shards with a certain
 * stop sequence) gives the passage kind and the exact arrival clock; without
 * it the catalogue decides whether the call starts the trip, and an
 * intermediate call has only its departure clock (the row then says so).
 * Routes the catalogue does not list (no tram or bus mode) are left out.
 */
export function scheduledCalls(schedule: StopSchedule, facts: PlatformFacts, nowMs: number): ScheduledCall[] {
  const out: ScheduledCall[] = [];
  const stop = schedule.stop;
  if (!stop) return out;
  const from = nowMs - DEPARTURES_PAST_WINDOW_MS;
  const until = nowMs + ARRIVAL_LOOKAHEAD_MS;
  for (const run of stop.runs) {
    const [mask, seconds, tripId, routeId, routeName, headsign, sequence, direction, tail] = run;
    const route = facts.routes.get(routeId);
    if (!route || typeof tripId !== 'string' || tripId === '') continue;
    const stopSequence = typeof sequence === 'number' && Number.isSafeInteger(sequence) ? sequence : null;
    const resolved: TransitDirection | null = direction === 0 || direction === 1 ? direction : directionOf(facts, routeId, headsign);
    let proxy: ScheduledCall['proxy'];
    let arrivalSec: number | null = null;
    let pickupAllowed: boolean | null = null;
    if (Array.isArray(tail)) {
      proxy = tail[1] === 'terminal-departure' ? 'terminal-departure' : 'arrival';
      arrivalSec = proxy === 'arrival' && typeof tail[0] === 'number' ? tail[0] : null;
      pickupAllowed = tail[2] === true ? true : null;
    } else {
      proxy = startsHere(facts, routeId, resolved, headsign) ? 'terminal-departure' : 'arrival';
    }
    for (let i = 0; i < schedule.days.length; i++) {
      if (!(mask & (1 << i))) continue;
      const day = schedule.days[i]!;
      const scheduledDepartureMs = scheduleInstant(day, seconds);
      const scheduledArrivalMs = arrivalSec === null ? null : scheduleInstant(day, arrivalSec);
      const shown = proxy === 'arrival' ? (scheduledArrivalMs ?? scheduledDepartureMs) : scheduledDepartureMs;
      if (shown < from || shown > until) continue;
      out.push({ tripId, serviceDate: day, stopSequence, routeId, routeName, mode: route.mode, headsign, direction: resolved, proxy,
        terminalRole: proxy === 'terminal-departure' ? 'outbound' : 'none', scheduledDepartureMs, scheduledArrivalMs, pickupAllowed });
    }
  }
  return out;
}
