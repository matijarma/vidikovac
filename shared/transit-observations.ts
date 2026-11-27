// Source-observation contracts. Episodes and proxies are processing-only:
// never persist their vehicle/trip/event/spell/continuity IDs as report cells.
// Only aggregate projections with public physical dimensions may be persisted.

export const TRANSIT_OBSERVATION_VERSION = 1 as const;
export const MAX_QUALIFIED_EVENT_BRACKET_MS = 60_000;
export type TransitMode = 'tram' | 'bus';
export type TransitDirection = 0 | 1;
export type EpisodeStatus = 'complete' | 'ambiguous' | 'censored';
export type BoardingProxyKind = 'arrival' | 'terminal-departure';

export interface TimeBounds { lowerMs: number; upperMs: number }
export interface TimeWindow { fromMs: number; toMs: number }
export interface DurationBounds { lowerSec: number; upperSec: number | null }

export interface ObservationEpoch {
  releaseId: string;
  methodVersion: string;
  /** Explicit method + physical catalog/cohort + proxy compatibility.
   * Calendar-only release refreshes may preserve it; unknown is not equal. */
  compatibilityKey: string | null;
  continuityId: string;
}

export interface BoardingScope {
  mode: TransitMode;
  platformId: string;
  routeId: string;
  direction: TransitDirection;
  proxy: BoardingProxyKind;
}

export interface EpisodeBase {
  version: typeof TRANSIT_OBSERVATION_VERSION;
  eventId: string;
  vehicleId?: string;
  tripId?: string;
  mode: TransitMode | null;
  routeId: string;
  direction: TransitDirection | null;
  serviceDate: string | null;
  serviceSpellId: string;
  epoch: ObservationEpoch;
  serviceMatched: boolean;
  /** Latest real source-report stamp used. No feed-header/receipt fallback.
   * Without any real stamp emit unknown coverage, not a fabricated episode. */
  evidenceThroughMs: number;
  /** Distinct actual source reports, deduplicated by source-report stamp. */
  observations: number;
  maxObservationGapMs: number;
  status: EpisodeStatus;
}

export interface StopVisit extends EpisodeBase {
  kind: 'stop';
  platformId: string;
  /** Zero-based served-pattern occurrence; null when it cannot be resolved. */
  stopOccurrence: number | null;
  /** Non-null bounds certify the passage proxy occurred; never forecast ETA. */
  arrival: TimeBounds | null;
  departure: TimeBounds | null;
  dwell: DurationBounds;
  pickupAllowed: boolean | null;
  revenue: boolean | null;
  terminal: 'none' | 'outbound' | 'inbound';
}

export interface CrossingVisit extends EpisodeBase {
  kind: 'crossing';
  canonicalCrossingId: string;
  approachId: string;
  enter: TimeBounds | null;
  exit: TimeBounds | null;
  wait: DurationBounds;
  stopped: boolean | null;
}

export type TransitEpisode = StopVisit | CrossingVisit;

/** A guaranteed eligible passage proxy; still not observed doors/capacity. */
export interface BoardingProxy {
  eventId: string;
  scope: BoardingScope;
  epoch: ObservationEpoch;
  serviceSpellId: string;
  serviceDate: string;
  stopOccurrence: number;
  time: TimeBounds;
  evidenceThroughMs: number;
  qualified: boolean;
  qualificationReasons: readonly string[];
  episodeStatus: EpisodeStatus;
}

/** Unknown eligibility/context cannot become a guaranteed upper bound. */
export interface PossibleBoardingProxy {
  eventId: string;
  scope: Omit<BoardingScope, 'mode' | 'direction'> & {
    mode: TransitMode | null;
    direction: TransitDirection | null;
  };
  epoch: ObservationEpoch;
  serviceSpellId: string;
  serviceDate: string | null;
  time: TimeBounds | null;
  evidenceThroughMs: number;
  reasons: readonly string[];
  episodeStatus: EpisodeStatus;
}

export type BoardingProjection =
  | { kind: 'guaranteed'; value: BoardingProxy }
  | { kind: 'possible'; value: PossibleBoardingProxy }
  | { kind: 'excluded'; reason: 'non-revenue' | 'no-pickup' | 'inbound-terminal'; episodeStatus: EpisodeStatus };

/** Evidence is already linked to ONE expected boarding occurrence upstream.
 * A schedule timestamp alone never bounds an unresolved actual occurrence. */
