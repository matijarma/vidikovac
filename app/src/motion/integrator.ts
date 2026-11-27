// The integrator: the client half of the engine (R-TE10). The twin reasons
// once per tick and publishes, per vehicle, a plan -- where along its path
// (or where in the free plane) it will be over the next minute and a half --
// plus the scalars it derived: speed, confidence, whether it is held at a
// stop, the headsign and the next stop. This file turns those plans into
// what is drawn sixty times a second, and nothing more: no map matching, no
// speed estimation, no shape guessing on the phone.
//
// Three rules survive from the old client model because they are about the
// screen, not the estimate (R-P2, R-F1): a mark converges onto a new plan,
// it never jumps; a mark never runs backwards at all, whatever a re-plan
// says, and a target behind it is a hold until the plan catches up; and
// being behind along the path is lag to be caught up, never an error to
// snap out of. That is the owner's rule for this round -- bias behind,
// never ahead; catch up forwards; hold when contradicted -- because a mark
// behind the real tram reads as GPS lagging, while a mark ahead that has to
// come back reads as a broken app.
//
// A fourth is the screen's own copy of the ordering law (R-TE7): two marks
// converging at different rates onto plans that respect the order must not
// draw the wrong way round in between, so a follower's convergence is
// capped one tram length behind its leader every frame -- on any two paths
// that share the rails, not only on one geometry, and in the order the twin
// published (the wire's own leader) rather than whatever this frame's plans
// happen to say.
//
// Silence (T8) is the twin's to reason about and the screen's to show. A
// vehicle with no fix for more than 30 s (SILENCE_HOLD_S) gets a plan that
// holds at its next stop and never runs past it, so its mark converges
// there, stops, and `held` reads true once it stands in the stop's zone.
// The twin's `confidence` is the fade: whole while fixes arrive, then
// linear to 0 at EVICT_S (180 s) of the vehicle's silence. The client
// extends it by the remaining report lifetime. Repeated or
// out-of-order payloads never renew the clock; a stalled plan is additionally
// capped at its next platform. Below
// HEADING_CONFIDENCE_THRESHOLD (0.3, about 130 s of silence for a tram on
// its rails) the heading is unknown and the mark stops pointing. Opacity
// follows the same confidence through markAlpha (app/src/map/vehicle-mark.ts),
// floored so a fading tram stays visible until it is gone. Gone is EVICT_S
// after the wire's `at`, the vehicle's own last report, not after the last
// poll: the twin drops the track at the same age, so a mark leaves the map
// when the twin forgets the vehicle and its confidence has reached 0.
//
// Before any plan exists (the artefact not yet loaded, a test feeding bare
// fixes, a twin that only knows the position), a fix is a point to converge
// towards in the free plane and hold at -- still never a jump.
//
// The one exception is a return (lane tab-return, 30 Sep; motion/loop.ts
// RESYNC_GAP_MS): after the page was away, what is on screen is minutes old,
// and converging from it at catch-up speed drew the trams crawling after
// their own positions for about as long again as the page had been hidden.
// `resync()` re-seeds instead: every mark stands where its plan puts it on
// the next frame, and again where the next fresh report's plan puts it,
// because the snapshot in hand at the return may itself be the one from
// before the page left. From that report on the rules above hold again.

import { dist, toPlane, type XY } from '../../../shared/motion/geo';
import { ARC_PRIOR_WEIGHT, BACK_WINDOW_M, OFF_GRAPH_M, REACH_SLACK_M } from '../../../shared/motion/match';
import type { GraphNetwork, Network } from '../../../shared/motion/network';
import { edgeIndexAt, HEADWAY_M, mapArc, mapArcNear, onSharedRails, SWAP_LIMIT_M } from '../../../shared/motion/order';
import { CONFIDENCE_FREE_CAP, EVICT_S, SILENCE_HOLD_S, silenceDecay } from '../../../shared/motion/plan';
import { STOP_ZONE_M } from '../../../shared/motion/speed';
import { at, projectionsWithin, tangent } from '../../../shared/motion/polyline';
import { REDUCED_MOTION_INTERVAL_MS } from './loop';

/** A plan as the wire decoder hands it over: knot times are absolute epoch
 *  milliseconds (fixes.ts resolves the wire's header-relative seconds), the
 *  rest as shared/motion/wire.ts defines it. */
export type FixPlan =
  | { on: 'path'; knots: readonly (readonly [tMs: number, s: number])[] }
  | { on: 'free'; knots: readonly (readonly [tMs: number, lon: number, lat: number])[] };

/** One vehicle as one poll reports it: the twin's estimate (`lon`, `lat`),
 *  the report time, the static join, the twin's scalars and its plan. A Fix
 *  without a plan is still valid input: the integrator converges onto it
 *  and holds there. */
