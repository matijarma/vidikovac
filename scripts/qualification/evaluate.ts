import { createWriteStream } from 'node:fs';
import { once } from 'node:events';
import { pipeline } from 'node:stream/promises';
import { createGzip } from 'node:zlib';
import { PositionAccumulator } from './accumulator';
import { readFile, writeFile, mkdir, rename } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import type { RawFix } from '../../worker/twin/feed-decode';
import { dist, toPlane, type XY } from '../../shared/motion/geo';
import { inDepot } from '../../shared/motion/depots';
import { createCandidates, type CandidateFrame, type Observation, type PlannerCandidate, type PlanTrace, type Prediction } from './candidates';
import { loadCorpus, digest, type ReplayFrame } from './corpus';
import { arrivalReport, horizonOf, type ArrivalRow, type PositionRow, type Selection } from './metrics';
import protocol from './protocol.json';
import type { Engine } from '../../worker/twin/engine';

interface DatedFix { raw: RawFix & { atSec: number }; point: XY }
interface Truth extends DatedFix { receivedAtMs: number; day: string; releaseId: string }
interface Pending { row: PositionRow; forecast: Prediction | null; targetSec: number; issuedAtMs: number; trip: string | undefined; pathIdx: number | null }
interface Stop { platformId: string; sequence: number; pickupAllowed: boolean; arrival: string; departure: string }
interface ScheduleTrip { route_id: string; direction_id: string; trip_headsign: string; block_id: string; stops: Stop[] }
interface Timetable { trips: Record<string, ScheduleTrip> }
interface Passage { occurrence: string; lowerMs: number; upperMs: number }
export function inspectPlan(trace: PlanTrace | undefined, issuedSec: number) {
  let backward = false, duplicateStop = false, inHold = false;
  const holds: number[] = [];
  const knots = trace?.knots ?? [];
  for (const [time, arc] of knots) if (!Number.isFinite(time) || !Number.isFinite(arc)) throw new Error('nonfinite-plan-knot');
  for (let i = 1; i < knots.length; i++) {
    const [t, s] = knots[i], [priorT, priorS] = knots[i - 1];
    if (t < priorT) throw new Error('unordered-plan-knots');
    if (t < issuedSec) continue;
    if (s < priorS - .01) backward = true;
    const stationary = t > priorT && Math.abs(s - priorS) <= .01;
    if (stationary && !inHold) {
      duplicateStop ||= holds.some(hold => Math.abs(hold - s) < 10);
      holds.push(s);
    }
    inHold = stationary || (inHold && t === priorT && Math.abs(s - priorS) <= .01);
  }
  return { backward, duplicateStop };
}
export function eligibility(raw: RawFix, receiptMs: number, isTram: boolean): string | null {
  if (!isTram) return 'not-tram';
  if (!raw.vehicleId || !raw.tripId || raw.atSec === null || !Number.isFinite(raw.atSec)
    || !Number.isFinite(raw.lon) || !Number.isFinite(raw.lat) || Math.abs(raw.lon) > 180 || Math.abs(raw.lat) > 90) return 'invalid-report';
  const age = receiptMs / 1000 - raw.atSec;
  if (age < 0) return 'future-report';
  if (age > protocol.position.maxReportAgeSeconds) return 'stale-report';
  if (inDepot(raw.lon, raw.lat)) return 'depot';
  return null;
}
export function freezeView<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const v of Object.values(value)) freezeView(v);
    Object.freeze(value);
  }
  return value;
}
/** Testable causal boundary. Each invocation supplies only this frame and the
 * derived history ending at this receipt; candidates share no mutable input. */