export interface OperationEvidence {
  eligibility: 'eligible' | 'ineligible' | 'unknown';
  observedBoarding: boolean;
  observedService: boolean;
  trustedActiveTripNoService: boolean;
  genericCanceled: boolean;
}

export type OperationOutcome = 'observed' | 'supported-non-operation' | 'unresolved' | 'excluded';

export interface EpisodeCounts {
  complete: number;
  ambiguous: number;
  censored: number;
}

/** Aggregate shape only: public dimensions and sums, no processing IDs.
 * Histogram/bin design and persistence belong to the later storage contract. */
export interface TransitDurationAggregate {
  version: typeof TRANSIT_OBSERVATION_VERSION;
  kind: 'stop-dwell' | 'crossing-wait';
  entityId: string;
  approachId: string | null;
  mode: TransitMode;
  routeId: string;
  direction: TransitDirection;
  methodVersion: string;
  compatibilityKey: string;
  releaseIds: readonly string[];
  bucketStartMs: number;
  bucketEndMs: number;
  counts: EpisodeCounts;
  samples: number;
  lowerDurationSumSec: number;
  upperDurationSumSec: number | null;
  unboundedSamples: number;
}

// ---------------------------------------------------------------------------
// Adapters and validation. Pure functions: no clock, DOM or Node dependency.
// Errors name only the failing field, never a value, so private IDs are not
// copied into messages or logs.
// ---------------------------------------------------------------------------

/** Longest accepted ID/version string (no control characters). */
export const MAX_OBSERVATION_TEXT_LENGTH = 200;
/** Longest accepted epoch compatibility key. */
export const MAX_COMPATIBILITY_KEY_LENGTH = 2048;
/** Distinct source reports needed before a guaranteed proxy can qualify. */
export const MIN_QUALIFIED_WITNESSES = 2;
/** Largest batch countEpisodeStatuses accepts; larger input is rejected, not truncated. */
export const MAX_COUNTED_EPISODES = 100_000;

function fail(field: string): never {
  throw new TypeError(`transit observation: invalid ${field}`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function text(value: unknown, field: string, max = MAX_OBSERVATION_TEXT_LENGTH): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > max) fail(field);
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    if (c < 0x20 || c === 0x7f) fail(field);
  }
  return value;
}

function sourceTime(value: unknown, field: string): number {
  // GTFS report seconds become integer milliseconds; zero is an unset clock.
  // Interpolated passage estimates must not be substituted for source witnesses.
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    fail(field);
  }
  return value;
}

function count(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) fail(field);
  return value;
}

function nonNegative(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) fail(field);
  return value;
}

function bool(value: unknown, field: string): boolean {
  if (typeof value !== 'boolean') fail(field);
  return value;
}

/** Legacy records that omitted a permission/eligibility flag read as unknown
 * (null). Resolving GTFS defaults is the builder's job, not this adapter's. */
function nullableBool(value: unknown, field: string): boolean | null {
  if (value === undefined || value === null) return null;
  return bool(value, field);
}

function oneOf<T extends string | number>(value: unknown, allowed: readonly T[], field: string): T {
  if (!(allowed as readonly unknown[]).includes(value)) fail(field);
  return value as T;
}

const MODES: readonly TransitMode[] = ['tram', 'bus'];
const DIRECTIONS: readonly TransitDirection[] = [0, 1];
const STATUSES: readonly EpisodeStatus[] = ['complete', 'ambiguous', 'censored'];
const PROXIES: readonly BoardingProxyKind[] = ['arrival', 'terminal-departure'];
const TERMINALS: readonly StopVisit['terminal'][] = ['none', 'outbound', 'inbound'];

/** A concrete calendar day 'YYYY-MM-DD' (the repo's day-key format); never inferred. */
function serviceDate(value: unknown): string | null {
  if (value === null) return null;
  if (typeof value !== 'string') fail('serviceDate');
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!m) fail('serviceDate');
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (year < 1 || month < 1 || month > 12 || day < 1) fail('serviceDate');
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const lengths = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (day > lengths[month - 1]) fail('serviceDate');
  return value;
}

function timeBounds(value: unknown, field: string, evidenceThroughMs: number): TimeBounds | null {
  if (value === null) return null;
  if (!isRecord(value)) fail(field);
  const lowerMs = sourceTime(value.lowerMs, field);
  const upperMs = sourceTime(value.upperMs, field);
  // Bounds come from real source reports, all of which precede the latest one used.
  if (lowerMs > upperMs || upperMs > evidenceThroughMs) fail(field);
  return { lowerMs, upperMs };
}

