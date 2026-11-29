import { createWriteStream } from 'node:fs';
import { once } from 'node:events';
import { pipeline } from 'node:stream/promises';
import { createGzip } from 'node:zlib';
import { PositionAccumulator } from './accumulator';
import { appendFile, readFile, writeFile, mkdir, rename, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import type { RawFix } from '../../worker/twin/feed-decode';
import { dist, toPlane, type XY } from '../../shared/motion/geo';
import { adaptCarry, createCandidates, loadCandidateRelease, type CandidateFrame, type Observation, type PlannerCarry, type PlannerCandidate, type PlanTrace, type Prediction } from './candidates';
import { loadCorpus, loadWarmup, digest, incompleteFrameAudit, withoutIncompleteFrames, type ReplayFrame, type CorpusManifest } from './corpus';
import { CohortTally } from './cohort';
import { bindingLines, cohortTable, horizonTable, type HorizonRow } from './report-tables';
import type { PositionRow } from './metrics';
import { ArrivalAccumulator, ArrivalCalls, recordPassage, type Passage, type Selection, type Timetable } from './arrivals';
import { ARRIVAL_METHOD_VERSIONS } from '../../shared/city/arrival-evidence';
import {
  FORECAST_METHOD, FORECAST_HORIZONS, FORECAST_TRUTH_TOLERANCE_MS, FORECAST_REPORT_MAX_AGE_MS,
  forecastMovement, forecastMaturesAt, nearestForecastTruth, forecastReportExclusion, forecastTargetAt,
} from '../../shared/forecast-measurement';
import { benchmarkFrames, benchmarkManifest } from './benchmark';
import protocol from './protocol.json';
import type { Engine } from '../../worker/twin/engine';
import { forecastPathArc } from '../../worker/twin/forecast-measure';

interface DatedFix { raw: RawFix & { atSec: number }; point: XY }
type FrameClock = { receivedAtMs: number; accepted: boolean; fresh: boolean };
type TickPlannerAudit = { edges: number; dwells: number; waits: number; finals: number; serviceMatched: number };
interface Truth extends DatedFix { observedAtMs: number; receivedAtMs: number; releaseId: string }
interface Pending { row: PositionRow; forecast: Prediction | null; targetAtMs: number; issuedAtMs: number; trip: string | undefined; pathIdx: number | null }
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
  return isTram ? forecastReportExclusion(raw, receiptMs) : 'not-tram';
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
  const view = freezeView(frame);
  return candidates.filter(c => c.available).map(candidate => ({ candidate,
    output: candidate.onFrame(Object.freeze({ ...view })) }));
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
function observations(frame: ReplayFrame, engine: Engine, history: Map<string, { latest: DatedFix; previous: DatedFix | null }>, excluded: Record<string, number>, day: string, pathIndices: ReadonlyMap<string, number>, releaseId: string) {
  const dayCompact = day.replaceAll('-', '');
  const unique = new Map<string, RawFix>();
  for (const raw of frame.rawVehicles) {
    const reason = eligibility(raw, frame.receivedAtMs, engine.net.routes.get(raw.routeId ?? '')?.type === 0)
      ?? (raw.startDate !== dayCompact ? raw.startDate ? 'other-service-day' : 'unknown-service-day' : null);
    if (reason) { excluded[reason] = (excluded[reason] ?? 0) + 1; continue; }
    const old = unique.get(raw.vehicleId);
    if (!old || raw.atSec! > old.atSec!) unique.set(raw.vehicleId, raw);
  }
  const result: Observation[] = [], truth: Truth[] = [];
  for (const raw of unique.values()) {
    const dated: DatedFix = { raw: raw as DatedFix['raw'], point: toPlane(raw.lon, raw.lat) };
    truth.push({ ...dated, receivedAtMs: frame.receivedAtMs, observedAtMs: raw.atSec! * 1000, releaseId });
    const old = history.get(raw.vehicleId);
    if (old && old.latest.raw.atSec > raw.atSec!) { excluded.regressedReport = (excluded.regressedReport ?? 0) + 1; continue; }
    const previous = old?.latest.raw.atSec === raw.atSec ? old.previous : old?.latest ?? null;
    if (old?.latest.raw.atSec !== raw.atSec) history.set(raw.vehicleId, { latest: dated, previous });
    const trip = engine.index.tripsById.get(raw.tripId!), pattern = trip ? engine.index.patterns[trip.pattern] : null;
    const pathId = trip ? engine.patternPathIds[trip.pattern] : null;
    const pathIdx = pathId ? pathIndices.get(pathId) ?? null : null;
    const arc = pathIdx === null ? null : forecastPathArc(engine.net, pathIdx, dated.point);
    let speedMps: number | null = null, alongSpeedMps: number | null = null;
    let movement: Observation['movement'] = 'unknown';
    if (previous && previous.raw.tripId === raw.tripId) {
      const dt = raw.atSec! - previous.raw.atSec;
      const prior = pathIdx !== null && arc !== null ? forecastPathArc(engine.net, pathIdx, previous.point) : null;
      const alongM = prior !== null ? arc! - prior : null;
      movement = forecastMovement(dated.point, previous.point, dt, alongM);
      if (movement !== 'unknown') {
        // Preserve the fixed constant-speed baseline's signed velocity policy.
        alongSpeedMps = alongM === null ? null : alongM / dt;
        speedMps = alongSpeedMps === null ? dist(dated.point, previous.point) / dt : Math.abs(alongSpeedMps);
        if (speedMps > 35) { speedMps = null; alongSpeedMps = null; }
      }
    }
    result.push({ ...dated, previous, pathIdx: arc === null ? null : pathIdx, arc, speedMps, alongSpeedMps, movement,
      block: trip?.block ? 'block:' + trip.block : 'vehicle:' + raw.vehicleId, direction: pattern?.direction ?? null });
  }
  return { observed: result, truth };
}
export function nearestTruth(truth: readonly Truth[], targetMs: number, issuedAtMs: number, trip: string | undefined, route: string, releaseId: string): Truth | null {
  return nearestForecastTruth(truth.filter(t => t.raw.tripId === trip && t.raw.routeId === route && t.releaseId === releaseId), issuedAtMs, targetMs);
}
export interface EvaluateOptions {
  corpus: string; dates: string[]; warmupDates?: string[]; phase: 'smoke' | 'calibration' | 'holdout' | 'benchmark';
  output: string; root: string; release: string; selectedCandidate?: string; benchmark?: { sourceDay: string; blocks: number };
}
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
  const start = process.hrtime.bigint(), cpuStart = process.cpuUsage();
  const cohort = JSON.parse(await readFile(join(options.root, 'docs/recovery-qualification-cohort.json'), 'utf8')) as { cohortId: string; selections: Array<Selection & { place?: string }> };
  const fallback = loadCandidateRelease(options.release);
  let lastLoaded = fallback;
  const used = new Map<string, typeof fallback.pin>();
  let previousPhysical: string | null = null;
  const days = [...new Set([...(options.warmupDates ?? []), ...options.dates])].sort();
  const scoring = new Set(options.dates);
  const benchmark = options.phase === 'benchmark' ? options.benchmark : undefined;
  // D8: the protocol's warm-up days come from warm-up manifests, never seals,
  // and are never scored. Earlier calibration days replay their own seals.
  const protocolWarmup = new Set<string>(protocol.warmup.dates);
  const warmupInput = (day: string) => !benchmark && !scoring.has(day) && protocolWarmup.has(day);
  const corpusDir = (day: string) => warmupInput(day) ? resolve(options.corpus, 'warmup', day) : resolve(options.corpus, benchmark?.sourceDay ?? day);
  const meta = await Promise.all(days.map(async day => {
    const path = join(corpusDir(day), 'manifest.json');
    let m: { frames: FrameClock[] };
    try { m = JSON.parse(await readFile(path, 'utf8')); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error((warmupInput(day) ? 'warmup-manifest-missing:' : 'corpus-manifest-missing:') + day); throw error; }
    // A warm-up manifest lists only accepted fresh frames (the loader re-checks).
    if (warmupInput(day)) return { frames: m.frames.map(f => ({ ...f, accepted: true, fresh: true })) };
    const sealed = withoutIncompleteFrames(m as CorpusManifest);
    return benchmark ? benchmarkManifest(sealed, day, benchmark.blocks) : sealed;
  }));
  const usable = (m: { frames: readonly FrameClock[] }) => m.frames.filter(f => f.accepted && f.fresh).reduce((min, f) => Math.min(min, f.receivedAtMs), Infinity);
  const pending = new Map(FORECAST_HORIZONS.map(h => [h, [] as Pending[][]]));
  const arrivals = new ArrivalAccumulator(cohort.selections);
  let passageCount = 0;
  // C-2: one learned state per comparator for the whole run, from the first
  // replayed receipt. Nothing is reset at a day boundary.
  let priors = new Map<string, PlannerCarry>();
  let episodeEpochMs = usable(meta[0]) - FORECAST_REPORT_MAX_AGE_MS;
  let previousGraph: string | null = null;
  const cohortTally = new CohortTally(cohort.selections);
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
  const arrivalFile = join(directory, name + '.arrivals.ndjson');
  const temporaryArrivals = arrivalFile + '.' + process.pid + '.partial';
  await writeFile(temporaryArrivals, '', { mode: 0o600, flag: 'wx' });
  const writeRows = async () => {
    if (rowBuffer.length) {
      const bytes = rowBuffer.join('\n') + '\n'; rowBuffer = [];
      if (gzip.destroyed) await rowPipeline;
      if (!gzip.write(bytes)) await once(gzip, 'drain');
    }
  };
  const allTruth = new Map<string, Truth[]>(), excluded: Record<string, number> = {}, dayReports: unknown[] = [], files: Record<string, string> = {};
  let candidateStatus: Array<{ id: string; available: boolean; modelVersion: string }> = [];
  let latestGeometry = new Map<string, string>();
  let net = fallback.net;
  const flush = async (clockMs = Infinity) => {
    for (const queue of pending.values()) {
      let count = 0;
      for (const group of queue) {
        // Any later report within truth tolerance must arrive within the common
        // report-age eligibility bound. Once that bound passes, truth is final.
        const first = group[0];
        if (clockMs <= forecastMaturesAt(first.targetAtMs)) break;
        const truth = nearestTruth(allTruth.get(first.row.vehicle) ?? [], first.targetAtMs, first.issuedAtMs,
          first.trip, first.row.route, first.row.releaseId);
        const observedArc = truth && first.pathIdx !== null ? forecastPathArc(net, first.pathIdx, truth.point) : null;
        const projections = new Map<string, number | null>();
        for (const item of group) {
          if (!item.forecast) continue;
          if (!truth || truth.releaseId !== item.row.releaseId) continue;
          item.row.errorM = dist(item.forecast.point, truth.point); item.row.reason = null;
          if (item.pathIdx !== null && observedArc !== null) {
            const { x, y } = item.forecast.point, key = `${x}|${y}`;
            if (!projections.has(key)) {
              projections.set(key, forecastPathArc(net, item.pathIdx, item.forecast.point));
            }
            const predicted = projections.get(key);
            if (predicted != null) item.row.signedErrorM = predicted - observedArc;
          }
        }
        const rows = group.map(item => item.row); accumulator.add(rows); rowBuffer.push(...rows.map(r => JSON.stringify(r))); count++;
        if (rowBuffer.length >= 1000) await writeRows();
      }
      queue.splice(0, count);
    }
    if (Number.isFinite(clockMs)) for (const [key, truth] of allTruth) {
      // Enough history for anything not yet mature, including at cutoff.
      const kept = truth.filter(t => t.observedAtMs >= clockMs - forecastMaturesAt(FORECAST_TRUTH_TOLERANCE_MS));
      if (kept.length) allTruth.set(key, kept); else allTruth.delete(key);
    }
  };
  try {
    for (const [i, day] of days.entries()) {
      const directory = corpusDir(day), score = scoring.has(day), passages = new Map<string, Passage>();
      let manifest: { serviceDate: string; frames: FrameClock[] }, frames: AsyncIterable<ReplayFrame>;
      let loaded = fallback, input: Record<string, unknown>;
      if (warmupInput(day)) {
        const warm = await loadWarmup(directory);
        manifest = warm.manifest; frames = warm.frames;
        if (manifest.serviceDate !== day) throw new Error('corpus-date-mismatch');
        // Raw feed recordings carry no release; the day must belong to the
        // static feed the fallback release was built from (D8: no forcing).
        if (warm.manifest.release.sourceZipSha256 !== fallback.pin.sourceZipSha256 || warm.manifest.release.feedVersion !== fallback.manifest.feedVersion)
          throw new Error('warmup-release-does-not-match-replay-release:' + day);
        input = { kind: 'warmup-v1', recordedReleaseId: null, frames: warm.manifest.frameCount, receiptClock: warm.manifest.receiptClock,
          excluded: warm.manifest.excluded, window: warm.manifest.window, framesDigest: warm.manifest.framesDigest };
      } else {
        const verified = await loadCorpus(directory);
        const sealed = benchmark ? benchmarkManifest(verified.manifest, day, benchmark.blocks) : verified.manifest;
        manifest = sealed;
        frames = benchmark ? benchmarkFrames(verified.frames, verified.manifest, day, benchmark.blocks) : verified.frames;
        if (sealed.serviceDate !== day) throw new Error('corpus-date-mismatch');
        if (options.phase === 'calibration' || options.phase === 'holdout') {
          if (!sealed.complete || !sealed.qualified) throw new Error('unqualified-or-partial-service-day:' + day);
        }
        if (verified.hasObservationRelease) {
          const known = fallback.pin.releaseId === sealed.releaseId ? fallback : lastLoaded.pin.releaseId === sealed.releaseId ? lastLoaded : undefined;
          const descriptor = sealed.releaseArtifacts.find(a => a.file === 'release/transit-release.json')!;
          const previous = known?.pin ?? used.get(sealed.releaseId);
          if (previous && previous.descriptorSha256 !== descriptor.sha256) throw new Error('replay-release-id-conflict:' + day);
          loaded = known ?? loadCandidateRelease(join(directory, 'release'), true);
          lastLoaded = loaded;
        }
        if (sealed.sourceZipSha256 !== loaded.pin.sourceZipSha256 || sealed.feedVersion !== loaded.manifest.feedVersion ||
            (!verified.hasObservationRelease && sealed.releaseArtifacts.find(a => a.file === 'release/zet-network.json')?.sha256 !== loaded.pin.networkSha256))
          throw new Error('replay-release-does-not-match-corpus-source:' + day);
        input = { kind: 'seal', recordedReleaseId: sealed.releaseId, frames: sealed.frames.length, qualified: sealed.qualified,
          reasons: sealed.reasons, freshFeedCoverage: sealed.freshFeedCoverage, tripJoinFraction: sealed.tripJoinFraction,
          incompleteFrames: incompleteFrameAudit(sealed) };
      }
      net = loaded.net;
      used.set(loaded.pin.releaseId, loaded.pin);
      const change = { graph: previousGraph !== null && previousGraph !== loaded.net.graphHash,
        physical: previousPhysical !== null && previousPhysical !== loaded.physicalKey };
      if (change.graph || change.physical) priors = new Map([...priors].map(([id, carry]) => [id, adaptCarry(carry, change)]));
      previousPhysical = loaded.physicalKey;
      previousGraph = loaded.net.graphHash;
      const firstReceipt = usable(manifest);
      if (!Number.isFinite(firstReceipt)) throw new Error('no-accepted-receipt-frames:' + day);
      if (change.physical) episodeEpochMs = firstReceipt - FORECAST_REPORT_MAX_AGE_MS;
      const { staticEngine: engine, candidates, restored, corrected, defaultsOnly, learning } = createCandidates(loaded,
        JSON.parse(await readFile(join(directory, 'release/stop-dwell-overrides.json'), 'utf8')),
        { firstReceiptMs: firstReceipt, carryBeforeMs: meta[i + 1] ? usable(meta[i + 1]) : Infinity, priors, episodeEpochMs, score });
      const geometry = routeGeometry(engine);
      const pathIndices = new Map(engine.net.paths.map((p, i) => [p.id, i]));
      latestGeometry = geometry;
      if (options.selectedCandidate && !candidates.some(c => c.id === options.selectedCandidate && c.available)) throw new Error('frozen-model-unavailable-in-replay');
      candidateStatus = candidates.map(c => ({ id: c.id, available: c.available, modelVersion: c.modelVersion }));
      arrivals.registerModel(ARRIVAL_METHOD_VERSIONS.model);
      for (const candidate of [...corrected, defaultsOnly]) arrivals.registerModel(candidate.modelVersion);
      const timetable = score ? JSON.parse(execFileSync('python3', [join(options.root, 'scripts/qualification/timetable.py'), join(directory, 'release/source.zip'), day], { encoding: 'utf8', maxBuffer: 100 * 1024 * 1024 })) as Timetable : null;
      const calls = timetable ? new ArrivalCalls(timetable, day, geometry) : null;
      const history = new Map<string, { latest: DatedFix; previous: DatedFix | null }>();
      const seen = new Set<number>(); let accepted = 0;
      for await (const frame of frames) {
        if (!frame.accepted || !frame.fresh || seen.has(frame.headerSec)) continue;
        seen.add(frame.headerSec); accepted++;
        // Long calibration and holdout replays report progress on stderr.
        if (accepted % 1000 === 0) process.stderr.write(`${day} ${score ? 'scored' : 'warm-up'}: ${accepted} frames, ${(Number(process.hrtime.bigint() - start) / 1e9).toFixed(0)} s\n`);
        const { observed, truth } = score ? observations(frame, engine, history, excluded, day, pathIndices, loaded.pin.releaseId)
          : { observed: [], truth: [] };
        // Strictly withhold future clocks and foreign service dates before any
        // comparator runs. Never let the fixed baselines see a later fix.
        const feed = causalFeed(frame, day);
        // Warm-up and earlier calibration days teach every learning comparator;
        // stateless comparators have nothing to carry and are not run.
        const results = issueFrame({ day, releaseId: loaded.pin.releaseId, receivedAtMs: frame.receivedAtMs, feed, observations: observed }, score ? candidates : learning);
        if (!score) continue;
        for (const report of truth) {
          const key = report.raw.vehicleId, rows = allTruth.get(key) ?? [];
          if (!rows.some(r => r.observedAtMs === report.observedAtMs && r.raw.tripId === report.raw.tripId && r.raw.routeId === report.raw.routeId))
            rows.push(report);
          allTruth.set(key, rows);
        }
        for (const { candidate, output } of results) {
          for (const final of output.passages) { recordPassage(final, passages); cohortTally.add(day, final); }
          calls?.record(output.arrivals, candidate === restored ? ARRIVAL_METHOD_VERSIONS.model : candidate.modelVersion,
            frame.receivedAtMs, frame.headerSec * 1000, candidate === restored, true, row => arrivals.add(row));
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
          for (const horizon of FORECAST_HORIZONS) {
            const group: Pending[] = [];
            for (const { candidate, output } of results) {
              const forecast = output.positions.get(o.raw.vehicleId)?.get(horizon) ?? null;
              if (forecast && ![forecast.point.x, forecast.point.y].every(Number.isFinite)) throw new Error('nonfinite-candidate-position:' + candidate.id);
              const regressions = diagnosed.get(candidate.id)!;
              group.push({ row: { key: `${day}|${frame.receivedAtMs}|${frame.headerSec}|${o.raw.vehicleId}|${horizon}`, candidate: candidate.id, modelVersion: candidate.modelVersion,
                day, block: o.block, vehicle: o.raw.vehicleId, route: o.raw.routeId!, releaseId: loaded.pin.releaseId, horizon,
                movement: o.movement, reportAge: frame.receivedAtMs / 1000 - o.raw.atSec, eligible: true, issued: forecast !== null,
                errorM: null, signedErrorM: null, reason: forecast ? 'no-later-raw-gps-within-tolerance' : 'candidate-did-not-issue',
                regressions: { ...regressions, wrongRoute: regressions.wrongRoute || (forecast?.pathIdx != null && engine.net.paths[forecast.pathIdx]?.route !== o.raw.routeId) } },
                forecast, targetAtMs: forecastTargetAt(frame.receivedAtMs, horizon), issuedAtMs: frame.receivedAtMs, trip: o.raw.tripId, pathIdx: o.pathIdx });
            }
            if (group.length) pending.get(horizon)!.push(group);
          }
        }
        await flush(frame.receivedAtMs);
      }
      const audit = Object.fromEntries(learning.map(planner => [planner.id, { ...planner.audit }]));
      const next = new Map<string, PlannerCarry>();
      for (const planner of learning) {
        const carry = planner.finish(final => { recordPassage(final, passages); cohortTally.add(day, final); });
        if (carry) next.set(planner.id, carry);
      }
      defaultsOnly.finish(() => {});
      priors = next;
      if (score) {
        cohortTally.finishDay(day, passages);
        await flush(); allTruth.clear();
        passageCount += [...passages.values()].filter(p => !p.ambiguous).length;
        let buffer: string[] = [];
        for (const row of arrivals.finishDay(passages)) {
          buffer.push(JSON.stringify(row));
          if (buffer.length === 1024) {
            await appendFile(temporaryArrivals, buffer.join('\n') + '\n');
            buffer = [];
          }
        }
        if (buffer.length) await appendFile(temporaryArrivals, buffer.join('\n') + '\n');
      }
      dayReports.push({ day, warmup: !score, protocolWarmup: warmupInput(day), ...input, acceptedUniqueFreshFrames: accepted,
        replayReleaseId: loaded.pin.releaseId, learning: audit,
        carriedInto: meta[i + 1] ? days[i + 1] : null, carryBeforeMs: meta[i + 1] ? usable(meta[i + 1]) : null });
      files[day] = digest(await readFile(join(directory, 'manifest.json')));
    }
    await writeRows(); gzip.end(); await rowPipeline;
    await rename(temporaryRows, rowFile);
    await rename(temporaryArrivals, arrivalFile);
  } catch (error) {
    gzip.destroy(); await rowPipeline.catch(() => {});
    await Promise.all([rm(temporaryRows, { force: true }), rm(temporaryArrivals, { force: true })]);
    throw error;
  }
  const positions = accumulator.positions();
  const gates = candidateStatus.map(c => ({ candidate: c.id, result: accumulator.gate(c.id, options.phase === 'holdout' && c.id !== options.selectedCandidate ? 'holdout-comparator' : options.phase) }));
  const selectedModel = options.selectedCandidate === 'restored-planner' ? ARRIVAL_METHOD_VERSIONS.model :
    candidateStatus.find(c => c.id === options.selectedCandidate)?.modelVersion;
  const arrivalMetrics = arrivals.report(options.phase, latestGeometry, selectedModel);
  const roles = protocol.candidates.filter(c => candidateStatus.some(s => s.id === c.id && s.available))
    .map(c => ({ id: c.id, role: c.fixedBaseline ? 'fixed baseline' : c.reportedOnly ? 'reported' : 'candidate' }));
  const positionHorizons = Object.fromEntries(FORECAST_HORIZONS.map(h => [h, accumulator.horizonReport(h, roles, options.phase)]));
  const cohortQualification = cohortTally.report();
  const warmupDays = dayReports.filter((d): d is { day: string; warmup: true } => (d as { warmup: boolean }).warmup).map(d => d.day);
  const report = { schema: 2, benchmark: benchmark ?? null, methodVersion: FORECAST_METHOD, phase: options.phase,
    qualificationResult: options.phase === 'holdout', dates: options.dates, createdAt: new Date().toISOString(),
    cohortId: cohort.cohortId, replayReleases: [...used.values()], corpusManifests: files, days: dayReports, candidates: candidateStatus,
    selectedCandidate: options.selectedCandidate ?? null,
    warmup: { protocolDates: protocol.warmup.dates, replayedUnscored: warmupDays, scored: false, decision: protocol.decisions.D8 },
    lifecycle: protocol.lifecycle, decisions: protocol.decisions,
    positionHorizons, positions, positionGates: gates, cohortQualification,
    positionSlices: accumulator.positionSlices(), excluded,
    runtime: { replayWallSeconds: Number(process.hrtime.bigint() - start) / 1e9, cpuMicroseconds: process.cpuUsage(cpuStart),
      peakProcessRssKiB: process.resourceUsage().maxRSS },
    arrivals: arrivalMetrics, observedPlatformPassages: passageCount,
    launch: { pass: false, etaPass: arrivalMetrics.launchSelectionsWithQualifiedETA.length === cohort.selections.length,
      reason: 'historical-waiting qualification is a separate producer gate; all ten frozen selections must also pass it' },
    notes: ['All comparators replay the reported per-day release at recorded receipt, with independent tick and learner state.',
      'Learning comparators carry their learned tables across every replayed day from the first warm-up receipt; none is reset per day. Warm-up days are never scored.',
      'The defaults-only comparator is reported, never a fixed baseline and never promoted.',
      'Residual difference: every learned table, cruise included, starts empty at the first warm-up receipt for every comparator, whereas production keeps its long-run cruise table at the baseline activation.',
      'Only the frozen selection can receive a position promotion verdict on holdout. Smoke and calibration never promote.',
      'D3 receipt-based replay uses exact wire GPS, all accepted fresh unique frames, and no out-of-day truth.',
      'ETA truth is a D2R bounded platform passage from the restored matcher only. Bounds are scored at their worst endpoint.',
      'All shadow issuances enter age distributions; the ETA gate uses the earliest live-fresh issuance per occurrence and cohort.',
      'Issue age is zero at receipt in this replay. Real publication and polling latency cannot improve these freshness shares.'] };
  const publish = async (suffix: string, body: string) => {
    const path = join(directory, name + suffix), tmp = `${path}.${process.pid}.partial`;
    await writeFile(tmp, body, { mode: 0o600, flag: 'wx' });
    await rename(tmp, path);
  };
  const markdown = [`${options.phase.toUpperCase()} — ${options.dates.join(', ')}`, '',
    options.phase === 'smoke' ? 'Partial corpus smoke test. NOT a qualification result.' : options.phase === 'benchmark' ? 'Simulated load; no qualification evidence.' : 'Qualification protocol; promotion gates reported independently.', '',
    ...(benchmark ? [`Synthetic input: ${benchmark.sourceDay} excerpt, ${benchmark.blocks} block(s) per day.`, ''] : []),
    ...[...used.values()].map(pin => `Replay release: \`${pin.releaseId}\` (descriptor SHA-256 \`${pin.descriptorSha256}\`).`), '',
    '## Learned state and warm-up', '',
    protocol.lifecycle, '',
    `Protocol warm-up days (decision D8, never scored): ${protocol.warmup.dates.join(', ')}. Replayed unscored in this run: ${warmupDays.length ? warmupDays.join(', ') : 'none'}.`, '',
    '| Day | Scored | Input | Frames replayed | Incomplete frames excluded (source seal) | Clocks | Restored lessons: edges / dwells / node waits | Episodes finalized (service-matched), first candidate | Carried into |',
    '| --- | --- | --- | ---: | ---: | --- | ---: | ---: | --- |',
    ...(dayReports as Array<Record<string, unknown>>).map(d => {
      const learned = d.learning as Record<string, TickPlannerAudit>, r = learned['restored-planner'], c = Object.entries(learned).find(([id]) => id !== 'restored-planner')?.[1];
      const clocks = d.receiptClock ? Object.entries(d.receiptClock as Record<string, number>).map(([k, n]) => `${k} ${n}`).join(', ') : 'receipt';
      const incomplete = d.incompleteFrames as ReturnType<typeof incompleteFrameAudit> | undefined;
      const skipped = incomplete ? `${incomplete.count}${incomplete.share === null ? '' : ` (${(100 * incomplete.share).toFixed(3)} %)`}` : '—';
      return `| ${d.day} | ${d.warmup ? 'no' : 'yes'} | ${d.kind}${d.recordedReleaseId ? ` (recorded ${d.recordedReleaseId})` : ''} | ${d.acceptedUniqueFreshFrames} | ${skipped} | ${clocks} | ` +
        `${r ? `${r.edges} / ${r.dwells} / ${r.waits}` : '—'} | ${c ? `${c.finals} (${c.serviceMatched})` : '—'} | ${d.carriedInto ?? '—'} |`;
    }), '',
    '## Positions by horizon (C-11)', '',
    ...FORECAST_HORIZONS.flatMap(h => horizonTable(h, positionHorizons[h] as HorizonRow[])),
    'Binding gates at 30 s (not-holdout always applies outside holdout):', '',
    ...bindingLines(positionHorizons[30] as HorizonRow[]), '',
    '## Launch cohort qualification (C-3)', '',
    'Restored matcher D2R stop visits at each frozen selection\'s platform, route and direction. ETA truth also needs one unambiguous expected occurrence.', '',
    ...cohortQualification.days.flatMap(d => cohortTable(d.day, d.selections)),
    ...(cohortQualification.days.length > 1 ? cohortTable('All scored days', cohortQualification.total) : []),
    '## All eligible tram forecasts', '',
    '| Comparator | Horizon | Eligible | Graded | Ungradable | MAE m | p95 m |', '| --- | ---: | ---: | ---: | ---: | ---: | ---: |',
    ...positions.map(p => `| ${p.candidate} | ${p.horizon}s | ${p.eligible} | ${p.graded} | ${p.ungradable} | ${p.maeM?.toFixed(2) ?? 'unknown'} | ${p.p95M?.toFixed(2) ?? 'unknown'} |`), '',
    '## Arrivals', '',
    `Observed bounded platform passages: ${passageCount}. Frozen launch selections: ${cohort.selections.length}.`,
    `Frozen selections with qualified ETA: ${arrivalMetrics.launchSelectionsWithQualifiedETA.length}/${cohort.selections.length}.`, '',
    '| Scope / source / horizon | Model or method | Issuances | Live eligible | Vehicle age p50 / p90 s | Source age p50 / p90 s | Shadow / live pairs |',
    '| --- | --- | ---: | ---: | ---: | ---: | ---: |',
    ...arrivalMetrics.bySourceHorizon.map(c => {
      const f = c.freshness;
      return `| ${c.key.replaceAll('|', ' / ')} | ${c.modelVersion} | ${f.issued} | ${f.liveEligibleShare === null ? 'unknown' : `${f.liveEligible} (${(100 * f.liveEligibleShare).toFixed(1)}%)`} | ${f.vehicleAgeSeconds.p50 ?? '—'} / ${f.vehicleAgeSeconds.p90 ?? '—'} | ${f.sourceAgeSeconds.p50 ?? '—'} / ${f.sourceAgeSeconds.p90 ?? '—'} | ${c.paired} / ${c.live.paired} |`;
    }), '',
    `Replay wall time: ${report.runtime.replayWallSeconds.toFixed(1)} s; peak Node RSS: ${(report.runtime.peakProcessRssKiB / 1024).toFixed(0)} MiB.`, '',
    'Full source and vehicle age histograms are in JSON for each cohort. ETA and launch gates remain separate from position performance.', ''].join('\n');
  await publish('.md', markdown);
  await publish('.json', JSON.stringify(report, null, 2) + '\n');
  return report;
}
