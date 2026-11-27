// Passenger-wait numerical kernel. Pure, clock-free, timezone-free.
//
// Trust boundary: the adapter has already resolved, per ONE canonical
// BoardingScope + methodVersion + explicit compatibilityKey, which actual
// boarding opportunities are GUARANTEED (BoardingProxy), which are only
// POSSIBLE, where source COVERAGE asserts completeness, which UTC EXPOSURE
// windows were declared, and the ORIGINAL eligible SCHEDULE. This module never
// reads raw feeds, ledgers or GTFS and never re-classifies a record upward:
// a possible opportunity can never become guaranteed here, and a schedule
// timestamp never bounds an actual time.
//
// Wait at passenger time t (same service spell only):
//   upper(t) = min{ b - t : guaranteed compatible [a,b] with a >= t }, else null
//   lower(t) = min( min{ max(p - t, 0) : candidate [p,q] with q >= t }, E(t) - t )
// where candidates are guaranteed events (any release/continuity; incompatible
// method/key ones are demoted to possible) and possible opportunities (null
// time = whole spell), and E(t) is the first instant at or after t that is NOT
// source-covered on the exposure's EXACT release+continuity line (so lower is
// 0 wherever t itself is uncovered). Both are piecewise 0 or (C - t) between
// sorted breakpoints and are integrated analytically; no sampling.
//
// Coverage conflict rule (summary AND headways): covered on line L =
// union(positive slices of line L) minus union(declared non-positive slices of
// ANY line) in the same spell. A positive slice is status 'qualified' + fresh +
// joined + compatible; ANY other declared slice (unknown, stale, unjoined,
// incompatible) is a known outage that overrides overlapping positive claims
// whatever its epoch, including zero-length point outages. Completeness of a
// foreign release/continuity never vouches for the exposure's own line: lower
// absence, fresh+joined time and support all use the exposure's exact line.
// Compatible guaranteed events of any line still cap the upper bound across
// outages; outage time is simply never supported and never fresh+joined.
//
// Service spells: one physical cohort (this partition) runs ONE service spell
// at a time. Each spell's bounded evidence envelope (declared exposure, positive
// compatible coverage, guaranteed and finite possible intervals, original
// schedule times) must not overlap another spell's envelope in positive time
// (touching boundaries are allowed); a null-time possible opportunity needs a
// spell with a bounded envelope. Violations are input errors. Producers must
// therefore clip completeness claims to the actual service spell, and fan an
// uncertain spell assignment out (e.g. as possible opportunities of each
// candidate spell, or a split partition) BEFORE building this input. These are
// structural constraints on already-resolved spells; nothing here bridges
// service breaks.
//
// Qualification: an event qualifies when the adapter certified the chosen
// endpoint (qualified=true with no qualificationReasons) and its bracket is
// within MAX_QUALIFIED_EVENT_BRACKET_MS. The whole-episode status is NOT a
// requirement: a censored/ambiguous other endpoint never disqualifies a
// definite chosen one (see projectBoardingProxy).
//
// Persistable output (PassengerWaitSummary, PublicationDecision) carries only
// public physical dimensions, release / method / compatibility keys, service
// dates, UTC masks and sums. It never carries event, trip, vehicle,
// service-spell or continuity identifiers. HeadwayQualification is
// PROCESSING-ONLY (per-pair cells must never be persisted).

import {
  MAX_COMPATIBILITY_KEY_LENGTH,
  MAX_QUALIFIED_EVENT_BRACKET_MS,
  type BoardingProxy,
  type BoardingScope,
  type ObservationEpoch,
  type TimeBounds,
  type TimeWindow,
} from './transit-observations';

export const PASSENGER_WAIT_VERSION = 1 as const;

/** Input SIZE caps. Exceeding one is an error, never a silent truncation.
 * There is deliberately no cap on any wait VALUE. */
export const WAIT_LIMITS = Object.freeze({
  exposureSlices: 20_000,
  guaranteed: 200_000,
  possible: 200_000,
  coverage: 200_000,
  scheduleTimes: 200_000,
  serviceDates: 20_000,
  querySpanMs: 400 * 86_400_000,
  poolSummaries: 5_000,
  poolMaskWindows: 400_000,
  /** Total serviceDates entries across one pool call (before de-duplication). */
  poolServiceDateEntries: 400_000,
  /** Total releaseIds entries across one pool call (before de-duplication). */
  poolReleaseIds: 1_000_000,
  qualificationReasons: 32,
});

/** Fixed public policy; not configurable per call. */
export const WAIT_PUBLICATION_POLICY = Object.freeze({
  minQualifiedHeadways: 30,
  minServiceDates: 3,
  minFreshJoinedPercent: 95,
  minAccountedPercent: 90,
});

const MAX_ABS_MS = 8.64e15; // ECMAScript Date range
/** Ordinary IDs (release, method, spell, event, platform, route). Compatibility
 * keys are bounded separately by the shared MAX_COMPATIBILITY_KEY_LENGTH. */
const MAX_ID_LENGTH = 256;
const SERVICE_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** A concrete calendar day (proleptic Gregorian), not merely the shape. */
function isRealServiceDate(v: unknown): v is string {
  if (typeof v !== 'string') return false;
  const m = SERVICE_DATE.exec(v);
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (year < 1 || month < 1 || month > 12 || day < 1) return false;
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const lengths = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return day <= lengths[month - 1];
}

export class PassengerWaitInputError extends Error {
  override name = 'PassengerWaitInputError';
}

// ---------------------------------------------------------------------------
// Input partition

/** Declared passenger exposure. Clipped to the query; never silently dropped. */
export interface WaitExposureSlice extends TimeWindow {
  serviceSpellId: string;
  epoch: ObservationEpoch;
}

/** Extra service that may or may not occur. `time: null` = unconstrained
 * anywhere inside that spell (never substitute a scheduled time). Structurally
 * satisfied by PossibleBoardingProxy. */
export interface PossibleOpportunity {
  /** Optional PROCESSING-ONLY identity of one unresolved expected occurrence.
   * Supply it to distinguish several missing runs with identical (often null)
   * time bounds. Without identity, equal descriptors support only one count.
   * Never persisted in PassengerWaitSummary. */
  opportunityId?: string;
  serviceSpellId: string;
  epoch: ObservationEpoch;
  time: TimeBounds | null;
}

/** Upstream completeness assertion for the possible-opportunity list.
 * Only status 'qualified' + fresh + joined + matching method/key counts as
 * covered, and only for its OWN release+continuity line; everything else (and
 * anything absent) is unknown. A DECLARED non-positive slice is a known outage
 * and overrides every overlapping positive slice of the same spell, whatever
 * either epoch (positive claims never erase it). May extend beyond the query to
 * guard the tail, but never beyond the actual service spell (it feeds the
 * spell envelope). `reason` is a generic code, input only. */
export interface WaitCoverageSlice extends TimeWindow {
  serviceSpellId: string;
  epoch: ObservationEpoch;
  status: 'qualified' | 'unknown';
  fresh: boolean;
  joined: boolean;
  reason: string;
}

/** ORIGINAL eligible planned proxy time. Actual non-operation (NO_SERVICE)
 * must NOT remove it; the baseline is the plan. */
export interface ScheduledProxyTime {
  atMs: number;
  serviceSpellId: string;
  epoch: ObservationEpoch;
}

/** The original plan: exactly ONE authoritative version per expected
 * occurrence, resolved upstream. It must NOT be a concatenation of several
 * release revisions of the same timetable; this module does no GTFS/revision
 * de-duplication. Each entry's release is retained as provenance. */
export interface WaitSchedule {
  /** Explicit upstream assertion that `times` is the complete plan. */
  complete: boolean;
  times: readonly ScheduledProxyTime[];
}

/** Extractor-owned counters. Ownership is the summarized half-open QUERY
 * window [fromMs, toMs): a headway or expected opportunity is counted by the
 * caller in the query that owns it (headway: its next event's upper stamp).
 * summarizePassengerWait cross-checks the counts against necessary supporting
 * evidence (it does not re-derive them) and throws on a count that the
 * resolved evidence cannot support:
 *   qualifiedHeadways <= distinct effectively-qualified compatible guaranteed
 *     events whose upper stamp lies in the query;
 *   observed <= distinct compatible guaranteed events whose upper stamp lies in
 *     the query;
 *   relevantExpected - observed - supportedNonOperation <= distinct possible
 *     opportunity records of spells with declared exposure.
 * A schedule time never substitutes for any of these. */
export interface WaitAccounting {
  qualifiedHeadways: number;
  serviceDates: readonly string[];
  relevantExpected: number;
  observed: number;
  supportedNonOperation: number;
}

export interface WaitPartitionInput {
  scope: BoardingScope;
  methodVersion: string;
  compatibilityKey: string;
  /** Already-resolved UTC window. */
  query: TimeWindow;
  exposure: readonly WaitExposureSlice[];
  guaranteed: readonly BoardingProxy[];
  possible: readonly PossibleOpportunity[];
  coverage: readonly WaitCoverageSlice[];
  schedule: WaitSchedule;
  accounting?: WaitAccounting | null;
}

// ---------------------------------------------------------------------------
// Output

export type ScheduleUnavailableReason = 'empty-exposure' | 'schedule-incomplete' | 'no-next-scheduled-guard';

/** Baseline over EXACTLY the estimand's mask. Excess is signed, never clipped. */
export interface ScheduleComparison {
  status: 'bounds' | 'unavailable';
  reason: ScheduleUnavailableReason | null;
  scheduleComplete: boolean;
  /** Exposure with no next scheduled proxy in its spell (no tail cap). */
  uncappedMs: number;
  baselineAreaSec2: number | null;
  baselineMeanSec: number | null;
  excessLowerAreaSec2: number | null;
  excessUpperAreaSec2: number | null;
  excessMeanLowerSec: number | null;
  excessMeanUpperSec: number | null;
}

export interface WaitEstimand {
  label: 'whole-declared-exposure' | 'observed-supported-subtotal';
  mask: readonly TimeWindow[];
  exposureMs: number;
  lowerAreaSec2: number;
  /** null when some positive exposure has no certainly-future guaranteed event. */
  upperAreaSec2: number | null;
  meanLowerSec: number | null;
  meanUpperSec: number | null;
  unboundedMs: number;
  schedule: ScheduleComparison;
}

export interface WholeExposureEstimand extends WaitEstimand {
  label: 'whole-declared-exposure';
  /** Exposure outside the observed-supported subtotal. */
  unknownMs: number;
  /** Unknown exposure whose upper bound is nevertheless finite (cross-gap,
   * cross-release/continuity or unqualified-event caps). */
  finiteUpperUnknownMs: number;
  /** Exposure inside qualified, fresh, joined, compatible coverage. */
  freshJoinedMs: number;
}

export interface SupportedSubtotal extends WaitEstimand {
  label: 'observed-supported-subtotal';
}