function durationBounds(value: unknown, field: string): DurationBounds {
  if (!isRecord(value)) fail(field);
  const lowerSec = nonNegative(value.lowerSec, field);
  const upperSec = value.upperSec === null ? null : nonNegative(value.upperSec, field);
  if (upperSec !== null && upperSec < lowerSec) fail(field);
  return { lowerSec, upperSec };
}

function epoch(value: unknown): ObservationEpoch {
  if (!isRecord(value)) fail('epoch');
  return {
    releaseId: text(value.releaseId, 'epoch.releaseId'),
    methodVersion: text(value.methodVersion, 'epoch.methodVersion'),
    compatibilityKey:
      value.compatibilityKey === null
        ? null
        : text(value.compatibilityKey, 'epoch.compatibilityKey', MAX_COMPATIBILITY_KEY_LENGTH),
    continuityId: text(value.continuityId, 'epoch.continuityId'),
  };
}

function endpointOrder(first: TimeBounds | null, second: TimeBounds | null, field: string): void {
  if (first !== null && second !== null && first.lowerMs > second.upperMs) fail(field);
}

function episodeConsistency(
  status: EpisodeStatus, first: TimeBounds | null, second: TimeBounds | null,
  duration: DurationBounds, durationIsFullVisit: boolean, evidenceThroughMs: number,
): void {
  if (status === 'complete' && (first === null || second === null || duration.upperSec === null)) fail('complete episode');
  if (first === null || second === null) {
    if (duration.upperSec !== null) fail('censored duration');
    // When the entry is known, even the longest possible observed duration
    // cannot exceed the evidence horizon. No arbitrary duration cap is used.
    if (first !== null && duration.lowerSec > (evidenceThroughMs - first.lowerMs) / 1000) fail('duration consistency');
    return;
  }
  // Wider conservative duration bounds are allowed; impossible ones are not.
  // Crossing wait is a subset of traversing the crossing, unlike stop dwell.
  const maximum = (second.upperMs - first.lowerMs) / 1000;
  if (duration.lowerSec > maximum) fail('duration consistency');
  const minimum = Math.max(0, second.lowerMs - first.upperMs) / 1000;
  if (durationIsFullVisit && duration.upperSec !== null && duration.upperSec < minimum) fail('duration consistency');
}

function witnessConsistency(base: EpisodeBase, ...ends: (TimeBounds | null)[]): void {
  if ((base.observations === 1) !== (base.maxObservationGapMs === 0)) fail('observation gap consistency');
  const stamps = new Set<number>([base.evidenceThroughMs]);
  for (const end of ends) if (end !== null) {
    stamps.add(end.lowerMs);
    stamps.add(end.upperMs);
  }
  if (stamps.size > base.observations) fail('observations (fewer witnesses than source stamps)');
  const ordered = [...stamps].sort((a, b) => a - b);
  let minimumReports = 1;
  for (let i = 1; i < ordered.length; i++) {
    if (base.maxObservationGapMs === 0) fail('observation gap consistency');
    // Necessary feasibility, not a reconstruction of unseen reports: every
    // known gap needs enough intervening reports to respect the claimed max.
    minimumReports += Math.ceil((ordered[i] - ordered[i - 1]) / base.maxObservationGapMs);
    if (minimumReports > base.observations) fail('observation gap consistency');
  }
}

/**
 * Structural validation of one StopVisit/CrossingVisit. Returns a normalized
 * copy holding only contract fields (legacy omitted pickupAllowed/revenue -> null).
 * Nothing is inferred: a missing date, direction, mode or occurrence stays null,
 * and an endpoint is kept whatever the episode status (a censored departure
 * never discards a definite arrival).
 */
