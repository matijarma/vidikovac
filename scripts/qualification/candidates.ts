import { joinsFor } from '../replay-core';
import { runTick } from '../../worker/twin/tick';
import { emptyState, type TwinState } from '../../worker/twin/state';
import { createEngine, type Engine } from '../../worker/twin/engine';
import type { DecodedFeed, RawFix } from '../../worker/twin/feed-decode';
import { emptyAggregates, recordEvidence } from '../../shared/motion/learn';
import { parseDwellOverrides, pushDwellRecent, trimDwellRecent } from '../../shared/motion/dwell';
import type { XY } from '../../shared/motion/geo';
import { lastFix } from '../../shared/motion/track';
import protocol from './protocol.json';
import { nextTickAt } from '../../worker/twin/clock';
import { forecastPlanPoint, TWIN_FORECAST_MODEL } from '../../worker/twin/forecast-measure';
import { FORECAST_HORIZONS, FORECAST_REPORT_MAX_AGE_MS, forecastTargetAt, type ForecastMovement } from '../../shared/forecast-measurement';
import { decodeCrossings } from '../../shared/motion/crossings';
import { decodeNetwork } from '../../shared/motion/network';
import { decodeTripIndex } from '../../shared/motion/trips';
import { decodeExpectIndex, type ExpectIndex } from '../../shared/motion/expect';
import type { ObservationTimetable } from '../../shared/motion/observation-timetable';
import type { EpisodeCandidate } from '../../shared/motion/episode-learning';
import type { FinalEpisode } from '../../shared/motion/episodes';
import { createProductionContext, observationCrossings, type ObservationRelease } from '../../worker/twin/transit-context';
import { decodeTransitRelease } from '../../shared/transit-release';
import { readReplayRelease } from './release.mjs';
import { digest } from './corpus';
import { BASELINE_EPOCH, EpisodeReplay, ReplayLearning, REPLAY_SALT } from './episode-adapter';

export interface Observation {
  raw: RawFix & { atSec: number }; point: XY; previous: { raw: RawFix & { atSec: number }; point: XY } | null;
  pathIdx: number | null; arc: number | null; speedMps: number | null; alongSpeedMps: number | null;
  movement: ForecastMovement; block: string; direction: number | null;
}
export interface CandidateFrame {
  readonly day: string; readonly releaseId: string; readonly receivedAtMs: number;
  readonly feed: DecodedFeed | null; readonly observations: readonly Observation[];
}
export interface Prediction { point: XY; pathIdx: number | null; arc: number | null }
export interface PlanTrace {
  pathIdx: number;
  /** Absolute seconds and path metres for the issued plan, including holds. */
  knots: Array<readonly [timeSec: number, arcM: number]>;
}
export interface PublishedArrival {
  tripId: string; nextStopId: string | null; nextStopSequence: number | null;
  nextStopEtaMs: number | null; delaySeconds: number | null; observedAtMs: number;
}
export interface CandidateOutput {
  positions: Map<string, Map<number, Prediction>>;
  traces: Map<string, PlanTrace>;
  arrivals: PublishedArrival[];
  passages: FinalEpisode[];
}
export interface PlannerCandidate {
  readonly id: string; readonly modelVersion: string;
  readonly available: boolean;
  onFrame(frame: CandidateFrame): CandidateOutput;
}
export const emptyOutput = (): CandidateOutput => ({ positions: new Map(), traces: new Map(), arrivals: [], passages: [] });

