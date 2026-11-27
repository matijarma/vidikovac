/** Stats' only access to deployed timetable artefacts. The legacy static
 * catalogue has no pinned release identity. Collection takes an explicitly
 * verified original release and never substitutes the mutable city manifest. */
import { CROSSINGS_PATH, type CrossingsWire } from '../../shared/motion/crossings';
import { BUS_ROUTE_TYPE, decodeExpectIndex, TRAM_ROUTE_TYPE } from '../../shared/motion/expect';
import type { TripIndexWire } from '../../shared/motion/trips';
import type { CatalogueEntry } from '../../shared/city/types';
import type { BoardingScope, TimeWindow } from '../../shared/transit-observations';
import type { Env } from '../env';
import { scheduleInstant, stopShard, type SchedulePart } from '../city/schedules';
import { addCivilDays, isCivilDay } from '../open/time';
import { loadTransitRelease } from '../city/transit-release';
import { CITY_PREFIX } from '../city/catalogue';

export interface PublicNetworkWire {
  version: number;
  feedVersion: string;
  graphHash: string;
  origin: [number, number];
  scale: number;
  routes: { id: string[]; short: string[]; type: number[] };
  stops: { id: string[]; name: string[]; p: [number, number][] };
}

export const timetableMode = (type: number) => type === TRAM_ROUTE_TYPE ? 'tram' as const : type === BUS_ROUTE_TYPE ? 'bus' as const : null;
const ASSET_ORIGIN = 'https://catalogue.internal';
const MAX_ARTEFACT_BYTES = 5_000_000;
const MAX_SHARD_ROWS = 8_000;
export const MAX_BOARDING_OCCURRENCES = 2_000;

async function asset<T>(env: Pick<Env, 'ASSETS'>, path: string): Promise<T> {
  const r = await env.ASSETS.fetch(new Request(ASSET_ORIGIN + path));
  if (!r.ok || Number(r.headers.get('content-length')) > MAX_ARTEFACT_BYTES) {
    await r.body?.cancel();
    throw new Error('transit-timetable-asset-unavailable');
  }
  const data = await r.arrayBuffer();
  if (data.byteLength > MAX_ARTEFACT_BYTES) throw new Error('transit-timetable-asset-too-large');
  return JSON.parse(new TextDecoder().decode(data)) as T;
}

export async function loadTimetableCatalogue(env: Pick<Env, 'ASSETS'>) {
  const [network, trips, crossings] = await Promise.all([
    asset<PublicNetworkWire>(env, '/data/zet-network.json'),
    asset<TripIndexWire>(env, '/data/zet-trips.json'),
    asset<CrossingsWire>(env, CROSSINGS_PATH),
  ]);
  const release = await loadTransitRelease(env);
  if (release.mode === 'invalid') throw new Error(release.error);
  return { network, trips, crossings, releaseId: release.mode === 'release' ? release.release.releaseId : null };
}

/** Structural subset of the verified Lane B manifest; identity must come from
 * that manifest (or the retained original release), not an incoming query. */
export interface OriginalTimetable {
  releaseId: string;
  feedVersion: string;
  departures: { from: string; through: string; validUntil: string };
  motion: { expectSha256: string };
  zet: { fetchedAt: string; chunks: CatalogueEntry['chunks'] };
}
export interface PlannedBoarding {
  tripId: string;
  stopSequence: number;
  serviceDate: string;
  atMs: number;
}
export interface BoardingPlan {
  releaseId: string | null;
  occurrences: PlannedBoarding[];
  complete: boolean;
}