export interface Fix {
  id: string;
  lon: number;
  lat: number;
  /** Epoch milliseconds of the vehicle's own last report; eviction counts from here. */
  at: number;
  /** Producer's plan generation time, epoch ms, not the poll/paint time.
   *  Optional during the one-deploy transition from unversioned motion. */
  generatedAt?: number;
  /** Artefact graph hash carried by the motion, not the GTFS feed version. */
  network?: string;
  tripId?: string;
  routeId?: string;
  /** GTFS route_type as the wire carries it (0 tram, 3 bus). */
  type?: number;
  shapeId?: string;
  direction?: 0 | 1;
  headsign?: string;
  nextStopId?: string;
  /** The twin's planned arrival at `nextStopId`, epoch ms (fixes.ts scales
   *  the wire's epoch seconds). Absent where the plan reaches no stop, and
   *  where the id beside it is ZET's stop rather than the twin's own. */
  nextStopEtaMs?: number;
  delaySeconds?: number;
  /** The trip occurrence under the deployed transit release (worker/twin/publish.ts):
   *  the release the trip was joined in, its GTFS service date and the
   *  stop_sequence of `nextStopId`. A release-tagged departure board takes this
   *  vehicle's times only when they match (shared/city/arrivals.ts). */
  releaseId?: string;
  serviceDate?: string;
  nextStopSequence?: number;
  /** The geometry the plan runs on: a graph path id or a bus shape id. */
  path?: string;
  plan?: FixPlan;
  /** The vehicle id of the tram this one is behind, from the twin's own
   *  ordering register (E3). The client never derives the relation itself
   *  while the wire names one: roles change when the register says so, not
   *  because two plans crossed between polls. */
  behind?: string;
  /** The twin's own estimates (R-TE1). */
  speed?: number;
  confidence?: number;
  held?: boolean;
}

export interface Drawn {
  id: string;
  routeId?: string;
  short?: string;
  type: number;
  p: XY;
  /** null means "smjer nepoznat" (decision 5): the confidence is under the threshold. */
  heading: XY | null;
  /** m/s, the twin's estimate. */
  speed: number;
  /** 0 to 1, the twin's confidence faded by the report's age; drives alpha. */
  confidence: number;
  /** The shape index the mark rides (a bus shape, or the shape a tram path
   *  is), -1 on a synthetic path, null in the free plane. Renderers read
   *  only "null or not". */
  onShape: number | null;
  /** Graph path and post-order-clamp arc (metres), for alternate map
   *  projections. Absent for a bus shape or a free-plane estimate. */
  path?: number;
  s?: number;
  /** The geometry's own tangent at the drawn position, on geometry only. */
  track?: XY;
  /** True while the twin holds the vehicle at a stop. */
  held?: boolean;
  /** True while the mark may not move: its own plan puts it behind where it
   *  is drawn, or the tram ahead leaves it no room. Drawn nowhere this
   *  round; it is what a hold is called instead of a step backwards. */
  holding?: true;
  /** Epoch ms of the last time the mark was re-seeded onto a new geometry. */
  lastSnapAt?: number;
  /** The trip's headsign from the twin's join, when known. */
  headsign?: string;
  /** The realtime trip id from the twin's join, when known: what an arrivals
   *  board matches a scheduled departure against (WP5). */
  tripId?: string;
  /** The next stop's id from the twin, when known. */
  nextStopId?: string;
  /** ZET's reported delay at that stop, seconds; negative is early. */
  delaySeconds?: number;
  /** The twin's own planned arrival at that stop, epoch ms. */
  nextStopEtaMs?: number;
  releaseId?: string;
  serviceDate?: string;
  nextStopSequence?: number;
}

export interface Model {
  /** Fold in a poll's fixes. Cheap; called once per poll. */
  update(fixes: readonly Fix[], now: number): void;
  /** Advance to wall-clock `now` and return what to draw. Called once per frame. */
  step(now: number): Drawn[];
  /** The page was away (motion/loop.ts RESYNC_GAP_MS): every mark on screen follows its plan exactly, without
   *  converging, until its next fresh report re-seeds it there once more. Vehicles that arrive later are new. */
  resync(): void;
  size(): number;
}

// --- Every constant has a reason; the reason is the comment. ---

/** A plan target ahead converges quickly: that is the vehicle continuing as
 *  planned. There is no backward counterpart any more: a target behind the
 *  mark is a hold (F9), because easing back at any rate is still a vehicle
 *  drawn going the wrong way. (R-F1, ported.) */
const TAU_FORWARD_S = 1.5;
/** Under this gap the mark settles onto a target that is itself moving at
 *  the vehicle's speed, so the settle rate must exceed that speed or the
 *  mark could never gain on it (R-F9); above it the gap is a poll's worth
 *  of lag and the cap rises so it closes in about one poll interval (R-F1a). */
const CATCHUP_GAP_M = 50;
const SETTLE_GAIN_FACTOR = 1.5;
const SETTLE_MIN_MS = 6;
const CATCHUP_BEHIND_MIN_MS = 8;
/** A plan target glides, so the dead zone guards only floating-point
 *  jitter, not real movement; the old 15 m zone made a mark following a
 *  moving target advance in steps. */
const DEAD_ZONE_M = 1;
/** A frame longer than this is a paused loop (a parked stage, a hidden
 *  tab), not time to catch up in one go: the mark converges from where it
 *  was over the following frames, so a resume never reads as a jump. The cap
 *  is the reduced-motion loop's own tick (loop.ts), and must stay so: that
 *  path draws once a second, and a tick that integrates only a quarter of
 *  the second it covers leaves every mark further behind its plan after
 *  every tick, for ever. */
const MAX_FRAME_S = REDUCED_MOTION_INTERVAL_MS / 1000;
/** Decision 5: under this the facing is undecidable and drawn as unknown. */
const HEADING_CONFIDENCE_THRESHOLD = 0.3;
/** GTFS route_type 0 is a tram; the ordering law applies to trams only
 *  (R-TE7). A vehicle the wire gave no route type at all reads as -1, and is
 *  a tram too wherever its plan runs a graph path: only a tram is planned
 *  along the rails. */