export interface PassengerWaitSummary {
  version: typeof PASSENGER_WAIT_VERSION;
  kind: 'passenger-wait';
  scope: BoardingScope;
  methodVersion: string;
  compatibilityKey: string;
  /** Every release used: exposure, guaranteed events and possible
   * opportunities of exposed spells (upper caps and lower bounds), declared
   * outages there, and the original schedule. */
  releaseIds: readonly string[];
  /** Accounting ownership: the union of half-open query windows whose counts
   * this summary carries (one window per summarize call). Sorted, disjoint,
   * contains whole.mask. Pooling never combines counts of overlapping owners. */
  ownershipMask: readonly TimeWindow[];
  whole: WholeExposureEstimand;
  supported: SupportedSubtotal;
  accounting: WaitAccounting | null;
}

// ---------------------------------------------------------------------------
// Validation

function fail(message: string): never {
  throw new PassengerWaitInputError(message);
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null;
}

function checkMs(v: unknown, what: string): number {
  if (typeof v !== 'number' || !Number.isFinite(v) || Math.abs(v) > MAX_ABS_MS) fail(`${what} must be a finite epoch-ms number`);
  return v;
}

function checkId(v: unknown, what: string, max = MAX_ID_LENGTH): string {
  if (typeof v !== 'string' || v.length === 0 || v.length > max) fail(`${what} must be a non-empty string of at most ${max} characters`);
  return v;
}

function checkKey(v: unknown, what: string): string {
  return checkId(v, what, MAX_COMPATIBILITY_KEY_LENGTH);
}

function checkServiceDate(v: unknown, what: string): string {
  if (!isRealServiceDate(v)) fail(`${what} must be a real YYYY-MM-DD date`);
  return v;
}

function checkBool(v: unknown, what: string): boolean {
  if (typeof v !== 'boolean') fail(`${what} must be a boolean`);
  return v;
}

function checkCount(v: unknown, what: string): number {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0) fail(`${what} must be a non-negative integer`);
  return v;
}

function checkList(v: unknown, cap: number, what: string): readonly unknown[] {
  if (!Array.isArray(v)) fail(`${what} must be an array`);
  if (v.length > cap) fail(`${what} has ${v.length} entries, above the cap of ${cap}`);
  return v;
}

function checkWindow(v: unknown, what: string): TimeWindow {
  if (!isObj(v)) fail(`${what} must be an object`);
  const fromMs = checkMs(v.fromMs, `${what}.fromMs`);
  const toMs = checkMs(v.toMs, `${what}.toMs`);
  if (toMs < fromMs) fail(`${what} ends before it starts`);
  return { fromMs, toMs };
}

function checkBounds(v: unknown, what: string): TimeBounds {
  if (!isObj(v)) fail(`${what} must be an object`);
  const lowerMs = checkMs(v.lowerMs, `${what}.lowerMs`);
  const upperMs = checkMs(v.upperMs, `${what}.upperMs`);
  if (upperMs < lowerMs) fail(`${what} has upper below lower`);
  return { lowerMs, upperMs };
}

function checkEpoch(v: unknown, what: string): ObservationEpoch {
  if (!isObj(v)) fail(`${what} must be an object`);
  const key = v.compatibilityKey;
  return {
    releaseId: checkId(v.releaseId, `${what}.releaseId`),
    methodVersion: checkId(v.methodVersion, `${what}.methodVersion`),
    compatibilityKey: key === null ? null : checkKey(key, `${what}.compatibilityKey`),
    continuityId: checkId(v.continuityId, `${what}.continuityId`),
  };
}

function checkScope(v: unknown, what: string): BoardingScope {
  if (!isObj(v)) fail(`${what} must be an object`);
  const { mode, direction, proxy } = v;
  if (mode !== 'tram' && mode !== 'bus') fail(`${what}.mode is invalid`);
  if (direction !== 0 && direction !== 1) fail(`${what}.direction is invalid`);
  if (proxy !== 'arrival' && proxy !== 'terminal-departure') fail(`${what}.proxy is invalid`);
  return {
    mode,
    platformId: checkId(v.platformId, `${what}.platformId`),
    routeId: checkId(v.routeId, `${what}.routeId`),
    direction,
    proxy,
  };
}

function sameScope(a: BoardingScope, b: BoardingScope): boolean {
  return a.mode === b.mode && a.platformId === b.platformId && a.routeId === b.routeId
    && a.direction === b.direction && a.proxy === b.proxy;
}

function checkAccounting(v: unknown, what: string): WaitAccounting {
  if (!isObj(v)) fail(`${what} must be an object`);
  const dates = checkList(v.serviceDates, WAIT_LIMITS.serviceDates, `${what}.serviceDates`);
  const unique = new Set<string>();
  dates.forEach((d, i) => {
    unique.add(checkServiceDate(d, `${what}.serviceDates[${i}]`));
  });
  const relevantExpected = checkCount(v.relevantExpected, `${what}.relevantExpected`);
  const observed = checkCount(v.observed, `${what}.observed`);
  const supportedNonOperation = checkCount(v.supportedNonOperation, `${what}.supportedNonOperation`);
  if (observed + supportedNonOperation > relevantExpected) fail(`${what} accounts for more opportunities than expected`);
  return {
    qualifiedHeadways: checkCount(v.qualifiedHeadways, `${what}.qualifiedHeadways`),
    serviceDates: [...unique].sort(),
    relevantExpected,
    observed,
    supportedNonOperation,
  };
}

interface CheckedGuaranteed {
  eventId: string;
  scope: BoardingScope;
  epoch: ObservationEpoch;
  serviceSpellId: string;
  serviceDate: string;
  stopOccurrence: number;
  time: TimeBounds;
  evidenceThroughMs: number;
  qualified: boolean;
  qualificationReasons: string[];
  episodeStatus: BoardingProxy['episodeStatus'];
}

/** Full structural check of a guaranteed proxy. Times may be synthetic
 * (zero-relative, even negative) here, unlike the actual-source adapter, but
 * the endpoint can never post-date the evidence that certified it, and a
 * `qualified: true` flag that contradicts its own reasons is rejected rather
 * than trusted. */
function checkGuaranteed(v: unknown, what: string): CheckedGuaranteed {
  if (!isObj(v)) fail(`${what} must be an object`);
  const status = v.episodeStatus;
  if (status !== 'complete' && status !== 'ambiguous' && status !== 'censored') fail(`${what}.episodeStatus is invalid`);
  const time = checkBounds(v.time, `${what}.time`);
  const evidenceThroughMs = checkMs(v.evidenceThroughMs, `${what}.evidenceThroughMs`);
  if (evidenceThroughMs < time.upperMs) fail(`${what}.evidenceThroughMs precedes the endpoint's upper bound`);
  const qualified = checkBool(v.qualified, `${what}.qualified`);
  const reasonsIn = checkList(v.qualificationReasons, WAIT_LIMITS.qualificationReasons, `${what}.qualificationReasons`);
  const qualificationReasons = reasonsIn.map((r, i) => checkId(r, `${what}.qualificationReasons[${i}]`));
  if (qualified && qualificationReasons.length > 0) fail(`${what} is qualified but lists qualification reasons`);
  return {
    eventId: checkId(v.eventId, `${what}.eventId`),
    scope: checkScope(v.scope, `${what}.scope`),
    epoch: checkEpoch(v.epoch, `${what}.epoch`),
    serviceSpellId: checkId(v.serviceSpellId, `${what}.serviceSpellId`),
    serviceDate: checkServiceDate(v.serviceDate, `${what}.serviceDate`),
    stopOccurrence: checkCount(v.stopOccurrence, `${what}.stopOccurrence`),
    time,
    evidenceThroughMs,
    qualified,
    qualificationReasons,
    episodeStatus: status,
  };
}

/** The adapter certified the chosen endpoint individually; the episode status
 * (censored/ambiguous other endpoint) is deliberately NOT consulted. The
 * bracket cap is kept as defence in depth. Wide events may still upper-cap. */
function effectivelyQualified(g: { qualified: boolean; qualificationReasons: readonly string[]; time: TimeBounds }): boolean {
  return g.qualified && g.qualificationReasons.length === 0
    && g.time.upperMs - g.time.lowerMs <= MAX_QUALIFIED_EVENT_BRACKET_MS;
}

interface CheckedCoverage {
  window: TimeWindow;
  spell: string;
  epoch: ObservationEpoch;
  /** status 'qualified' + fresh + joined (compatibility is judged by the caller). */
  assertsComplete: boolean;
}

/** One coverage slice, validated identically for summaries and headways. */
function checkCoverage(v: unknown, what: string): CheckedCoverage {
  const window = checkWindow(v, what);
  const r = v as Record<string, unknown>;
  const spell = checkId(r.serviceSpellId, `${what}.serviceSpellId`);
  const epoch = checkEpoch(r.epoch, `${what}.epoch`);
  if (r.status !== 'qualified' && r.status !== 'unknown') fail(`${what}.status is invalid`);
  const fresh = checkBool(r.fresh, `${what}.fresh`);
  const joined = checkBool(r.joined, `${what}.joined`);
  if (typeof r.reason !== 'string' || r.reason.length > MAX_ID_LENGTH) fail(`${what}.reason must be a short string`);
  return { window, spell, epoch, assertsComplete: r.status === 'qualified' && fresh && joined };
}

/** One possible opportunity, validated identically for summaries and headways. */
interface CheckedPossible { opportunityId: string | null; spell: string; epoch: ObservationEpoch; time: TimeBounds | null }
function checkPossible(v: unknown, what: string): CheckedPossible {
  if (!isObj(v)) fail(`${what} must be an object`);
  const spell = checkId(v.serviceSpellId, `${what}.serviceSpellId`);
  const epoch = checkEpoch(v.epoch, `${what}.epoch`);
  const time = v.time === null ? null : checkBounds(v.time, `${what}.time`);
  const opportunityId = v.opportunityId === undefined ? null : checkId(v.opportunityId, `${what}.opportunityId`);
  return { opportunityId, spell, epoch, time };
}

function registerPossible(p: CheckedPossible, identities: Map<string, string>): string {
  const { spell, epoch, time, opportunityId } = p;
  const fingerprint = JSON.stringify([spell, epoch.releaseId, epoch.methodVersion, epoch.compatibilityKey, epoch.continuityId,
    time === null ? null : time.lowerMs, time === null ? null : time.upperMs]);
  if (opportunityId !== null) {
    const previous = identities.get(opportunityId);
    if (previous !== undefined && previous !== fingerprint) fail('possible opportunity identity has conflicting evidence');
    identities.set(opportunityId, fingerprint);
  }
  return fingerprint;
}

/** Canonical content of a checked guaranteed proxy (event-ID de-duplication). */
function guaranteedFingerprint(g: CheckedGuaranteed): string {
  return JSON.stringify([g.scope.mode, g.scope.platformId, g.scope.routeId, g.scope.direction, g.scope.proxy,
    g.serviceSpellId, g.serviceDate, g.stopOccurrence, g.time.lowerMs, g.time.upperMs,
    g.evidenceThroughMs, g.epoch.releaseId, g.epoch.methodVersion, g.epoch.compatibilityKey, g.epoch.continuityId,
    g.qualified, g.qualificationReasons, g.episodeStatus]);
}

