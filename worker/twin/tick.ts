// One tick of the twin, pure: the decoded frame (or none, for a 304 or a
// repeated header) folds into the tracks, every vehicle is matched, its
// speed estimated, its plan built, the ordering register applied over the
// trams, every fresh fix graded against the plans published before it, and the
// module payload assembled. The Durable Object (twin-do.ts) only fetches,
// persists and publishes what comes out of here.
//
// Order of operations (the B3+B4 report's contract): match every fix with
// the TripUpdate's next stop, then the speed from the moving intervals, then
// the plan for every track, then one enforceOrder over all trams, which
// mutates the plans in place. Hindsight grades the fixes that arrived this
// tick against the ring of plans published earlier, then the plans of this
// tick join the ring.

import { depotRunOf } from '../../shared/city/depot-run';
import { inDepot, isInBed, isParked, noteStand, reachedLastPlatform } from '../../shared/motion/depots';
import { dist, toPlane, type XY } from '../../shared/motion/geo';
import { countGrades, countSignGrades, emptyCounts, emptySignCounts, gradeFix, rememberPlan, type HindsightCounts, type HindsightSignCounts, type PublishedPlan } from '../../shared/motion/hindsight';
import { enforceOrder, type OrderReport } from '../../shared/motion/order';
import { extractEvidence, recordEvidence, type DwellDropped, type DwellEvidence, type EdgeEvidence, type NodePassEvidence, type NodeWaitEvidence } from '../../shared/motion/learn';
import { dwellPlannerAt, pushDwellRecent, trimDwellRecent, type DwellRecent } from '../../shared/motion/dwell';
import { episodePlannerCache, episodePlannerProviders } from '../../shared/motion/episode-learning';
import type { GraphNetwork } from '../../shared/motion/network';
import { OFF_GRAPH_M, type MatchContext } from '../../shared/motion/match';
import { buildPlan, CONFIDENCE_FREE_CAP, emptyPlanCountsByKind, evalPathPlan, EVICT_S, FUTURE_TOLERANCE_S, PLAN_AHEAD_S, silenceDecay, type NextStopUpdate, type PlanCountsByKind } from '../../shared/motion/plan';
import { junctionWaitsAt } from '../../shared/motion/junction';
import { estimateSpeed, STOP_ZONE_M } from '../../shared/motion/speed';
import { serviceDayStartSec } from '../../shared/motion/bands';
import { zagrebBands } from '../../shared/motion/times';
import { lastFix, newTrack, pushFix, type FreeKnot, type PlaneFix, type Track } from '../../shared/motion/track';
import type { FeedPayload } from '../feed/payload';
import type { ZetRoutes } from '../feed/modules/zet-routes';
import { activeEpisodePlanning, kindOf, type Engine } from './engine';
import type { DecodedFeed, RawFix } from './feed-decode';
import { emptyOperator, foldOperator, type OperatorCounts } from './operator';
import { buildPayload, fleetSeen, type TripJoin } from './publish';
import { emptyService, judgeService } from './service';
import { ageTripUpdates, nextStopOf, type TwinState } from './state';
import type { ExpectIndex } from '../../shared/motion/expect';

/** The twin and the client evict from the same report-age limit. */
const TRACK_STALE_S = EVICT_S;

export interface TickInput {
  state: TwinState;
  /** The decoded frame, or null when the feed had nothing new (304, same header). */
  feed: DecodedFeed | null;
  nowMs: number;
  /** The static join per realtime trip id (the twin's index), for the vehicles in view. */
  joins: ReadonlyMap<string, TripJoin>;
  routes: ZetRoutes;
  /** The engine, or null when no geometry has loaded: free-plane plans then. */
  engine: Engine | null;
  validUntilMs: number;
  /** The declared expectation (shared/motion/expect.ts), or null when the
   *  artefact has not loaded: the service state then reads unknown. */
  expect?: ExpectIndex | null;
  /** The deployed transit release the loaded index and network belong to
   *  (worker/twin/transit-identity.ts), stamped on every joined vehicle; null
   *  or absent with no release deployed. */
  releaseId?: string | null;
}

