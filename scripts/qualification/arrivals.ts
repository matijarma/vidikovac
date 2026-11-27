import { ARRIVAL_QUALIFICATION_HORIZONS } from '../../shared/statistika-v2';
import { ARRIVAL_METHOD_VERSIONS, arrivalFreshness, arrivalHorizon, type ScheduledCall, callClock } from '../../shared/city/arrival-evidence';
import { projectBoardingProxy, type BoardingProxyKind, type TimeBounds } from '../../shared/transit-observations';
import { occurrenceKey } from '../../worker/twin/transit-context';
import { scheduleInstant } from '../../worker/city/schedules';
import type { FinalEpisode } from '../../shared/motion/episodes';
import type { PublishedArrival } from './candidates';
import { REPLAY_SALT } from './episode-adapter';
import { quantile } from './metrics';
import protocol from './protocol.json';

export interface Selection { platformId: string; routeId: string; direction: number; headsign?: string }
export interface ArrivalRow extends Selection {
  occurrence: string; day: string; source: 'operator' | 'model'; modelVersion: string;
  proxy: BoardingProxyKind; compatibilityKey: string;
  issuedAtMs: number; predictedAtMs: number; sourceObservedAtMs: number; vehicleObservedAtMs: number;
}
interface Stop { platformId: string; sequence: number; pickupAllowed: boolean; arrival: string; departure: string }
export interface Timetable { trips: Record<string, { route_id: string; direction_id: string; trip_headsign: string; stops: Stop[] }> }
export interface Passage extends TimeBounds { ambiguous?: boolean }
export const horizonOf = arrivalHorizon;
export function recordPassage(final: FinalEpisode, passages: Map<string, Passage>) {
  if (final.episode.kind !== 'stop' || !final.expectedKey) return;
  const projection = projectBoardingProxy(final.episode);
  if (projection.kind !== 'guaranteed' || !projection.value.qualified) return;
  const { time } = projection.value;
  if (time.upperMs - time.lowerMs > protocol.arrival.maxPassageBracketSeconds * 1000) return;
  const prior = passages.get(final.expectedKey);
  if (!prior) passages.set(final.expectedKey, { ...time });
  else if (prior.lowerMs !== time.lowerMs || prior.upperMs !== time.upperMs) prior.ambiguous = true;
}
export function conservativeArrivalError(row: ArrivalRow, passage: Passage | undefined): number | null {
  if (!passage || passage.ambiguous || passage.lowerMs > passage.upperMs || row.issuedAtMs > passage.lowerMs) return null;
  return Math.max(Math.abs(row.predictedAtMs - passage.lowerMs), Math.abs(row.predictedAtMs - passage.upperMs)) / 1000;
}
export function liveEligible(row: ArrivalRow): boolean {
  // Replay issuance is the observation clock here; age of issue is zero.
  return arrivalFreshness(row.sourceObservedAtMs, row.vehicleObservedAtMs, row.issuedAtMs, row.issuedAtMs).fresh;
}