/** Bounded evidence envelope per service spell (see the header). Collection is
 * O(1) per record; check() sorts the envelopes once, O(S log S), and never
 * compares spell pairs. */
class SpellEnvelopes {
  private readonly env = new Map<string, { fromMs: number; toMs: number }>();
  private readonly nullTime = new Set<string>();

  add(spell: string, fromMs: number, toMs: number): void {
    const e = this.env.get(spell);
    if (!e) {
      this.env.set(spell, { fromMs, toMs });
      return;
    }
    if (fromMs < e.fromMs) e.fromMs = fromMs;
    if (toMs > e.toMs) e.toMs = toMs;
  }

  addNullTime(spell: string): void {
    this.nullTime.add(spell);
  }

  /** Rejects positive-time overlap between different spells (touching is
   * allowed) and a null-time possible in a spell with no bounded envelope. */
  check(what: string): void {
    for (const s of this.nullTime) {
      if (!this.env.has(s)) fail(`${what}: a null-time possible opportunity lies in a service spell with no bounded evidence`);
    }
    const list = [...this.env.values()].sort((a, b) => a.fromMs - b.fromMs || a.toMs - b.toMs);
    let maxTo = -Infinity;
    for (const e of list) {
      if (e.fromMs < maxTo) fail(`${what}: evidence of different service spells overlaps in time`);
      if (e.toMs > maxTo) maxTo = e.toMs;
    }
  }
}

function epochCompatible(e: ObservationEpoch, methodVersion: string, compatibilityKey: string): boolean {
  return e.methodVersion === methodVersion && e.compatibilityKey !== null && e.compatibilityKey === compatibilityKey;
}

/** Release + continuity: the "same line" required for supported/qualified use. */
function lineKey(e: ObservationEpoch): string {
  return JSON.stringify([e.releaseId, e.continuityId]);
}

const UNQUALIFIED_LINE = '!unqualified'; // never equal to a JSON line key

// ---------------------------------------------------------------------------
// Numeric helpers

/** ∫ (C - t) dt over [x0, x0 + d], in s², with g = C - x0 >= d. */
export function envelopeAreaSec2(durationMs: number, capFromStartMs: number): number {
  return (durationMs * capFromStartMs - (durationMs * durationMs) / 2) / 1e6;
}

/** Neumaier compensated sum. */
class Sum {
  private s = 0;
  private c = 0;
  add(x: number): void {
    const t = this.s + x;
    this.c += Math.abs(this.s) >= Math.abs(x) ? (this.s - t) + x : (x - t) + this.s;
    this.s = t;
  }
  get value(): number {
    return this.s + this.c;
  }
}