const ROUTE_TYPE_TRAM = 0;
const ROUTE_TYPE_UNKNOWN = -1;
/** The window a re-seed onto a new geometry searches, around the arc the new
 *  plan puts the vehicle at: the mark may be a poll's worth of catch-up
 *  behind that plan (CATCHUP_GAP_M) plus the platform scatter the matcher
 *  allows itself (BACK_WINDOW_M), and never far ahead of it, since it only
 *  ever converges forwards onto it (REACH_SLACK_M). */
const RESEED_BACK_M = BACK_WINDOW_M + CATCHUP_GAP_M;
const RESEED_AHEAD_M = REACH_SLACK_M;

/** The most the drawn arc may move in one second toward a target `gap`
 *  metres away (R-F1a, R-F9), exported for the tests that bound every frame. */
export function catchUpCap(gap: number, speed: number): number {
  return gap > CATCHUP_GAP_M ? Math.max(CATCHUP_BEHIND_MIN_MS, 2 * speed) : Math.max(SETTLE_MIN_MS, SETTLE_GAIN_FACTOR * speed);
}

interface Geometry {
  /** `p<pathIdx>` or `b<shapeIdx>`: vehicles sharing a key share a track. */
  key: string;
  pts: XY[];
  cum: number[];
  onShape: number;
  path: number | null;
}

interface VehicleState {
  id: string;
  routeId?: string;
  tripId?: string;
  short?: string;
  type: number;
  headsign?: string;
  nextStopId?: string;
  delaySeconds?: number;
  nextStopEtaMs?: number;
  releaseId?: string;
  serviceDate?: string;
  nextStopSequence?: number;
  geom: Geometry | null;
  plan: FixPlan | null;
  /** Producer time, or first receipt of unversioned evidence, epoch ms. */
  planAt: number;
  generatedAt?: number;
  evidenceKey: string;
  /** Last report's next platform (or path end), never an old plan's horizon. */
  silenceCeiling: number;
  /** Drawn arc along `geom`, and the drawn point. */
  s: number;
  p: XY;
  /** The point to converge to without geometry (a free plan, a bare fix). */
  targetP: XY;
  /** The last direction the free-plane mark moved in: its facing. */
  moveDir: XY | null;
  speed: number;
  confidence: number;
  held: boolean;
  /** True while this frame's convergence had to leave the mark where it is. */
  holding: boolean;
  /** The vehicle this one is behind, as the wire last said (null: the wire
   *  names none). Sticky between polls, and never written from the plans. */
  leader: string | null;
  lastFixAt: number;
  lastStepAt: number;
  lastSnapAt?: number;
  /** Set by resync(): the mark is drawn exactly at its plan, not converged onto it, until its next fresh report
   *  (applyFix) re-seeds it at that report's plan and clears this. */
  reseed: boolean;
  /** This frame's plan target arc and integration step: scratch the order
   *  clamp reads, written once a frame before anything converges. */
  targetS: number;
  stepDt: number;
  /** The clamp's own per-frame scratch, fields rather than a frame's worth of
   *  maps and sets: the index of the edge the mark is drawn on, the leaders it
   *  must stay behind (reused in place, never reallocated), and the sweep's
   *  mark -- 0 not reached, 1 on the stack, 2 converged. Sixty frames a second
   *  with two hundred marks is not the place to make rubbish. */
  edgeK: number;
  aheadOf: VehicleState[];
  sweep: number;
}

function evalPath(knots: readonly (readonly [number, number])[], tMs: number): number {
  if (knots.length === 0) return 0;
  if (tMs <= knots[0][0]) return knots[0][1];
  for (let i = 1; i < knots.length; i++) {
    const [t0, s0] = knots[i - 1];
    const [t1, s1] = knots[i];
    if (tMs <= t1) return t1 === t0 ? s1 : s0 + ((tMs - t0) / (t1 - t0)) * (s1 - s0);
  }
  return knots[knots.length - 1][1];
}

function evalFree(knots: readonly (readonly [number, number, number])[], tMs: number): [number, number] {
  if (knots.length === 0) return [0, 0];
  if (tMs <= knots[0][0]) return [knots[0][1], knots[0][2]];
  for (let i = 1; i < knots.length; i++) {
    const [t0, lon0, lat0] = knots[i - 1];
    const [t1, lon1, lat1] = knots[i];
    if (tMs <= t1) {
      if (t1 === t0) return [lon1, lat1];
      const f = (tMs - t0) / (t1 - t0);
      return [lon0 + f * (lon1 - lon0), lat0 + f * (lat1 - lat0)];
    }
  }
  const last = knots[knots.length - 1];
  return [last[1], last[2]];
}

function unit(dx: number, dy: number): XY | null {
  const len = Math.hypot(dx, dy);
  return len > 0 ? { x: dx / len, y: dy / len } : null;
}