export function validateTransitEpisode(value: unknown): TransitEpisode {
  if (!isRecord(value)) fail('episode');
  if (value.version !== TRANSIT_OBSERVATION_VERSION) fail('version');
  const kind = oneOf(value.kind, ['stop', 'crossing'] as const, 'kind');
  const evidenceThroughMs = sourceTime(value.evidenceThroughMs, 'evidenceThroughMs');
  const observations = count(value.observations, 'observations');
  if (observations === 0) fail('observations');
  const base: EpisodeBase = {
    version: TRANSIT_OBSERVATION_VERSION,
    eventId: text(value.eventId, 'eventId'),
    mode: value.mode === null ? null : oneOf(value.mode, MODES, 'mode'),
    routeId: text(value.routeId, 'routeId'),
    direction: value.direction === null ? null : oneOf(value.direction, DIRECTIONS, 'direction'),
    serviceDate: serviceDate(value.serviceDate),
    serviceSpellId: text(value.serviceSpellId, 'serviceSpellId'),
    epoch: epoch(value.epoch),
    serviceMatched: bool(value.serviceMatched, 'serviceMatched'),
    evidenceThroughMs,
    observations,
    maxObservationGapMs: count(value.maxObservationGapMs, 'maxObservationGapMs'),
    status: oneOf(value.status, STATUSES, 'status'),
  };
  if (value.vehicleId !== undefined) base.vehicleId = text(value.vehicleId, 'vehicleId');
  if (value.tripId !== undefined) base.tripId = text(value.tripId, 'tripId');

  if (kind === 'stop') {
    const arrival = timeBounds(value.arrival, 'arrival', evidenceThroughMs);
    const departure = timeBounds(value.departure, 'departure', evidenceThroughMs);
    endpointOrder(arrival, departure, 'endpoint order');
    const dwell = durationBounds(value.dwell, 'dwell');
    episodeConsistency(base.status, arrival, departure, dwell, true, evidenceThroughMs);
    witnessConsistency(base, arrival, departure);
    return {
      ...base,
      kind,
      platformId: text(value.platformId, 'platformId'),
      stopOccurrence: value.stopOccurrence === null ? null : count(value.stopOccurrence, 'stopOccurrence'),
      arrival,
      departure,
      dwell,
      pickupAllowed: nullableBool(value.pickupAllowed, 'pickupAllowed'),
      revenue: nullableBool(value.revenue, 'revenue'),
      terminal: oneOf(value.terminal, TERMINALS, 'terminal'),
    };
  }
  const enter = timeBounds(value.enter, 'enter', evidenceThroughMs);
  const exit = timeBounds(value.exit, 'exit', evidenceThroughMs);
  endpointOrder(enter, exit, 'endpoint order');
  const wait = durationBounds(value.wait, 'wait');
  episodeConsistency(base.status, enter, exit, wait, false, evidenceThroughMs);
  witnessConsistency(base, enter, exit);
  return {
    ...base,
    kind,
    canonicalCrossingId: text(value.canonicalCrossingId, 'canonicalCrossingId'),
    approachId: text(value.approachId, 'approachId'),
    enter,
    exit,
    wait,
    stopped: nullableBool(value.stopped, 'stopped'),
  };
}

type ScopeLike = BoardingScope | PossibleBoardingProxy['scope'];

/** Exact public-scope equality. An unknown (null) mode/direction never matches. */
export function sameBoardingScope(a: ScopeLike, b: ScopeLike): boolean {
  if (!isRecord(a) || !isRecord(b)) return false;
  return (
    MODES.includes(a.mode as TransitMode) &&
    DIRECTIONS.includes(a.direction as TransitDirection) &&
    PROXIES.includes(a.proxy) &&
    typeof a.platformId === 'string' && a.platformId.length > 0 &&
    typeof a.routeId === 'string' && a.routeId.length > 0 &&
    a.mode === b.mode &&
    a.platformId === b.platformId &&
    a.routeId === b.routeId &&
    a.direction === b.direction &&
    a.proxy === b.proxy
  );
}

/**
 * True only for an explicit, nonempty, equal compatibilityKey AND an equal
 * methodVersion. releaseId/continuityId are provenance, not compatibility:
 * a calendar-only release refresh stays compatible when its key is unchanged.
 * A null key never proves compatibility. Keys are opaque upstream assertions:
 * every boarding consumer must ALSO check sameBoardingScope. This function
 * alone never proves that two events belong to the same physical cohort.
 */
export function epochsCompatible(a: ObservationEpoch, b: ObservationEpoch): boolean {
  return (
    typeof a.compatibilityKey === 'string' &&
    a.compatibilityKey.length > 0 &&
    a.compatibilityKey === b.compatibilityKey &&
    typeof a.methodVersion === 'string' &&
    a.methodVersion.length > 0 &&
    a.methodVersion === b.methodVersion
  );
}