/** First index in [0, n) where the monotone predicate turns true (n if never). */
function firstIndex(n: number, pred: (i: number) => boolean): number {
  let lo = 0;
  let hi = n;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (pred(mid)) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

function mergeWindows(ws: readonly TimeWindow[]): TimeWindow[] {
  const sorted = ws.filter((w) => w.toMs > w.fromMs).sort((a, b) => a.fromMs - b.fromMs || a.toMs - b.toMs);
  const out: TimeWindow[] = [];
  for (const w of sorted) {
    const last = out[out.length - 1];
    if (last && w.fromMs <= last.toMs) {
      if (w.toMs > last.toMs) last.toMs = w.toMs;
    } else {
      out.push({ fromMs: w.fromMs, toMs: w.toMs });
    }
  }
  return out;
}

/** Union of CLOSED windows, keeping zero-length (point) windows. Sorted. */
function mergeClosed(ws: readonly TimeWindow[]): TimeWindow[] {
  const sorted = ws.slice().sort((a, b) => a.fromMs - b.fromMs || a.toMs - b.toMs);
  const out: TimeWindow[] = [];
  for (const w of sorted) {
    const last = out[out.length - 1];
    if (last && w.fromMs <= last.toMs) {
      if (w.toMs > last.toMs) last.toMs = w.toMs;
    } else {
      out.push({ fromMs: w.fromMs, toMs: w.toMs });
    }
  }
  return out;
}

/** Merged window containing [x0, x1], or undefined. */
function containing(merged: readonly TimeWindow[], x0: number, x1: number): TimeWindow | undefined {
  const j = firstIndex(merged.length, (k) => merged[k].fromMs > x0) - 1;
  return j >= 0 && merged[j].toMs >= x1 ? merged[j] : undefined;
}

/** Index of the first merged-closed outage that reaches past x0 (toMs > x0),
 * or negative.length. Outages are sorted and disjoint, so every later one also
 * reaches past x0; a point outage exactly at x0 (already in the past) is skipped. */
function firstOutageAfter(negative: readonly TimeWindow[], x0: number): number {
  return firstIndex(negative.length, (k) => negative[k].toMs > x0);
}

/** Line coverage over [x0, x1] given merged positive windows of ONE
 * release/continuity line and the spell's merged-closed outages (any line):
 * NaN when some outage touches the open interior or no positive window spans
 * it; otherwise E = the first uncovered instant at or after x1 (the positive
 * window end, or the start of the next outage, a point outage at x1 included). */
function coveredUntil(cover: readonly TimeWindow[] | undefined, negative: readonly TimeWindow[], x0: number, x1: number): number {
  const w = cover ? containing(cover, x0, x1) : undefined;
  if (!w) return Number.NaN;
  const i = firstOutageAfter(negative, x0);
  if (i === negative.length) return w.toMs;
  if (negative[i].fromMs < x1) return Number.NaN;
  return Math.min(w.toMs, negative[i].fromMs);
}

/** Closed intervals stored as independently sorted lower and upper stamps.
 * count(from, to) = |{ [l,u] : l <= to && u >= from }| in O(log n), using
 * #(l <= to) - #(u < from) (u < from <= to implies l <= to). */
class IntervalCounter {
  private readonly lower: Float64Array;
  private readonly upper: Float64Array;

  constructor(items: readonly TimeBounds[]) {
    this.lower = Float64Array.from(items, (x) => x.lowerMs).sort();
    this.upper = Float64Array.from(items, (x) => x.upperMs).sort();
  }

  count(from: number, to: number): number {
    const lo = this.lower;
    const up = this.upper;
    return firstIndex(lo.length, (i) => lo[i] > to) - firstIndex(up.length, (i) => up[i] >= from);
  }
}

interface Interval { p: number; q: number }

/** Intervals sorted by q with suffix minima of p (sufP[n] = +Infinity). */
function suffixMinP(items: readonly Interval[]): { q: Float64Array; sufP: Float64Array } {
  const s = items.slice().sort((x, y) => x.q - y.q);
  const q = new Float64Array(s.length);
  const sufP = new Float64Array(s.length + 1);
  sufP[s.length] = Infinity;
  for (let i = s.length - 1; i >= 0; i--) {
    q[i] = s[i].q;
    sufP[i] = Math.min(s[i].p, sufP[i + 1]);
  }
  return { q, sufP };
}

// ---------------------------------------------------------------------------
// Kernel

interface GEvent { a: number; b: number; qualified: boolean; line: string }
interface ExposurePiece extends TimeWindow { line: string; release: string }

interface SpellWork {
  exposure: ExposurePiece[];
  guaranteed: GEvent[];
  possible: Interval[];
  /** Positive (qualified, fresh, joined, compatible) coverage per
   * release/continuity line. Only the exposure's own line is ever consulted. */
  support: Map<string, TimeWindow[]>;
  /** Every other declared coverage slice: a known outage that overrides. */
  blind: TimeWindow[];
  schedule: number[];
}

interface RawSums {
  exposure: Sum;
  lower: Sum;
  upper: Sum;
  unbounded: Sum;
  baseline: Sum;
  uncapped: Sum;
}

function rawSums(): RawSums {
  return { exposure: new Sum(), lower: new Sum(), upper: new Sum(), unbounded: new Sum(), baseline: new Sum(), uncapped: new Sum() };
}

interface Totals {
  whole: RawSums;
  supported: RawSums;
  freshJoined: Sum;
  finiteUpperUnknown: Sum;
  supportedWindows: TimeWindow[];
}

function integrateSpell(sp: SpellWork, T: Totals): void {
  // Upper: events by lower stamp a; suffix minimum of b.
  const byA = sp.guaranteed.slice().sort((x, y) => x.a - y.a);
  const nA = byA.length;
  const sufB = new Float64Array(nA + 1);
  sufB[nA] = Infinity;
  for (let i = nA - 1; i >= 0; i--) sufB[i] = Math.min(byA[i].b, sufB[i + 1]);

  // Lower candidates: guaranteed + possible, by q; suffix minimum of p. The
  // uncovered-time candidate is line-specific and queried per segment.
  const lowerIdx = suffixMinP([...byA.map((e) => ({ p: e.a, q: e.b })), ...sp.possible]);
  const possibleIdx = suffixMinP(sp.possible);

  // Coverage: merged positive windows per EXPOSED line, one merged-closed
  // outage list for the whole spell (any line, any epoch). No subtraction.
  const negative = mergeClosed(sp.blind);
  const lineCover = new Map<string, TimeWindow[]>();
  for (const piece of sp.exposure) {
    if (!lineCover.has(piece.line)) lineCover.set(piece.line, mergeWindows(sp.support.get(piece.line) ?? []));
  }

  // Support blockers: guaranteed events by b; per suffix keep the minimal a of
  // the best line and the minimal a among all OTHER lines (top-2 distinct).
  const byB = sp.guaranteed.slice().sort((x, y) => x.b - y.b);
  const nB = byB.length;
  const bStamp = new Float64Array(nB);
  const best1A = new Float64Array(nB + 1);
  const best2A = new Float64Array(nB + 1);
  const best1K = new Array<string>(nB + 1);
  best1A[nB] = Infinity;
  best2A[nB] = Infinity;
  best1K[nB] = '';
  for (let i = nB - 1; i >= 0; i--) {
    const e = byB[i];
    bStamp[i] = e.b;
    const k = e.qualified ? e.line : UNQUALIFIED_LINE;
    let a1 = best1A[i + 1];
    let k1 = best1K[i + 1];
    let a2 = best2A[i + 1];
    if (k === k1) {
      if (e.a < a1) a1 = e.a;
    } else if (e.a < a1) {
      a2 = a1;
      a1 = e.a;
      k1 = k;
    } else if (e.a < a2) {
      a2 = e.a;
    }
    best1A[i] = a1;
    best1K[i] = k1;
    best2A[i] = a2;
  }

  const sched = sp.schedule.slice().sort((x, y) => x - y);

  // Breakpoints: every stamp, exposed-line coverage edge and outage edge.
  const raw: number[] = [];
  for (const e of sp.guaranteed) raw.push(e.a, e.b);
  for (const v of sp.possible) {
    if (Number.isFinite(v.p)) raw.push(v.p);
    if (Number.isFinite(v.q)) raw.push(v.q);
  }
  for (const w of negative) raw.push(w.fromMs, w.toMs);
  for (const ws of lineCover.values()) for (const w of ws) raw.push(w.fromMs, w.toMs);
  for (const s of sched) raw.push(s);
  raw.sort((x, y) => x - y);
  const breaks: number[] = [];
  for (const x of raw) if (breaks.length === 0 || breaks[breaks.length - 1] !== x) breaks.push(x);

  const segment = (x0: number, x1: number, piece: ExposurePiece): void => {
    const d = x1 - x0;
    // On the open segment, "stamp >= t" is exactly "stamp >= x1".
    const iA = firstIndex(nA, (i) => byA[i].a >= x1);
    const C = sufB[iA];
    // E: first instant >= x1 not covered on the exposure's exact line; NaN when
    // the segment itself is uncovered (lower 0, never fresh+joined/supported).
    const E = coveredUntil(lineCover.get(piece.line), negative, x0, x1);
    const covered = !Number.isNaN(E);
    const P = covered ? Math.min(lowerIdx.sufP[firstIndex(lowerIdx.q.length, (i) => lowerIdx.q[i] >= x1)], E) : x0;
    const lowerArea = P >= x1 ? envelopeAreaSec2(d, P - x0) : 0;
    const finiteUpper = C !== Infinity;
    const upperArea = finiteUpper ? envelopeAreaSec2(d, C - x0) : 0;
    const iS = firstIndex(sched.length, (i) => sched[i] >= x1);
    const D = iS < sched.length ? sched[iS] : undefined;
    const baselineArea = D === undefined ? 0 : envelopeAreaSec2(d, D - x0);

    // Supported: covered on this line through the cap C, no possible run and no
    // other-line/unqualified event that could arrive before C.
    let supported = false;
    const outageIndex = firstOutageAfter(negative, x0);
    const outageThroughCap = outageIndex < negative.length && negative[outageIndex].fromMs <= C;
    if (finiteUpper && covered && E >= C && !outageThroughCap) {
      const posP = possibleIdx.sufP[firstIndex(possibleIdx.q.length, (i) => possibleIdx.q[i] >= x1)];
      if (posP > C) {
        const iB = firstIndex(nB, (i) => bStamp[i] >= x1);
        const blocker = best1K[iB] !== piece.line ? best1A[iB] : best2A[iB];
        supported = blocker > C;
      }
    }
    if (covered) T.freshJoined.add(d);
    if (finiteUpper && !supported) T.finiteUpperUnknown.add(d);

    const targets = supported ? [T.whole, T.supported] : [T.whole];
    for (const s of targets) {
      s.exposure.add(d);
      s.lower.add(lowerArea);
      if (finiteUpper) s.upper.add(upperArea);
      else s.unbounded.add(d);
      if (D === undefined) s.uncapped.add(d);
      else s.baseline.add(baselineArea);
    }
    if (supported) T.supportedWindows.push({ fromMs: x0, toMs: x1 });
  };

  for (const piece of sp.exposure) {
    let x0 = piece.fromMs;
    let k = firstIndex(breaks.length, (i) => breaks[i] > x0);
    while (x0 < piece.toMs) {
      const x1 = k < breaks.length && breaks[k] < piece.toMs ? breaks[k] : piece.toMs;
      segment(x0, x1, piece);
      x0 = x1;
      k++;
    }
  }
}

interface RawEstimand {
  exposureMs: number;
  lowerAreaSec2: number;
  upperAreaSec2: number | null;
  unboundedMs: number;
  scheduleComplete: boolean;
  uncappedMs: number;
  baselineAreaSec2: number | null;
}

function finishEstimand<L extends WaitEstimand['label']>(label: L, mask: readonly TimeWindow[], r: RawEstimand): WaitEstimand & { label: L } {
  const sec = r.exposureMs / 1000;
  const mean = (area: number | null): number | null => (area === null || !(sec > 0) ? null : area / sec);
  const reason: ScheduleUnavailableReason | null = !(r.exposureMs > 0)
    ? 'empty-exposure'
    : !r.scheduleComplete
      ? 'schedule-incomplete'
      : r.uncappedMs > 0 || r.baselineAreaSec2 === null
        ? 'no-next-scheduled-guard'
        : null;
  const base = reason === null ? r.baselineAreaSec2 : null;
  const excessLower = base === null ? null : r.lowerAreaSec2 - base;
  const excessUpper = base === null || r.upperAreaSec2 === null ? null : r.upperAreaSec2 - base;
  return {
    label,
    mask: mask.map((w) => ({ fromMs: w.fromMs, toMs: w.toMs })),
    exposureMs: r.exposureMs,
    lowerAreaSec2: r.lowerAreaSec2,
    upperAreaSec2: r.upperAreaSec2,
    meanLowerSec: mean(r.lowerAreaSec2),
    meanUpperSec: mean(r.upperAreaSec2),
    unboundedMs: r.unboundedMs,
    schedule: {
      status: reason === null ? 'bounds' : 'unavailable',
      reason,
      scheduleComplete: r.scheduleComplete,
      uncappedMs: r.uncappedMs,
      baselineAreaSec2: r.scheduleComplete && r.uncappedMs === 0 ? r.baselineAreaSec2 : null,
      baselineMeanSec: mean(base),
      excessLowerAreaSec2: excessLower,
      excessUpperAreaSec2: excessUpper,
      excessMeanLowerSec: mean(excessLower),
      excessMeanUpperSec: mean(excessUpper),
    },
  };
}

function rawFromSums(s: RawSums, scheduleComplete: boolean): RawEstimand {
  const unbounded = s.unbounded.value;
  const uncapped = s.uncapped.value;
  return {
    exposureMs: s.exposure.value,
    lowerAreaSec2: s.lower.value,
    upperAreaSec2: unbounded > 0 ? null : s.upper.value,
    unboundedMs: unbounded,
    scheduleComplete,
    uncappedMs: uncapped,
    baselineAreaSec2: scheduleComplete && uncapped === 0 ? s.baseline.value : null,
  };
}

/** Analytic wait-bound integration over one canonical partition. Throws
 * PassengerWaitInputError on malformed, non-finite, oversized or
 * partition-violating input; never truncates. */
export function summarizePassengerWait(input: WaitPartitionInput): PassengerWaitSummary {
  if (!isObj(input)) fail('input must be an object');
  const scope = checkScope(input.scope, 'scope');
  const methodVersion = checkId(input.methodVersion, 'methodVersion');
  const compatibilityKey = checkKey(input.compatibilityKey, 'compatibilityKey');
  const query = checkWindow(input.query, 'query');
  if (!(query.toMs > query.fromMs)) fail('query must have positive length');
  if (query.toMs - query.fromMs > WAIT_LIMITS.querySpanMs) fail('query span is above the cap');
  const exposureIn = checkList(input.exposure, WAIT_LIMITS.exposureSlices, 'exposure');
  const guaranteedIn = checkList(input.guaranteed, WAIT_LIMITS.guaranteed, 'guaranteed');
  const possibleIn = checkList(input.possible, WAIT_LIMITS.possible, 'possible');
  const coverageIn = checkList(input.coverage, WAIT_LIMITS.coverage, 'coverage');
  if (!isObj(input.schedule)) fail('schedule must be an object');
  const scheduleComplete = checkBool(input.schedule.complete, 'schedule.complete');
  const scheduleIn = checkList(input.schedule.times, WAIT_LIMITS.scheduleTimes, 'schedule.times');
  const accounting = input.accounting === undefined || input.accounting === null
    ? null
    : checkAccounting(input.accounting, 'accounting');
  const compatible = (e: ObservationEpoch): boolean => epochCompatible(e, methodVersion, compatibilityKey);

  const envelopes = new SpellEnvelopes();
  /** Spells with any declared exposure slice (before clipping to the query). */
  const declaredSpells = new Set<string>();

  // Exposure: union per (spell, release, continuity); different contexts must not overlap.
  const groups = new Map<string, { spell: string; line: string; release: string; windows: TimeWindow[] }>();
  exposureIn.forEach((raw, i) => {
    const what = `exposure[${i}]`;
    const w = checkWindow(raw, what);
    const r = raw as Record<string, unknown>;
    const spell = checkId(r.serviceSpellId, `${what}.serviceSpellId`);
    const epoch = checkEpoch(r.epoch, `${what}.epoch`);
    if (!compatible(epoch)) fail(`${what} epoch does not match the partition method/compatibilityKey`);
    envelopes.add(spell, w.fromMs, w.toMs); // original declared window
    declaredSpells.add(spell);
    const fromMs = Math.max(w.fromMs, query.fromMs);
    const toMs = Math.min(w.toMs, query.toMs);
    if (!(toMs > fromMs)) return;
    const line = lineKey(epoch);
    const key = JSON.stringify([spell, line]);
    let g = groups.get(key);
    if (!g) groups.set(key, (g = { spell, line, release: epoch.releaseId, windows: [] }));
    g.windows.push({ fromMs, toMs });
  });
  const pieces: (ExposurePiece & { spell: string })[] = [];
  for (const g of groups.values()) {
    for (const w of mergeWindows(g.windows)) pieces.push({ ...w, spell: g.spell, line: g.line, release: g.release });
  }
  pieces.sort((a, b) => a.fromMs - b.fromMs || a.toMs - b.toMs);
  let maxTo = -Infinity;
  for (const p of pieces) {
    if (p.fromMs < maxTo) fail('exposure slices with different spell/epoch overlap');
    maxTo = Math.max(maxTo, p.toMs);
  }

  const spells = new Map<string, SpellWork>();
  const releases = new Set<string>();
  for (const p of pieces) {
    let sp = spells.get(p.spell);
    if (!sp) spells.set(p.spell, (sp = { exposure: [], guaranteed: [], possible: [], support: new Map(), blind: [], schedule: [] }));
    sp.exposure.push({ fromMs: p.fromMs, toMs: p.toMs, line: p.line, release: p.release });
    releases.add(p.release);
  }
  const owned = (stampMs: number): boolean => query.fromMs <= stampMs && stampMs < query.toMs;

  // Guaranteed: dedupe by eventId (identical content only). Incompatible
  // method/key is demoted to a possible opportunity: it may lower the lower
  // bound, never cap the upper or support anything. Every record (exposed
  // spell or not) feeds its spell envelope and the accounting cross-check.
  const seen = new Map<string, string>();
  let ownedCompatible = 0;
  let ownedQualified = 0;
  guaranteedIn.forEach((raw, i) => {
    const g = checkGuaranteed(raw, `guaranteed[${i}]`);
    if (!sameScope(g.scope, scope)) fail(`guaranteed[${i}] lies outside the partition scope`);
    const fp = guaranteedFingerprint(g);
    const prior = seen.get(g.eventId);
    if (prior !== undefined) {
      if (prior !== fp) fail(`guaranteed[${i}] repeats an eventId with different content`);
      return;
    }
    seen.set(g.eventId, fp);
    envelopes.add(g.serviceSpellId, g.time.lowerMs, g.time.upperMs);
    const isCompatible = compatible(g.epoch);
    const isQualified = effectivelyQualified(g);
    if (isCompatible && owned(g.time.upperMs)) {
      ownedCompatible++;
      if (isQualified) ownedQualified++;
    }
    const sp = spells.get(g.serviceSpellId);
    if (!sp) return;
    releases.add(g.epoch.releaseId); // caps the upper and/or lowers the lower bound
    if (isCompatible) {
      sp.guaranteed.push({ a: g.time.lowerMs, b: g.time.upperMs, qualified: isQualified, line: lineKey(g.epoch) });
    } else {
      sp.possible.push({ p: g.time.lowerMs, q: g.time.upperMs });
    }
  });

  // Distinct expected occurrences may share the same uncertain interval.
  // Without explicit identities, identical descriptors conservatively count once.
  const possibleRecords = new Set<string>();
  const identifiedPossibleRecords = new Set<string>();
  const identifiedDescriptors = new Set<string>();
  const possibleIdentities = new Map<string, string>();
  possibleIn.forEach((raw, i) => {
    const p = checkPossible(raw, `possible[${i}]`);
    const { spell, epoch, time, opportunityId } = p;
    const fingerprint = registerPossible(p, possibleIdentities);
    if (time === null) envelopes.addNullTime(spell);
    else envelopes.add(spell, time.lowerMs, time.upperMs);
    if (declaredSpells.has(spell)) {
      if (opportunityId === null) possibleRecords.add(fingerprint);
      else {
        identifiedPossibleRecords.add(opportunityId);
        identifiedDescriptors.add(fingerprint);
      }
    }
    const sp = spells.get(spell);
    if (!sp) return;
    releases.add(epoch.releaseId);
    sp.possible.push(time === null ? { p: -Infinity, q: Infinity } : { p: time.lowerMs, q: time.upperMs });
  });

  coverageIn.forEach((raw, i) => {
    const c = checkCoverage(raw, `coverage[${i}]`);
    const positive = c.assertsComplete && compatible(c.epoch);
    if (positive) envelopes.add(c.spell, c.window.fromMs, c.window.toMs);
    const sp = spells.get(c.spell);
    if (!sp) return;
    if (!positive) {
      sp.blind.push(c.window); // declared outage: overrides overlapping positive claims of every line
      releases.add(c.epoch.releaseId);
      return;
    }
    // Positive claims are used only on their own line, whose release is
    // already an exposure release when it is used at all.
    const line = lineKey(c.epoch);
    let list = sp.support.get(line);
    if (!list) sp.support.set(line, (list = []));
    list.push(c.window);
  });

  scheduleIn.forEach((raw, i) => {
    const what = `schedule.times[${i}]`;
    if (!isObj(raw)) fail(`${what} must be an object`);
    const atMs = checkMs(raw.atMs, `${what}.atMs`);
    const spell = checkId(raw.serviceSpellId, `${what}.serviceSpellId`);
    const epoch = checkEpoch(raw.epoch, `${what}.epoch`);
    if (!compatible(epoch)) fail(`${what} epoch does not match the partition method/compatibilityKey`);
    envelopes.add(spell, atMs, atMs);
    const sp = spells.get(spell);
    if (!sp) return;
    releases.add(epoch.releaseId);
    sp.schedule.push(atMs);
  });

  envelopes.check('input');

  for (const fingerprint of identifiedDescriptors) possibleRecords.delete(fingerprint);

  if (accounting !== null) {
    if (accounting.qualifiedHeadways > ownedQualified) {
      fail('accounting.qualifiedHeadways exceeds the qualified compatible guaranteed events owned by the query');
    }
    if (accounting.observed > ownedCompatible) fail('accounting.observed exceeds the compatible guaranteed events owned by the query');
    if (accounting.relevantExpected - accounting.observed - accounting.supportedNonOperation > possibleRecords.size + identifiedPossibleRecords.size) {
      fail('accounting leaves more expected opportunities unresolved than there are possible opportunity records');
    }
  }

  const T: Totals = {
    whole: rawSums(),
    supported: rawSums(),
    freshJoined: new Sum(),
    finiteUpperUnknown: new Sum(),
    supportedWindows: [],
  };
  // Deterministic accumulation order (order/duplicate invariance of sums).
  for (const id of [...spells.keys()].sort()) integrateSpell(spells.get(id)!, T);

  const wholeRaw = rawFromSums(T.whole, scheduleComplete);
  const supportedRaw = rawFromSums(T.supported, scheduleComplete);
  const whole = finishEstimand('whole-declared-exposure', mergeWindows(pieces), wholeRaw);
  const supported = finishEstimand('observed-supported-subtotal', mergeWindows(T.supportedWindows), supportedRaw);
  return {
    version: PASSENGER_WAIT_VERSION,
    kind: 'passenger-wait',
    scope: { ...scope },
    methodVersion,
    compatibilityKey,
    releaseIds: [...releases].sort(),
    ownershipMask: [{ fromMs: query.fromMs, toMs: query.toMs }],
    whole: {
      ...whole,
      unknownMs: wholeRaw.exposureMs - supportedRaw.exposureMs,
      finiteUpperUnknownMs: T.finiteUpperUnknown.value,
      freshJoinedMs: T.freshJoined.value,
    },
    supported,
    accounting,
  };
}

// ---------------------------------------------------------------------------
// Exact headways

/** Exact mean wait for uniformly arriving passengers over COMPLETE headways:
 * sum(H²) / (2 sum(H)). Empty or zero total exposure → null (no number).
 * Computed as M · sum(r²) / (2 sum(r)) with r = H / M, M = max H, so no
 * intermediate overflows; the result is <= M / 2 and therefore always finite.
 * No cap on the value. */
export function meanWaitFromHeadways(headwaysSec: readonly number[]): number | null {
  const list = checkList(headwaysSec, WAIT_LIMITS.guaranteed, 'headwaysSec');
  let max = 0;
  list.forEach((h, i) => {
    if (typeof h !== 'number' || !Number.isFinite(h) || h < 0) fail(`headwaysSec[${i}] must be a finite non-negative number`);
    if (h > max) max = h;
  });
  if (!(max > 0)) return null;
  const sq = new Sum();
  const sum = new Sum();
  for (const h of list as readonly number[]) {
    const r = h / max;
    sq.add(r * r);
    sum.add(r);
  }
  return max * (sq.value / (2 * sum.value));
}

export type HeadwayIneligibility =
  | 'same-event'
  | 'previous-unqualified'
  | 'next-unqualified'
  | 'scope-mismatch'
  | 'incompatible-method'
  | 'service-spell-change'
  | 'release-or-continuity-change'
  | 'not-ordered'
  | 'coverage-gap'
  | 'unresolved-opportunity'
  | 'intervening-event';

export interface HeadwayEvidence {
  scope: BoardingScope;
  methodVersion: string;
  compatibilityKey: string;
  coverage: readonly WaitCoverageSlice[];
  possible: readonly PossibleOpportunity[];
  /** REQUIRED: the COMPLETE guaranteed list of the scope (every spell and
   * epoch), so adjacency is checked, never assumed. Both endpoints of every
   * queried pair must appear here with identical content. A missing list is an
   * input error. (A minimal test may list just the two endpoints.) */
  guaranteed: readonly BoardingProxy[];
}

/** PROCESSING-ONLY per-pair result: never persist it as a report cell. It
 * carries no identifiers, only eligibility, interval bounds and the owner stamp
 * used to count the headway in the half-open query window that owns it. */
export interface HeadwayQualification {
  eligible: boolean;
  reasons: HeadwayIneligibility[];
  /** Headway interval bounds; null when the pair is not ordered. */
  lowerSec: number | null;
  upperSec: number | null;
  /** Bucket owner: the NEXT event's upper stamp, in half-open windows. */
  ownerStampMs: number;
}

/** PROCESSING-ONLY index over one validated HeadwayEvidence. Identifiers stay
 * inside the closure. qualify() costs O(log N) per pair. */
export interface PreparedHeadwayEvidence {
  readonly qualify: (previous: BoardingProxy, next: BoardingProxy) => HeadwayQualification;
}

interface HeadwaySpellIndex {
  /** Merged positive compatible coverage per release/continuity line. */
  cover: Map<string, TimeWindow[]>;
  /** Merged-closed declared outages (any line, any epoch). */
  negative: TimeWindow[];
  nullPossible: boolean;
  possible: IntervalCounter;
  /** In-scope guaranteed events of the spell, any epoch or qualification. */
  events: IntervalCounter;
}

/** Validate the evidence ONCE and build an O(N log N) index. Same validation,
 * spell-envelope rule and coverage conflict rule as summarizePassengerWait.
 * Every relevant intervening record blocks a pair: any in-scope guaranteed
 * event of the spell (other than the two endpoints), any possible opportunity
 * of the spell, any outage or uncovered stretch on the previous event's line,
 * all over the closed span [previous.lower, next.upper]. */
export function prepareHeadwayEvidence(evidence: HeadwayEvidence): PreparedHeadwayEvidence {
  if (!isObj(evidence)) fail('evidence must be an object');
  const scope = checkScope(evidence.scope, 'evidence.scope');
  const methodVersion = checkId(evidence.methodVersion, 'evidence.methodVersion');
  const compatibilityKey = checkKey(evidence.compatibilityKey, 'evidence.compatibilityKey');
  const coverageIn = checkList(evidence.coverage, WAIT_LIMITS.coverage, 'evidence.coverage');
  const possibleIn = checkList(evidence.possible, WAIT_LIMITS.possible, 'evidence.possible');
  if (evidence.guaranteed === undefined || evidence.guaranteed === null) {
    fail('evidence.guaranteed is required: the complete guaranteed list of the scope');
  }
  const guaranteedIn = checkList(evidence.guaranteed, WAIT_LIMITS.guaranteed, 'evidence.guaranteed');
  const compatible = (e: ObservationEpoch): boolean => epochCompatible(e, methodVersion, compatibilityKey);
  const envelopes = new SpellEnvelopes();

  interface Builder { cover: Map<string, TimeWindow[]>; negative: TimeWindow[]; nullPossible: boolean; possible: TimeBounds[]; events: TimeBounds[] }
  const builders = new Map<string, Builder>();
  const builder = (spell: string): Builder => {
    let b = builders.get(spell);
    if (!b) builders.set(spell, (b = { cover: new Map(), negative: [], nullPossible: false, possible: [], events: [] }));
    return b;
  };

  const known = new Map<string, { fp: string; g: CheckedGuaranteed }>();
  guaranteedIn.forEach((raw, i) => {
    const g = checkGuaranteed(raw, `evidence.guaranteed[${i}]`);
    const fp = guaranteedFingerprint(g);
    const prior = known.get(g.eventId);
    if (prior !== undefined) {
      if (prior.fp !== fp) fail(`evidence.guaranteed[${i}] repeats an eventId with different content`);
      return;
    }
    known.set(g.eventId, { fp, g });
    if (!sameScope(g.scope, scope)) return; // lookup only; never a blocker of this scope
    envelopes.add(g.serviceSpellId, g.time.lowerMs, g.time.upperMs);
    builder(g.serviceSpellId).events.push(g.time);
  });

  coverageIn.forEach((raw, i) => {
    const c = checkCoverage(raw, `evidence.coverage[${i}]`);
    const b = builder(c.spell);
    if (!c.assertsComplete || !compatible(c.epoch)) {
      b.negative.push(c.window);
      return;
    }
    envelopes.add(c.spell, c.window.fromMs, c.window.toMs);
    const line = lineKey(c.epoch);
    let list = b.cover.get(line);
    if (!list) b.cover.set(line, (list = []));
    list.push(c.window);
  });

  const possibleIdentities = new Map<string, string>();
  possibleIn.forEach((raw, i) => {
    const p = checkPossible(raw, `evidence.possible[${i}]`);
    registerPossible(p, possibleIdentities);
    const { spell, time } = p;
    const b = builder(spell);
    if (time === null) {
      envelopes.addNullTime(spell);
      b.nullPossible = true;
    } else {
      envelopes.add(spell, time.lowerMs, time.upperMs);
      b.possible.push(time);
    }
  });

  envelopes.check('evidence');

  const index = new Map<string, HeadwaySpellIndex>();
  for (const [spell, b] of builders) {
    const cover = new Map<string, TimeWindow[]>();
    for (const [line, ws] of b.cover) cover.set(line, mergeWindows(ws));
    index.set(spell, {
      cover,
      negative: mergeClosed(b.negative),
      nullPossible: b.nullPossible,
      possible: new IntervalCounter(b.possible),
      events: new IntervalCounter(b.events),
    });
  }

  const lookup = (raw: BoardingProxy, what: string): CheckedGuaranteed => {
    const g = checkGuaranteed(raw, what);
    const k = known.get(g.eventId);
    if (k === undefined || k.fp !== guaranteedFingerprint(g)) fail(`${what} is not in evidence.guaranteed with identical content`);
    return k.g;
  };

  const qualify = (previous: BoardingProxy, next: BoardingProxy): HeadwayQualification => {
    const prev = lookup(previous, 'previous');
    const nxt = lookup(next, 'next');
    const reasons = new Set<HeadwayIneligibility>();
    // One event is never a headway with itself, whatever its stamps say.
    const same = prev.eventId === nxt.eventId;
    if (same) reasons.add('same-event');
    if (!effectivelyQualified(prev)) reasons.add('previous-unqualified');
    if (!effectivelyQualified(nxt)) reasons.add('next-unqualified');
    if (!sameScope(prev.scope, scope) || !sameScope(nxt.scope, scope)) reasons.add('scope-mismatch');
    if (!compatible(prev.epoch) || !compatible(nxt.epoch)) reasons.add('incompatible-method');
    if (prev.serviceSpellId !== nxt.serviceSpellId) reasons.add('service-spell-change');
    const line = lineKey(prev.epoch);
    if (line !== lineKey(nxt.epoch)) reasons.add('release-or-continuity-change');
    const ordered = prev.time.upperMs <= nxt.time.lowerMs;
    if (!ordered) reasons.add('not-ordered');

    const from = prev.time.lowerMs;
    const to = Math.max(nxt.time.upperMs, from);
    const spell = prev.serviceSpellId;
    const sp = index.get(spell);
    // Coverage: one positive window of the previous event's line spans
    // [from, to] and no outage reaches that closed evidence span.
    const w = sp ? containing(sp.cover.get(line) ?? [], from, to) : undefined;
    let gap = w === undefined;
    if (!gap && sp) {
      const i = firstIndex(sp.negative.length, (j) => sp.negative[j].toMs >= from);
      if (i < sp.negative.length && sp.negative[i].fromMs <= to) gap = true;
    }
    if (gap) reasons.add('coverage-gap');
    if (sp && (sp.nullPossible || sp.possible.count(from, to) > 0)) reasons.add('unresolved-opportunity');

    if (sp) {
      const touches = (g: CheckedGuaranteed): boolean => g.serviceSpellId === spell && sameScope(g.scope, scope)
        && g.time.lowerMs <= to && g.time.upperMs >= from;
      let others = sp.events.count(from, to);
      if (touches(prev)) others--;
      if (!same && touches(nxt)) others--;
      if (others > 0) reasons.add('intervening-event');
    }

    return {
      eligible: reasons.size === 0,
      reasons: [...reasons].sort(),
      lowerSec: ordered ? (nxt.time.lowerMs - prev.time.upperMs) / 1000 : null,
      upperSec: ordered ? (nxt.time.upperMs - prev.time.lowerMs) / 1000 : null,
      ownerStampMs: nxt.time.upperMs,
    };
  };
  return Object.freeze({ qualify });
}

/** One-off convenience: prepares the evidence and qualifies ONE pair, so it
 * costs O(N log N) per call. Batch callers MUST call prepareHeadwayEvidence
 * once and reuse its qualify(). */
export function qualifyHeadway(previous: BoardingProxy, next: BoardingProxy, evidence: HeadwayEvidence): HeadwayQualification {
  return prepareHeadwayEvidence(evidence).qualify(previous, next);
}

/** Deterministic ownership: a headway belongs to the half-open window
 * [fromMs, toMs) containing its next event's upper stamp. Pooling disjoint
 * windows therefore never counts one headway twice. */
export function ownsHeadway(window: TimeWindow, headway: Pick<HeadwayQualification, 'ownerStampMs'>): boolean {
  const w = checkWindow(window, 'window');
  checkMs(headway.ownerStampMs, 'ownerStampMs');
  return w.fromMs <= headway.ownerStampMs && headway.ownerStampMs < w.toMs;
}

// ---------------------------------------------------------------------------
// Publication gate

export type PublicationReason =
  | 'empty-exposure'
  | 'missing-accounting'
  | 'too-few-qualified-headways'
  | 'too-few-service-dates'
  | 'fresh-joined-coverage-below-95'
  | 'no-relevant-expected-opportunities'
  | 'accounted-opportunities-below-90'
  | 'unbounded-upper';

export interface PublicationGateInput {
  qualifiedHeadways: number;
  uniqueServiceDates: number;
  exposureMs: number;
  freshJoinedMs: number;
  relevantExpected: number;
  observed: number;
  supportedNonOperation: number;
  meanLowerSec: number | null;
  meanUpperSec: number | null;
}

/** Bounds are always retained, whatever the status. No midpoint, no CI. */
export interface PublicationDecision {
  status: 'point' | 'range' | 'insufficient';
  reasons: PublicationReason[];
  meanLowerSec: number | null;
  meanUpperSec: number | null;
  qualifiedHeadways: number;
  uniqueServiceDates: number;
  freshJoinedPercent: number | null;
  accountedPercent: number | null;
}

function checkMeasure(v: unknown, what: string): number {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) fail(`${what} must be a finite non-negative number`);
  return v;
}