export interface TickResult {
  state: TwinState;
  payload: FeedPayload;
  /** Fixes that were genuinely new evidence this tick. */
  newFixes: number;
  /** Vehicles removed for silence this tick. */
  evicted: number;
  order: OrderReport | null;
  hindsight: HindsightCounts;
  /** The same graded fixes by sign: plan ahead of the fix, within 50 m, behind (F7). */
  hindsightSign: HindsightSignCounts;
  /** The evidence this tick mined from the fresh fixes (C1, F11), already
   *  counted into the state's pending aggregates, plus the dwell candidates
   *  the stationarity gate refused (measurement only, never stored). */
  learned: { edges: EdgeEvidence[]; dwells: DwellEvidence[]; waits: NodeWaitEvidence[]; passes: NodePassEvidence[]; dwellDropped: DwellDropped };
  /** What the planner had to intervene about this tick, by vehicle kind
   *  (F11): `twin_plan`, dim1 the event, dim2 the kind. */
  plan: PlanCountsByKind;
  /** Vehicle reports refused this tick for a stamp more than
   *  FUTURE_TOLERANCE_S after the frame's header (the midnight +24 h
   *  stamps). A feed defect, not a planner decision: logged by the Durable
   *  Object (`twin_future_fixes`), never counted into `twin_plan`. */
  rejectedFuture: number;
  /** Tracks kept in the state but not published after this tick: standing
   *  inside a tram depot, parked past their mode's limit elsewhere, or in bed
   *  after a pull-in (shared/motion/depots.ts). A vehicle in a depot counts as
   *  depot only, a parked one as parked only. */
  hidden: { depot: number; parked: number; bed: number };
  /** What ZET's alerts and markers said in the frame this state holds (U1);
   *  the Durable Object logs it once a minute. */
  operator: OperatorCounts;
}

/** One entry per vehicle id, the newest report winning a duplicate. A report
 *  stamped after `ceilingSec` is refused before it can win (and counted),
 *  so a vehicle's real report in the same frame still does. */
function dedupe(vehicles: readonly RawFix[], fallbackAt: number, ceilingSec: number): { byId: Map<string, RawFix & { atSec: number }>; rejected: number } {
  const byId = new Map<string, RawFix & { atSec: number }>();
  let rejected = 0;
  for (const raw of vehicles) {
    const dated = { ...raw, atSec: raw.atSec ?? fallbackAt };
    if (dated.atSec > ceilingSec) {
      rejected++;
      continue;
    }
    const current = byId.get(raw.vehicleId);
    if (!current || dated.atSec > current.atSec) byId.set(raw.vehicleId, dated);
  }
  return { byId, rejected };
}

/** The trip's first departure in epoch seconds (R-TE49): the index's start
 *  on the service day the realtime start date names; null without either. */
function tripStartOf(join: TripJoin | undefined, startDate: string | undefined): number | null {
  if (!join || join.startSec === undefined || !startDate) return null;
  const day = serviceDayStartSec(startDate);
  return day === null ? null : day + join.startSec;
}

/**
 * Does the vehicle's next trip continue the run this Track is a record of
 * (D14)? ZET's VEHICLE ids are stable through the day and its TRIP ids
 * change at every terminus, so a trip change is usually the same tram
 * starting its next run: the new trip's path runs the rail it is standing
 * on, it begins at the platform the tram is standing at, or the new report
 * stays nearby despite a cropped terminal connection. Then the fixes,
 * the speed estimate and the ordering register are evidence about this
 * vehicle and are kept; only the path-derived match state resets, which the
 * matcher does itself on the new prior, and the register's own divergence
 * rule prunes any relation the new path leaves behind. Anything else -- a
 * vehicle id changing hands, a tram towed to the other end of the city -- is
 * a new track, as it was before.
 */