export function createIntegrator(net: Network | GraphNetwork | null): Model {
  const vehicles = new Map<string, VehicleState>();
  const graph = net && 'paths' in net ? (net as GraphNetwork) : null;
  const pathIndex = new Map<string, number>(graph ? graph.paths.map((p, i) => [p.id, i] as const) : []);
  const shapeIndex = new Map<string, number>(net ? net.shapes.map((s, i) => [s.id, i] as const) : []);
  const geometries = new Map<string, Geometry>();

  /** The geometry a plan names: a graph path first, else a bus shape, else none. */
  function resolveGeometry(pathId: string): Geometry | null {
    const pathIdx = pathIndex.get(pathId);
    if (graph && pathIdx !== undefined) {
      const key = `p${pathIdx}`;
      let geom = geometries.get(key);
      if (!geom) {
        const g = graph.pathGeometry(pathIdx);
        geom = { key, pts: g.pts, cum: g.cum, onShape: graph.paths[pathIdx].shape ?? -1, path: pathIdx };
        geometries.set(key, geom);
      }
      return geom;
    }
    const shapeIdx = shapeIndex.get(pathId);
    if (net && shapeIdx !== undefined) {
      const key = `b${shapeIdx}`;
      let geom = geometries.get(key);
      if (!geom) {
        const shape = net.shapes[shapeIdx];
        geom = { key, pts: shape.pts, cum: shape.cum, onShape: shapeIdx, path: null };
        geometries.set(key, geom);
      }
      return geom;
    }
    return null;
  }

  function routeMeta(fix: Fix): { short?: string; type: number } {
    const route = net && fix.routeId !== undefined ? net.routes.get(fix.routeId) : undefined;
    return { short: route?.short, type: route?.type ?? fix.type ?? -1 };
  }

  /** The point a fix asks the mark to be at right now: its plan at `now`, else its estimate. */
  function targetOf(fix: Fix, geom: Geometry | null, now: number): { s: number; p: XY } {
    if (fix.plan && fix.plan.on === 'path' && geom) {
      const s = evalPath(fix.plan.knots, now);
      return { s, p: at(geom.pts, geom.cum, s) };
    }
    if (fix.plan && fix.plan.on === 'free') {
      const [lon, lat] = evalFree(fix.plan.knots, now);
      return { s: 0, p: toPlane(lon, lat) };
    }
    return { s: 0, p: toPlane(fix.lon, fix.lat) };
  }

  function applyFix(v: VehicleState | null, fix: Fix, now: number): VehicleState {
    const generatedAt = Number.isFinite(fix.generatedAt) ? fix.generatedAt : undefined;
    // Cloned last-good snapshots are the same evidence. Legacy senders have
    // no sequence yet; compare the plan and its scalars, not object identity
    // or a title changed by repainting in another locale.
    const evidenceKey = JSON.stringify([fix.at, fix.path, fix.plan, fix.lon, fix.lat,
      fix.tripId, fix.routeId, fix.speed, fix.confidence, fix.held, fix.behind,
      fix.nextStopId, fix.nextStopEtaMs, fix.releaseId, fix.serviceDate, fix.nextStopSequence]);
    if (v && ((generatedAt !== undefined && v.generatedAt !== undefined && generatedAt <= v.generatedAt)
      || (generatedAt === undefined && (v.generatedAt !== undefined || evidenceKey === v.evidenceKey)))) return v;
    const planAt = Math.min(now, generatedAt ?? now);
    const meta = routeMeta(fix);
    const geom = fix.plan && fix.plan.on === 'path' && fix.path !== undefined ? resolveGeometry(fix.path) : null;
    const onPath = geom !== null && fix.plan !== undefined && fix.plan.on === 'path';
    const target = targetOf(fix, geom, now);
    let silenceCeiling = Infinity;
    if (geom && fix.plan?.on === 'path') {
      const anchor = evalPath(fix.plan.knots, fix.at);
      // A moving report has already passed any platform behind its anchor.
      // Only an explicitly held vehicle may still occupy that stop's zone.
      const stopFrom = anchor - (fix.held ? STOP_ZONE_M : 0);
      const stop = graph && geom.path !== null
        ? graph.stopsOnPath(geom.path).find(entry => entry.s >= stopFrom)
        : net?.nextStop(geom.onShape, stopFrom);
      silenceCeiling = Math.max(anchor, stop?.s ?? geom.cum[geom.cum.length - 1]);
      // A plan generated after report-age T8 already carries the producer's
      // stop/queue hold, including its published-arc floor. Preserve that
      // bounded plan; only pre-silence (or legacy) plans need a client stop
      // derived from geometry. Neither case grants another 30 s at receipt.
      if (generatedAt !== undefined && generatedAt - fix.at > SILENCE_HOLD_S * 1000) {
        silenceCeiling = fix.plan.knots.reduce((ceiling, [, s]) => Math.max(ceiling, s), anchor);
      }
      if (now - fix.at > SILENCE_HOLD_S * 1000) {
        target.s = Math.min(target.s, silenceCeiling);
        target.p = at(geom.pts, geom.cum, target.s);
      }
    }
    if (!v) {
      // Nothing drawn yet: the mark starts where the plan says it is now
      // (R-P2 concerns a mark already on screen), and moves from its first frame.
      return {
        id: fix.id,
        routeId: fix.routeId,
        tripId: fix.tripId,
        short: meta.short,
        type: meta.type,
        headsign: fix.headsign,
        nextStopId: fix.nextStopId,
        delaySeconds: fix.delaySeconds,
        nextStopEtaMs: fix.nextStopEtaMs,
        releaseId: fix.releaseId,
        serviceDate: fix.serviceDate,
        nextStopSequence: fix.nextStopSequence,
        geom: onPath ? geom : null,
        plan: fix.plan ?? null,
        planAt,
        generatedAt,
        evidenceKey,
        silenceCeiling,
        s: target.s,
        p: target.p,
        targetP: target.p,
        moveDir: null,
        speed: fix.speed ?? 0,
        confidence: fix.confidence ?? (fix.plan || onPath ? CONFIDENCE_FREE_CAP : 0),
        held: fix.held === true,
        holding: false,
        leader: fix.behind ?? null,
        lastFixAt: fix.at,
        lastStepAt: now,
        reseed: false,
        targetS: target.s,
        stepDt: 0,
        edgeK: 0,
        aheadOf: [],
        sweep: 0,
      };
    }
    v.routeId = fix.routeId;
    v.tripId = fix.tripId;
    v.short = meta.short;
    v.type = meta.type;
    v.headsign = fix.headsign;
    v.nextStopId = fix.nextStopId;
    v.delaySeconds = fix.delaySeconds;
    v.nextStopEtaMs = fix.nextStopEtaMs;
    v.releaseId = fix.releaseId;
    v.serviceDate = fix.serviceDate;
    v.nextStopSequence = fix.nextStopSequence;
    v.speed = fix.speed ?? 0;
    v.confidence = fix.confidence ?? CONFIDENCE_FREE_CAP;
    const wasHeld = v.held;
    v.held = fix.held === true;
    // The order comes from the twin's register alone (E3): a poll that names
    // no leader is the register saying there is none, and between polls the
    // relation stands whatever the plans do.
    v.leader = fix.behind ?? null;
    v.lastFixAt = Math.max(v.lastFixAt, fix.at);
    v.planAt = planAt;
    v.generatedAt = generatedAt;
    v.evidenceKey = evidenceKey;
    v.silenceCeiling = silenceCeiling;
    v.plan = fix.plan ?? null;
    if (v.reseed) {
      // The first fresh report after a return: the mark stands where this report's plan puts it now, whatever
      // geometry it was on and wherever it was drawn. The page was away; nothing drawn before it is evidence.
      v.reseed = false;
      v.holding = false;
      v.moveDir = null;
      v.lastSnapAt = now;
      v.lastStepAt = now;
      v.geom = onPath ? geom : null;
      v.s = target.s;
      v.p = target.p;
      v.targetP = target.p;
      return v;
    }
    if (onPath) {
      if (!v.geom || v.geom.key !== geom!.key) {
        // A new geometry: the arc is re-seeded from wherever the mark is
        // drawn, so the change of mind is recorded, never shown as a jump.
        // A mark that stood (waiting for a plan behind it, or held by the
        // twin's T8 rule while its tram was silent) may be far behind the
        // new plan; its heading is what the re-seed reads nearby geometry by.
        const heldHeading = v.holding || wasHeld ? (v.geom ? tangent(v.geom.pts, v.geom.cum, v.s) : v.moveDir) : null;
        v.s = reseedArc(v.geom, geom!, v.s, v.p, target.s, heldHeading);
        v.lastSnapAt = now;
      }
      v.geom = geom;
    } else {
      if (v.geom) v.lastSnapAt = now;
      v.geom = null;
      v.targetP = target.p;
    }
    return v;
  }

  /**
   * Where a mark's arc lands when its geometry changes under it (E1): the
   * same arc mapped exactly when the new path runs the edge the mark is on,
   * and otherwise the nearest point on the new geometry within a WINDOW
   * around where the new plan puts the vehicle now. What this replaces is a
   * global nearest point, and the reason is the reason the matcher refuses
   * one too (R-TE45): on a loop or a balloon the two rails pass within a few
   * metres of each other and a whole circuit apart along the path, so the
   * nearest point on the ground is regularly the wrong one, and a mark that
   * lands on it is a tram drawn a kilometre from where it is.
   */
  function reseedArc(from: Geometry | null, to: Geometry, s: number, p: XY, expected: number, heldHeading: XY | null): number {
    if (graph && from && from.path !== null && to.path !== null) {
      const mapped = mapArc(graph.paths[from.path], s, graph.paths[to.path]);
      if (mapped !== null) return mapped;
    }
    const sFrom = expected - RESEED_BACK_M;
    const sTo = expected + RESEED_AHEAD_M;
    const window =
      graph && to.path !== null
        ? graph.projectionsOntoPath(to.path, p, sFrom, sTo, OFF_GRAPH_M)
        : projectionsWithin(to.pts, to.cum, p, sFrom, sTo, OFF_GRAPH_M).map((proj) => ({ s: proj.s, d: proj.d }));
    // A candidate at the window's own lower edge is where the search was
    // cut, not where the geometry passes the mark: the minimum lies behind
    // the window (102204, 20 Sep 08:27:04: held 73 s at the Dubrava
    // platform one metre from where 12_11 starts, the 12_11 plan 230 m
    // along, the mark landed 110 m away on the window's edge).
    const cutAtEdge = window.length > 0 && window.every((candidate) => candidate.s <= sFrom);
    if (heldHeading && (window.length === 0 || cutAtEdge)) {
      // A held marker can be far behind the new plan's window. Before
      // falling to that plan (22139: 750 m), use nearby geometry behind
      // the target and catch up forwards (its departure starts 89 m away).
      // Nearby folds must agree with the held heading. Among those, prefer
      // the plan's progress, not centimetres of ground-distance scatter:
      // an earlier lap would invent a traversal the fixes never supported.
      // The upper arc bound still excludes a later return leg; without a
      // direction-compatible candidate the original plan fallback remains.
      const nearby = graph && to.path !== null
        ? graph.projectionsOntoPath(to.path, p, 0, sTo, OFF_GRAPH_M)
        : projectionsWithin(to.pts, to.cum, p, 0, sTo, OFF_GRAPH_M);
      const best = nearby.filter(c => {
        if (c.s > sTo) return false;
        const heading = tangent(to.pts, to.cum, c.s);
        return heading.x * heldHeading.x + heading.y * heldHeading.y > 0;
      }).sort((a, b) => Math.abs(a.s - expected) - Math.abs(b.s - expected) || a.d - b.d)[0];
      if (best) return best.s;
    }
    // Nothing on the new geometry within the window leaves the plan's own
    // arc, which is the twin's matched position: still evidence, and still
    // not a point picked by centimetres of scatter half a circuit away.
    let best = expected;
    let bestScore = Number.POSITIVE_INFINITY;
    for (const candidate of window) {
      // The matcher's own score (match.ts): the residual, plus what an arc
      // costs for lying away from where the vehicle is expected to be.
      const score = candidate.d + ARC_PRIOR_WEIGHT * Math.abs(candidate.s - expected);
      if (score < bestScore) {
        best = candidate.s;
        bestScore = score;
      }
    }
    return best;
  }

  /** Exponential convergence of the drawn arc onto the target: forwards
   *  only, dead-zoned, capped by catchUpCap, and never past `ceiling` -- the
   *  arc the order leaves this mark this frame. A mark whose target lies
   *  behind it, or whose ceiling does, holds where it is until the plan (or
   *  the tram ahead) catches up. A vehicle on a geometry cannot reverse, and
   *  a mark that comes back does not read as a correction; it reads as an
   *  app that got it wrong. */
  function convergeArc(v: VehicleState, target: number, dt: number, ceiling: number): number {
    const diff = target - v.s;
    const room = ceiling - v.s;
    v.holding = diff < -DEAD_ZONE_M || (diff > DEAD_ZONE_M && room <= 0);
    if (diff < DEAD_ZONE_M || dt <= 0) return v.s;
    let step = diff * (1 - Math.exp(-dt / TAU_FORWARD_S));
    const maxStep = catchUpCap(diff, v.speed) * dt;
    if (step > maxStep) step = maxStep;
    if (step > room) step = Math.max(0, room);
    return v.s + step;
  }

  /** The same convergence in the plane, for a free plan or a bare fix. The
   *  mark may only close on a target lying ahead of it along the direction
   *  the target itself is travelling -- the free plan's own forward
   *  direction, or the last direction the mark moved when the twin sends
   *  nothing but a position -- and a target behind it is a hold. A bus
   *  reversing at eight metres a second reads as wrong as a tram doing it. */
  function convergePoint(v: VehicleState, target: XY, dt: number): void {
    const gap = dist(v.p, target);
    const dir = unit(target.x - v.p.x, target.y - v.p.y);
    if (!dir || gap < DEAD_ZONE_M || dt <= 0) return;
    if (v.moveDir && dir.x * v.moveDir.x + dir.y * v.moveDir.y < 0) {
      v.holding = true;
      return;
    }
    let step = gap * (1 - Math.exp(-dt / TAU_FORWARD_S));
    const maxStep = catchUpCap(gap, v.speed) * dt;
    if (step > maxStep) step = maxStep;
    v.p = { x: v.p.x + dir.x * step, y: v.p.y + dir.y * step };
    v.moveDir = dir;
  }

  /** Is this one a vehicle the ordering law speaks of? A tram, and a vehicle
   *  whose route type the wire never named but whose plan runs a graph path,
   *  which on this network is the same thing. */
  function onRails(v: VehicleState): boolean {
    return v.geom !== null && v.geom.path !== null && (v.type === ROUTE_TYPE_TRAM || v.type === ROUTE_TYPE_UNKNOWN);
  }

  // The clamp's working set, kept between frames so a frame allocates
  // nothing of its own: the marks on rails, the marks on each edge, and the
  // edges that have a mark on them at all (which is what gets cleared).
  const onRailsNow: VehicleState[] = [];
  const byEdge = new Map<number, VehicleState[]>();
  const edgesUsed: number[] = [];

  function add(follower: VehicleState, leader: VehicleState): void {
    if (!follower.aheadOf.includes(leader)) follower.aheadOf.push(leader);
  }

  /**
   * Every leader each mark must stay behind this frame, written onto the
   * marks themselves, from two sources in strict order. First the twin's own
   * register, published per vehicle and held between polls: while it names a
   * leader, nothing else may name one for that vehicle, so an order cannot
   * flip because two plans crossed between two polls. Then, only for a pair
   * the register has placed neither side of, this frame's plans -- all the
   * client has to go on until the twin publishes the order, and the same rule
   * the law itself uses: a pair within one tram length is unordered.
   *
   * The index is by the edge each mark is drawn on, looked up one edge either
   * side along the mark's own path. A ceiling one tram length back can only
   * bind between marks that close together, so a partner is looked for there
   * and nowhere else: two hundred marks on screen would otherwise be twenty
   * thousand pair tests every frame. Every pair the index offers already
   * satisfies onSharedRails one way round -- the bucket is on this mark's own
   * path -- and the test is still made, cheap end first, because the rule is
   * the pairing test and not the index.
   */
  function buildOrder(list: readonly VehicleState[]): void {
    onRailsNow.length = 0;
    for (const v of list) {
      v.aheadOf.length = 0;
      v.sweep = 0;
      if (onRails(v)) onRailsNow.push(v);
    }
    if (!graph || onRailsNow.length < 2) return;

    for (const edge of edgesUsed) byEdge.get(edge)!.length = 0;
    edgesUsed.length = 0;
    for (const v of onRailsNow) {
      const path = graph.paths[v.geom!.path!];
      v.edgeK = edgeIndexAt(path, v.s);
      const edge = path.edges[v.edgeK];
      let here = byEdge.get(edge);
      if (!here) {
        here = [];
        byEdge.set(edge, here);
      }
      if (here.length === 0) edgesUsed.push(edge);
      here.push(v);
    }

    for (const v of onRailsNow) {
      if (v.leader === null) continue;
      const leader = vehicles.get(v.leader);
      if (!leader) {
        v.leader = null; // the leader fell silent and was evicted: the relation ends with it
        continue;
      }
      if (!onRails(leader)) continue;
      // The register withdraws `behind` the tick a relation ends (E3), so a
      // wire leader is normally current. A poll that is stale, or a twin that
      // has not caught up, can still name one the follower is a long way past:
      // a ceiling that far back would freeze the mark until the twin next
      // spoke. Beyond the register's own SWAP_LIMIT_M the client lets go, and
      // the next poll re-asserts the relation if the register still means it.
      const leaderPlan =
        leader.geom!.path === v.geom!.path ? leader.targetS : mapArcNear(graph.paths[leader.geom!.path!], leader.targetS, graph.paths[v.geom!.path!], v.targetS);
      if (leaderPlan !== null && leaderPlan < v.targetS - SWAP_LIMIT_M) {
        v.leader = null;
        continue;
      }
      add(v, leader);
    }

    for (const a of onRailsNow) {
      if (a.leader !== null) continue;
      const pathA = graph.paths[a.geom!.path!];
      for (let n = a.edgeK - 1; n <= a.edgeK + 1; n++) {
        if (n < 0 || n >= pathA.edges.length) continue;
        const bucket = byEdge.get(pathA.edges[n]);
        if (!bucket) continue;
        for (const b of bucket) {
          if (b === a || b.leader !== null) continue;
          // A pair reached from both sides is written twice and `add` keeps
          // it once, which is cheaper than a set of pair keys per frame.
          const pathB = graph.paths[b.geom!.path!];
          if (!onSharedRails({ path: pathB, s: b.s }, { path: pathA, s: a.s })) continue;
          // The two plans read in one frame; a pair whose paths have diverged
          // at both arcs has no common frame and no order to keep. The
          // occurrence is taken nearest the OTHER mark's own arc, as
          // everywhere else in this file (mapArcNear, the F9 review's
          // finding): on a path that laps its own rails the first occurrence
          // is a whole circuit away. Inert on today's artefact -- no path
          // runs an edge twice -- and right the day one does (M6).
          let planA = a.targetS;
          let planB = pathA === pathB ? b.targetS : mapArcNear(pathB, b.targetS, pathA, a.s);
          if (planB === null) {
            const mapped = mapArcNear(pathA, a.targetS, pathB, b.s);
            if (mapped === null) continue;
            planA = mapped;
            planB = b.targetS;
          }
          if (Math.abs(planA - planB) < HEADWAY_M) continue;
          if (planA > planB) add(b, a);
          else add(a, b);
        }
      }
    }
  }

  /** The arc a mark may not pass this frame: one tram length behind the
   *  nearer of its leader's own mark and its leader's plan, read on the
   *  follower's path at the occurrence nearest the follower's own arc. A
   *  leader whose arc does not map onto that path constrains nothing -- the
   *  two have diverged there, and a constraint that cannot be stated in the
   *  follower's frame is not one. */
  function ceilingFor(v: VehicleState): number {
    let ceiling = Number.POSITIVE_INFINITY;
    for (const leader of v.aheadOf) {
      const ahead = Math.min(leader.s, leader.targetS) - HEADWAY_M;
      // Occurrence-aware (E3): on a path that runs an edge twice -- every
      // circuit and balloon in this network -- the FIRST occurrence puts the
      // ceiling a whole lap behind the mark and freezes it. The mark's own
      // arc is the reference, and the occurrence nearest it is the one on the
      // stretch the two actually share.
      const here = leader.geom!.path === v.geom!.path ? ahead : mapArcNear(graph!.paths[leader.geom!.path!], ahead, graph!.paths[v.geom!.path!], v.s);
      if (here !== null && here < ceiling) ceiling = here;
    }
    return ceiling;
  }

  /** Converges one mark after every leader it must stay behind, marking as it
   *  goes: a mark already on the stack is the relation that closes a cycle,
   *  and it is the one dropped. */
  function convergeInOrder(v: VehicleState): void {
    if (v.sweep !== 0) return;
    v.sweep = 1;
    for (const leader of v.aheadOf) convergeInOrder(leader);
    v.sweep = 2;
    // A mark re-seeded after a return stands on its plan: the twin's plans keep the order themselves.
    v.s = v.reseed ? v.targetS : convergeArc(v, v.targetS, v.stepDt, v.aheadOf.length > 0 ? ceilingFor(v) : Number.POSITIVE_INFINITY);
  }

  function evict(now: number): void {
    for (const [id, v] of vehicles) {
      if (now - v.lastFixAt >= EVICT_S * 1000) vehicles.delete(id);
    }
  }

  return {
    update(fixes, now) {
      for (const fix of fixes) {
        if (!Number.isFinite(fix.lon) || !Number.isFinite(fix.lat)) continue;
        // Alternate renderers also use this model. A missing/reloading or
        // incompatible graph cannot interpret this arc as a free-plane fix.
        if (fix.network && graph?.graphHash !== fix.network && fix.plan?.on === 'path') {
          vehicles.delete(fix.id);
          continue;
        }
        const v = vehicles.get(fix.id) ?? null;
        vehicles.set(fix.id, applyFix(v, fix, now));
      }
      evict(now);
    },

    step(now) {
      evict(now);
      const out: Drawn[] = [];
      const onGeometry: VehicleState[] = [];
      // Nothing on a geometry moves in this pass: the order clamp is an upper
      // bound on a follower's step, so it has to be known before that
      // follower converges, and it is read off the leader's arc for this
      // frame. Free-plane marks have no order to keep and converge at once.
      for (const v of vehicles.values()) {
        const dt = Math.min(MAX_FRAME_S, Math.max(0, (now - v.lastStepAt) / 1000));
        v.lastStepAt = now;
        v.stepDt = dt;
        v.holding = false;
        if (v.geom && v.plan && v.plan.on === 'path') {
          v.targetS = evalPath(v.plan.knots, now);
          // A newer plan or poll is not a newer vehicle report. Apply T8
          // before a stale pre-silence plan can leave the next platform.
          if (now - v.lastFixAt > SILENCE_HOLD_S * 1000) v.targetS = Math.min(v.targetS, v.silenceCeiling);
          onGeometry.push(v);
        } else if (v.plan && v.plan.on === 'free') {
          const [lon, lat] = evalFree(v.plan.knots, now);
          const target = toPlane(lon, lat);
          const [lon1, lat1] = evalFree(v.plan.knots, now + 1000);
          const ahead = toPlane(lon1, lat1);
          v.moveDir = unit(ahead.x - target.x, ahead.y - target.y) ?? v.moveDir;
          if (v.reseed) v.p = target;
          else convergePoint(v, target, dt);
        } else if (v.reseed) {
          v.p = v.targetP;
        } else {
          convergePoint(v, v.targetP, dt);
        }
      }

      // The screen's copy of the ordering law (R-TE7), applied THROUGH the
      // convergence and never as a write: leaders converge first, and every
      // follower then converges with its leader's arc for this frame as its
      // ceiling, so a mark that would have to come back to respect the order
      // holds instead. The sweep enters in id order, which is also how a
      // cycle in the published order is broken: at the relation that closes
      // it, the same one every frame.
      onGeometry.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      buildOrder(onGeometry);
      for (const v of onGeometry) convergeInOrder(v);

      for (const v of vehicles.values()) {
        const atGeneration = silenceDecay(v.generatedAt === undefined ? 0 : (v.planAt - v.lastFixAt) / 1000);
        const reportDecay = atGeneration > 0 ? silenceDecay((now - v.lastFixAt) / 1000) / atGeneration : 0;
        let confidence = v.confidence * reportDecay;
        let rawHeading: XY | null;
        let track: XY | undefined;
        if (v.geom && v.plan && v.plan.on === 'path') {
          v.p = at(v.geom.pts, v.geom.cum, v.s);
          track = tangent(v.geom.pts, v.geom.cum, v.s);
          rawHeading = track;
        } else {
          rawHeading = v.moveDir;
          confidence = Math.min(confidence, CONFIDENCE_FREE_CAP);
        }
        confidence = Math.max(0, Math.min(1, confidence));
        const drawn: Drawn = {
          id: v.id,
          routeId: v.routeId,
          short: v.short,
          type: v.type,
          p: v.p,
          heading: confidence < HEADING_CONFIDENCE_THRESHOLD ? null : rawHeading,
          speed: v.speed,
          confidence,
          onShape: v.geom ? v.geom.onShape : null,
        };
        if (track) drawn.track = track;
        if (v.geom && v.geom.path !== null) {
          drawn.path = v.geom.path;
          drawn.s = v.s;
        }
        if (v.held || (v.geom && now - v.lastFixAt > SILENCE_HOLD_S * 1000
          && Math.abs(v.s - v.silenceCeiling) <= DEAD_ZONE_M)) drawn.held = true;
        if (v.holding) drawn.holding = true;
        if (v.lastSnapAt !== undefined) drawn.lastSnapAt = v.lastSnapAt;
        if (v.headsign !== undefined) drawn.headsign = v.headsign;
        if (v.tripId !== undefined) drawn.tripId = v.tripId;
        if (v.nextStopId !== undefined) drawn.nextStopId = v.nextStopId;
        if (v.delaySeconds !== undefined) drawn.delaySeconds = v.delaySeconds;
        if (v.nextStopEtaMs !== undefined) drawn.nextStopEtaMs = v.nextStopEtaMs;
        if (v.releaseId !== undefined) drawn.releaseId = v.releaseId;
        if (v.serviceDate !== undefined) drawn.serviceDate = v.serviceDate;
        if (v.nextStopSequence !== undefined) drawn.nextStopSequence = v.nextStopSequence;
        out.push(drawn);
      }
      return out;
    },

    resync() {
      for (const v of vehicles.values()) v.reseed = true;
    },

    size() {
      return vehicles.size;
    },
  };
}