/** ACTUAL wait bounds are physical waits and never negative. (Signed values
 * exist only as schedule-comparison excess, which is not gated here.) */
function checkMean(v: unknown, what: string): number | null {
  if (v === null) return null;
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) fail(`${what} must be a finite non-negative number or null`);
  return v;
}

/** Integer exposure/count totals can be compared exactly, even when a finite
 * aggregate is too large for intermediate multiplication in Number. Fractional
 * exposure uses a bounded ratio; neither path overflows. */
function belowPercent(part: number, total: number, percent: number): boolean {
  if (Number.isInteger(part) && Number.isInteger(total)) {
    return BigInt(part) * 100n < BigInt(total) * BigInt(percent);
  }
  return part / total < percent / 100;
}

/** Fixed policy: >=30 qualified headways, >=3 service dates, >=95% of exposure
 * in fresh+joined coverage, >=90% of relevant expected opportunities observed
 * or supported-non-operation, and a finite upper bound. */
export function publicationGate(input: PublicationGateInput): PublicationDecision {
  if (!isObj(input)) fail('gate input must be an object');
  const qualifiedHeadways = checkCount(input.qualifiedHeadways, 'qualifiedHeadways');
  const uniqueServiceDates = checkCount(input.uniqueServiceDates, 'uniqueServiceDates');
  const exposureMs = checkMeasure(input.exposureMs, 'exposureMs');
  const freshJoinedMs = checkMeasure(input.freshJoinedMs, 'freshJoinedMs');
  if (freshJoinedMs > exposureMs) fail('freshJoinedMs exceeds exposureMs');
  const relevantExpected = checkCount(input.relevantExpected, 'relevantExpected');
  const observed = checkCount(input.observed, 'observed');
  const supportedNonOperation = checkCount(input.supportedNonOperation, 'supportedNonOperation');
  if (observed + supportedNonOperation > relevantExpected) fail('accounted opportunities exceed expected');
  const meanLowerSec = checkMean(input.meanLowerSec, 'meanLowerSec');
  const meanUpperSec = checkMean(input.meanUpperSec, 'meanUpperSec');
  if (meanLowerSec !== null && meanUpperSec !== null && meanUpperSec < meanLowerSec) fail('meanUpperSec is below meanLowerSec');

  const P = WAIT_PUBLICATION_POLICY;
  const reasons: PublicationReason[] = [];
  if (!(exposureMs > 0) || meanLowerSec === null) reasons.push('empty-exposure');
  if (qualifiedHeadways < P.minQualifiedHeadways) reasons.push('too-few-qualified-headways');
  if (uniqueServiceDates < P.minServiceDates) reasons.push('too-few-service-dates');
  if (exposureMs > 0 && belowPercent(freshJoinedMs, exposureMs, P.minFreshJoinedPercent)) reasons.push('fresh-joined-coverage-below-95');
  if (relevantExpected === 0) reasons.push('no-relevant-expected-opportunities');
  else if (belowPercent(observed + supportedNonOperation, relevantExpected, P.minAccountedPercent)) reasons.push('accounted-opportunities-below-90');
  if (meanUpperSec === null) reasons.push('unbounded-upper');

  const status = reasons.length > 0 ? 'insufficient' : meanLowerSec === meanUpperSec ? 'point' : 'range';
  return {
    status,
    reasons,
    meanLowerSec,
    meanUpperSec,
    qualifiedHeadways,
    uniqueServiceDates,
    freshJoinedPercent: exposureMs > 0 ? (freshJoinedMs / exposureMs) * 100 : null,
    accountedPercent: relevantExpected > 0 ? ((observed + supportedNonOperation) / relevantExpected) * 100 : null,
  };
}