function continuesRun(net: GraphNetwork, track: Track, priorPathIdx: number | null, reported: XY): boolean {
  if (priorPathIdx === null || priorPathIdx >= net.paths.length) return false;
  if (track.match.edge !== null && net.paths[priorPathIdx].edges.includes(track.match.edge)) return true;
  const last = lastFix(track);
  // At truncated terminals the next path need not reach the tram yet.
  // Consecutive reports of the same vehicle at the same place are stronger
  // identity evidence than that missing connection. Recreating the Track
  // here discarded its queue and let a standing pair reverse immediately.
  return last !== null && (dist(net.toPathPoint(priorPathIdx, 0), last) <= STOP_ZONE_M
    || dist(last, reported) <= OFF_GRAPH_M);
}

/** The plan a vehicle gets with no geometry loaded at all: a straight line
 *  from its previous fix to its latest over their own interval, then a hold
 *  (the planner's own free-plane branch, without a network to consult). */
function freePlanOnly(track: Track, nowSec: number, headerSec: number): void {
  const last = lastFix(track);
  if (!last) {
    track.plan = null;
    track.confidence = 0;
    return;
  }
  const rel = (tSec: number): number => Math.round(tSec - headerSec);
  const prev = track.fixes.length >= 2 ? track.fixes[track.fixes.length - 2] : null;
  const knots: FreeKnot[] = [];
  if (prev) knots.push([rel(prev.atSec), prev.lon, prev.lat]);
  knots.push([rel(last.atSec), last.lon, last.lat]);
  knots.push([rel(nowSec + PLAN_AHEAD_S), last.lon, last.lat]);
  track.plan = { on: 'free', knots };
  track.next = null;
  track.confidence = CONFIDENCE_FREE_CAP * silenceDecay(nowSec - last.atSec);
}