/**
 * Deterministic compatibility key: a JSON tuple (so no separator collisions) of
 * the method, the physical catalog version and the public boarding scope incl.
 * proxy kind. Release/calendar identity and private IDs are deliberately absent.
 */
export function makeObservationCompatibilityKey(
  methodVersion: string,
  catalogVersion: string,
  scope: BoardingScope,
): string {
  if (!isRecord(scope)) fail('scope');
  const key = JSON.stringify([
    'transit-observation-compat',
    TRANSIT_OBSERVATION_VERSION,
    text(methodVersion, 'methodVersion'),
    text(catalogVersion, 'catalogVersion'),
    oneOf(scope.mode, MODES, 'scope.mode'),
    text(scope.platformId, 'scope.platformId'),
    text(scope.routeId, 'scope.routeId'),
    oneOf(scope.direction, DIRECTIONS, 'scope.direction'),
    oneOf(scope.proxy, PROXIES, 'scope.proxy'),
  ]);
  if (key.length > MAX_COMPATIBILITY_KEY_LENGTH) fail('compatibilityKey');
  return key;
}

function copyEpoch(e: ObservationEpoch): ObservationEpoch {
  return {
    releaseId: e.releaseId,
    methodVersion: e.methodVersion,
    compatibilityKey: e.compatibilityKey,
    continuityId: e.continuityId,
  };
}

/**
 * Project one StopVisit onto the boarding-passage proxy.
 *
 * - Known revenue=false, pickupAllowed=false or an inbound terminal => excluded.
 *   (Non-revenue is never inferred, e.g. from a depot headsign.)
 * - Intermediate stops use the arrival; an outbound terminal uses the departure
 *   only (its arrival/layover is ignored).
 * - A non-null endpoint certifies an observed passage; it is never an ETA and
 *   never door opening or capacity.
 * - Guaranteed needs revenue and pickup both true, serviceMatched, known mode/
 *   direction/date/occurrence, an explicit compatibilityKey, >=2 real source
 *   witnesses and the endpoint (a lone report of presence cannot bracket arrival);
 *   otherwise the result is possible with reasons and any known time bounds.
 * - Qualified additionally needs the chosen endpoint bracket <= 60 s
 *   and >= MIN_QUALIFIED_WITNESSES observations. Wide guaranteed bounds are
 *   still returned, unqualified.
 *
 * Episode status describes the whole episode, so a censored or ambiguous
 * other endpoint does not invalidate the individually definite chosen one.
 * Output never carries vehicleId/tripId. eventId, serviceSpellId and the
 * epoch's continuityId are processing-only (dedup/joins) and must not be
 * persisted as report cells; releaseId remains public method provenance.
 */
