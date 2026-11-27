// Source-report extraction. No planner positions, clock fallbacks or raw IDs
// belong here. The owner supplies an opaque stream key and resolved service
// context; this small checkpoint is PRIVATE processing state, never a report.
import {
  epochsCompatible, validateTransitEpisode, type ObservationEpoch, type TimeBounds,
  type TransitEpisode, type TransitMode, type TransitDirection, type StopVisit,
} from '../transit-observations';
import { DEAD_ZONE_M } from './speed';

export const EPISODE_METHOD = 'transit-episodes-v1';
export const BLOCKAGE_SEC = 300;
export const SOURCE_GAP_MS = 60_000;

/** Structurally matches D1 CrossingIndex; unresolved approaches stay unknown. */
export interface CrossingTraversal {
  crossingId: string;
  approachId: string | null;
  entryS: number;
  stopLineS: number;
  exitS: number;
}
export interface CrossingTraversalLookup {
  traversalsOnPath(pathIdx: number): readonly CrossingTraversal[];
  traversalAt(pathIdx: number, alongM: number): CrossingTraversal | null;
  traversalsBetween(pathIdx: number, fromM: number, toM: number): readonly CrossingTraversal[];
}
export interface PlatformWindow {
  platformId: string;
  stopOccurrence: number | null;
  entryS: number;
  exitS: number;
  terminal: StopVisit['terminal'];
  pickupAllowed: boolean | null;
}
export interface EpisodeContext {
  /** Opaque run identity, changed on trip/service-date/pattern changes. */
  runKey: string;
  mode: TransitMode | null;
  routeId: string;
  direction: TransitDirection | null;
  serviceDate: string | null;
  /** COHORT service spell, shared by consecutive vehicles, not a trip ID. */
  serviceSpellId: string;
  epoch: ObservationEpoch;
  serviceMatched: boolean;
  revenue: boolean | null;
  depot: boolean;
  pathIdx: number;
  platforms: readonly PlatformWindow[];
}
export interface EpisodeReport {
  sourceAtMs: number;
  receivedAtMs: number;
  alongM: number;
  context: EpisodeContext;
}
interface VisitWindow {
  key: string;
  entryS: number;
  exitS: number;
  stop: PlatformWindow | null;
  crossing: CrossingTraversal | null;
}
interface PendingVisit {
  window: VisitWindow;
  ordinal: number;
  entry: TimeBounds | null;
  firstAtMs: number;
  lastAtMs: number;
  observations: number;
  maxGapMs: number;
  stationaryMs: number;
  uncertain: boolean;
}
export interface EpisodeCheckpoint {
  version: 1;
  cursorMs: number;
  sequence: number;
  previous: EpisodeReport | null;
  pending: PendingVisit[];
  /** Highest observed arc in this run. Prevents GPS backtracking from
   * reopening a completed occurrence; a real new run changes runKey. */
  passedAlongM: number;
}
export type EpisodeClass = 'ordinary-dwell' | 'terminal-layover' | 'crossing-wait' | 'blockage' | 'uncertain-long';
export interface FinalEpisode { episode: TransitEpisode; classification: EpisodeClass }
export interface EpisodeStep { checkpoint: EpisodeCheckpoint; finalized: FinalEpisode[]; accepted: boolean }

export function emptyEpisodeCheckpoint(): EpisodeCheckpoint {
  return { version: 1, cursorMs: 0, sequence: 0, previous: null, pending: [], passedAlongM: -1 };
}