class FixedBaseline implements PlannerCandidate {
  readonly available = true;
  readonly modelVersion = protocol.methodVersion;
  constructor(readonly id: 'last-position-hold' | 'constant-speed', private readonly engine: Engine) {}
  onFrame(frame: CandidateFrame): CandidateOutput {
    const output = emptyOutput();
    for (const o of frame.observations) {
      const forecasts = new Map<number, Prediction>();
      for (const horizon of FORECAST_HORIZONS) {
        let point = o.point, arc = o.arc;
        if (this.id === 'constant-speed') {
          if (!o.previous || o.speedMps === null) continue;
          const elapsed = forecastTargetAt(frame.receivedAtMs, horizon) / 1000 - o.raw.atSec;
          if (o.pathIdx !== null && o.arc !== null && o.alongSpeedMps !== null) {
            arc = Math.max(0, Math.min(this.engine.net.paths[o.pathIdx].len, o.arc + o.alongSpeedMps * elapsed));
            point = this.engine.net.toPathPoint(o.pathIdx, arc);
          } else {
            const dt = o.raw.atSec - o.previous.raw.atSec;
            point = { x: o.point.x + (o.point.x - o.previous.point.x) / dt * elapsed,
              y: o.point.y + (o.point.y - o.previous.point.y) / dt * elapsed };
            arc = null;
          }
        }
        forecasts.set(horizon, { point: { ...point }, pathIdx: arc === null ? null : o.pathIdx, arc });
      }
      output.positions.set(o.raw.vehicleId, forecasts);
    }
    return output;
  }
}

export interface LearnerCarry {
  snapshot: ReplayLearning;
  deferred: { receipt: number; final: FinalEpisode }[];
}