export async function transitDigest(data: BufferSource) {
  const digest = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Select from one original plan. Include prior service dates for >24:00
 * times. The half-open range may extend outside the accounting hour to include
 * actual/proxy guards and the rest of its explicitly declared service spell. */
export function boardingsFromShard(part: SchedulePart, calendar: ReadonlyMap<string, readonly string[]>,
  scope: BoardingScope, range: TimeWindow): BoardingPlan {
  const unknown: BoardingPlan = { releaseId: part.releaseId ?? null, complete: false, occurrences: [] };
  if (part.schema !== 1 || part.operator !== 'zet' || !part.releaseId || part.days.length < 1 || part.days.length > 16
    || !part.days.every((day, i) => isCivilDay(day) && day === addCivilDays(part.days[0], i))
    || !Number.isSafeInteger(range.fromMs) || !Number.isSafeInteger(range.toMs) || range.toMs <= range.fromMs) return unknown;
  const starts = part.days.map((d) => scheduleInstant(d, 0));
  // A missing predecessor can contribute night service, even if the query
  // begins on the first nominal day in the shard. Never interpret it as zero.
  const priorEnd = scheduleInstant(addCivilDays(part.days[0], -1), 48 * 3600);
  const through = scheduleInstant(addCivilDays(part.days.at(-1)!, 1), 0);
  let complete = range.fromMs >= priorEnd && range.toMs <= Math.min(through, Date.parse(part.validUntil));
  for (let i = 0; i < starts.length; i++) {
    if (starts[i] + 48 * 3_600_000 > range.fromMs && starts[i] < range.toMs && !calendar.has(part.days[i])) complete = false;
  }
  const stop = Object.hasOwn(part.stops, scope.platformId) ? part.stops[scope.platformId] : undefined;
  if (!stop) return unknown;
  complete &&= stop.boardingComplete === true;
  if (stop.runs.length > MAX_SHARD_ROWS) throw new RangeError('transit timetable: too many schedule rows');
  const occurrences: PlannedBoarding[] = [];
  const seen = new Set<string>();
  for (const run of stop.runs) {
    const [mask, , tripId, routeId, , , sequence, direction, boarding] = run;
    if (routeId !== scope.routeId || (direction != null && direction !== scope.direction) || (boarding && boarding[1] !== scope.proxy)) continue;
    for (let i = 0; i < starts.length; i++) {
      if (!(mask & (1 << i)) || starts[i] >= range.toMs || starts[i] + 48 * 3_600_000 <= range.fromMs) continue;
      const sec = boarding?.[0];
      if (sec != null && (starts[i] + sec * 1000 < range.fromMs || starts[i] + sec * 1000 >= range.toMs)) continue;
      if (direction == null || typeof sequence !== 'number' || !Number.isSafeInteger(sequence) || sequence < 0
        || sec == null || !Number.isInteger(sec) || sec < 0 || sec >= 172800 || boarding?.[2] !== true || !calendar.has(part.days[i])) {
        complete = false;
        continue;
      }
      const key = JSON.stringify([tripId, part.days[i], sequence]);
      if (seen.has(key)) throw new TypeError('transit timetable: duplicate original occurrence');
      seen.add(key);
      if (occurrences.length === MAX_BOARDING_OCCURRENCES) throw new RangeError('transit timetable: too many expected occurrences');
      occurrences.push({ tripId, stopSequence: sequence, serviceDate: part.days[i], atMs: starts[i] + sec * 1000 });
    }
  }
  occurrences.sort((a, b) => a.atMs - b.atMs);
  return { releaseId: part.releaseId, complete, occurrences };
}

/** Reads only the selected platform's shard. Hash and release checks also
 * apply on historical reads; the current wall clock does not rewrite its plan. */
export async function loadOriginalBoardings(env: Pick<Env, 'ASSETS' | 'MAPS'>, original: OriginalTimetable,
  scope: BoardingScope, range: TimeWindow): Promise<BoardingPlan> {
  const unknown: BoardingPlan = { releaseId: original.releaseId, complete: false, occurrences: [] };
  const shard = original.zet.chunks.find((c) => c.part === stopShard(scope.platformId));
  if (!shard || !/^[a-f0-9]{64}$/.test(shard.hash) || shard.bytes > MAX_ARTEFACT_BYTES) return unknown;
  const stored = await env.MAPS?.get(`${CITY_PREFIX}chunks/${shard.hash}.json`);
  if (stored && stored.size !== shard.bytes) {
    await stored.body.cancel();
    return unknown;
  }
  const assetResponse = stored ? null : await env.ASSETS.fetch(new Request(ASSET_ORIGIN + `/data/city/chunks/${shard.hash}.json`));
  if (assetResponse && (!assetResponse.ok || Number(assetResponse.headers.get('content-length')) > MAX_ARTEFACT_BYTES)) {
    await assetResponse.body?.cancel();
    return unknown;
  }
  const bytes = await (stored ?? assetResponse)!.arrayBuffer();
  if (bytes.byteLength !== shard.bytes || await transitDigest(bytes) !== shard.hash) return unknown;
  const part = JSON.parse(new TextDecoder().decode(bytes)) as SchedulePart;
  if (part.releaseId !== original.releaseId || part.generatedAt !== original.zet.fetchedAt
    || part.days[0] !== original.departures.from || part.days.at(-1) !== original.departures.through
    || part.validUntil !== original.departures.validUntil) return unknown;
  const clock = await env.ASSETS.fetch(new Request(ASSET_ORIGIN + '/data/zet-expect.json'));
  if (!clock.ok || Number(clock.headers.get('content-length')) > MAX_ARTEFACT_BYTES) {
    await clock.body?.cancel();
    return unknown;
  }
  const expectationBytes = await clock.arrayBuffer();
  if (expectationBytes.byteLength > MAX_ARTEFACT_BYTES || await transitDigest(expectationBytes) !== original.motion.expectSha256) return unknown;
  const expectation = decodeExpectIndex(JSON.parse(new TextDecoder().decode(expectationBytes)));
  if (expectation.feedVersion !== original.feedVersion || timetableMode(expectation.routeType.get(scope.routeId) ?? -1) !== scope.mode) return unknown;
  return boardingsFromShard(part, expectation.calendar, scope, range);
}
