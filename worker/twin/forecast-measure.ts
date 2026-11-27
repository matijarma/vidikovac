import { dist, toPlane, type XY } from '../../shared/motion/geo';
import { inDepot } from '../../shared/motion/depots';
import { evalFreePlan, evalPathPlan } from '../../shared/motion/plan';
import { at } from '../../shared/motion/polyline';
import { lastFix, type Track } from '../../shared/motion/track';
import {
  FORECAST_HORIZONS, FORECAST_PROJECTION_MAX_M, FORECAST_REPORT_MAX_AGE_MS, forecastMovement, nearestForecastTruth,
  type ForecastHorizon, type ForecastMode, type ForecastMovement, type ForecastProvenance, type ForecastTimes, type ForecastUngradable,
} from '../../shared/forecast-measurement';
import type { ZetRoutes } from '../feed/modules/zet-routes';
import type { Engine } from './engine';
import type { DecodedFeed } from './feed-decode';
import type { TwinState } from './state';

/** Bump when the position planner or its active learning policy changes. */
export const TWIN_FORECAST_MODEL = 'twin-planner-v1';
export const FORECAST_FLEET_LIMIT = 1_024;

type Release = Pick<ForecastProvenance, 'releaseId' | 'feedVersion' | 'graphHash'>;
export interface ForecastRaw extends ForecastTimes {
  vehicle: string;
  trip: string;
  route: string;
  mode: ForecastMode;
  point: XY;
}

export interface ForecastFrame {
  release: Release;
  reports: ForecastRaw[];
}

interface ForecastPoint { point: XY; arc: number | null }
export interface IssuedVehicle {
  vehicle: string;
  trip: string;
  route: string;
  mode: ForecastMode;
  movement: ForecastMovement;
  observedAtMs: number;
  reportAgeMs: number;
  pathIdx: number | null;
  targets: Record<ForecastHorizon, { targetAtMs: number; estimate: ForecastPoint | null }>;
}
export interface ForecastIssue {
  issuedAtMs: number;
  receivedAtMs: number;
  /** Coordinate origin of the planner's knots. */
  originSec: number;
  provenance: ForecastProvenance;
  vehicles: IssuedVehicle[];
}

const validId = (s: string | undefined): s is string => typeof s === 'string' && s.length > 0 && s.length <= 64;

/** Only genuinely timed, known-mode raw reports. Select the newest eligible
 * report per vehicle this receipt; ties keep the first entity. */
export function rawForecastFrame(feed: DecodedFeed, receivedAtMs: number, engine: Engine | null, routes: ZetRoutes, release: Release): ForecastFrame {
  const reports = new Map<string, ForecastRaw>();
  for (const raw of feed.vehicles) {
    const { vehicleId, tripId, routeId, atSec, lon, lat } = raw;
    if (!validId(vehicleId) || !validId(tripId) || !validId(routeId) || atSec === null || !Number.isSafeInteger(atSec)
      || !Number.isFinite(lon) || !Number.isFinite(lat) || Math.abs(lon) > 180 || Math.abs(lat) > 90 || inDepot(lon, lat)) continue;
    const observedAtMs = atSec * 1000;
    if (observedAtMs > receivedAtMs || receivedAtMs - observedAtMs > FORECAST_REPORT_MAX_AGE_MS) continue;
    const kind = engine?.net.routes.get(routeId)?.type ?? routes[routeId]?.type;
    const mode = kind === 0 || kind === '0' ? 'tram' : kind === 3 || kind === '3' ? 'bus' : null;
    if (mode === null) continue;
    const old = reports.get(vehicleId);
    if (!old || old.observedAtMs < observedAtMs) reports.set(vehicleId, {
      vehicle: vehicleId, trip: tripId, route: routeId, mode, observedAtMs, receivedAtMs, point: toPlane(lon, lat),
    });
    if (reports.size > FORECAST_FLEET_LIMIT) throw new Error('forecast-fleet-limit');
  }
  return { release, reports: [...reports.values()] };
}

export function sameForecastRelease(a: Release, b: Release): boolean {
  return a.releaseId === b.releaseId && a.feedVersion === b.feedVersion && a.graphHash === b.graphHash;
}

export function forecastReportsByVehicle(frames: readonly ForecastFrame[], release: Release): Map<string, ForecastRaw[]> {
  const out = new Map<string, ForecastRaw[]>();
  for (const frame of frames) {
    if (!sameForecastRelease(frame.release, release)) continue;
    for (const report of frame.reports) {
      let reports = out.get(report.vehicle);
      if (!reports) out.set(report.vehicle, reports = []);
      reports.push(report);
    }
  }
  return out;
}

function pathArc(engine: Engine, pathIdx: number, point: XY): number | null {
  const p = engine.net.projectOntoPath(pathIdx, point);
  return p.d <= FORECAST_PROJECTION_MAX_M ? p.s : null;
}