export function issueFrame(frame: CandidateFrame, candidates: readonly PlannerCandidate[]) {
  const future = (v: { atSec: number | null }) => v.atSec !== null && v.atSec * 1000 > frame.receivedAtMs;
  if (frame.feed?.vehicles.some(future) || frame.feed?.tripUpdates.some(future) ||
    (frame.feed?.headerTs ?? 0) * 1000 > frame.receivedAtMs ||
    frame.observations.some(o => future(o.raw) || (o.previous !== null && future(o.previous.raw)))) throw new Error('future-report-crossed-causal-boundary');
  return candidates.filter(c => c.available).map(candidate => ({ candidate,
    output: candidate.onFrame(freezeView(structuredClone(frame))) }));
}
export function causalFeed(frame: Pick<ReplayFrame, 'feed' | 'updateServiceDates' | 'receivedAtMs'>, day: string) {
  const compact = day.replaceAll('-', '');
  const available = (v: { atSec: number | null }) => v.atSec !== null && v.atSec * 1000 <= frame.receivedAtMs;
  if (frame.updateServiceDates.length !== frame.feed.tripUpdates.length) throw new Error('trip-update-date-inventory-mismatch');
  // Neighboring service windows overlap after midnight. Never expose the
  // next service day's trips to a candidate while scoring calibration.
  const vehicles = frame.feed.vehicles.filter(v => v.startDate === compact && available(v));
  return { ...frame.feed, vehicles,
    tripUpdates: frame.feed.tripUpdates.filter((u, i) => frame.updateServiceDates[i] === compact && available(u)) };
}
function observations(frame: ReplayFrame, engine: Engine, history: Map<string, { latest: DatedFix; previous: DatedFix | null }>, excluded: Record<string, number>, day: string): Observation[] {
  const dayCompact = day.replaceAll('-', '');
  const unique = new Map<string, RawFix>();
  for (const raw of frame.rawVehicles) {
    const reason = eligibility(raw, frame.receivedAtMs, engine.net.routes.get(raw.routeId ?? '')?.type === 0)
      ?? (raw.startDate !== dayCompact ? raw.startDate ? 'other-service-day' : 'unknown-service-day' : null);
    if (reason) { excluded[reason] = (excluded[reason] ?? 0) + 1; continue; }
    const old = unique.get(raw.vehicleId);
    if (!old || raw.atSec! > old.atSec!) unique.set(raw.vehicleId, raw);
  }
  const result: Observation[] = [];
  for (const raw of unique.values()) {
    const dated: DatedFix = { raw: raw as DatedFix['raw'], point: toPlane(raw.lon, raw.lat) };
    const old = history.get(raw.vehicleId);
    if (old && old.latest.raw.atSec > raw.atSec!) { excluded.regressedReport = (excluded.regressedReport ?? 0) + 1; continue; }
    const previous = old?.latest.raw.atSec === raw.atSec ? old.previous : old?.latest ?? null;
    history.set(raw.vehicleId, { latest: dated, previous });
    const trip = engine.index.tripsById.get(raw.tripId!), pattern = trip ? engine.index.patterns[trip.pattern] : null;
    const pathId = trip ? engine.patternPathIds[trip.pattern] : null;
    const pathIndex = pathId ? engine.net.paths.findIndex(p => p.id === pathId && p.route === raw.routeId) : -1;
    const pathIdx = pathIndex >= 0 ? pathIndex : null;
    const projected = pathIdx === null ? null : engine.net.projectOntoPath(pathIdx, dated.point);
    const arc = projected && projected.d <= protocol.arrival.maxProjectionResidualM ? projected.s : null;
    let speedMps: number | null = null, displacement: number | null = null, alongSpeedMps: number | null = null;
    if (previous && previous.raw.tripId === raw.tripId && previous.raw.routeId === raw.routeId) {
      const dt = raw.atSec! - previous.raw.atSec;
      if (dt > 0 && dt <= protocol.position.maxSpeedIntervalSeconds) {
        displacement = dist(dated.point, previous.point);
        speedMps = displacement / dt;
        if (pathIdx !== null && arc !== null) {
          const prior = engine.net.projectOntoPath(pathIdx, previous.point);
          if (prior.d <= protocol.arrival.maxProjectionResidualM) {
            alongSpeedMps = (arc - prior.s) / dt;
            speedMps = Math.abs(alongSpeedMps);
          }
        }
        if (speedMps > protocol.position.maxSpeedMps) { speedMps = null; alongSpeedMps = null; }
      }
    }
    result.push({ ...dated, previous, pathIdx: arc === null ? null : pathIdx, arc, speedMps, alongSpeedMps,
      movement: speedMps === null ? 'unknown' : speedMps >= protocol.position.movingMinSpeedMps && displacement! >= protocol.position.movingMinDisplacementM ? 'moving' : 'standing',
      block: trip?.block ? 'block:' + trip.block : 'vehicle:' + raw.vehicleId, direction: pattern?.direction ?? null });
  }
  return result;
}
function occurrence(day: string, tripId: string, stop: Stop): string { return `${day}|${tripId}|${stop.platformId}|${stop.sequence}`; }
function platformPassages(observed: readonly Observation[], engine: Engine, timetable: Timetable, day: string, found: Map<string, Passage>) {
  for (const o of observed) {
    const prior = o.previous, trip = timetable.trips[o.raw.tripId!];
    if (!prior || !trip || trip.route_id !== o.raw.routeId || o.pathIdx === null || o.arc === null || prior.raw.tripId !== o.raw.tripId) continue;
    const gap = o.raw.atSec - prior.raw.atSec;
    if (gap <= 0 || gap > protocol.arrival.maxPassageBracketSeconds) continue;
    const before = engine.net.projectOntoPath(o.pathIdx, prior.point);
    if (before.d > protocol.arrival.maxProjectionResidualM || o.arc < before.s || (o.arc - before.s) / gap > protocol.position.maxSpeedMps) continue;
    const pathStops = engine.net.stopsOnPath(o.pathIdx);
    // Only a unique physical stop occurrence can be paired. Repeated platform
    // IDs in loop trips need the episode producer's occurrence evidence.
    for (const stop of trip.stops.slice(0, -1)) {
      if (!stop.pickupAllowed || trip.stops.filter(s => s.platformId === stop.platformId).length !== 1) continue;
      const matches = pathStops.filter(s => s.stop.id === stop.platformId);
      const platform = matches.length === 1 ? matches[0] : null;
      if (!platform || !(before.s < platform.s && o.arc >= platform.s)) continue;
      if (dist(prior.point, platform.stop.p) > protocol.arrival.maxPlatformDistanceM || dist(o.point, platform.stop.p) > protocol.arrival.maxPlatformDistanceM) continue;
      const key = occurrence(day, o.raw.tripId!, stop);
      if (!found.has(key)) found.set(key, { occurrence: key, lowerMs: prior.raw.atSec * 1000, upperMs: o.raw.atSec * 1000 });
    }
  }
}
function recordArrivals(frame: ReplayFrame, observed: readonly Observation[], timetable: Timetable, day: string,
  models: Array<{ candidate: PlannerCandidate; output: ReturnType<PlannerCandidate['onFrame']> }>, geometry: ReadonlyMap<string, string>, output: ArrivalRow[]) {
  const push = (o: Observation, trip: ScheduleTrip, stop: Stop, source: 'operator' | 'model', modelVersion: string, predictedAtMs: number, sourceObservedAtMs: number) => {
    if (!stop.pickupAllowed || trip.stops.at(-1)?.sequence === stop.sequence || !Number.isFinite(predictedAtMs) || !Number.isFinite(sourceObservedAtMs)
      || predictedAtMs < frame.receivedAtMs || predictedAtMs >= frame.receivedAtMs + 600_000 || sourceObservedAtMs > frame.receivedAtMs
      || frame.receivedAtMs - sourceObservedAtMs > protocol.arrival.maxSourceAgeSeconds * 1000) return;
    output.push({ occurrence: occurrence(day, o.raw.tripId!, stop), day, platformId: stop.platformId,
      routeId: o.raw.routeId!, direction: Number(trip.direction_id), headsign: trip.trip_headsign, source, modelVersion,
      compatibilityKey: geometry.get(o.raw.routeId!),
      issuedAtMs: frame.receivedAtMs, predictedAtMs, sourceObservedAtMs, lowerMs: null, upperMs: null });
  };
  const groupBy = <T>(rows: readonly T[], keyOf: (row: T) => string) => {
    const grouped = new Map<string, T[]>();
    for (const row of rows) {
      const key = keyOf(row), group = grouped.get(key);
      if (group) group.push(row); else grouped.set(key, [row]);
    }
    return grouped;
  };
  const byTrip = groupBy(frame.operatorArrivals, u => u.tripId);
  const byModel = models.map(({ candidate, output }) => ({ candidate, byVehicle: groupBy(output.arrivals, p => p.vehicle) }));
  for (const o of observed) {
    const trip = timetable.trips[o.raw.tripId!];
    if (!trip || trip.route_id !== o.raw.routeId || !['0', '1'].includes(trip.direction_id) ||
      frame.receivedAtMs / 1000 - o.raw.atSec > protocol.arrival.maxSourceAgeSeconds) continue;
    for (const update of byTrip.get(o.raw.tripId!) ?? []) {
      if ((update.routeId && update.routeId !== trip.route_id) || update.serviceDate !== day.replaceAll('-', '')) continue;
      const possible = trip.stops.filter(s => (update.sequence !== null || update.stopId !== null) &&
        (update.sequence === null || s.sequence === update.sequence) && (update.stopId === null || s.platformId === update.stopId));
      if (possible.length === 1) push(o, trip, possible[0], 'operator', 'operator-gtfs-rt', update.arrivalSec * 1000, update.atSec * 1000);
    }
    for (const { candidate, byVehicle } of byModel) for (const prediction of byVehicle.get(o.raw.vehicleId) ?? []) {
      const possible = trip.stops.filter(s => s.platformId === prediction.platformId);
      if (possible.length === 1) push(o, trip, possible[0], 'model', candidate.modelVersion, prediction.atMs, prediction.sourceObservedAtMs);
    }
  }
}
export function nearestTruth(truth: readonly Truth[], targetSec: number, issuedAtMs: number, trip: string | undefined): Truth | null {
  let lo = 0, hi = truth.length;
  const tolerance = protocol.position.truthToleranceSeconds;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (truth[mid].raw.atSec < targetSec - tolerance) lo = mid + 1; else hi = mid; }
  let best: Truth | null = null;
  for (let i = lo; i < truth.length && truth[i].raw.atSec <= targetSec + tolerance; i++) {
    const row = truth[i];
    if (row.receivedAtMs <= issuedAtMs || row.raw.atSec * 1000 <= issuedAtMs || row.raw.tripId !== trip) continue;
    if (!best || Math.abs(row.raw.atSec - targetSec) < Math.abs(best.raw.atSec - targetSec)) best = row;
  }
  return best;
}
export interface EvaluateOptions { corpus: string; dates: string[]; phase: 'smoke' | 'calibration' | 'holdout'; output: string; root: string; selectedCandidate?: string }
/** Keep timetable-only updates together, without pooling ETA samples across
 * a geometry or platform change on the affected route. No transient indices. */