export function projectBoardingProxy(visit: unknown): BoardingProjection {
  const v = validateTransitEpisode(visit);
  if (v.kind !== 'stop') fail('kind');
  const episodeStatus = v.status;
  if (v.revenue === false) return { kind: 'excluded', reason: 'non-revenue', episodeStatus };
  if (v.pickupAllowed === false) return { kind: 'excluded', reason: 'no-pickup', episodeStatus };
  if (v.terminal === 'inbound') return { kind: 'excluded', reason: 'inbound-terminal', episodeStatus };

  const proxy: BoardingProxyKind = v.terminal === 'outbound' ? 'terminal-departure' : 'arrival';
  const endpoint = proxy === 'arrival' ? v.arrival : v.departure;
  const compatibilityKnown = v.epoch.compatibilityKey !== null;

  const reasons: string[] = [];
  if (v.revenue !== true) reasons.push('revenue-unknown');
  if (v.pickupAllowed !== true) reasons.push('pickup-unknown');
  if (v.mode === null) reasons.push('mode-unknown');
  if (v.direction === null) reasons.push('direction-unknown');
  if (v.serviceDate === null) reasons.push('service-date-unknown');
  if (v.stopOccurrence === null) reasons.push('occurrence-unknown');
  if (!v.serviceMatched) reasons.push('service-unmatched');
  if (!compatibilityKnown) reasons.push('compatibility-unknown');
  if (endpoint === null) reasons.push('endpoint-missing');
  if (v.observations < MIN_QUALIFIED_WITNESSES) reasons.push('endpoint-insufficient-witnesses');

  if (
    reasons.length === 0 &&
    v.mode !== null &&
    v.direction !== null &&
    v.serviceDate !== null &&
    v.stopOccurrence !== null &&
    endpoint !== null
  ) {
    const qualificationReasons: string[] = [];
    if (endpoint.upperMs - endpoint.lowerMs > MAX_QUALIFIED_EVENT_BRACKET_MS) qualificationReasons.push('bracket-wide');
    // Both bracket ends are actual witnesses. Any gap INSIDE this bracket
    // is bounded by its width; gaps elsewhere in a layover/visit cannot
    // invalidate this endpoint. Whole-visit witness consistency is still
    // validated above, and coverage between events remains independent.
    if (v.observations < MIN_QUALIFIED_WITNESSES) qualificationReasons.push('insufficient-witnesses');
    return {
      kind: 'guaranteed',
      value: {
        eventId: v.eventId,
        scope: { mode: v.mode, platformId: v.platformId, routeId: v.routeId, direction: v.direction, proxy },
        epoch: copyEpoch(v.epoch),
        serviceSpellId: v.serviceSpellId,
        serviceDate: v.serviceDate,
        stopOccurrence: v.stopOccurrence,
        time: { lowerMs: endpoint.lowerMs, upperMs: endpoint.upperMs },
        evidenceThroughMs: v.evidenceThroughMs,
        qualified: qualificationReasons.length === 0,
        qualificationReasons,
        episodeStatus,
      },
    };
  }
  return {
    kind: 'possible',
    value: {
      eventId: v.eventId,
      scope: { mode: v.mode, platformId: v.platformId, routeId: v.routeId, direction: v.direction, proxy },
      epoch: copyEpoch(v.epoch),
      serviceSpellId: v.serviceSpellId,
      serviceDate: v.serviceDate,
      time: endpoint === null ? null : { lowerMs: endpoint.lowerMs, upperMs: endpoint.upperMs },
      evidenceThroughMs: v.evidenceThroughMs,
      reasons,
      episodeStatus,
    },
  };
}

/**
 * Outcome of ONE expected boarding occurrence (evidence linked upstream).
 * Order: ineligible => excluded; unknown eligibility => unresolved; an observed
 * boarding => observed (overrides any no-service alert/marker); a trusted
 * active-trip no-service signal without observed service => supported
 * non-operation; otherwise unresolved. genericCanceled never proves
 * non-operation. Non-boolean or contradictory input (a boarding without
 * service) throws instead of being coerced.
 */
export function resolveOperationOutcome(evidence: OperationEvidence): OperationOutcome {
  if (!isRecord(evidence)) fail('evidence');
  const eligibility = oneOf(evidence.eligibility, ['eligible', 'ineligible', 'unknown'] as const, 'eligibility');
  const observedBoarding = bool(evidence.observedBoarding, 'observedBoarding');
  const observedService = bool(evidence.observedService, 'observedService');
  const trustedNoService = bool(evidence.trustedActiveTripNoService, 'trustedActiveTripNoService');
  bool(evidence.genericCanceled, 'genericCanceled');
  if (observedBoarding && !observedService) fail('evidence (boarding without service)');

  if (eligibility === 'ineligible') return 'excluded';
  if (eligibility === 'unknown') return 'unresolved';
  if (observedBoarding) return 'observed';
  if (trustedNoService && !observedService) return 'supported-non-operation';
  return 'unresolved';
}

/**
 * Status counts over FINAL validated episodes, after upstream reconciliation.
 * Duplicates of a stable eventId are
 * counted once; a same-ID episode with different content throws. Input above
 * MAX_COUNTED_EPISODES throws rather than being truncated. Output holds counts only.
 */
export function countEpisodeStatuses(episodes: readonly unknown[]): EpisodeCounts {
  if (!Array.isArray(episodes)) fail('episodes');
  if (episodes.length > MAX_COUNTED_EPISODES) fail('episodes (too many)');
  const seen = new Map<string, string>();
  const counts: EpisodeCounts = { complete: 0, ambiguous: 0, censored: 0 };
  for (const raw of episodes) {
    const episode = validateTransitEpisode(raw);
    // The normalized copy is built in a fixed key order, so this is canonical.
    const fingerprint = JSON.stringify(episode);
    const prior = seen.get(episode.eventId);
    if (prior !== undefined) {
      if (prior !== fingerprint) fail('episodes (conflicting duplicate eventId)');
      continue;
    }
    seen.set(episode.eventId, fingerprint);
    counts[episode.status] += 1;
  }
  return counts;
}