/** Gate the WHOLE-declared estimand of a (possibly pooled) summary. The
 * summary is fully re-validated (real dates, accounting arithmetic, mask and
 * exposure consistency) and its means are RECOMPUTED from the validated areas;
 * stored means, dates or counts are never trusted. Throws
 * PassengerWaitInputError on any malformed or inconsistent summary. */
export function gatePassengerWaitSummary(summary: PassengerWaitSummary): PublicationDecision {
  if (!isObj(summary)) fail('summary must be an object');
  if (summary.version !== PASSENGER_WAIT_VERSION || summary.kind !== 'passenger-wait') fail('summary version/kind is not supported');
  const c = checkSummary(summary, 'summary');
  const whole = finishEstimand('whole-declared-exposure', c.whole.mask, c.whole.raw);
  const a = c.accounting;
  const decision = publicationGate({
    qualifiedHeadways: a?.qualifiedHeadways ?? 0,
    uniqueServiceDates: a ? a.serviceDates.length : 0,
    exposureMs: whole.exposureMs,
    freshJoinedMs: c.freshJoinedMs,
    relevantExpected: a?.relevantExpected ?? 0,
    observed: a?.observed ?? 0,
    supportedNonOperation: a?.supportedNonOperation ?? 0,
    meanLowerSec: whole.meanLowerSec,
    meanUpperSec: whole.meanUpperSec,
  });
  if (a === null) {
    return { ...decision, status: 'insufficient', reasons: ['missing-accounting', ...decision.reasons] };
  }
  return decision;
}