function measurePlan(track: Track | undefined, engine: Engine | null, tRel: number): XY | null {
  const plan = track?.plan;
  if (!plan || plan.knots.length === 0) return null;
  if (plan.on === 'free') return toPlane(...evalFreePlan(plan.knots, tRel));
  if (engine === null) return null;
  const s = evalPathPlan(plan.knots, tRel);
  if (plan.on === 'path') return engine.net.toPathPoint(plan.pathIdx, s);
  const shape = engine.net.shapes[plan.shapeIdx];
  return at(shape.pts, shape.cum, s);
}

export function snapshotForecasts(
  frame: ForecastFrame, previous: ReadonlyMap<string, readonly ForecastRaw[]>, state: TwinState, published: ReadonlySet<string>,
  issuedAtMs: number, receivedAtMs: number, provenance: ForecastProvenance, engine: Engine | null,
): ForecastIssue {
  if (state.headerTs === null || issuedAtMs < receivedAtMs) throw new Error('invalid-forecast-issuance-clock');
  const originSec = state.headerTs;
  const pathIndices = new Map(engine?.net.paths.map((p, i) => [p.id, i]));
  const vehicles: IssuedVehicle[] = [];
  for (const report of frame.reports) {
    const reportAgeMs = issuedAtMs - report.observedAtMs;
    if (reportAgeMs > FORECAST_REPORT_MAX_AGE_MS) continue;
    let prior: ForecastRaw | null = null;
    let regressed = false;
    for (const old of previous.get(report.vehicle) ?? []) {
      if (old.receivedAtMs > receivedAtMs) continue;
      if (old.observedAtMs > report.observedAtMs) regressed = true;
      if (old.observedAtMs < report.observedAtMs && (!prior || old.observedAtMs > prior.observedAtMs)) prior = old;
    }
    if (regressed) continue;
    const trip = engine?.index.tripsById.get(report.trip);
    const pathId = trip === undefined ? null : engine?.patternPathIds[trip.pattern];
    let pathIdx = pathId ? pathIndices.get(pathId) ?? null : null;
    const hereArc = pathIdx !== null && engine ? pathArc(engine, pathIdx, report.point) : null;
    if (hereArc === null) pathIdx = null;
    let movement: ForecastMovement = 'unknown';
    if (prior && prior.trip === report.trip) {
      const oldArc = pathIdx !== null && engine ? pathArc(engine, pathIdx, prior.point) : null;
      movement = forecastMovement(report.point, prior.point, (report.observedAtMs - prior.observedAtMs) / 1000,
        oldArc === null || hereArc === null ? null : hereArc - oldArc);
    }

    const track = state.tracks[report.vehicle];
    const last = track && lastFix(track);
    const publishedTrack = published.has(report.vehicle) && track?.tripId === report.trip && track.routeId === report.route
      && track.kind === report.mode && last?.atSec === report.observedAtMs / 1000
      && last.x === report.point.x && last.y === report.point.y ? track : undefined;
    const targets = {} as IssuedVehicle['targets'];
    for (const horizon of FORECAST_HORIZONS) {
      const targetAtMs = issuedAtMs + horizon * 1000;
      const point = measurePlan(publishedTrack, engine, targetAtMs / 1000 - originSec);
      targets[horizon] = { targetAtMs, estimate: point === null || !Number.isFinite(point.x) || !Number.isFinite(point.y) ? null : {
        point, arc: pathIdx !== null && engine ? pathArc(engine, pathIdx, point) : null,
      } };
    }
    vehicles.push({ vehicle: report.vehicle, trip: report.trip, route: report.route, mode: report.mode, movement,
      observedAtMs: report.observedAtMs, reportAgeMs, pathIdx, targets });
  }
  return { issuedAtMs, receivedAtMs, originSec, provenance, vehicles };
}

export type ForecastGrade =
  | { reason: ForecastUngradable }
  | { observedAtMs: number; receivedAtMs: number; distanceM: number; signedM: number | null };

export function gradeForecast(
  issuedAtMs: number, v: IssuedVehicle, h: ForecastHorizon, reports: readonly ForecastRaw[], engine: Engine | null,
): ForecastGrade {
  const { targetAtMs, estimate } = v.targets[h];
  if (estimate === null) return { reason: 'candidate-did-not-issue' };
  const truth = nearestForecastTruth(reports.filter(r => r.trip === v.trip && r.route === v.route && r.mode === v.mode), issuedAtMs, targetAtMs);
  if (truth === null) return { reason: 'no-later-raw-gps-within-tolerance' };
  const arc = estimate.arc !== null && v.pathIdx !== null && engine?.net.paths[v.pathIdx] ? pathArc(engine, v.pathIdx, truth.point) : null;
  return { observedAtMs: truth.observedAtMs, receivedAtMs: truth.receivedAtMs, distanceM: dist(estimate.point, truth.point),
    signedM: estimate.arc === null || arc === null ? null : estimate.arc - arc };
}