export function runTick(input: TickInput): TickResult {
  const { feed, nowMs, joins, routes, engine } = input;
  const nowSec = Math.floor(nowMs / 1000);
  const tracks: Record<string, Track> = { ...input.state.tracks };
  const published = { ...input.state.published };
  const learnedUpTo = { ...input.state.learnedUpTo };
  const pendingLearned = {
    edges: { ...input.state.pendingLearned.edges },
    stops: { ...input.state.pendingLearned.stops },
    nodes: { ...(input.state.pendingLearned.nodes ?? {}) },
    nodePasses: { ...(input.state.pendingLearned.nodePasses ?? {}) },
  };
  // Copied per platform, not just per key: the tick appends to these arrays
  // and must not grow the state it was handed.
  const dwellRecent: DwellRecent = {};
  for (const [stopId, samples] of Object.entries(input.state.dwellRecent ?? {})) dwellRecent[stopId] = [...samples];
  const learned: TickResult['learned'] = { edges: [], dwells: [], waits: [], passes: [], dwellDropped: { oneFix: 0, movedThrough: 0 } };
  const planCounts = emptyPlanCountsByKind();
  const headerTs = feed?.headerTs ?? input.state.headerTs;
  const headerSec = headerTs ?? nowSec;
  // Without a new frame (a 304 or a repeated header) the delay rows age out
  // on the same clock as the fixes, so they cannot outlive them in a freeze.
  const tripUpdates = feed ? nextStopOf(feed) : ageTripUpdates(input.state.tripUpdates, nowSec);
  // ZET's own statements (U1). A 304 or a repeated header keeps the last one;
  // the announced period, checked at publish, is what expires it.
  const operator = feed ? foldOperator(input.state.operator ?? emptyOperator(), feed) : input.state.operator ?? emptyOperator();
  const fresh = new Set<string>();
  let newFixes = 0;
  let rejectedFuture = 0;

  if (feed) {
    const running = new Set<string>();
    for (const join of joins.values()) if (join.service) running.add(join.service);
    const ctx: MatchContext = { runningServices: running.size > 0 ? running : null };
    const reports = dedupe(feed.vehicles, feed.headerTs ?? nowSec, (feed.headerTs ?? nowSec) + FUTURE_TOLERANCE_S);
    rejectedFuture = reports.rejected;
    for (const raw of reports.byId.values()) {
      const routeId = raw.routeId ?? tracks[raw.vehicleId]?.routeId ?? '';
      const tripId = raw.tripId ?? null;
      let track = tracks[raw.vehicleId];
      const previousRouteId = track?.routeId;
      const join = tripId !== null ? joins.get(tripId) : undefined;
      const prior = engine ? engine.matcher.priorFor(join?.shapeId ?? null, routeId, join?.direction ?? null, join?.pathId ?? null) : null;
      const plane = toPlane(raw.lon, raw.lat);
      // A trip change is a terminus turnaround, and a terminus turnaround is
      // the SAME tram (D14): it keeps its Track whenever the new trip
      // continues where this one stands. Otherwise the old fixes lie
      // somewhere else entirely and the vehicle starts over.
      const tripChanged = track !== undefined && track.tripId !== null && tripId !== null && track.tripId !== tripId;
      const continues = tripChanged && engine !== null && track!.kind === kindOf(engine, routes, routeId)
        && continuesRun(engine.net, track!, prior?.pathIdx ?? null, plane);
      if (!track || (tripChanged && !continues)) {
        const oldStand = track?.stand ?? null;
        track = newTrack(raw.vehicleId, routeId, tripId, kindOf(engine, routes, routeId));
        // A stand belongs to the vehicle, not the trip: a bus that changes
        // trip while it stands at its terminus has not moved. The new Track
        // inherits it when its first report lies inside the stand's zone.
        if (oldStand !== null && dist(oldStand, plane) <= STOP_ZONE_M) track.stand = oldStand;
        tracks[raw.vehicleId] = track;
        if (tripChanged) {
          delete published[raw.vehicleId];
          delete learnedUpTo[raw.vehicleId];
        }
      } else {
        track.routeId = routeId;
        if (tripId !== null) track.tripId = tripId;
      }
      const fix: PlaneFix = { x: plane.x, y: plane.y, lon: raw.lon, lat: raw.lat, atSec: raw.atSec };
      const before = lastFix(track)?.atSec ?? null;
      track.tripStartSec = tripStartOf(join, raw.startDate);
      if (engine && prior) {
        const oldPathIdx = track.match.pathIdx ?? track.priorPath;
        const oldOrder = track.order;
        engine.matcher.matchFix(track, fix, prior, tripId !== null ? tripUpdates[tripId]?.stopId ?? null : null, ctx);
        // Matching can reset path-local state, but two eligible placements
        // are still the same vehicle. Preserve the live queue and let the
        // register's shared-rail check retire divergent relations. Losing
        // both witnesses here let two returning departure paths establish
        // the opposite order in one tick. The same applies while a directed
        // gap is unplaced: the vehicle has not disappeared, and the register
        // must retain the relation until both vehicles can be framed again.
        const oldServices = oldPathIdx === null ? undefined : engine.pathRanks[oldPathIdx]?.services;
        const oldEligible = oldPathIdx === null || (engine.net.paths[oldPathIdx]?.route === routeId
          && (!ctx.runningServices?.size || !oldServices?.size || [...oldServices].some(service => ctx.runningServices!.has(service))));
        if (previousRouteId === routeId && oldEligible && !track.offGraph) track.order = oldOrder;
      } else {
        pushFix(track, fix);
      }
      const newest = lastFix(track);
      if (newest !== null && newest.atSec !== before) {
        newFixes++;
        fresh.add(raw.vehicleId);
        noteStand(track, newest);
        // A pull-in at its last platform has set down its last passenger: the
        // tram is in bed from here while it keeps the trip (depots.ts isInBed).
        if (engine && prior && prior.pathIdx !== null && tripId !== null && track.tripId === tripId && track.bedTripId !== tripId
          && depotRunOf(join?.headsign) !== null && reachedLastPlatform(engine.net, prior.pathIdx, track.match, plane)) track.bedTripId = tripId;
      }
    }
  }

  let evicted = 0;
  for (const [id, track] of Object.entries(tracks)) {
    const last = lastFix(track);
    if (!last || last.atSec < nowSec - TRACK_STALE_S) {
      delete tracks[id];
      delete published[id];
      delete learnedUpTo[id];
      evicted++;
    }
  }
  // What stays in the state but off the map (publish.ts fleetSeen): a
  // vehicle in a tram depot, one parked past its mode's limit, or a tram in
  // bed after its pull-in.
  const hidden = { depot: 0, parked: 0, bed: 0 };
  for (const track of Object.values(tracks)) {
    const last = lastFix(track);
    if (!last) continue;
    if (inDepot(last.lon, last.lat)) hidden.depot++;
    else if (isParked(track)) hidden.parked++;
    else if (isInBed(track)) hidden.bed++;
  }

  // The city's fleet against the timetable (service.ts, upgrade U2): judged
  // at the header time over the vehicles the payload will pin, once per new
  // frame; a tick without one only applies the stale hold.
  const service = judgeService(input.state.service ?? emptyService(), {
    nowSec,
    headerTs,
    newFrame: feed !== null,
    published: fleetSeen(Object.values(tracks), headerTs ?? nowSec),
    expect: input.expect ?? null,
  });

  const all = Object.values(tracks);
  let order: OrderReport | null = null;
  const hindsight = emptyCounts();
  const hindsightSign = emptySignCounts();
  if (engine) {
    const bands = zagrebBands(headerSec);
    // What a stop is expected to hold a vehicle for: the owner's override,
    // the rolling recent window, the learned band, the timetable, the default
    // -- the dwell table's one answer (F11). The speed estimator charges it
    // per stop (F8) rather than a flat 20 s, the planner books it, and the
    // learner prices the other stops inside a dwell sample with it, so no two
    // parts of the engine disagree about one platform.
    const dwell = dwellPlannerAt(engine.dwell, headerSec, bands.hourBand, bands.dayType);
    const dwellMemo = new Map<string, number>();
    const dwellPlanner = { plannedSec(id: string) {
      const cached = dwellMemo.get(id);
      if (cached !== undefined) return cached;
      const seconds = dwell.plannedSec(id);
      dwellMemo.set(id, seconds);
      return seconds;
    } };
    const dwellOf = (stopId: string): number => dwellPlanner.plannedSec(stopId);
    const junctions = junctionWaitsAt(engine.junctions, bands.hourBand, bands.dayType);
    const experiment = activeEpisodePlanning(engine, input.state.learningEpoch, nowMs);
    const episodeCache = experiment ? episodePlannerCache(nowMs) : undefined;
    for (const track of all) {
      const scope = experiment?.scopeOf(track);
      const defaults = { plannedSec: (stopId: string) => engine.dwell.defaultSec(stopId) };
      const providers = !experiment || experiment.experiment === 'restored' ? { dwell: dwellPlanner, junctions }
        : scope ? episodePlannerProviders({ ...experiment, nowMs, scope, restoredDwell: dwellPlanner,
          restoredJunctions: junctions, defaultDwell: defaults, cache: episodeCache })
          : { dwell: defaults, junctions: { aheadOf: () => [] } };
      track.speed = estimateSpeed(track.fixes, { stopsBetween: engine.matcher.stopsBetween, dwellOf: (id) => providers.dwell.plannedSec(id) });
      const update = track.tripId !== null ? tripUpdates[track.tripId] : undefined;
      const next: NextStopUpdate | null =
        update && update.stopId !== null ? { stopId: update.stopId, timeSec: update.timeSec, delaySec: update.delaySec, atSec: update.atSec ?? null } : null;
      buildPlan(track, engine.net, engine.times, next, nowSec, headerSec, bands, {
        dwell: providers.dwell,
        junctions: providers.junctions,
        branches: engine.branches,
        publishedArcS: publishedArcAt(input.state.published[track.id], track, headerSec),
        counts: planCounts[track.kind],
      });
    }
    // The register reads ZET's TripUpdates too: two trips whose next stops
    // sit in strict order on the path they share are ordered by ZET itself,
    // which needs no 60 m gap and no second witness (E3).
    order = enforceOrder(all, engine.net, nowSec, headerSec, tripUpdates);
    // What this tick's fresh fixes teach (C1): cruise per edge, standing per
    // stop, each traversal or dwell once, counted into the pending aggregates
    // the Durable Object flushes once a minute.
    const travelOf = (pathIdx: number, fromS: number, toS: number, atSec: number): number | null => {
      const at = zagrebBands(atSec);
      return engine.learnedOnly.segmentSeconds(pathIdx, fromS, toS, at.hourBand, at.dayType);
    };
    for (const id of fresh) {
      const track = tracks[id];
      if (!track) continue;
      const evidence = extractEvidence(engine.net, track, learnedUpTo[id] ?? 0, dwellOf, travelOf);
      learned.edges.push(...evidence.edges);
      learned.dwells.push(...evidence.dwells);
      learned.waits.push(...evidence.waits);
      learned.passes.push(...evidence.passes);
      learned.dwellDropped.oneFix += evidence.dwellDropped.oneFix;
      learned.dwellDropped.movedThrough += evidence.dwellDropped.movedThrough;
      learnedUpTo[id] = evidence.upTo;
    }
    recordEvidence(pendingLearned, learned);
    // The same dwell samples also join the rolling window the table reads
    // first (F11): the histograms are about the hour band, the window is
    // about the last ninety minutes.
    for (const dwell of learned.dwells) pushDwellRecent(dwellRecent, dwell.stopId, dwell.atSec, dwell.seconds);
    // Grade this tick's fresh fixes against what was published before, then
    // remember this tick's plans for the fixes still to come.
    for (const id of fresh) {
      const track = tracks[id];
      const fix = track ? lastFix(track) : null;
      const ring = published[id];
      if (!fix || !ring || ring.length === 0) continue;
      const grades = gradeFix(engine.net, fix, ring);
      countGrades(hindsight, grades);
      countSignGrades(hindsightSign, grades);
    }
  } else {
    for (const track of all) freePlanOnly(track, nowSec, headerSec);
  }
  for (const track of all) {
    if (!track.plan) continue;
    const ring = published[track.id] ? [...published[track.id]] : [];
    rememberPlan(ring, { headerSec, plan: track.plan });
    published[track.id] = ring;
  }

  const state: TwinState = {
    headerTs,
    etag: input.state.etag,
    tickAtMs: nowMs,
    tracks,
    tripUpdates,
    published,
    learnedUpTo,
    pendingLearned,
    // Samples that fell out of the window go here, not in an alarm: the tick
    // is the only place the state is rewritten.
    dwellRecent: trimDwellRecent(dwellRecent, nowSec),
    operator,
    service,
  };
  const payload = buildPayload(state, joins, routes, nowMs, input.validUntilMs, engine?.net ?? null, input.releaseId ?? null);
  return { state, payload, newFixes, evicted, order, hindsight, hindsightSign, learned, plan: planCounts, rejectedFuture, hidden, operator: operator.counts };
}

/**
 * Where the plan published last tick puts this vehicle at THIS header, when
 * that plan ran on the geometry the vehicle is still matched to; null
 * otherwise (a fresh vehicle, a trip change, a re-match onto another path).
 * The planner uses it as a floor under an anchor that stepped back inside
 * the GPS scatter (F11 ANCHOR_NOISE_M).
 */
function publishedArcAt(ring: readonly PublishedPlan[] | undefined, track: Track, headerSec: number): number | null {
  if (!ring || ring.length === 0) return null;
  const latest = ring[ring.length - 1];
  const plan = latest.plan;
  const tRel = headerSec - latest.headerSec;
  if (plan.on === 'path' && track.match.pathIdx === plan.pathIdx) return evalPathPlan(plan.knots, tRel);
  if (plan.on === 'shape' && track.match.shapeIdx === plan.shapeIdx) return evalPathPlan(plan.knots, tRel);
  return null;
}