// ---------------------------------------------------------------------------
// Pooling

export type PoolRefusal =
  | 'empty'
  | 'too-many'
  | 'malformed'
  | 'version-mismatch'
  | 'proxy-mismatch'
  | 'scope-mismatch'
  | 'method-mismatch'
  | 'compatibility-mismatch'
  | 'overlapping-masks'
  | 'overlapping-ownership'
  | 'unsafe-total';

export type PoolResult = { ok: true; summary: PassengerWaitSummary } | { ok: false; reason: PoolRefusal };

// --- Summary re-validation (shared by pooling and the summary gate) --------
//
// A persisted summary is untrusted. Every quantity is re-derived or checked
// against the invariants summarizePassengerWait guarantees by construction:
//   exposure = |mask|; whole mask ⊆ non-empty sorted disjoint ownership mask;
//   supported mask ⊆ whole mask; supported has no
//   unbounded time; unbounded + finiteUpperUnknown = unknown = whole - supported;
//   supported <= freshJoined <= exposure; lower <= upper; upper null iff
//   unbounded > 0; baseline present iff schedule complete and nothing uncapped;
//   supported areas/uncapped <= whole ones; accounting counts consistent and
//   dates real. Floating comparisons allow only rounding-level slack
//   (relative 1e-9 plus a few ulps of the largest mask timestamp); the output
//   is canonicalised (means recomputed, unknown re-derived, tiny rounding
//   inversions clamped conservatively) and contains no foreign fields.

const REL_SLACK = 1e-9;

function slack(scale: number, maxAbsMs: number): number {
  return REL_SLACK * Math.abs(scale) + 16 * Number.EPSILON * maxAbsMs;
}

function roughlyLeq(a: number, b: number, maxAbsMs = 0): boolean {
  return a <= b + slack(Math.max(Math.abs(a), Math.abs(b)), maxAbsMs);
}

function roughlyEq(a: number, b: number, maxAbsMs = 0): boolean {
  return Math.abs(a - b) <= slack(Math.max(Math.abs(a), Math.abs(b)), maxAbsMs);
}

interface CanonEstimand {
  mask: TimeWindow[];
  raw: RawEstimand;
  maxAbsMs: number;
}

interface CanonSummary {
  scope: BoardingScope;
  methodVersion: string;
  compatibilityKey: string;
  releaseIds: string[];
  /** Merged (sorted, disjoint, non-touching) ownership windows. */
  ownershipMask: TimeWindow[];
  whole: CanonEstimand;
  supported: CanonEstimand;
  finiteUpperUnknownMs: number;
  freshJoinedMs: number;
  accounting: WaitAccounting | null;
}

function checkEstimand(v: unknown, label: WaitEstimand['label'], what: string): CanonEstimand {
  if (!isObj(v)) fail(`${what} must be an object`);
  if (v.label !== label) fail(`${what}.label must be ${label}`);
  const maskIn = checkList(v.mask, WAIT_LIMITS.poolMaskWindows, `${what}.mask`);
  const mask: TimeWindow[] = [];
  const maskLength = new Sum();
  let maxAbsMs = 0;
  let prevTo = -Infinity;
  maskIn.forEach((raw, i) => {
    const w = checkWindow(raw, `${what}.mask[${i}]`);
    if (!(w.toMs > w.fromMs)) fail(`${what}.mask[${i}] must have positive length`);
    if (w.fromMs < prevTo) fail(`${what}.mask must be sorted and disjoint`);
    prevTo = w.toMs;
    maskLength.add(w.toMs - w.fromMs);
    maxAbsMs = Math.max(maxAbsMs, Math.abs(w.fromMs), Math.abs(w.toMs));
    mask.push(w);
  });
  const exposureMs = checkMeasure(v.exposureMs, `${what}.exposureMs`);
  if (!roughlyEq(exposureMs, maskLength.value, maxAbsMs)) fail(`${what}.exposureMs does not equal its mask length`);
  const lowerAreaSec2 = checkMeasure(v.lowerAreaSec2, `${what}.lowerAreaSec2`);
  const unboundedMs = checkMeasure(v.unboundedMs, `${what}.unboundedMs`);
  if (!roughlyLeq(unboundedMs, exposureMs, maxAbsMs)) fail(`${what}.unboundedMs exceeds exposure`);
  let upperAreaSec2: number | null;
  if (unboundedMs > 0) {
    if (v.upperAreaSec2 !== null) fail(`${what}.upperAreaSec2 must be null with unbounded exposure`);
    upperAreaSec2 = null;
  } else {
    upperAreaSec2 = checkMeasure(v.upperAreaSec2, `${what}.upperAreaSec2`);
    if (!roughlyLeq(lowerAreaSec2, upperAreaSec2)) fail(`${what} upper area is below lower area`);
    if (upperAreaSec2 < lowerAreaSec2) upperAreaSec2 = lowerAreaSec2; // rounding only; widening is conservative
  }
  if (!isObj(v.schedule)) fail(`${what}.schedule must be an object`);
  const s = v.schedule;
  const scheduleComplete = checkBool(s.scheduleComplete, `${what}.schedule.scheduleComplete`);
  const uncappedMs = checkMeasure(s.uncappedMs, `${what}.schedule.uncappedMs`);
  if (!roughlyLeq(uncappedMs, exposureMs, maxAbsMs)) fail(`${what}.schedule.uncappedMs exceeds exposure`);
  let baselineAreaSec2: number | null = null;
  if (scheduleComplete && uncappedMs === 0) baselineAreaSec2 = checkMeasure(s.baselineAreaSec2, `${what}.schedule.baselineAreaSec2`);
  else if (s.baselineAreaSec2 !== null) fail(`${what}.schedule.baselineAreaSec2 must be null without a complete guarded schedule`);
  if (exposureMs === 0) {
    if (lowerAreaSec2 !== 0 || upperAreaSec2 !== 0 || (baselineAreaSec2 !== null && baselineAreaSec2 !== 0)) {
      fail(`${what} has nonzero integral over empty exposure`);
    }
  } else {
    const seconds = exposureMs / 1000;
    if (!(seconds > 0) || [lowerAreaSec2, upperAreaSec2, baselineAreaSec2]
      .some((area) => area !== null && !Number.isFinite(area / seconds))) {
      fail(`${what} has an unrepresentable derived mean`);
    }
  }
  return {
    mask,
    maxAbsMs,
    raw: { exposureMs, lowerAreaSec2, upperAreaSec2, unboundedMs, scheduleComplete, uncappedMs, baselineAreaSec2 },
  };
}

/** inner ⊆ ∪outer, both sorted and disjoint; one linear sweep. */
function maskWithin(inner: readonly TimeWindow[], outer: readonly TimeWindow[]): boolean {
  let i = 0;
  for (const w of inner) {
    let cur = w.fromMs;
    while (cur < w.toMs) {
      while (i < outer.length && outer[i].toMs <= cur) i++;
      if (i === outer.length || outer[i].fromMs > cur) return false;
      cur = outer[i].toMs;
    }
  }
  return true;
}

/** Full re-validation of one summary (version/kind checked by the caller).
 * Copies only public contract fields. Throws PassengerWaitInputError. */
function checkSummary(v: Record<string, unknown>, what: string): CanonSummary {
  const scope = checkScope(v.scope, `${what}.scope`);
  const methodVersion = checkId(v.methodVersion, `${what}.methodVersion`);
  const compatibilityKey = checkKey(v.compatibilityKey, `${what}.compatibilityKey`);
  const releaseIn = checkList(v.releaseIds, WAIT_LIMITS.poolReleaseIds, `${what}.releaseIds`);
  const releaseIds = releaseIn.map((r, i) => checkId(r, `${what}.releaseIds[${i}]`));
  const whole = checkEstimand(v.whole, 'whole-declared-exposure', `${what}.whole`);
  const supported = checkEstimand(v.supported, 'observed-supported-subtotal', `${what}.supported`);
  const ownIn = checkList(v.ownershipMask, WAIT_LIMITS.poolMaskWindows, `${what}.ownershipMask`);
  if (ownIn.length === 0) fail(`${what}.ownershipMask must not be empty`);
  const own: TimeWindow[] = [];
  let ownPrevTo = -Infinity;
  ownIn.forEach((raw, i) => {
    const o = checkWindow(raw, `${what}.ownershipMask[${i}]`);
    if (!(o.toMs > o.fromMs)) fail(`${what}.ownershipMask[${i}] must have positive length`);
    if (o.fromMs < ownPrevTo) fail(`${what}.ownershipMask must be sorted and disjoint`);
    ownPrevTo = o.toMs;
    own.push(o);
  });
  const ownershipMask = mergeWindows(own);
  if (!maskWithin(whole.mask, ownershipMask)) fail(`${what}.whole.mask is not inside the ownership mask`);
  const W = whole.raw;
  const S = supported.raw;
  const m = whole.maxAbsMs;
  if (W.scheduleComplete !== S.scheduleComplete) fail(`${what} estimands disagree on schedule completeness`);
  if (!maskWithin(supported.mask, whole.mask)) fail(`${what}.supported.mask is not inside the whole mask`);
  if (S.unboundedMs !== 0 || S.upperAreaSec2 === null) fail(`${what}.supported must have a finite upper bound everywhere`);
  if (!roughlyLeq(S.exposureMs, W.exposureMs, m)) fail(`${what}.supported exposure exceeds whole exposure`);
  if (!roughlyLeq(S.lowerAreaSec2, W.lowerAreaSec2)) fail(`${what}.supported lower area exceeds whole`);
  if (W.upperAreaSec2 !== null && !roughlyLeq(S.upperAreaSec2, W.upperAreaSec2)) fail(`${what}.supported upper area exceeds whole`);
  if (!roughlyLeq(S.uncappedMs, W.uncappedMs, m)) fail(`${what}.supported uncapped time exceeds whole`);
  if (S.baselineAreaSec2 !== null && W.baselineAreaSec2 !== null && !roughlyLeq(S.baselineAreaSec2, W.baselineAreaSec2)) {
    fail(`${what}.supported baseline exceeds whole`);
  }
  if (maskWithin(whole.mask, supported.mask)) {
    // The reverse containment above already holds: these are the same mask,
    // so they must be the same integrals, not merely ordered subtotals.
    const sameBaseline = W.baselineAreaSec2 === null
      ? S.baselineAreaSec2 === null
      : S.baselineAreaSec2 !== null && roughlyEq(S.baselineAreaSec2, W.baselineAreaSec2);
    if (!roughlyEq(S.lowerAreaSec2, W.lowerAreaSec2) || W.upperAreaSec2 === null
      || !roughlyEq(S.upperAreaSec2, W.upperAreaSec2) || !roughlyEq(S.uncappedMs, W.uncappedMs, m)
      || W.unboundedMs !== 0 || !sameBaseline) fail(`${what} has inconsistent integrals over identical masks`);
  }

  const w = v.whole as Record<string, unknown>;
  const unknownMs = checkMeasure(w.unknownMs, `${what}.whole.unknownMs`);
  const finiteUpperUnknownMs = checkMeasure(w.finiteUpperUnknownMs, `${what}.whole.finiteUpperUnknownMs`);
  const freshJoinedIn = checkMeasure(w.freshJoinedMs, `${what}.whole.freshJoinedMs`);
  if (!roughlyEq(unknownMs, W.exposureMs - S.exposureMs, m)) fail(`${what}.whole.unknownMs is not whole minus supported exposure`);
  if (!roughlyEq(W.unboundedMs + finiteUpperUnknownMs, unknownMs, m)) fail(`${what}.whole unknown exposure does not partition`);
  if (!roughlyLeq(freshJoinedIn, W.exposureMs, m)) fail(`${what}.whole.freshJoinedMs exceeds exposure`);
  if (!roughlyLeq(S.exposureMs, freshJoinedIn, m)) fail(`${what}.supported exposure lies outside fresh+joined coverage`);

  const accounting = v.accounting === null ? null : checkAccounting(v.accounting, `${what}.accounting`);
  return {
    scope,
    methodVersion,
    compatibilityKey,
    releaseIds,
    ownershipMask,
    whole,
    supported,
    finiteUpperUnknownMs: Math.min(finiteUpperUnknownMs, unknownMs),
    freshJoinedMs: Math.min(freshJoinedIn, W.exposureMs),
    accounting,
  };
}