/** Normalize original GTFS date explicitly, preserving overnight service day. */
export function gtfsServiceDate(value: string | null | undefined): string | null {
  if (!value || !/^\d{8}$/.test(value)) return null;
  const date = `${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6, 8)}`;
  const parsed = new Date(`${date}T12:00:00Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date ? date : null;
}

function sameRun(a: EpisodeContext, b: EpisodeContext): boolean {
  return a.runKey === b.runKey && a.pathIdx === b.pathIdx && a.routeId === b.routeId
    && a.mode === b.mode && a.direction === b.direction && a.serviceDate === b.serviceDate
    && a.serviceSpellId === b.serviceSpellId && a.revenue === b.revenue
    && a.serviceMatched === b.serviceMatched && a.depot === b.depot
    && a.epoch.continuityId === b.epoch.continuityId && epochsCompatible(a.epoch, b.epoch)
    // Do not certify across a geometry/permissions/occurrence revision.
    && JSON.stringify(a.platforms) === JSON.stringify(b.platforms);
}

function windows(context: EpisodeContext, lookup: CrossingTraversalLookup): VisitWindow[] {
  const stops = context.platforms.map((stop): VisitWindow => ({
    key: JSON.stringify(['stop', stop.platformId, stop.stopOccurrence, stop.entryS]),
    entryS: stop.entryS, exitS: stop.exitS, stop, crossing: null,
  }));
  let previousPlatformExit = -Infinity;
  for (const stop of stops) {
    if (stop.entryS < previousPlatformExit) throw new TypeError('episode: overlapping platform windows');
    previousPlatformExit = stop.exitS;
  }
  const crossings: VisitWindow[] = [];
  let previousExit = -Infinity;
  for (const crossing of lookup.traversalsOnPath(context.pathIdx)) {
    if (crossing.entryS < previousExit) throw new TypeError('episode: overlapping crossing windows');
    previousExit = crossing.exitS;
    // An unresolved approach cannot be assigned a made-up identity.
    if (crossing.approachId === null) continue;
    crossings.push({ key: JSON.stringify(['crossing', crossing.crossingId, crossing.approachId, crossing.entryS]),
      entryS: crossing.entryS, exitS: crossing.exitS, stop: null, crossing });
  }
  for (const w of [...stops, ...crossings]) {
    if (!Number.isFinite(w.entryS) || !Number.isFinite(w.exitS) || w.exitS <= w.entryS) throw new TypeError('episode: invalid window');
  }
  return [...stops, ...crossings];
}

export function classifyEpisode(e: TransitEpisode): EpisodeClass {
  if (e.kind === 'stop' && e.terminal !== 'none') return 'terminal-layover';
  const duration = e.kind === 'stop' ? e.dwell : e.wait;
  if (duration.lowerSec >= BLOCKAGE_SEC) return 'blockage';
  if (duration.upperSec === null || duration.upperSec >= BLOCKAGE_SEC) return 'uncertain-long';
  return e.kind === 'stop' ? 'ordinary-dwell' : 'crossing-wait';
}

function finish(streamKey: string, visit: PendingVisit, context: EpisodeContext, exit: TimeBounds | null): FinalEpisode {
  const finite = visit.entry !== null && exit !== null;
  const lowerSec = visit.stationaryMs / 1000;
  const upperSec = finite ? (exit.upperMs - visit.entry!.lowerMs) / 1000 : null;
  const common = {
    version: 1 as const, eventId: `${streamKey}:${visit.ordinal}`, mode: context.mode,
    routeId: context.routeId, direction: context.direction, serviceDate: context.serviceDate,
    serviceSpellId: context.serviceSpellId, epoch: context.epoch, serviceMatched: context.serviceMatched,
    evidenceThroughMs: visit.lastAtMs, observations: visit.observations, maxObservationGapMs: visit.maxGapMs,
    status: !finite ? 'censored' as const : visit.uncertain || lowerSec === 0 ? 'ambiguous' as const : 'complete' as const,
  };
  const stop = visit.window.stop;
  const crossing = visit.window.crossing;
  const episode = validateTransitEpisode(stop ? {
    ...common, kind: 'stop', platformId: stop.platformId, stopOccurrence: stop.stopOccurrence,
    arrival: visit.entry, departure: exit, dwell: { lowerSec, upperSec },
    pickupAllowed: stop.pickupAllowed, revenue: context.revenue, terminal: stop.terminal,
  } : {
    ...common, kind: 'crossing', canonicalCrossingId: crossing!.crossingId, approachId: crossing!.approachId,
    enter: visit.entry, exit, wait: { lowerSec, upperSec }, stopped: lowerSec > 0 ? true : null,
  });
  return { episode, classification: classifyEpisode(episode) };
}

/** One monotonically newer actual report. Every output is FINAL: open visits
 * remain checkpointed until departure, context loss or explicit timeout.
 * Upper bounds include all unobserved time; they never subtract an estimated
 * cruise or pretend a short visit was an exact midpoint measurement. */
export function extractEpisodeStep(
  checkpoint: EpisodeCheckpoint, report: EpisodeReport, lookup: CrossingTraversalLookup, streamKey: string,
): EpisodeStep {
  if (!streamKey || streamKey.length > 150) throw new TypeError('episode: invalid stream key');
  const at = report.sourceAtMs;
  if (!Number.isSafeInteger(at) || at <= 0 || !Number.isSafeInteger(report.receivedAtMs)
    || at > report.receivedAtMs + 30_000 || report.receivedAtMs - at > 180_000 || !Number.isFinite(report.alongM)) {
    return { checkpoint, finalized: [], accepted: false };
  }
  if (at <= checkpoint.cursorMs) return { checkpoint, finalized: [], accepted: false };
  const next = structuredClone(checkpoint);
  const finalized: FinalEpisode[] = [];
  let prev = next.previous;
  if (prev && (!sameRun(prev.context, report.context)
    || report.alongM < prev.alongM - DEAD_ZONE_M)) {
    for (const pending of next.pending) finalized.push(finish(streamKey, pending, prev.context, null));
    const closedThrough = Math.max(next.passedAlongM, ...next.pending.map((p) => p.window.exitS));
    next.pending = [];
    next.passedAlongM = sameRun(prev.context, report.context) ? closedThrough : -1;
    prev = null;
  }
  next.cursorMs = at;
  next.previous = structuredClone(report);
  if (report.context.depot || report.context.revenue === false) {
    next.pending = [];
    return { checkpoint: next, finalized, accepted: true };
  }
  const candidates = windows(report.context, lookup);
  const atPlatform = (s: number) => report.context.platforms.some((p) => s >= p.entryS && s < p.exitS);
  for (const w of candidates) {
    let pending = next.pending.find((p) => p.window.key === w.key);
    if (!pending) {
      if (next.passedAlongM >= w.exitS) continue;
      const inside = report.alongM >= w.entryS && report.alongM < w.exitS;
      const crossed = prev !== null && prev.alongM < w.entryS && report.alongM >= w.entryS;
      if (!inside && !crossed) continue;
      const entry = crossed ? { lowerMs: prev!.sourceAtMs, upperMs: at } : null;
      pending = { window: w, ordinal: ++next.sequence, entry,
        firstAtMs: entry?.lowerMs ?? at, lastAtMs: at, observations: crossed ? 2 : 1,
        maxGapMs: crossed ? at - prev!.sourceAtMs : 0, stationaryMs: 0, uncertain: !crossed };
      next.pending.push(pending);
    } else {
      const gap = at - pending.lastAtMs;
      pending.observations++;
      pending.maxGapMs = Math.max(pending.maxGapMs, gap);
      if (gap > SOURCE_GAP_MS) pending.uncertain = true;
      pending.lastAtMs = at;
      const bothInside = prev !== null && prev.alongM >= w.entryS && prev.alongM < w.exitS
        && report.alongM >= w.entryS && report.alongM < w.exitS;
      if (bothInside && gap <= SOURCE_GAP_MS && Math.abs(report.alongM - prev!.alongM) < DEAD_ZONE_M
        && (w.stop !== null || (!atPlatform(prev!.alongM) && !atPlatform(report.alongM)))) pending.stationaryMs += gap;
    }
    if (prev !== null && report.alongM >= w.exitS && prev.alongM < w.exitS) {
      const exit = { lowerMs: prev.sourceAtMs, upperMs: at };
      finalized.push(finish(streamKey, pending, report.context, exit));
      next.pending = next.pending.filter((p) => p !== pending);
    }
  }
  next.passedAlongM = Math.max(next.passedAlongM, report.alongM);
  return { checkpoint: next, finalized, accepted: true };
}

/** A timeout closes evidence at its LAST SOURCE stamp, never at the timer. */
export function censorEpisodeCheckpoint(checkpoint: EpisodeCheckpoint, nowMs: number, streamKey: string): EpisodeStep {
  if (!checkpoint.previous || nowMs - checkpoint.cursorMs <= SOURCE_GAP_MS || !checkpoint.pending.length) {
    return { checkpoint, finalized: [], accepted: false };
  }
  return closeEpisodeCheckpoint(checkpoint, streamKey);
}

/** Explicit context/epoch closure, with no invented source evidence. */
export function closeEpisodeCheckpoint(checkpoint: EpisodeCheckpoint, streamKey: string): EpisodeStep {
  if (!checkpoint.previous || !checkpoint.pending.length) return { checkpoint, finalized: [], accepted: false };
  return {
    checkpoint: { ...checkpoint, pending: [],
      passedAlongM: Math.max(checkpoint.passedAlongM, ...checkpoint.pending.map((p) => p.window.exitS)) }, accepted: true,
    finalized: checkpoint.pending.map((p) => finish(streamKey, p, checkpoint.previous!.context, null)),
  };
}