export class TickPlanner implements PlannerCandidate {
  readonly available = true;
  private state: TwinState = emptyState();
  private flushedAt: number | null = null;
  private carry?: ReplayLearning;
  private deferred: LearnerCarry['deferred'] = [];
  private deferredIndex = 0;
  constructor(readonly id: string, readonly modelVersion: string,
    private readonly engine: Engine, private readonly expect: ExpectIndex | null,
    private readonly episodes: EpisodeReplay, private readonly learner?: ReplayLearning,
    private readonly carryBeforeMs = Infinity, incoming?: LearnerCarry) {
    if (learner) this.state.learningEpoch = BASELINE_EPOCH;
    if (incoming) this.deferred = incoming.deferred;
  }
  onFrame(frame: CandidateFrame): CandidateOutput {
    if (this.learner && !this.carry && frame.receivedAtMs >= this.carryBeforeMs) {
      this.advanceDeferred(this.carryBeforeMs);
      this.carry = new ReplayLearning(this.engine.net.graphHash, this.carryBeforeMs, this.learner);
    }
    this.advanceDeferred(frame.receivedAtMs);
    const tripIds = new Set<string>();
    for (const track of Object.values(this.state.tracks)) if (track.tripId) tripIds.add(track.tripId);
    for (const raw of frame.feed?.vehicles ?? []) if (raw.tripId) tripIds.add(raw.tripId);
    const result = runTick({ state: this.state, feed: frame.feed, nowMs: frame.receivedAtMs,
      joins: joinsFor(this.engine.index, tripIds, this.engine.patternPathIds), routes: {}, engine: this.engine,
      expect: this.expect, releaseId: frame.releaseId,
      validUntilMs: nextTickAt(frame.feed?.headerTs ?? frame.receivedAtMs / 1000, frame.receivedAtMs) });
    this.state = result.state;
    if (this.learner) this.state.learningEpoch = BASELINE_EPOCH;
    // As in TwinDO, today's plan exists before this tick's evidence enters
    // either learner. Cruise still learns through the normal tick in all five.
    recordEvidence(this.engine.learned, result.learned);
    for (const dwell of result.learned.dwells) pushDwellRecent(this.engine.dwellRecent, dwell.stopId, dwell.atSec, dwell.seconds);
    trimDwellRecent(this.engine.dwellRecent, Math.floor(frame.receivedAtMs / 1000));
    if (this.flushedAt === null) this.flushedAt = frame.receivedAtMs;
    if (frame.receivedAtMs - this.flushedAt >= 60_000) {
      this.state.pendingLearned = emptyAggregates();
      this.flushedAt = frame.receivedAtMs;
    }
    const output = emptyOutput();
    this.episodes.consume(this.state, frame.feed, frame.receivedAtMs, final => {
      if (this.learner) {
        this.learner.teach(final);
        if (this.carry) this.tail.push({ receipt: frame.receivedAtMs, final });
      } else output.passages.push(final);
    });
    const published = new Map(result.payload.items.filter(i => i.id.startsWith('vehicle:')).map(i => [i.id.slice(8), i.data]));
    for (const o of frame.observations) {
      const item = published.get(o.raw.vehicleId), track = this.state.tracks[o.raw.vehicleId], plan = track?.plan;
      if (!published.has(o.raw.vehicleId) || !track || !plan?.knots.length || track.tripId !== o.raw.tripId || track.routeId !== o.raw.routeId || track.kind !== 'tram') continue;
      const fix = lastFix(track);
      // The Worker matches the published plan to the source fix, which its
      // decoder rounds to five decimals. Scoring uses untouched wire GPS.
      if (!fix || fix.atSec !== o.raw.atSec || fix.lon !== Math.round(o.raw.lon * 1e5) / 1e5 ||
          fix.lat !== Math.round(o.raw.lat * 1e5) / 1e5) continue;
      const header = this.state.headerTs;
      if (header === null) continue;
      const pathIdx = plan.on === 'path' ? plan.pathIdx : plan.on === 'shape' ? this.engine.net.pathOfShape(plan.shapeIdx) : null;
      const forecasts = new Map<number, Prediction>();
      for (const horizon of FORECAST_HORIZONS) {
        const point = forecastPlanPoint(track, this.engine, forecastTargetAt(frame.receivedAtMs, horizon), header);
        if (point && Number.isFinite(point.x) && Number.isFinite(point.y)) forecasts.set(horizon, { point, pathIdx, arc: null });
      }
      output.positions.set(track.id, forecasts);
      if (plan.on !== 'free' && pathIdx !== null) output.traces.set(track.id, { pathIdx,
        knots: plan.knots.map(([relative, arc]) => [relative + header, arc]) });
      if (item?.releaseId === frame.releaseId && item?.serviceDate === frame.day) output.arrivals.push({
        tripId: o.raw.tripId!, observedAtMs: fix.atSec * 1000,
        nextStopId: typeof item.nextStopId === 'string' ? item.nextStopId : null,
        nextStopSequence: typeof item.nextStopSequence === 'number' ? item.nextStopSequence : null,
        nextStopEtaMs: typeof item.nextStopEtaSec === 'number' ? item.nextStopEtaSec * 1000 : null,
        delaySeconds: typeof item.delaySeconds === 'number' ? item.delaySeconds : null,
      });
    }
    return output;
  }
  private readonly tail: LearnerCarry['deferred'] = [];
  private advanceDeferred(beforeMs: number) {
    while (this.deferredIndex < this.deferred.length && this.deferred[this.deferredIndex].receipt < beforeMs)
      this.learner?.teach(this.deferred[this.deferredIndex++].final);
  }
  finish(finalized: (final: FinalEpisode) => void): LearnerCarry | undefined {
    // Closing at the corpus boundary never teaches a fabricated departure.
    this.episodes.close(final => { if (!this.learner) finalized(final); });
    if (!this.learner) return undefined;
    if (!this.carry) this.advanceDeferred(this.carryBeforeMs);
    return {
      snapshot: this.carry ?? this.learner,
      deferred: [...this.tail, ...this.deferred.filter(e => e.receipt >= this.carryBeforeMs)].sort((a, b) => a.receipt - b.receipt),
    };
  }
}

// The protocol grid maps onto the production selector; reject drift instead
// of silently evaluating a different quantile/precedence pair.
export function experimentOf(quantile: number, recent: boolean): EpisodeCandidate {
  if (quantile !== 0.5 && quantile !== 0.75) throw new Error('invalid-dwell-quantile');
  return `q${quantile * 100}-${recent ? 'recent' : 'history'}` as EpisodeCandidate;
}