/** Sums of validated raw estimands; null on a non-finite total. */
function poolRaw(es: readonly RawEstimand[]): RawEstimand | null {
  const exposure = new Sum();
  const lower = new Sum();
  const upper = new Sum();
  const unbounded = new Sum();
  const uncapped = new Sum();
  const baseline = new Sum();
  let upperNull = false;
  let baselineNull = false;
  let complete = true;
  for (const e of es) {
    exposure.add(e.exposureMs);
    lower.add(e.lowerAreaSec2);
    unbounded.add(e.unboundedMs);
    uncapped.add(e.uncappedMs);
    complete &&= e.scheduleComplete;
    if (e.upperAreaSec2 === null) upperNull = true;
    else upper.add(e.upperAreaSec2);
    if (e.baselineAreaSec2 === null) baselineNull = true;
    else baseline.add(e.baselineAreaSec2);
  }
  const r: RawEstimand = {
    exposureMs: exposure.value,
    lowerAreaSec2: lower.value,
    upperAreaSec2: upperNull ? null : upper.value,
    unboundedMs: unbounded.value,
    scheduleComplete: complete,
    uncappedMs: uncapped.value,
    baselineAreaSec2: baselineNull ? null : baseline.value,
  };
  const finite = [r.exposureMs, r.lowerAreaSec2, r.unboundedMs, r.uncappedMs, r.upperAreaSec2 ?? 0, r.baselineAreaSec2 ?? 0]
    .every((x) => Number.isFinite(x));
  if (!finite) return null;
  if (r.upperAreaSec2 !== null && r.upperAreaSec2 < r.lowerAreaSec2) r.upperAreaSec2 = r.lowerAreaSec2;
  // Even individually finite means can overflow after independently rounded
  // area/exposure sums at Number's boundary. Check the actual pooled division.
  if (r.exposureMs > 0) {
    const seconds = r.exposureMs / 1000;
    if (!(seconds > 0) || [r.lowerAreaSec2, r.upperAreaSec2, r.baselineAreaSec2]
      .some((area) => area !== null && !Number.isFinite(area / seconds))) return null;
  }
  return r;
}

/** Pool DISJOINT summaries of the same canonical scope/method/proxy/key.
 * Every summary is fully re-validated (see checkSummary); refusal is a
 * PoolResult reason, never a thrown error. Sums areas, exposure and owned
 * counts; unions dates, releases, masks and ownership masks; never averages
 * means. When counts are combined (every input has accounting), overlapping
 * ownership masks are refused ('overlapping-ownership') even if the exposure
 * masks are disjoint, so one owned headway/opportunity is never added twice;
 * without combined counts the ownership union is still retained. The output
 * is rebuilt field by field from validated values, so unknown/private fields
 * of the inputs are never copied. Empty (zero-exposure) summaries are valid. */
export function poolPassengerWait(summaries: readonly PassengerWaitSummary[]): PoolResult {
  if (!Array.isArray(summaries) || summaries.length === 0) return { ok: false, reason: 'empty' };
  if (summaries.length > WAIT_LIMITS.poolSummaries) return { ok: false, reason: 'too-many' };

  // Size pre-check: read only array lengths before iterating any contents.
  let maskWindows = 0;
  let dateEntries = 0;
  let releaseEntries = 0;
  for (const s of summaries as readonly unknown[]) {
    if (!isObj(s) || !isObj(s.whole) || !isObj(s.supported) || !Array.isArray(s.whole.mask)
      || !Array.isArray(s.supported.mask) || !Array.isArray(s.releaseIds) || !Array.isArray(s.ownershipMask)) {
      return { ok: false, reason: 'malformed' };
    }
    const acc = s.accounting;
    if (acc !== null) {
      if (!isObj(acc) || !Array.isArray(acc.serviceDates)) return { ok: false, reason: 'malformed' };
      dateEntries += acc.serviceDates.length;
    }
    maskWindows += s.whole.mask.length + s.supported.mask.length + s.ownershipMask.length;
    releaseEntries += s.releaseIds.length;
  }
  if (maskWindows > WAIT_LIMITS.poolMaskWindows || releaseEntries > WAIT_LIMITS.poolReleaseIds
    || dateEntries > WAIT_LIMITS.poolServiceDateEntries) return { ok: false, reason: 'too-many' };

  const canon: CanonSummary[] = [];
  for (const s of summaries as unknown as readonly Record<string, unknown>[]) {
    try {
      canon.push(checkSummary(s, 'summary'));
    } catch (e) {
      if (e instanceof PassengerWaitInputError) return { ok: false, reason: 'malformed' };
      throw e;
    }
  }
  const first = canon[0];
  for (let i = 0; i < canon.length; i++) {
    const s = summaries[i];
    const c = canon[i];
    if (s.version !== PASSENGER_WAIT_VERSION || s.kind !== 'passenger-wait') return { ok: false, reason: 'version-mismatch' };
    if (c.scope.proxy !== first.scope.proxy) return { ok: false, reason: 'proxy-mismatch' };
    if (!sameScope(c.scope, first.scope)) return { ok: false, reason: 'scope-mismatch' };
    if (c.methodVersion !== first.methodVersion) return { ok: false, reason: 'method-mismatch' };
    if (c.compatibilityKey !== first.compatibilityKey) return { ok: false, reason: 'compatibility-mismatch' };
  }

  // Cross-summary disjointness (each mask is already sorted and disjoint).
  const allWhole = canon.flatMap((c) => c.whole.mask).sort((a, b) => a.fromMs - b.fromMs || a.toMs - b.toMs);
  let maxTo = -Infinity;
  for (const w of allWhole) {
    if (w.fromMs < maxTo) return { ok: false, reason: 'overlapping-masks' };
    maxTo = Math.max(maxTo, w.toMs);
  }

  // Accounting ownership: counts are combined only when every summary carries
  // them, and then no two owners may overlap (half-open; touching is fine),
  // whatever their exposure masks. Duplicates are refused, never dropped.
  const combineCounts = canon.every((c) => c.accounting !== null);
  const allOwn = canon.flatMap((c) => c.ownershipMask).sort((a, b) => a.fromMs - b.fromMs || a.toMs - b.toMs);
  if (combineCounts) {
    let ownTo = -Infinity;
    for (const w of allOwn) {
      if (w.fromMs < ownTo) return { ok: false, reason: 'overlapping-ownership' };
      ownTo = Math.max(ownTo, w.toMs);
    }
  }

  // Deterministic summation order: by earliest mask start (masks are disjoint).
  const start = (c: CanonSummary): number => (c.whole.mask.length ? c.whole.mask[0].fromMs : Infinity);
  const ordered = canon.slice().sort((a, b) => start(a) - start(b));
  const wholeRaw = poolRaw(ordered.map((c) => c.whole.raw));
  const supportedRaw = poolRaw(ordered.map((c) => c.supported.raw));
  if (wholeRaw === null || supportedRaw === null) return { ok: false, reason: 'unsafe-total' };
  const fuu = new Sum();
  const fresh = new Sum();
  for (const c of ordered) {
    fuu.add(c.finiteUpperUnknownMs);
    fresh.add(c.freshJoinedMs);
  }
  if (!Number.isFinite(fuu.value) || !Number.isFinite(fresh.value)) return { ok: false, reason: 'unsafe-total' };

  let accounting: WaitAccounting | null = null;
  if (combineCounts) {
    const dates = new Set<string>();
    let qh = 0;
    let exp = 0;
    let obs = 0;
    let sno = 0;
    for (const c of ordered) {
      const a = c.accounting!;
      for (const d of a.serviceDates) dates.add(d);
      qh += a.qualifiedHeadways;
      exp += a.relevantExpected;
      obs += a.observed;
      sno += a.supportedNonOperation;
    }
    if (![qh, exp, obs, sno].every((x) => Number.isSafeInteger(x)) || !Number.isSafeInteger(obs + sno)) {
      return { ok: false, reason: 'unsafe-total' };
    }
    if (obs + sno > exp) return { ok: false, reason: 'malformed' };
    if (dates.size > WAIT_LIMITS.serviceDates) return { ok: false, reason: 'too-many' };
    accounting = { qualifiedHeadways: qh, serviceDates: [...dates].sort(), relevantExpected: exp, observed: obs, supportedNonOperation: sno };
  }

  const releaseIds = new Set<string>();
  for (const c of ordered) for (const r of c.releaseIds) releaseIds.add(r);
  const whole = finishEstimand('whole-declared-exposure', mergeWindows(allWhole), wholeRaw);
  const supported = finishEstimand('observed-supported-subtotal', mergeWindows(ordered.flatMap((c) => c.supported.mask)), supportedRaw);
  const unknownMs = Math.max(0, wholeRaw.exposureMs - supportedRaw.exposureMs);
  return {
    ok: true,
    summary: {
      version: PASSENGER_WAIT_VERSION,
      kind: 'passenger-wait',
      scope: { ...first.scope }, // checkScope already rebuilt only the five public fields
      methodVersion: first.methodVersion,
      compatibilityKey: first.compatibilityKey,
      releaseIds: [...releaseIds].sort(),
      ownershipMask: mergeWindows(allOwn),
      whole: {
        ...whole,
        unknownMs,
        finiteUpperUnknownMs: Math.min(fuu.value, unknownMs),
        freshJoinedMs: Math.min(fresh.value, wholeRaw.exposureMs),
      },
      supported,
      accounting,
    },
  };
}
