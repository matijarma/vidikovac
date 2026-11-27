// Source-report extraction. No planner positions, clock fallbacks or raw IDs
// belong here. The owner supplies an opaque stream key and resolved service
// context; this small checkpoint is PRIVATE processing state, never a report.
import {
  epochsCompatible,
  validateTransitEpisode,
  type ObservationEpoch,
  type TimeBounds,
  type TransitEpisode,
  type TransitMode,
  type TransitDirection,
  type StopVisit,
} from '../transit-observations';
import { DEAD_ZONE_M } from './speed';

export const EPISODE_METHOD = 'transit-episodes-v1';
export const BLOCKAGE_SEC = 300;
export const SOURCE_GAP_MS = 60_000;
export const RESUME_GAP_MS = 300_000;
/** Discount observed within-place drift at the reviewed 2 m/s creep proxy. */
export const DWELL_CREEP_MPS = 2;

/** Structurally matches D1 CrossingIndex; unresolved approaches stay unknown. */
export interface CrossingTraversal {
  crossingId: string;
  approachId: string | null;
  entryS: number;
  stopLineS: number;
  exitS: number;
  terminal?: boolean;
}
export interface CrossingTraversalLookup {
  standOwner?(pathIdx: number, fromM: number, toM: number): CrossingTraversal | null;
  /** Legacy lookup fallback. */
  waitOwnerAt?(pathIdx: number, alongM: number): CrossingTraversal | null;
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
  /** Physical platform's arc, for rebasing the same window on another path. */
  anchorS?: number;
  /** A clipped path end is still presence, never a witnessed departure. */
  includesPathEnd?: boolean;
}
export interface EpisodeContext {
  /** Opaque run identity, changed on trip/service-date/pattern changes. */
  runKey: string;
  /** Private continuity proof across a deployment pseudonym rotation. */
  continuityKey?: string;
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
  expectedKeys?: readonly string[];
}
export interface EpisodeReport {
  readonly sourceAtMs: number;
  readonly receivedAtMs: number;
  readonly alongM: number;
  readonly context: EpisodeContext;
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
  stand: {
    anchor: number;
    before: number;
    first: number;
    second: number;
    last: number;
    n: number;
    lower: number;
  } | null;
  waitUpperMs: number;
  waitThroughMs?: number;
  touchedPlatform: boolean;
  /** Arrival ownership stays with the run that actually witnessed arrival. */
  expectedKey?: string;
  /** False after an unwitnessed moving gap or a short non-platform stand. */
  witnessedPass?: boolean;
  /** Longest interval between moving witnesses, excluding platform stands. */
  maxMovingGapMs?: number;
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
  suspended?: boolean;
  /** A stand owns at most one crossing, including boundary scatter. */
  owner?: { anchor: number; fromM?: number; toM?: number; key: string | null };
  completed?: string[];
}
export type EpisodeClass = 'ordinary-dwell' | 'terminal-layover' | 'crossing-wait' | 'blockage' | 'uncertain-long';
export interface FinalEpisode {
  episode: TransitEpisode;
  classification: EpisodeClass;
  expectedKey?: string;
}
export interface EpisodeStep {
  checkpoint: EpisodeCheckpoint;
  finalized: FinalEpisode[];
  accepted: boolean;
}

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

function sameServiceContext(a: EpisodeContext, b: EpisodeContext): boolean {
  return (
    a.routeId === b.routeId &&
    a.mode === b.mode &&
    a.direction === b.direction &&
    a.serviceDate === b.serviceDate &&
    a.serviceSpellId === b.serviceSpellId &&
    a.revenue === b.revenue &&
    a.serviceMatched === b.serviceMatched &&
    a.depot === b.depot &&
    a.epoch.continuityId === b.epoch.continuityId &&
    epochsCompatible(a.epoch, b.epoch)
  );
}
function sameRun(a: EpisodeContext, b: EpisodeContext): boolean {
  return (a.runKey === b.runKey || (!!a.continuityKey && a.continuityKey === b.continuityKey)) && sameServiceContext(a, b);
}

function insideWindow(w: VisitWindow, s: number): boolean {
  return s >= w.entryS && (s < w.exitS || (w.stop?.includesPathEnd === true && s === w.exitS));
}