export class ArrivalCalls {
  private readonly byTrip = new Map<string, Array<{ occurrence: string; platformId: string; sequence: number; atMs: number; proxy: BoardingProxyKind }>>();
  private readonly baseMs: number;
  constructor(private readonly timetable: Timetable, private readonly day: string, private readonly geometry: ReadonlyMap<string, string>) {
    this.baseMs = scheduleInstant(day, 0);
  }
  record(vehicles: PublishedArrival[], modelVersion: string, issuedAtMs: number, sourceObservedAtMs: number, operator: boolean, model: boolean, emit: (row: ArrivalRow) => void) {
    for (const vehicle of vehicles) {
      const { tripId, observedAtMs, nextStopSequence, nextStopId, nextStopEtaMs, delaySeconds } = vehicle;
      if (observedAtMs > issuedAtMs || sourceObservedAtMs > issuedAtMs) continue;
      const trip = this.timetable.trips[tripId];
      if (!trip || (trip.direction_id !== '0' && trip.direction_id !== '1')) continue;
      const compatibilityKey = this.geometry.get(trip.route_id);
      if (!compatibilityKey) continue;
      let calls = this.byTrip.get(tripId);
      if (!calls) {
        calls = trip.stops.slice(0, -1).flatMap((stop, ordinal) => {
          if (!stop.pickupAllowed) return [];
          const proxy = ordinal === 0 ? 'terminal-departure' : 'arrival';
          const instant = (stamp: string) => {
            const [h, m, s] = stamp.split(':').map(Number);
            return this.baseMs + (h * 3600 + m * 60 + s) * 1000;
          };
          const scheduled = { proxy, scheduledArrivalMs: stop.arrival ? instant(stop.arrival) : null,
            scheduledDepartureMs: instant(stop.departure) } satisfies Pick<ScheduledCall, 'proxy' | 'scheduledArrivalMs' | 'scheduledDepartureMs'>;
          return [{ occurrence: occurrenceKey(REPLAY_SALT, tripId, this.day, ordinal), platformId: stop.platformId,
            sequence: stop.sequence, proxy, atMs: callClock(scheduled) }];
        });
        this.byTrip.set(tripId, calls);
      }
      for (const call of calls) {
        if (nextStopSequence !== null && call.sequence < nextStopSequence) continue;
        const issue = (source: ArrivalRow['source'], predictedAtMs: number, version: string) => {
          if (!horizonOf((predictedAtMs - issuedAtMs) / 1000)) return;
          emit({ occurrence: call.occurrence, platformId: call.platformId, proxy: call.proxy, day: this.day,
            routeId: trip.route_id, direction: Number(trip.direction_id), headsign: trip.trip_headsign,
            source, modelVersion: version, compatibilityKey, issuedAtMs, predictedAtMs,
            sourceObservedAtMs, vehicleObservedAtMs: observedAtMs });
        };
        if (operator && delaySeconds !== null) issue('operator', call.atMs + delaySeconds * 1000, ARRIVAL_METHOD_VERSIONS.operator);
        if (model && call.proxy === 'arrival' && nextStopSequence === call.sequence && nextStopId === call.platformId && nextStopEtaMs !== null)
          issue('model', nextStopEtaMs, modelVersion);
      }
    }
  }
}