function routeGeometry(engine: Engine) {
  const paths = new Map<string, Set<string>>();
  for (const [i, p] of engine.net.paths.entries()) {
    const key = JSON.stringify([p.direction, p.edges.map(e => engine.net.edges[e].pts),
      engine.net.stopsOnPath(i).map(({ stop, s }) => [stop.id, stop.p, s])]);
    const route = paths.get(p.route) ?? new Set(); route.add(digest(key)); paths.set(p.route, route);
  }
  return new Map([...paths].map(([route, versions]) => [route, digest([...versions].sort().join('\n'))]));
}
export async function evaluate(options: EvaluateOptions) {
  const cohort = JSON.parse(await readFile(join(options.root, 'docs/recovery-qualification-cohort.json'), 'utf8')) as { cohortId: string; selections: Selection[] };
  const pending = new Map(protocol.position.horizonsSeconds.map(h => [h, [] as Pending[][]]));
  const arrivals = new Map<string, ArrivalRow>(), passages = new Map<string, Passage>();
  const accumulator = new PositionAccumulator(protocol.candidates.filter(c => c.fixedBaseline).map(c => c.id));
  const directory = join(options.output, options.phase === 'smoke' ? 'calibration' : options.phase);
  await mkdir(directory, { recursive: true });
  const name = options.dates.length === 1 ? options.dates[0] : `${options.dates[0]}--${options.dates.at(-1)}`;
  const rowFile = join(directory, name + '.positions.ndjson.gz');
  const temporaryRows = rowFile + '.' + process.pid + '.partial';
  const gzip = createGzip({ level: 1 });
  const rowPipeline = pipeline(gzip, createWriteStream(temporaryRows, { mode: 0o600, flags: 'wx' }));
  // Observe pipeline errors even if they arrive during unrelated corpus I/O.
  rowPipeline.catch(() => {});
  let rowBuffer: string[] = [];
  const writeRows = async () => {
    if (rowBuffer.length) {
      const bytes = rowBuffer.join('\n') + '\n'; rowBuffer = [];
      if (gzip.destroyed) await rowPipeline;
      if (!gzip.write(bytes)) await once(gzip, 'drain');
    }
  };
  const allTruth = new Map<string, Truth[]>(), excluded: Record<string, number> = {}, dayReports: unknown[] = [], files: Record<string, string> = {};
  let candidateStatus: Array<{ id: string; available: boolean; reason: string | null; modelVersion: string }> = [];
  let latestGeometry = new Map<string, string>();
  const nets = new Map<string, Engine['net']>();
  const flush = async (clockMs = Infinity) => {
    for (const queue of pending.values()) {
      let count = 0;
      for (const group of queue) {
        // Any later report within truth tolerance must arrive within the common
        // report-age eligibility bound. Once that bound passes, truth is final.
        if (clockMs <= (group[0].targetSec + protocol.position.truthToleranceSeconds + protocol.position.maxReportAgeSeconds) * 1000) break;
        const first = group[0];
        const truth = nearestTruth(allTruth.get(`${first.row.day}|${first.row.vehicle}`) ?? [], first.targetSec, first.issuedAtMs, first.trip);
        const net = nets.get(first.row.releaseId)!;
        const observedArc = truth && first.pathIdx !== null ? net.projectOntoPath(first.pathIdx, truth.point) : null;
        for (const item of group) {
          if (!item.forecast) continue;
          if (!truth || truth.releaseId !== item.row.releaseId) continue;
          item.row.errorM = dist(item.forecast.point, truth.point); item.row.reason = null;
          if (item.pathIdx !== null && observedArc && observedArc.d <= protocol.arrival.maxProjectionResidualM) {
            const predicted = net.projectOntoPath(item.pathIdx, item.forecast.point);
            if (predicted.d <= protocol.arrival.maxProjectionResidualM) item.row.signedErrorM = predicted.s - observedArc.s;
          }
        }
        const rows = group.map(item => item.row); accumulator.add(rows); rowBuffer.push(...rows.map(r => JSON.stringify(r))); count++;
        if (rowBuffer.length >= 1000) await writeRows();
      }
      queue.splice(0, count);
    }
    if (Number.isFinite(clockMs)) for (const [key, truth] of allTruth) allTruth.set(key, truth.filter(t => t.raw.atSec >= clockMs / 1000 - 400));
  };
  try {
    for (const day of [...options.dates].sort()) {
      const directory = resolve(options.corpus, day), { manifest, frames } = await loadCorpus(directory);
      if (manifest.serviceDate !== day) throw new Error('corpus-date-mismatch');
      if (options.phase !== 'smoke' && (!manifest.complete || !manifest.qualified)) throw new Error('unqualified-or-partial-service-day:' + day);
      const { staticEngine: engine, candidates } = await createCandidates(join(directory, 'release'));
      const geometry = routeGeometry(engine);
      latestGeometry = geometry;
      if (options.selectedCandidate && !candidates.some(c => c.id === options.selectedCandidate && c.available)) throw new Error('frozen-model-unavailable-in-replay');
      nets.set(manifest.releaseId, engine.net);
      candidateStatus = candidates.map(c => ({ id: c.id, available: c.available, reason: c.unavailableReason ?? null, modelVersion: c.modelVersion }));
      const timetable = JSON.parse(execFileSync('python3', [join(options.root, 'scripts/qualification/timetable.py'), join(directory, 'release/source.zip'), day], { encoding: 'utf8', maxBuffer: 100 * 1024 * 1024 })) as Timetable;
      const history = new Map<string, { latest: DatedFix; previous: DatedFix | null }>();
      const seen = new Set<number>(); let accepted = 0;
      for await (const frame of frames) {
        if (!frame.accepted || !frame.fresh || seen.has(frame.headerSec)) continue;
        seen.add(frame.headerSec); accepted++;
        const observed = observations(frame, engine, history, excluded, day);
        // Future-timestamp vehicle and TripUpdate observations are withheld from
        // every candidate, including the restored planner's own tolerant filter.
        const feed = causalFeed(frame, day);
        const results = issueFrame({ day, releaseId: manifest.releaseId, receivedAtMs: frame.receivedAtMs, feed, observations: observed }, candidates);
        for (const o of observed) {
          const key = `${day}|${o.raw.vehicleId}`, rows = allTruth.get(key) ?? [];
          if (!rows.some(r => r.raw.atSec === o.raw.atSec && r.raw.tripId === o.raw.tripId)) rows.push({ raw: { ...o.raw }, point: { ...o.point }, receivedAtMs: frame.receivedAtMs, day, releaseId: manifest.releaseId });
          allTruth.set(key, rows);
        }
        platformPassages(observed, engine, timetable, day, passages);
        const newArrivals: ArrivalRow[] = [];
        recordArrivals(frame, observed, timetable, day, results.filter(r => !options.selectedCandidate || r.candidate.id === options.selectedCandidate), geometry, newArrivals);
        for (const row of newArrivals) {
          const key = `${row.occurrence}|${row.source}|${row.modelVersion}|${horizonOf((row.predictedAtMs-row.issuedAtMs)/1000)}`;
          if (!arrivals.has(key)) arrivals.set(key, row);
        }
        for (const o of observed) {
          const diagnosed = new Map(results.map(({candidate, output}) => {
            const trace = output.traces.get(o.raw.vehicleId), predictions = output.positions.get(o.raw.vehicleId);
            const ruleBaseline = candidate.id === 'last-position-hold' || candidate.id === 'constant-speed';
            if (!ruleBaseline && !trace && [...(predictions?.values() ?? [])].some(p => p.pathIdx !== null)) throw new Error('missing-candidate-plan-trace:' + candidate.id);
            const flags = inspectPlan(trace, frame.receivedAtMs / 1000);
            if (candidate.id === 'constant-speed' && o.arc !== null) flags.backward = [...(predictions?.values() ?? [])].some(p => p.arc !== null && p.arc < o.arc! - .01);
            return [candidate.id, { ...flags, wrongRoute: trace !== undefined && engine.net.paths[trace.pathIdx]?.route !== o.raw.routeId }];
          }));
          for (const horizon of protocol.position.horizonsSeconds) {
            const group: Pending[] = [];
            for (const { candidate, output } of results) {
              const forecast = output.positions.get(o.raw.vehicleId)?.get(horizon) ?? null;
              if (forecast && ![forecast.point.x, forecast.point.y].every(Number.isFinite)) throw new Error('nonfinite-candidate-position:' + candidate.id);
              const regressions = diagnosed.get(candidate.id)!;
              group.push({ row: { key: `${day}|${frame.receiptKey}|${o.raw.vehicleId}|${horizon}`, candidate: candidate.id, modelVersion: candidate.modelVersion,
                day, block: o.block, vehicle: o.raw.vehicleId, route: o.raw.routeId!, releaseId: manifest.releaseId, horizon,
                movement: o.movement, reportAge: frame.receivedAtMs / 1000 - o.raw.atSec, eligible: true, issued: forecast !== null,
                errorM: null, signedErrorM: null, reason: forecast ? 'no-later-raw-gps-within-tolerance' : 'candidate-did-not-issue',
                regressions: { ...regressions, wrongRoute: regressions.wrongRoute || (forecast?.pathIdx != null && engine.net.paths[forecast.pathIdx]?.route !== o.raw.routeId) } },
                forecast: forecast ? structuredClone(forecast) : null, targetSec: frame.receivedAtMs / 1000 + horizon, issuedAtMs: frame.receivedAtMs, trip: o.raw.tripId, pathIdx: o.pathIdx });
            }
            if (group.length) pending.get(horizon)!.push(group);
          }
        }
        await flush(frame.receivedAtMs);
      }
      await flush(); allTruth.clear();
      dayReports.push({ day, frames: manifest.frames.length, acceptedUniqueFreshFrames: accepted, qualified: manifest.qualified,
        reasons: manifest.reasons, freshFeedCoverage: manifest.freshFeedCoverage, tripJoinFraction: manifest.tripJoinFraction, releaseId: manifest.releaseId });
      files[day] = digest(await readFile(join(directory, 'manifest.json')));
    }
    await writeRows(); gzip.end(); await rowPipeline;
    await rename(temporaryRows, rowFile);
  } catch (error) {
    gzip.destroy(); await rowPipeline.catch(() => {});
    throw error;
  }
  for (const arrival of arrivals.values()) {
    const passage = passages.get(arrival.occurrence);
    if (passage) { arrival.lowerMs = passage.lowerMs; arrival.upperMs = passage.upperMs; }
  }
  const positions = accumulator.positions();
  const gates = candidateStatus.map(c => ({ candidate: c.id, result: c.available ? accumulator.gate(c.id, options.phase === 'holdout' && c.id !== options.selectedCandidate ? 'holdout-comparator' : options.phase) : { pass: false, reasons: [c.reason] } }));
  const arrivalMetrics = arrivalReport([...arrivals.values()], cohort.selections, options.phase, latestGeometry);
  const report = { schema: 1, methodVersion: protocol.methodVersion, phase: options.phase,
    qualificationResult: options.phase === 'holdout', dates: options.dates, createdAt: new Date().toISOString(),
    cohortId: cohort.cohortId, corpusManifests: files, days: dayReports, candidates: candidateStatus,
    selectedCandidate: options.selectedCandidate ?? null, positions, positionGates: gates,
    positionSlices: accumulator.positionSlices(), excluded,
    arrivals: arrivalMetrics, observedPlatformPassages: passages.size,
    launch: { pass: false, etaPass: arrivalMetrics.launchSelectionsWithQualifiedETA.length === cohort.selections.length,
      reason: 'historical-waiting qualification is a separate producer gate; all ten frozen selections must also pass it' },
    notes: ['Restored production algorithm, fresh replay state per service day, same pinned release and receipt frames as baselines.',
      'Only the frozen selection can receive a position promotion verdict on holdout. Smoke and calibration never promote.',
      'Truth is a subsequent raw GPS observation within +/-5s; signed same-route arc error is secondary.',
      'Platform passage uncertainty is the whole observed crossing bracket; ETA errors use its worst endpoint.',
      'Repeated/ambiguous platform occurrences remain ungradable until occurrence evidence is available.'] };
  const publish = async (suffix: string, body: string) => {
    const path = join(directory, name + suffix), tmp = `${path}.${process.pid}.partial`;
    await writeFile(tmp, body, { mode: 0o600, flag: 'wx' });
    await rename(tmp, path);
  };
  await publish('.arrivals.ndjson', [...arrivals.values()].map(r => JSON.stringify(r)).join('\n') + '\n');
  const markdown = [`${options.phase.toUpperCase()} — ${options.dates.join(', ')}`, '',
    options.phase === 'smoke' ? 'Partial corpus smoke test. NOT a qualification result.' : 'Frozen protocol; promotion gates reported independently.', '',
    '| Comparator | Horizon | Eligible | Graded | Ungradable | MAE m | p95 m |', '| --- | ---: | ---: | ---: | ---: | ---: | ---: |',
    ...positions.map(p => `| ${p.candidate} | ${p.horizon}s | ${p.eligible} | ${p.graded} | ${p.ungradable} | ${p.maeM?.toFixed(2) ?? 'unknown'} | ${p.p95M?.toFixed(2) ?? 'unknown'} |`), '',
    `Observed bounded platform passages: ${passages.size}. Frozen launch selections: ${cohort.selections.length}.`,
    ...candidateStatus.filter(c => !c.available).map(c => `${c.id}: ${c.reason}`),
    `Frozen selections with qualified ETA: ${arrivalMetrics.launchSelectionsWithQualifiedETA.length}/${cohort.selections.length}.`,
    'ETA and launch gates remain separate from position performance.', ''].join('\n');
  await publish('.md', markdown);
  await publish('.json', JSON.stringify(report, null, 2) + '\n');
  return report;
}