function windows(context: EpisodeContext, lookup: CrossingTraversalLookup): VisitWindow[] {
  const stops = context.platforms.map(
    (stop): VisitWindow => ({
      key: JSON.stringify(['stop', stop.platformId, stop.stopOccurrence]),
      entryS: stop.entryS,
      exitS: stop.exitS,
      stop,
      crossing: null,
    }),
  );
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
    crossings.push({
      key: JSON.stringify(['crossing', crossing.crossingId, crossing.approachId]),
      entryS: crossing.entryS,
      exitS: crossing.exitS,
      stop: null,
      crossing,
    });
  }
  for (const w of [...stops, ...crossings]) {
    if (!Number.isFinite(w.entryS) || !Number.isFinite(w.exitS) || w.exitS <= w.entryS)
      throw new TypeError('episode: invalid window');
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

function finish(
  streamKey: string,
  visit: PendingVisit,
  context: EpisodeContext,
  exit: TimeBounds | null,
): FinalEpisode {
  const finite = visit.entry !== null && exit !== null;
  const lowerSec = visit.stationaryMs / 1000;
  const standUpper = visit.stand && visit.stand.n >= 2
    ? Math.max(0, (exit?.upperMs ?? visit.stand.last) - Math.max(visit.stand.before, visit.waitThroughMs ?? 0)) : 0;
  const hasStand = visit.waitUpperMs > 0 || standUpper > 0;
  const movingGapMs = visit.maxMovingGapMs ?? 0;
  const passed = finite && visit.witnessedPass === true && !hasStand && movingGapMs > 0;
  const upperSec =
    finite && (visit.window.stop || hasStand)
      ? (visit.window.stop
          ? exit.upperMs - visit.entry!.lowerMs
          : Math.max(visit.stationaryMs, visit.waitUpperMs + standUpper)) / 1000
      : passed ? movingGapMs / 1000 : null;
  const common = {
    version: 1 as const,
    eventId: `${streamKey}:${visit.ordinal}`,
    mode: context.mode,
    routeId: context.routeId,
    direction: context.direction,
    serviceDate: context.serviceDate,
    serviceSpellId: context.serviceSpellId,
    epoch: { ...context.epoch, methodVersion: EPISODE_METHOD },
    serviceMatched: context.serviceMatched,
    evidenceThroughMs: visit.lastAtMs,
    observations: visit.observations,
    maxObservationGapMs: visit.maxGapMs,
    status: !finite
      ? ('censored' as const)
      : visit.uncertain || lowerSec === 0 || upperSec === null
        ? ('ambiguous' as const)
        : ('complete' as const),
  };
  const stop = visit.window.stop;
  const crossing = visit.window.crossing;
  const episode = validateTransitEpisode(
    stop
      ? {
          ...common,
          kind: 'stop',
          platformId: stop.platformId,
          stopOccurrence: stop.stopOccurrence,
          arrival: visit.entry,
          departure: exit,
          dwell: { lowerSec, upperSec },
          pickupAllowed: stop.pickupAllowed,
          revenue: context.revenue,
          terminal: stop.terminal,
        }
      : {
          ...common,
          kind: 'crossing',
          canonicalCrossingId: crossing!.crossingId,
          approachId: crossing!.approachId,
          enter: visit.entry,
          exit,
          wait: { lowerSec, upperSec },
          stopped: lowerSec > 0 ? true : passed ? false : null,
        },
  );
  return {
    episode,
    classification: crossing?.terminal ? 'terminal-layover' : classifyEpisode(episode),
    ...(stop?.stopOccurrence != null && (stop.terminal === 'outbound' ? context.expectedKeys?.[stop.stopOccurrence] : visit.expectedKey)
      ? { expectedKey: stop.terminal === 'outbound' ? context.expectedKeys![stop.stopOccurrence] : visit.expectedKey }
      : {}),
  };
}

/** One monotonically newer actual report. Every output is FINAL: open visits
 * remain checkpointed until departure, context loss or explicit timeout.
 * Stop bounds include unobserved visit time. Crossing bounds describe stand
 * brackets, excluding platform-owned time; no cruise estimate is subtracted. */
export function extractEpisodeStep(
  checkpoint: EpisodeCheckpoint,
  report: EpisodeReport,
  lookup: CrossingTraversalLookup,
  streamKey: string,
): EpisodeStep {
  if (!streamKey || streamKey.length > 150) throw new TypeError('episode: invalid stream key');
  const at = report.sourceAtMs;
  if (
    !Number.isSafeInteger(at) ||
    at <= 0 ||
    !Number.isSafeInteger(report.receivedAtMs) ||
    at > report.receivedAtMs + 30_000 ||
    report.receivedAtMs - at > 180_000 ||
    !Number.isFinite(report.alongM)
  ) {
    return { checkpoint, finalized: [], accepted: false };
  }
  if (at <= checkpoint.cursorMs) return { checkpoint, finalized: [], accepted: false };
  // Reports and resolved geometry are read-only. Only the cursor's working
  // visits, stands and completion list are mutated in this transition.
  const next: EpisodeCheckpoint = {
    ...checkpoint,
    pending: checkpoint.pending.map(p => ({ ...p, stand: p.stand ? { ...p.stand } : null })),
    completed: checkpoint.completed?.slice(),
  };
  const finalized: FinalEpisode[] = [];
  let prev = next.previous;
  const candidates = windows(report.context, lookup);
  const priorByWindow = new Map<string, EpisodeReport>();
  if (prev && (!sameRun(prev.context, report.context) || report.receivedAtMs - prev.receivedAtMs > RESUME_GAP_MS)) {
    const previous = prev;
    const retained: PendingVisit[] = [];
    for (const pending of next.pending) {
      const replacement = candidates.find(w => w.key === pending.window.key);
      // Only an unchanged boarding scope and a stand on the same physical
      // platform can survive a trip change. No crossing inherits its entry
      // from the preceding trip. The final departure belongs to the new run.
      const keep = !sameRun(previous.context, report.context) &&
        sameServiceContext(previous.context, report.context) &&
        report.receivedAtMs - previous.receivedAtMs <= RESUME_GAP_MS &&
        report.sourceAtMs - previous.sourceAtMs <= RESUME_GAP_MS &&
        pending.window.stop != null && replacement?.stop != null &&
        pending.window.stop.terminal === replacement.stop.terminal &&
        pending.window.stop.pickupAllowed === replacement.stop.pickupAllowed &&
        insideWindow(pending.window, previous.alongM) && insideWindow(replacement, report.alongM) &&
        (previous.context.pathIdx === report.context.pathIdx ||
          (pending.window.stop.anchorS !== undefined && replacement.stop.anchorS !== undefined)) &&
        Math.abs(report.alongM - (pending.stand?.anchor ?? previous.alongM) -
          ((replacement.stop.anchorS ?? 0) - (pending.window.stop.anchorS ?? 0))) < DEAD_ZONE_M;
      if (keep) {
        if (pending.stand) pending.stand.anchor += (replacement!.stop!.anchorS ?? 0) - (pending.window.stop!.anchorS ?? 0);
        pending.window = replacement!;
        retained.push(pending);
      } else finalized.push(finish(streamKey, pending, previous.context, null));
    }
    const closedThrough = Math.max(next.passedAlongM, ...next.pending.map((p) => p.window.exitS));
    next.pending = retained;
    next.passedAlongM = sameRun(prev.context, report.context) ? closedThrough : -1;
    prev = null;
    next.owner = undefined;
    next.completed = [];
  }
  if (prev && prev.context.pathIdx !== report.context.pathIdx) {
    // Rebase open windows by physical identity; path choice is not a run.
    const retained: PendingVisit[] = [];
    for (const pending of next.pending) {
      const replacement = candidates.find((w) => w.key === pending.window.key);
      const oldAnchor = pending.window.stop?.anchorS ?? pending.window.crossing?.stopLineS;
      const newAnchor = replacement?.stop?.anchorS ?? replacement?.crossing?.stopLineS;
      const shift = !replacement ? 0 : oldAnchor !== undefined && newAnchor !== undefined
        ? newAnchor - oldAnchor : replacement.entryS - pending.window.entryS;
      const priorAlong = prev.alongM + shift;
      if (!replacement || (replacement.crossing && (report.alongM < replacement.entryS ||
        (report.alongM >= replacement.exitS && priorAlong >= replacement.exitS)))) {
        // The new path cannot witness departure. Close at the last source
        // stamp in the old window and do not reopen it on matcher scatter.
        finalized.push(finish(streamKey, pending, prev.context, null));
        if (pending.window.crossing) (next.completed ??= []).push(pending.window.key);
        continue;
      }
      // A platform or stop line fixes the physical origin on both paths.
      if (oldAnchor !== undefined && newAnchor !== undefined)
        priorByWindow.set(pending.window.key, { ...prev, alongM: priorAlong });
      // Leaving a layover window on another path does not turn the same
      // passage into a signal wait.
      pending.window = pending.window.crossing?.terminal && replacement.crossing && !replacement.crossing.terminal
        ? { ...replacement, crossing: { ...replacement.crossing, terminal: true } } : replacement;
      if (pending.stand) pending.stand.anchor += shift;
      pending.uncertain = true;
      pending.witnessedPass = false;
      retained.push(pending);
    }
    next.pending = retained;
    next.passedAlongM = -1;
    next.owner = undefined;
    prev = { ...prev, alongM: report.alongM };
  }
  if (next.suspended) {
    for (const pending of next.pending) pending.uncertain = true;
    next.suspended = false;
  }
  next.cursorMs = at;
  next.previous = report;
  if (report.context.depot || report.context.revenue === false) {
    next.pending = [];
    return { checkpoint: next, finalized, accepted: true };
  }
  const atPlatform = (s: number) => candidates.some(w => w.stop && insideWindow(w, s));
  const continuingStand = next.owner && Math.abs(report.alongM - next.owner.anchor) < DEAD_ZONE_M;
  const fromM = continuingStand ? Math.min(next.owner!.fromM ?? next.owner!.anchor, report.alongM) : report.alongM;
  const toM = continuingStand ? Math.max(next.owner!.toM ?? next.owner!.anchor, report.alongM) : report.alongM;
  const owner = lookup.standOwner
    ? lookup.standOwner(report.context.pathIdx, fromM, toM)
    : (lookup.waitOwnerAt ?? lookup.traversalAt).call(lookup, report.context.pathIdx, report.alongM);
  const ownerKey = owner ? JSON.stringify(['crossing', owner.crossingId, owner.approachId]) : null;
  // A stand can jitter across adjacent windows. Transfer its accumulated
  // evidence to D1's single range owner before either traversal is finalized.
  let transferred: PendingVisit['stand'] = null;
  if (continuingStand && next.owner!.key !== ownerKey) {
    const prior = next.pending.find(p => p.window.key === next.owner!.key);
    if (prior?.stand) {
      transferred = prior.stand;
      prior.stationaryMs -= transferred.lower;
      prior.stand = null;
    }
  }
  next.owner = { anchor: continuingStand ? next.owner!.anchor : report.alongM, fromM, toM, key: ownerKey };
  for (const w of candidates) {
    const prior = priorByWindow.get(w.key) ?? prev;
    let pending = next.pending.find((p) => p.window.key === w.key);
    if (!pending) {
      if (next.completed?.includes(w.key) || next.passedAlongM >= w.exitS) continue;
      const inside = insideWindow(w, report.alongM);
      const crossed = prior !== null && prior.alongM < w.entryS && report.alongM >= w.entryS;
      if (!inside && !crossed) continue;
      const entry = crossed ? { lowerMs: prior!.sourceAtMs, upperMs: at } : null;
      pending = {
        window: w,
        ordinal: ++next.sequence,
        entry,
        firstAtMs: entry?.lowerMs ?? at,
        lastAtMs: at,
        observations: crossed ? 2 : 1,
        maxGapMs: crossed ? at - prior!.sourceAtMs : 0,
        stationaryMs: 0,
        uncertain: !crossed,
        stand: null,
        waitUpperMs: 0,
        touchedPlatform: false,
        expectedKey: w.stop?.stopOccurrence != null ? report.context.expectedKeys?.[w.stop.stopOccurrence] : undefined,
        witnessedPass: crossed,
        ...(w.crossing ? { maxMovingGapMs: 0 } : {}),
      };
      next.pending.push(pending);
    } else {
      const gap = at - pending.lastAtMs;
      pending.observations++;
      pending.maxGapMs = Math.max(pending.maxGapMs, gap);
      if (gap > SOURCE_GAP_MS) pending.uncertain = true;
      pending.lastAtMs = at;
    }
    const inside = insideWindow(w, report.alongM);
    const platform = atPlatform(report.alongM);
    // Older checkpoints lack the movement gaps needed to bound a pass.
    if (w.crossing && prior && pending.witnessedPass && pending.maxMovingGapMs !== undefined) {
      const distance = Math.abs(report.alongM - prior.alongM);
      const gap = at - prior.sourceAtMs;
      // Crossing either window edge witnesses movement even at a clipped
      // boundary; a same-place platform interval does not.
      const moved = distance >= DEAD_ZONE_M ||
        (prior.alongM < w.entryS && report.alongM >= w.entryS) ||
        (prior.alongM < w.exitS && report.alongM >= w.exitS);
      if (moved) pending.maxMovingGapMs = Math.max(pending.maxMovingGapMs, gap);
      if ((moved && gap > 30_000) || (distance < DEAD_ZONE_M && !platform && !atPlatform(prior.alongM)))
        pending.witnessedPass = false;
    }
    if (platform && w.crossing) pending.touchedPlatform = true;
    const eligible = inside && (w.stop !== null || (!platform && next.owner.key === w.key));
    if (transferred && w.key === ownerKey) {
      pending.stand = transferred;
      pending.stationaryMs += transferred.lower;
      transferred = null;
    }
    const stand = pending.stand;
    const extendsStand =
      eligible && stand && at - stand.last <= RESUME_GAP_MS && Math.abs(report.alongM - stand.anchor) < DEAD_ZONE_M;
    if (extendsStand) {
      // Platform dwell uses the whole same-place span, including silent
      // same-place gaps. Crossing stop status retains D6's four-fix rule.
      if (stand.n === 1) stand.second = at;
      const lower = w.stop
        ? Math.max(stand.lower, at - stand.first - Math.abs(report.alongM - stand.anchor) / DWELL_CREEP_MPS * 1000)
        : stand.n >= 3 ? Math.max(0, stand.last - stand.second) : 0;
      if (w.crossing) pending.witnessedPass = false;
      pending.stationaryMs += lower - stand.lower;
      stand.lower = lower;
      stand.last = at;
      stand.n++;
    } else {
      if (stand && stand.n >= 2) {
        // Platform-owned intervals cannot also be crossing waiting.
        const through = platform && w.crossing ? stand.last : at;
        pending.waitUpperMs += Math.max(0, through - Math.max(stand.before, pending.waitThroughMs ?? 0));
        pending.waitThroughMs = Math.max(pending.waitThroughMs ?? 0, through);
      }
      pending.stand = eligible
        ? {
            anchor: report.alongM,
            before: prior && (!w.crossing || !atPlatform(prior.alongM)) ? prior.sourceAtMs : at,
            first: at,
            second: at,
            last: at,
            n: 1,
            lower: 0,
          }
        : null;
    }
    if (prior !== null && !inside && report.alongM >= w.exitS &&
      (insideWindow(w, prior.alongM) || prior.alongM < w.entryS)) {
      const exit = { lowerMs: prior.sourceAtMs, upperMs: at };
      finalized.push(finish(streamKey, pending, report.context, exit));
      next.pending = next.pending.filter((p) => p !== pending);
      (next.completed ??= []).push(w.key);
    }
  }
  next.passedAlongM = Math.max(next.passedAlongM, report.alongM);
  return { checkpoint: next, finalized, accepted: true };
}

/** At 60 s silence suspend privately; after the resume bound close at the
 * LAST SOURCE stamp. No provisional record enters additive history. */
export function censorEpisodeCheckpoint(checkpoint: EpisodeCheckpoint, nowMs: number, streamKey: string): EpisodeStep {
  if (!checkpoint.previous || nowMs - checkpoint.previous.receivedAtMs <= SOURCE_GAP_MS || !checkpoint.pending.length) {
    return { checkpoint, finalized: [], accepted: false };
  }
  if (nowMs - checkpoint.previous.receivedAtMs <= RESUME_GAP_MS) {
    if (checkpoint.suspended) return { checkpoint, finalized: [], accepted: false };
    return { checkpoint: { ...checkpoint, suspended: true }, finalized: [], accepted: true };
  }
  return closeEpisodeCheckpoint(checkpoint, streamKey);
}

/** Explicit context/epoch closure, with no invented source evidence. */
export function closeEpisodeCheckpoint(checkpoint: EpisodeCheckpoint, streamKey: string): EpisodeStep {
  if (!checkpoint.previous || !checkpoint.pending.length) return { checkpoint, finalized: [], accepted: false };
  return {
    checkpoint: {
      ...checkpoint,
      pending: [],
      suspended: false,
      completed: [...(checkpoint.completed ?? []), ...checkpoint.pending.map((p) => p.window.key)],
      passedAlongM: Math.max(checkpoint.passedAlongM, ...checkpoint.pending.map((p) => p.window.exitS)),
    },
    accepted: true,
    finalized: checkpoint.pending.map((p) => finish(streamKey, p, checkpoint.previous!.context, null)),
  };
}