export function loadCandidateRelease(directory: string, sealed = false) {
  const { descriptor, assets, pin } = readReplayRelease(directory, sealed);
  const manifest = decodeTransitRelease(JSON.parse(descriptor.toString('utf8')));
  const read = (name: string) => JSON.parse(assets[name].toString('utf8'));
  const net = decodeNetwork(read('zet-network.json'));
  const index = decodeTripIndex(read('zet-trips.json'));
  const expect = decodeExpectIndex(read('zet-expect.json'));
  const timetable = read('zet-observation-timetable.json') as ObservationTimetable;
  const crossings = decodeCrossings(read('zet-crossings.json'), net);
  if (manifest.graphHash !== net.graphHash || manifest.feedVersion !== net.feedVersion || manifest.feedVersion !== index.feedVersion ||
      timetable.sourceSha256 !== manifest.sourceZipSha256 || timetable.version !== 1 || timetable.feedVersion !== manifest.feedVersion)
    throw new Error('replay-release-identity-mismatch');
  const physicalKey = digest(JSON.stringify([net.graphHash, crossings.crossings]));
  return { net, index, expect, timetable, crossings, pin, manifest, physicalKey };
}
export type CandidateRelease = ReturnType<typeof loadCandidateRelease>;

export function createCandidates(loaded: CandidateRelease, overrides: unknown, firstReceiptMs: number,
  carryBeforeMs: number, priors: ReadonlyMap<string, LearnerCarry>) {
  const { net, index, timetable, crossings, expect, manifest } = loaded;
  const release: ObservationRelease = { releaseId: manifest.releaseId, physicalVersion: 'platform-windows-25m-v1',
    continuityId: 'transit-episodes-v1', timetable };
  const lookup = observationCrossings(crossings);
  const makeEngine = () => createEngine(net, index, undefined, { overrides: parseDwellOverrides(overrides) });
  const contextOf = createProductionContext(net, index, release, REPLAY_SALT);
  const newEpisodes = () => new EpisodeReplay(contextOf, lookup);
  const staticEngine = makeEngine();
  const restored = new TickPlanner('restored-planner', TWIN_FORECAST_MODEL, makeEngine(), expect, newEpisodes());
  const corrected = protocol.candidates.filter(c => !c.fixedBaseline).map(c => {
    if (c.quantile === undefined || c.recentPrecedence === undefined) throw new Error('incomplete-experiment-config');
    const prior = priors.get(c.id);
    const learner = new ReplayLearning(net.graphHash, firstReceiptMs - FORECAST_REPORT_MAX_AGE_MS, prior?.snapshot, firstReceiptMs);
    const engine = makeEngine();
    const experiment = experimentOf(c.quantile, c.recentPrecedence);
    engine.episodePlanning = { experiment, learning: learner.learning, crossings: lookup, scopeOf(track) {
      const trip = track.tripId ? index.tripsById.get(track.tripId) : undefined;
      const pattern = trip === undefined ? undefined : index.patterns[trip.pattern];
      if (track.kind !== 'tram' || !pattern || pattern.route !== track.routeId || ![0, 1].includes(pattern.direction)) return null;
      return { mode: track.kind, routeId: track.routeId, direction: pattern.direction,
        compatibilityKey: () => release.physicalVersion };
    } };
    return new TickPlanner(c.id, `twin-planner-episodes-${experiment}-v1`, engine, expect, newEpisodes(), learner, carryBeforeMs, prior);
  });
  const candidates = [restored, new FixedBaseline('last-position-hold', staticEngine), new FixedBaseline('constant-speed', staticEngine), ...corrected];
  if (candidates.length !== protocol.candidates.length || protocol.candidates.some(c =>
    candidates.filter(actual => actual.id === c.id && actual.available === c.available).length !== 1)) throw new Error('candidate-roster-does-not-match-protocol');
  return { staticEngine, candidates, restored, corrected };
}