class Ages {
  private readonly source = new Uint32Array(181);
  private readonly vehicle = new Uint32Array(181);
  issued = 0;
  fresh = 0;
  add(row: ArrivalRow, fresh: boolean) {
    // Fresh acceptance caps header age at 30 s and raw GPS at 180 s.
    this.source[Math.floor((row.issuedAtMs - row.sourceObservedAtMs) / 1000)]++;
    this.vehicle[Math.floor((row.issuedAtMs - row.vehicleObservedAtMs) / 1000)]++;
    this.issued++;
    this.fresh += Number(fresh);
  }
  summary() {
    const histogram = (bins: Uint32Array) => {
      const counts: Record<number, number> = {};
      let p50: number | null = null, p90: number | null = null, seen = 0;
      for (const [i, n] of bins.entries()) if (n) {
        counts[i] = n; seen += n;
        if (p50 === null && seen >= this.issued * .5) p50 = i;
        if (p90 === null && seen >= this.issued * .9) p90 = i;
      }
      return { p50, p90, histogram: counts };
    };
    return { issued: this.issued, liveEligible: this.fresh, liveEligibleShare: this.issued ? this.fresh / this.issued : null,
      vehicleAgeSeconds: histogram(this.vehicle), sourceAgeSeconds: histogram(this.source) };
  }
}
const selectionKey = (s: Selection) => JSON.stringify([s.platformId, s.routeId, s.direction, s.headsign ?? '']);
function metric(errors: number[], eligible: number) {
  return { eligible, paired: errors.length, ungradable: eligible - errors.length,
    medianAbsoluteErrorSeconds: quantile(errors, .5), p90AbsoluteErrorSeconds: quantile(errors, .9) };
}
interface Group {
  key: string; selection: string; modelVersion: string | null; compatibilityKey: string | null;
  ages: Ages; errors: number[]; liveErrors: number[]; eligible: number; liveOccurrences: number;
}
function newGroup(key: string, selection: string, modelVersion: string | null, compatibilityKey: string | null): Group {
  return { key, selection, modelVersion, compatibilityKey, ages: new Ages(), errors: [], liveErrors: [], eligible: 0, liveOccurrences: 0 };
}
export class ArrivalAccumulator {
  private readonly groups = new Map<string, Group>();
  private readonly pooled = new Map<string, Group>();
  private readonly launch: Set<string>;
  private readonly versions = { operator: new Set([ARRIVAL_METHOD_VERSIONS.operator]), model: new Set<string>() };
  private readonly pairs = new Map<string, { group: Group; pool: Group; shadow: ArrivalRow; live?: ArrivalRow }>();
  constructor(private readonly selections: readonly Selection[]) {
    this.launch = new Set(selections.map(selectionKey));
  }
  registerModel(modelVersion: string) { this.versions.model.add(modelVersion); }
  add(row: ArrivalRow) {
    const horizon = horizonOf((row.predictedAtMs - row.issuedAtMs) / 1000);
    if (!horizon) return;
    this.versions[row.source].add(row.modelVersion);
    const selection = selectionKey(row), key = `${selection}|${row.proxy}|${row.source}|${horizon}`;
    const groupKey = `${key}|${row.modelVersion}|${row.compatibilityKey}`;
    const group = this.groups.get(groupKey) ?? newGroup(key, selection, row.modelVersion, row.compatibilityKey);
    this.groups.set(groupKey, group);
    const poolKey = `${this.launch.has(selection) ? 'launch' : 'other'}|${row.source}|${horizon}`;
    const poolId = `${poolKey}|${row.modelVersion}`;
    const pool = this.pooled.get(poolId) ?? newGroup(poolKey, '', row.modelVersion, null);
    this.pooled.set(poolId, pool);
    const fresh = liveEligible(row);
    group.ages.add(row, fresh); pool.ages.add(row, fresh);
    const pairKey = `${groupKey}|${row.occurrence}`;
    const pair = this.pairs.get(pairKey) ?? { group, pool, shadow: row };
    if (row.issuedAtMs < pair.shadow.issuedAtMs) pair.shadow = row;
    if (fresh && (!pair.live || row.issuedAtMs < pair.live.issuedAtMs)) pair.live = row;
    this.pairs.set(pairKey, pair);
  }
  *finishDay(passages: ReadonlyMap<string, Passage>) {
    for (const [key, pair] of this.pairs) {
      this.pairs.delete(key);
      const { group, pool, shadow, live } = pair, passage = passages.get(shadow.occurrence);
      const shadowError = conservativeArrivalError(shadow, passage), liveError = live ? conservativeArrivalError(live, passage) : null;
      for (const g of [group, pool]) {
        g.eligible++;
        if (shadowError !== null) g.errors.push(shadowError);
        if (live) g.liveOccurrences++;
        if (liveError !== null) g.liveErrors.push(liveError);
      }
      yield { ...shadow, sample: 'earliest-shadow', passage: passage ?? null };
      if (live && shadow !== live) yield { ...live, sample: 'earliest-live-eligible', passage: passage ?? null };
    }
  }
  report(phase: string, activeGeometry: ReadonlyMap<string, string>, selectedModel?: string) {
    const groups = [...this.groups.values()];
    const actual = new Set(groups.map(g => g.key.replace('|terminal-departure|', '|arrival|')));
    for (const selection of this.launch) for (const source of ['operator', 'model']) for (const h of Object.keys(ARRIVAL_QUALIFICATION_HORIZONS)) {
      const key = `${selection}|arrival|${source}|${h}`;
      if (!actual.has(key)) groups.push(newGroup(key, selection, null, null));
    }
    const summarize = (g: Group, gate: boolean) => {
      const shadow = metric(g.errors, g.eligible), live = metric(g.liveErrors, g.liveOccurrences);
      const { minPairs, maxMedianAbsoluteErrorSeconds, maxP90AbsoluteErrorSeconds } = protocol.arrival;
      const pass = gate && phase === 'holdout' && live.paired >= minPairs &&
        live.medianAbsoluteErrorSeconds! <= maxMedianAbsoluteErrorSeconds && live.p90AbsoluteErrorSeconds! <= maxP90AbsoluteErrorSeconds &&
        (g.key.split('|').at(-2) !== 'model' || g.modelVersion === selectedModel);
      return { key: g.key, modelVersion: g.modelVersion, compatibilityKey: g.compatibilityKey,
        ...shadow, live, freshness: g.ages.summary(), pass, fallback: pass ? null : 'timetable' };
    };
    const launch = groups.filter(g => this.launch.has(g.selection)).map(g => summarize(g, true));
    const other = groups.filter(g => !this.launch.has(g.selection)).map(g => summarize(g, true));
    const bySourceHorizon = [];
    for (const scope of ['launch', 'other']) for (const source of ['operator', 'model'] as const)
      for (const horizon of Object.keys(ARRIVAL_QUALIFICATION_HORIZONS)) for (const version of this.versions[source]) {
        const key = `${scope}|${source}|${horizon}`;
        bySourceHorizon.push(summarize(this.pooled.get(`${key}|${version}`) ?? newGroup(key, '', version, null), false));
      }
    return { launch, other, bySourceHorizon,
      launchSelectionsWithQualifiedETA: this.selections.filter(s => launch.some(c => c.pass &&
        c.key.startsWith(selectionKey(s) + '|') && c.compatibilityKey === activeGeometry.get(s.routeId))).map(selectionKey) };
  }
}
