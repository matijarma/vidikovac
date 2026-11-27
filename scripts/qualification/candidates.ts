import { loadRealEngine, joinsFor } from '../replay-core';
import { runTick } from '../../worker/twin/tick';
import { emptyState, type TwinState } from '../../worker/twin/state';
import type { Engine } from '../../worker/twin/engine';
import type { DecodedFeed, RawFix } from '../../worker/twin/feed-decode';
import { recordEvidence } from '../../shared/motion/learn';
import { pushDwellRecent, trimDwellRecent } from '../../shared/motion/dwell';
import { evalFreePlan, evalPathPlan } from '../../shared/motion/plan';
import { toPlane, type XY } from '../../shared/motion/geo';
import { isInBed, isParked, inDepot } from '../../shared/motion/depots';
import protocol from './protocol.json';
import { join } from 'node:path';
import { nextTickAt } from '../../worker/twin/clock';

export interface Observation {
  raw: RawFix & { atSec: number }; point: XY; previous: { raw: RawFix & { atSec: number }; point: XY } | null;
  pathIdx: number | null; arc: number | null; speedMps: number | null; alongSpeedMps: number | null;
  movement: 'moving' | 'standing' | 'unknown'; block: string; direction: number | null;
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
export interface CandidateOutput {
  positions: Map<string, Map<number, Prediction>>;
  /** Required for an on-path planner forecast. The evaluator checks the knots. */
  traces: Map<string, PlanTrace>;
  arrivals: Array<{ vehicle: string; platformId: string; atMs: number; sourceObservedAtMs: number }>;
}
/** D2 extension seam. Every candidate gets only the current causal frame.
 * The daily factory gets the release and may carry separate learner state from
 * completed earlier days. Never pass future-frame collections to onFrame.
 * D2 must enforce protocol.learning and return independent snapshots.
 */
export interface PlannerCandidate {
  readonly id: string; readonly modelVersion: string;
  readonly available: boolean; readonly unavailableReason?: string;
  onFrame(frame: CandidateFrame): CandidateOutput;
}
export const emptyOutput = (): CandidateOutput => ({ positions: new Map(), traces: new Map(), arrivals: [] });

export class UnavailableCandidate implements PlannerCandidate {
  readonly available = false;
  readonly unavailableReason = 'not yet available: lane D2 corrected episode learner';
  readonly modelVersion = 'not-yet-available';
  constructor(readonly id: string) {}
  onFrame(): CandidateOutput { throw new Error(this.id + ': ' + this.unavailableReason); }
}

class FixedBaseline implements PlannerCandidate {
  readonly available = true;
  readonly modelVersion = protocol.methodVersion;
  constructor(readonly id: 'last-position-hold' | 'constant-speed', private readonly engine: Engine) {}
  onFrame(frame: CandidateFrame): CandidateOutput {
    const output = emptyOutput();
    for (const o of frame.observations) {
      const forecasts = new Map<number, Prediction>();
      for (const horizon of protocol.position.horizonsSeconds) {
        let point = o.point, arc = o.arc;
        if (this.id === 'constant-speed') {
          if (!o.previous || o.speedMps === null) continue;
          const elapsed = frame.receivedAtMs / 1000 + horizon - o.raw.atSec;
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

export class RestoredPlanner implements PlannerCandidate {
  readonly id = 'restored-planner';
  readonly available = true;
  readonly modelVersion = 'deployed-restored-runTick-receipt-v1';
  private state: TwinState = emptyState();
  constructor(private readonly engine: Engine) {}
  onFrame(frame: CandidateFrame): CandidateOutput {
    const tripIds = new Set<string>();
    for (const track of Object.values(this.state.tracks)) if (track.tripId) tripIds.add(track.tripId);
    for (const raw of frame.feed?.vehicles ?? []) if (raw.tripId) tripIds.add(raw.tripId);
    const result = runTick({ state: this.state, feed: frame.feed, nowMs: frame.receivedAtMs,
      joins: joinsFor(this.engine.index, tripIds, this.engine.patternPathIds), routes: {}, engine: this.engine,
      validUntilMs: nextTickAt(frame.feed?.headerTs ?? frame.receivedAtMs / 1000, frame.receivedAtMs) });
    this.state = result.state;
    // Identical causal feedback to the deployed replay harness. The plan from
    // this tick exists before its evidence enters subsequent ticks' learner.
    recordEvidence(this.engine.learned, result.learned);
    for (const dwell of result.learned.dwells) pushDwellRecent(this.engine.dwellRecent, dwell.stopId, dwell.atSec, dwell.seconds);
    trimDwellRecent(this.engine.dwellRecent, result.state.headerTs ?? frame.receivedAtMs / 1000);
    const output = emptyOutput();
    for (const o of frame.observations) {
      const track = this.state.tracks[o.raw.vehicleId], plan = track?.plan;
      if (!track || !plan || isInBed(track) || isParked(track) || inDepot(o.raw.lon, o.raw.lat)) continue;
      const header = this.state.headerTs;
      if (header === null) continue;
      const forecasts = new Map<number, Prediction>();
      const position = (sec: number): Prediction => {
        const relative = sec - header;
        if (plan.on === 'free') {
          const [lon, lat] = evalFreePlan(plan.knots, relative);
          return { point: toPlane(lon, lat), pathIdx: null, arc: null };
        }
        const pathIdx = plan.on === 'path' ? plan.pathIdx : this.engine.net.pathOfShape(plan.shapeIdx);
        const arc = evalPathPlan(plan.knots, relative);
        if (pathIdx === null) throw new Error('tram-plan-has-no-path');
        return { point: this.engine.net.toPathPoint(pathIdx, arc), pathIdx, arc };
      };
      for (const horizon of protocol.position.horizonsSeconds) forecasts.set(horizon, position(frame.receivedAtMs / 1000 + horizon));
      output.positions.set(track.id, forecasts);
      const current = position(frame.receivedAtMs / 1000);
      const pathIdx = current.pathIdx;
      if (plan.on !== 'free' && pathIdx !== null) output.traces.set(track.id, { pathIdx,
        knots: plan.knots.map(([relative, arc]) => [relative + header, arc]) });
      const anchor = track.fixes.at(-1);
      if (track.next?.etaSec != null && track.tripId === o.raw.tripId && anchor) output.arrivals.push({ vehicle: track.id, platformId: track.next.stopId,
        atMs: track.next.etaSec * 1000, sourceObservedAtMs: anchor.atSec * 1000 });
    }
    return output;
  }
}
export async function createCandidates(releaseDirectory: string) {
  const load = () => loadRealEngine(join(releaseDirectory, 'zet-network.json'), join(releaseDirectory, 'zet-trips.json'), join(releaseDirectory, 'stop-dwell-overrides.json'));
  const staticEngine = await load();
  const candidates: PlannerCandidate[] = [new RestoredPlanner(await load()), new FixedBaseline('last-position-hold', staticEngine), new FixedBaseline('constant-speed', staticEngine),
    ...protocol.candidates.filter(c => !c.available).map(c => new UnavailableCandidate(c.id))];
  if (candidates.length !== protocol.candidates.length || protocol.candidates.some(c =>
    candidates.filter(actual => actual.id === c.id && actual.available === c.available).length !== 1)) throw new Error('candidate-roster-does-not-match-protocol');
  return { staticEngine, candidates };
}
