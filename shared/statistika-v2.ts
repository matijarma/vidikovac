// Versioned public reporting vocabulary plus the minimal private RPC input.
// UTC windows are resolved by the Worker. No private observation identifiers
// may be copied from ArrivalEvidenceEnvelope into public report/arrival JSON.
// Changes stay additive: new fields and appended codes, never a renamed,
// removed or reused one. v2 stays v2.
import { ENGAGEMENT_COHORTS, ENGAGEMENT_SURFACES, type EngagementCohort, type EngagementSurface } from './engagement';
import type { PassengerWaitSummary, PublicationDecision, PublicationReason } from './passenger-wait';
import type { BoardingProxyKind, BoardingScope, EpisodeCounts, OperationOutcome, TimeWindow, TransitDirection, TransitMode } from './transit-observations';

export const STATISTIKA_V2 = 2 as const;

// ---- closed reason vocabularies --------------------------------------------
// Every reason code a producer may put on the public wire, by where it may
// appear. The page has a plain sentence for each one; a new code is appended
// here first (a contract change), never invented by a producer.

/** PublicTransitReport.reasons (also the store's TransitReportEnvelope). */
export const TRANSIT_REPORT_REASONS = [
  /** The selection has no measured cell yet. */
  'no-collected-evidence',
  /** Some selected hours have no finalized cell: unknown, never zero. */
  'missing-hourly-evidence',
  /** The history store did not answer (HTTP 503 with an unavailable envelope). */
  'history-unavailable',
  /** Store-side refusal of an oversized read; HTTP answers 422 instead of an envelope. */
  'query-too-large',
  /** Rows keep their identities as names because the catalogue did not answer. */
  'catalogue-names-unavailable',
] as const;
export type TransitReportReason = (typeof TRANSIT_REPORT_REASONS)[number];

/** TransitCatalogueEnvelope.reasons. */
export const TRANSIT_CATALOGUE_REASONS = [
  /** The deployed artefacts could not be read (HTTP 503). */
  'catalogue-unavailable',
  /** No verified transit release is pinned yet: release identity is null. */
  'unpinned-timetable',
] as const;
export type TransitCatalogueReason = (typeof TRANSIT_CATALOGUE_REASONS)[number];

/** The passenger-wait publication gate's codes (shared/passenger-wait.ts PublicationReason), every one. */
export const PASSENGER_WAIT_PUBLICATION_REASONS = [
  'empty-exposure',
  'missing-accounting',
  'too-few-qualified-headways',
  'too-few-service-dates',
  'fresh-joined-coverage-below-95',
  'no-relevant-expected-opportunities',
  'accounted-opportunities-below-90',
  'unbounded-upper',
] as const satisfies readonly PublicationReason[];
type UnlistedPublicationReason = Exclude<PublicationReason, (typeof PASSENGER_WAIT_PUBLICATION_REASONS)[number]>;
/** Compile-time proof that the list above names every gate code. */
export const PASSENGER_WAIT_PUBLICATION_REASONS_COMPLETE: [UnlistedPublicationReason] extends [never] ? true : UnlistedPublicationReason = true;

/** Codes any measured row may carry, whatever its kind. */
export const TRANSIT_ROW_COMMON_REASONS = [
  /** Some selected hours have no finalized cell for this row's cohort. */
  'missing-hourly-evidence',
  /** Some of the row's hours are not finished yet; the row can still change. */
  'provisional-hourly-evidence',
] as const;

/** PassengerWaitReportRow.reasons, the row-level codes: the common ones plus the gate's. */
export const TRANSIT_WAIT_ROW_REASONS = [...TRANSIT_ROW_COMMON_REASONS, ...PASSENGER_WAIT_PUBLICATION_REASONS] as const;
export type TransitWaitRowReason = (typeof TRANSIT_WAIT_ROW_REASONS)[number];

/** DurationReportRow.reasons and DurationPublication.reasons (dwell and crossing rows). */
export const TRANSIT_DURATION_REASONS = [
  ...TRANSIT_ROW_COMMON_REASONS,
  /** Fewer than 30 qualified episodes or fewer than 3 service dates. */
  'insufficient-qualified-episodes',
  /** Stand at a terminal (layover): never ranked with intermediate-stop dwell. */
  'terminal-layover',
  /** A stand or wait of at least 300 s: a long blockage, kept apart from ordinary waits. */
  'blockage',
  /** The upper bound is unknown or at least 300 s: possibly a blockage, kept apart. */
  'uncertain-long',
] as const;
export type TransitDurationReason = (typeof TRANSIT_DURATION_REASONS)[number];
export type TransitRowReason = TransitWaitRowReason | TransitDurationReason;

/** PublicArrivals.reasons (GET /api/city/arrivals). */
export const ARRIVALS_REASONS = [
  /** The departure board or its evidence cannot be read now. */
  'arrivals-unavailable',
  /** The timetable board is past its validity; nothing current can be listed. */
  'board-expired',
  /** A catalogue or release is being activated; no older forecast is borrowed meanwhile. */
  'catalogue-pending',
  /** No source and horizon here has passed qualification; times are the timetable's. */
  'no-qualified-forecast',
  /** Live evidence is missing; times are the timetable's. */
  'forecast-source-unavailable',
] as const;
export type ArrivalsReason = (typeof ARRIVALS_REASONS)[number];

/** PublicArrivalRow.reasons. */
export const ARRIVAL_ROW_REASONS = [
  /** The forecast's horizon has not passed qualification: no countdown. */
  'horizon-not-qualified',
  /** Shadow, revoked or expired qualification: no countdown. */
  'forecast-unqualified',
  /** Source or forecast older than the freshness limit: no countdown. */
  'forecast-stale',
  /** Only the scheduled departure is known for an arrival passage. */
  'scheduled-arrival-unknown',
  /** A generic cancellation marker without proof of non-operation: the run stays listed. */
  'cancellation-unconfirmed',
] as const;
export type ArrivalRowReason = (typeof ARRIVAL_ROW_REASONS)[number];

/** PublicUsageReport.reasons. */
export const PUBLIC_USAGE_REASONS = [
  /** The counters could not be read (HTTP 503). */
  'usage-unavailable',
] as const;
export type PublicUsageReason = (typeof PUBLIC_USAGE_REASONS)[number];

/** Every code of every list above, for a reader that words them all. */
export type TransitPublicReason = TransitReportReason | TransitCatalogueReason | TransitRowReason
  | ArrivalsReason | ArrivalRowReason | PublicUsageReason;

export function isListed<const T extends string>(list: readonly T[], value: unknown): value is T {
  return typeof value === 'string' && (list as readonly string[]).includes(value);
}
export const TRANSIT_REPORT_DAYS = [7, 14, 30, 90] as const;
export type TransitReportDays = (typeof TRANSIT_REPORT_DAYS)[number];
export const TRANSIT_DEFAULT_DAYS: TransitReportDays = 90;
export const TRANSIT_DAY_CLASSES = ['all', 'weekday', 'weekend'] as const;
export type TransitDayClass = (typeof TRANSIT_DAY_CLASSES)[number];
export const TRANSIT_TIME_BANDS = ['day', 'all', 'morning', 'midday', 'afternoon', 'evening', 'night'] as const;
export type TransitTimeBand = (typeof TRANSIT_TIME_BANDS)[number];
/** Local civil hours; night is the two parts of EACH selected civil date. */
export const TRANSIT_BAND_HOURS: Readonly<Record<TransitTimeBand, readonly (readonly [number, number])[]>> = {
  day: [[6, 22]], all: [[0, 24]], morning: [[6, 10]], midday: [[10, 15]],
  afternoon: [[15, 19]], evening: [[19, 22]], night: [[0, 6], [22, 24]],
};
export type TransitResolution = 'hour' | 'day';
export type TerminalRole = 'none' | 'outbound' | 'inbound';
export type ReportDataStatus = 'ready' | 'collecting' | 'unavailable';

export interface TransitSelection {
  mode?: TransitMode;
  platformId?: string;
  routeId?: string;
  direction?: TransitDirection;
  proxy?: BoardingProxyKind;
  crossingId?: string;
}

/** Store RPC query. Windows are sorted, disjoint, within [fromMs,toMs), and
 * whole UTC-hour aligned. They select COUNTS as well as exposure/integrals.
 * 'day' is presentation grouping after reading hourly cells; a partial UTC-day
 * rollup must never be attributed wholesale to a Zagreb civil day. */
export interface TransitReportQuery extends TimeWindow, TransitSelection {
  windows: readonly TimeWindow[];
  resolution: TransitResolution;
}

export interface PublicTransitWindow {
  days: TransitReportDays;
  fromDay: string;
  throughDay: string;
  timeZone: 'Europe/Zagreb';
  dayClass: TransitDayClass;
  timeBand: TransitTimeBand;
  fromMs: number;
  toMs: number;
  windows: readonly TimeWindow[];
  resolution: TransitResolution;
  completedDaysOnly: true;
}

export interface TransitProvenance {
  measurementVersion: string;
  learningVersion: string;
  catalogueVersion: string;
  releaseIds: readonly string[];
  compatibilityKey: string | null;
}

export interface CollectedBounds {
  fromMs: number | null;
  toMs: number | null;
  persistedThroughMs: number | null;
}

/** Buckets are UTC hours, whatever the window's resolution ('day' groups for presentation only). */
export interface ReportCompleteness {
  expectedBuckets: number;
  availableBuckets: number;
  provisionalBuckets: number;
  unknownBuckets: number;
  /** The reader rejects an overlarge query instead of truncating its answer. */
  truncated: false;
}

export interface TransitCoverage {
  exposureMs: number;
  /** Null when only their joint coverage was preserved. Never copy the joint
   * numerator into both individual measures to manufacture missing data. */
  freshMs: number | null;
  joinedMs: number | null;
  freshJoinedMs: number;
  supportedMs: number;
  unknownMs: number;
  unboundedMs: number;
}

/** Histogram endpoints are evidence bounds, never midpoint samples. A lower
 * duration floors into a boundary; a finite upper ceils into one. Values beyond
 * the last upper boundary and unbounded uppers have separate counts. */
export const TRANSIT_DURATION_BOUNDARIES_SEC: readonly number[] = [
  0, 5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55, 60, 65, 70, 75, 80,
  85, 90, 95, 100, 105, 110, 115, 120, 150, 180, 240, 300, 600, 1200, 1800,
];
export interface DurationHistogram {
  boundariesSec: readonly number[];
  lowerCounts: readonly number[];
  upperCounts: readonly number[];
  upperOverflow: number;
  unbounded: number;
}

export interface ValueBounds { lowerSec: number | null; upperSec: number | null }

/** The statistic a duration publication's lowerSec/upperSec describe. */
export const DURATION_PUBLICATION_STATISTICS = ['median'] as const;
export type DurationPublicationStatistic = (typeof DURATION_PUBLICATION_STATISTICS)[number];
/** How those two numbers bound it. 'histogram-outer': outer bounds of the
 * statistic read at histogram boundaries. The lower comes from the episodes'
 * lower duration bounds (each floored into a boundary), the upper from their
 * finite upper bounds (each ceiled into one); an upper is null when too few
 * episodes have a finite upper bound. Never a midpoint, never a confidence
 * interval: the true median of the row's episodes lies within them. */
export const DURATION_PUBLICATION_BOUNDS = ['histogram-outer'] as const;
export type DurationPublicationBounds = (typeof DURATION_PUBLICATION_BOUNDS)[number];

export interface DurationPublication extends ValueBounds {
  status: 'point' | 'range' | 'insufficient';
  reasons: readonly TransitDurationReason[];
  qualifiedSamples: number;
  serviceDates: readonly string[];
  /** Which statistic of the row's episodes lowerSec/upperSec bound. */
  statistic: DurationPublicationStatistic;
  /** How they bound it. */
  bounds: DurationPublicationBounds;
}

/** The measurement method that produced a row. The provenance's
 * compatibilityKey names one cohort (it contains the platform, line or
 * crossing), so it never says whether two rows of DIFFERENT cohorts are
 * comparable; this does. */
export interface TransitRowMethod {
  /** Opaque and stable: equal exactly for rows of the same kind produced by the
   * same measurement, learning and catalogue versions. Rows with different ids
   * are never pooled, averaged or ranked together. */
  id: string;
  /** The method currently collecting this kind of row: among the report's rows
   * of this kind, the method whose evidence reaches the latest hour (ties all
   * count as current). Every other method of the kind is an earlier one. */
  current: boolean;
}

export interface TransitRowBase {
  mode: TransitMode;
  routeId: string;
  direction: TransitDirection;
  provenance: TransitProvenance;
  /** Per row: dwell, crossing and passenger-wait methods are independent. */
  method: TransitRowMethod;
  status: ReportDataStatus;
  reasons: readonly TransitRowReason[];
  collected: CollectedBounds;
  completeness: ReportCompleteness;
  coverage: TransitCoverage | null;
  provisional: boolean;
}

export interface DurationReportRow extends TransitRowBase {
  kind: 'stop-dwell' | 'crossing-wait';
  /** Physical platform or canonical crossing identity, never a graph node ID. */
  entityId: string;
  name: string;
  approachId: string | null;
  approachName: string | null;
  /** Required for stop dwell; null for a crossing. Never pool terminal layover
   * with ordinary dwell or rank it as an intermediate-stop delay. */
  terminalRole: TerminalRole | null;
  samples: number;
  counts: EpisodeCounts;
  lowerDurationSumSec: number;
  finiteUpperDurationSumSec: number;
  histogram: DurationHistogram | null;
  mean: ValueBounds;
  p50: ValueBounds;
  p90: ValueBounds;
  publication: DurationPublication;
  reasons: readonly TransitDurationReason[];
  /** Crossing waits only: 1-based place among the ranked crossing rows of the
   * SAME method (method.id), longest first by publication.lowerSec. Null for a
   * stop-dwell row, an insufficient row and a separately classified one
   * (blockage, uncertain-long). See TransitReportEnvelope.rows for the order. */
  rank: number | null;
}

export interface PassengerWaitReportRow extends TransitRowBase {
  kind: 'passenger-wait';
  platformId: string;
  name: string;
  proxy: BoardingProxyKind;
  summary: PassengerWaitSummary | null;
  publication: PublicationDecision | null;
  reasons: readonly TransitWaitRowReason[];
}

export type TransitReportRow = DurationReportRow | PassengerWaitReportRow;
export const TRANSIT_ROW_KINDS = ['passenger-wait', 'stop-dwell', 'crossing-wait'] as const;
export type TransitRowKind = (typeof TRANSIT_ROW_KINDS)[number];
export interface TransitReportEnvelope {
  version: typeof STATISTIKA_V2;
  status: ReportDataStatus;
  reasons: readonly TransitReportReason[];
  generatedAtMs: number;
  requested: TransitReportQuery;
  activeProvenance: TransitProvenance | null;
  collected: CollectedBounds;
  completeness: ReportCompleteness;
  /** The producer's order, which readers keep: passenger-wait rows, then
   * stop-dwell rows, then crossing waits. Within each kind the current
   * method's rows come first, then earlier methods by their latest evidence.
   * Crossing waits: first every ranked row (publishable, not separately
   * classified), method by method, longest lower bound first (ties: the
   * higher or unbounded upper first, then the cohort key); then the
   * separately classified publishable rows; insufficient rows last. */
  rows: readonly TransitReportRow[];
}

/** HTTP projection augments the UTC-only store envelope with the explicitly
 * selected civil period and band. The UI never infers that a partial sample
 * covers every requested day or describes a year-round usual value. */
export interface PublicTransitReport extends TransitReportEnvelope {
  /** Canonical collection began partway through these selected days; never implies full-day coverage. */
  partialCollectionDays?: readonly string[];
  window: PublicTransitWindow;
  selection: TransitSelection;
}

export interface PlatformRouteDirection {
  routeId: string;
  direction: TransitDirection;
  headsign: string;
  proxy: BoardingProxyKind;
  terminalRole: TerminalRole;
  pickupAllowed: boolean | null;
  revenue: boolean | null;
}
export interface TransitPlatform {
  id: string;
  name: string;
  platformName: string | null;
  lat: number;
  lon: number;
  routeDirections: readonly PlatformRouteDirection[];
}
export interface TransitRoute {
  id: string;
  name: string;
  shortName: string;
  mode: TransitMode;
}
export interface TransitCrossing {
  id: string;
  name: string;
  lat: number;
  lon: number;
  approaches: readonly { id: string; name: string }[];
}
export interface TransitCatalogueEnvelope {
  version: typeof STATISTIKA_V2;
  status: ReportDataStatus;
  reasons: readonly TransitCatalogueReason[];
  generatedAtMs: number;
  catalogueVersion: string | null;
  releaseId: string | null;
  platforms: readonly TransitPlatform[];
  routes: readonly TransitRoute[];
  crossings: readonly TransitCrossing[];
}

// PRIVATE RPC evidence. The public adapter must explicitly project this shape,
// not spread it into HTTP output: trip/vehicle/occurrence IDs are join keys only.
export interface ArrivalEvidenceQuery {
  platformIds: readonly string[];
  routeId?: string;
  direction?: TransitDirection;
}
export type ArrivalPredictionSource = 'operator' | 'model';
export type ArrivalQualificationStatus = 'shadow' | 'qualified' | 'revoked' | 'expired';
export type ArrivalQualificationHorizon = '0-2m' | '2-5m' | '5-10m';
export const ARRIVAL_QUALIFICATION_HORIZONS: Readonly<Record<ArrivalQualificationHorizon, readonly [number, number]>> = {
  '0-2m': [0, 120], '2-5m': [120, 300], '5-10m': [300, 600],
};
export interface ArrivalQualification {
  /** Immutable fingerprint of the validated qualification artifact. */
  qualificationRegistryId: string;
  source: ArrivalPredictionSource;
  scope: BoardingScope;
  methodVersion: string;
  catalogueVersion: string;
  compatibilityKey: string;
  qualificationStatus: ArrivalQualificationStatus;
  validatedAtMs: number;
  validUntilMs: number;
  qualificationHorizon: ArrivalQualificationHorizon;
  reasons: readonly string[];
}
export interface ArrivalPrediction {
  source: ArrivalPredictionSource;
  atMs: number;
  /** Actual application forecast publication, never a later GET's clock. */
  issuedAtMs: number;
  /** Upstream operator time is independent of application publication. */
  operatorProvidedAtMs: number | null;
  /** Actual report basis, never a feed-header/receipt timestamp fallback. */
  sourceObservedAtMs: number;
  qualificationRegistryId: string | null;
  qualificationStatus: ArrivalQualificationStatus;
  qualificationHorizon: ArrivalQualificationHorizon;
  methodVersion: string;
  catalogueVersion: string;
  releaseId: string;
  compatibilityKey: string;
}
export interface ArrivalOccurrenceEvidence {
  tripId: string;
  serviceDate: string;
  stopOccurrence: number;
  platformId: string;
  routeId: string;
  mode: TransitMode;
  direction: TransitDirection;
  headsign: string | null;
  terminalRole: TerminalRole;
  pickupAllowed: boolean | null;
  revenue: boolean | null;
  compatibilityKey: string | null;
  /** Linked expected occurrence outcome; generic CANCELED cannot prove this. */
  operationOutcome: OperationOutcome;
  scheduledArrivalMs: number | null;
  scheduledDepartureMs: number;
  passage: 'upcoming' | 'passed' | 'unknown';
  passedObservedAtMs: number | null;
  predictions: readonly ArrivalPrediction[];
}
export interface ArrivalEvidenceEnvelope {
  version: typeof STATISTIKA_V2;
  status: ReportDataStatus;
  reasons: readonly string[];
  generatedAtMs: number;
  sourceObservedAtMs: number | null;
  activeProvenance: TransitProvenance | null;
  qualifications: readonly ArrivalQualification[];
  occurrences: readonly ArrivalOccurrenceEvidence[];
}

export interface PublicArrivalRow {
  platformId: string;
  routeId: string;
  routeName: string;
  direction: TransitDirection | null;
  headsign: string;
  proxy: BoardingProxyKind;
  atMs: number;
  scheduledAtMs: number;
  source: ArrivalPredictionSource | 'timetable';
  issuedAtMs: number | null;
  sourceObservedAtMs: number | null;
  /** Forecast expiry under source freshness/registry policy; null for timetable. */
  validUntilMs: number | null;
  /** Only a fresh, registry-qualified source/horizon may have a countdown. */
  minutes: number | null;
  reasons: readonly ArrivalRowReason[];
  /** The service occurrence without its trip: the GTFS service date (times past
   *  24:00 keep their day) and the call's stop_sequence (null where the
   *  timetable shard does not carry it). Added by lane X3b. */
  serviceDate: string | null;
  stopSequence: number | null;
}
export interface PublicArrivals {
  version: typeof STATISTIKA_V2;
  generatedAtMs: number;
  platformId: string;
  status: 'ready' | 'timetable' | 'unavailable';
  reasons: readonly ArrivalsReason[];
  catalogueVersion: string | null;
  releaseId: string | null;
  rows: readonly PublicArrivalRow[];
}

// ---- public usage: anonymous page-engagement aggregates ---------------------
// GET /api/statistika/v2/usage?days=7|30|90. Openings, not people: a qualified
// opening is ten foreground seconds and an interacted opening a trusted
// activation, each at most once per document. Since December 2026 there is one
// cohort, the public, counted per surface (the page that was opened). Every
// surface's day is a cell under the publication rule (every published cell at
// least minCell, rounded to roundTo); a surface's day under the threshold folds
// into that day's `ostalo` row, and what still cannot be protected is dropped.
// The one cohort is every page together: the published cells summed, so no
// dropped cell can be recovered by subtracting the rows from it. A day or a
// window with no published cell has no publishable count: null, never 0.

export const PUBLIC_USAGE_DAYS = [7, 30, 90] as const;
export type PublicUsageDays = (typeof PUBLIC_USAGE_DAYS)[number];
export const PUBLIC_USAGE_DEFAULT_DAYS: PublicUsageDays = 90;
/** The cohorts in wire order: public pages alone. */
export const PUBLIC_USAGE_COHORTS: readonly EngagementCohort[] = ENGAGEMENT_COHORTS;
/** The surfaces' day cells that fell under the threshold, folded together. */
export const PUBLIC_USAGE_FOLDED = 'ostalo' as const;
export type PublicUsageRowKey = EngagementSurface | typeof PUBLIC_USAGE_FOLDED;
/** PublicUsageReport.surfaces in wire order: every surface, then the folded rest. */
export const PUBLIC_USAGE_ROWS: readonly PublicUsageRowKey[] = [...ENGAGEMENT_SURFACES, PUBLIC_USAGE_FOLDED];

export interface PublicUsageMeasure {
  /** The window's published cells summed; null when none passed the rule. */
  total: number | null;
  /** Aligned with PublicUsageReport.days; null where the day published nothing. */
  daily: readonly (number | null)[];
}
export interface PublicUsageCohort {
  cohort: EngagementCohort;
  /** page_visible: openings with ten foreground seconds. */
  qualified: PublicUsageMeasure;
  /** page_engaged: openings with a trusted activation. */
  interacted: PublicUsageMeasure;
}
export interface PublicUsageSurface {
  surface: PublicUsageRowKey;
  qualified: PublicUsageMeasure;
  interacted: PublicUsageMeasure;
}
export interface PublicUsageWindow {
  days: PublicUsageDays;
  fromDay: string;
  throughDay: string;
  timeZone: 'Europe/Zagreb';
  /** The current day is never published: its count would grow under watch. */
  completedDaysOnly: true;
}
export interface PublicUsageReport {
  version: typeof STATISTIKA_V2;
  status: 'ready' | 'unavailable';
  reasons: readonly PublicUsageReason[];
  generatedAtMs: number;
  window: PublicUsageWindow;
  /** Every civil day of the window, oldest first. */
  days: readonly string[];
  rules: { minCell: number; roundTo: number };
  /** Exactly PUBLIC_USAGE_COHORTS, in that order; empty only when unavailable. The one cohort is every page
   *  together: the published surface cells (the folded rest included) summed per day. */
  cohorts: readonly PublicUsageCohort[];
  /** Exactly PUBLIC_USAGE_ROWS, in that order; empty only when unavailable. */
  surfaces: readonly PublicUsageSurface[];
  /** The latest Zagreb day on which the daily engagement cap stopped counting, when it is today or a day of the
   *  window; else null. Such a day inside the window is incomplete. */
  pausedDay: string | null;
}

// ---- runtime checks of the closed vocabularies and the X3a fields -----------
// Structural, for tests and producers: the codes are listed, the new fields are
// present and well formed, and the producer's order holds. They do not redo
// the measurement.

type Bag = Record<string, unknown>;
const isBag = (v: unknown): v is Bag => typeof v === 'object' && v !== null && !Array.isArray(v);
const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;

function reasonProblems(where: string, value: unknown, list: readonly string[]): string[] {
  if (!Array.isArray(value)) return [`${where}: reasons must be an array`];
  return value.flatMap((r, i) => (isListed(list, r) ? [] : [`${where}.reasons[${i}]: unlisted code ${JSON.stringify(r)}`]));
}

/** Bounded public dates only: no source identities or arbitrary metadata in the migration annotation. */
export function isPartialCollectionDays(value: unknown): value is readonly string[] {
  if (!Array.isArray(value) || value.length > 90 || new Set(value).size !== value.length) return false;
  return value.every((day: unknown) => {
    if (typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return false;
    const at = Date.parse(day + 'T00:00:00Z');
    return Number.isFinite(at) && new Date(at).toISOString().slice(0, 10) === day;
  });
}

/** Problems with a public report's codes, row methods, duration statistics, ranks and order; [] when it conforms. */
export function publicTransitReportProblems(value: unknown): string[] {
  if (!isBag(value) || value.version !== STATISTIKA_V2) return ['report: not a v2 object'];
  const out = reasonProblems('report', value.reasons, TRANSIT_REPORT_REASONS);
  if (value.partialCollectionDays !== undefined && !isPartialCollectionDays(value.partialCollectionDays))
    out.push('report: partial collection days malformed');
  if (!Array.isArray(value.rows)) return [...out, 'report: rows must be an array'];
  const kinds: string[] = [];
  const current = new Set<string>();
  const seenKinds = new Set<string>();
  let crossingPhase = 0; // 0 ranked, 1 classified, 2 insufficient
  const ranks = new Map<string, { rank: number; lower: number }>();
  value.rows.forEach((row: unknown, i: number) => {
    const at = `rows[${i}]`;
    if (!isBag(row) || !isListed(TRANSIT_ROW_KINDS, row.kind)) { out.push(`${at}: unknown kind`); return; }
    kinds.push(row.kind);
    seenKinds.add(row.kind);
    const m = row.method;
    if (!isBag(m) || typeof m.id !== 'string' || m.id.length === 0 || typeof m.current !== 'boolean') out.push(`${at}: method must be { id, current }`);
    else if (m.current) current.add(row.kind);
    if (row.kind === 'passenger-wait') {
      out.push(...reasonProblems(at, row.reasons, TRANSIT_WAIT_ROW_REASONS));
      return;
    }
    out.push(...reasonProblems(at, row.reasons, TRANSIT_DURATION_REASONS));
    const p = row.publication;
    if (!isBag(p)) { out.push(`${at}: publication missing`); return; }
    out.push(...reasonProblems(`${at}.publication`, p.reasons, TRANSIT_DURATION_REASONS));
    if (!isListed(DURATION_PUBLICATION_STATISTICS, p.statistic)) out.push(`${at}.publication: unlisted statistic`);
    if (!isListed(DURATION_PUBLICATION_BOUNDS, p.bounds)) out.push(`${at}.publication: unlisted bounds`);
    const rank = row.rank;
    if (rank !== null && !(isCount(rank) && rank > 0)) { out.push(`${at}: rank must be null or a positive integer`); return; }
    if (row.kind === 'stop-dwell') {
      if (rank !== null) out.push(`${at}: a stop-dwell row is never ranked`);
      return;
    }
    const insufficient = p.status === 'insufficient' || p.lowerSec === null;
    const classified = Array.isArray(row.reasons) && (row.reasons.includes('blockage') || row.reasons.includes('uncertain-long'));
    const phase = rank !== null ? 0 : insufficient ? 2 : 1;
    if (rank !== null && (insufficient || classified)) out.push(`${at}: an insufficient or separately classified crossing is never ranked`);
    if (rank === null && !insufficient && !classified) out.push(`${at}: a publishable crossing wait must be ranked`);
    if (phase < crossingPhase) out.push(`${at}: crossing order (ranked, classified, insufficient) broken`);
    crossingPhase = Math.max(crossingPhase, phase);
    if (rank !== null && isBag(m) && typeof m.id === 'string') {
      const last = ranks.get(m.id);
      const lower = p.lowerSec as number;
      if ((last?.rank ?? 0) + 1 !== rank) out.push(`${at}: ranks within a method must run 1, 2, 3 in order`);
      if (last && lower > last.lower) out.push(`${at}: a lower bound above the previous rank`);
      ranks.set(m.id, { rank, lower });
    }
  });
  const order = kinds.map((k) => TRANSIT_ROW_KINDS.indexOf(k as TransitRowKind));
  if (order.some((k, i) => i > 0 && k < order[i - 1]!)) out.push('report: rows must run passenger-wait, stop-dwell, crossing-wait');
  for (const kind of seenKinds) if (!current.has(kind)) out.push(`report: no current method among the ${kind} rows`);
  return out;
}

export function transitCatalogueProblems(value: unknown): string[] {
  if (!isBag(value) || value.version !== STATISTIKA_V2) return ['catalogue: not a v2 object'];
  return reasonProblems('catalogue', value.reasons, TRANSIT_CATALOGUE_REASONS);
}

/** The fields a public arrival row has, and nothing else: a trip, vehicle or registry identity is never one of them. */
export const PUBLIC_ARRIVAL_ROW_FIELDS = ['platformId', 'routeId', 'routeName', 'direction', 'headsign', 'proxy', 'atMs', 'scheduledAtMs',
  'source', 'issuedAtMs', 'sourceObservedAtMs', 'validUntilMs', 'minutes', 'reasons', 'serviceDate', 'stopSequence'] as const satisfies readonly (keyof PublicArrivalRow)[];

export function publicArrivalsProblems(value: unknown): string[] {
  if (!isBag(value) || value.version !== STATISTIKA_V2) return ['arrivals: not a v2 object'];
  const out = reasonProblems('arrivals', value.reasons, ARRIVALS_REASONS);
  if (!Array.isArray(value.rows)) return [...out, 'arrivals: rows must be an array'];
  value.rows.forEach((row: unknown, i: number) => {
    out.push(...reasonProblems(`rows[${i}]`, isBag(row) ? row.reasons : null, ARRIVAL_ROW_REASONS));
    if (!isBag(row)) return;
    const extra = Object.keys(row).filter((k) => !(PUBLIC_ARRIVAL_ROW_FIELDS as readonly string[]).includes(k));
    if (extra.length > 0) out.push(`rows[${i}]: fields outside the contract: ${extra.join(', ')}`);
    // A countdown only with a forecast's provenance and expiry; a timetable row has neither.
    if (row.minutes !== null && (row.source === 'timetable' || row.issuedAtMs === null || row.sourceObservedAtMs === null || row.validUntilMs === null)) {
      out.push(`rows[${i}]: a countdown without forecast provenance`);
    }
  });
  return out;
}

function nextDay(day: string): string {
  return new Date(Date.parse(`${day}T12:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
}

/** Problems with a usage report: codes, window, row order, that every count is a publishable one, that every page
 *  together is the surfaces summed, and the paused day. */
export function publicUsageReportProblems(value: unknown): string[] {
  if (!isBag(value) || value.version !== STATISTIKA_V2) return ['usage: not a v2 object'];
  const out = reasonProblems('usage', value.reasons, PUBLIC_USAGE_REASONS);
  if (value.status !== 'ready' && value.status !== 'unavailable') out.push('usage: unknown status');
  const w = value.window;
  if (!isBag(w) || !isListed(PUBLIC_USAGE_DAYS.map(String), String(w.days)) || w.timeZone !== 'Europe/Zagreb' || w.completedDaysOnly !== true) out.push('usage: window malformed');
  const days = value.days;
  if (!Array.isArray(days) || !isBag(w) || days.length !== w.days || days[0] !== w.fromDay || days.at(-1) !== w.throughDay) out.push('usage: days must list the window');
  const rules = value.rules;
  if (!isBag(rules) || !isCount(rules.minCell) || !isCount(rules.roundTo) || rules.roundTo === 0) return [...out, 'usage: rules malformed'];
  const cohorts = value.cohorts;
  if (!Array.isArray(cohorts)) return [...out, 'usage: cohorts must be an array'];
  if (value.status === 'ready' && cohorts.map((c) => (isBag(c) ? c.cohort : null)).join() !== PUBLIC_USAGE_COHORTS.join()) out.push('usage: cohorts must be exactly PUBLIC_USAGE_COHORTS, in order');
  const surfaces = value.surfaces;
  if (!Array.isArray(surfaces)) return [...out, 'usage: surfaces must be an array'];
  if (value.status === 'ready' && surfaces.map((c) => (isBag(c) ? c.surface : null)).join() !== PUBLIC_USAGE_ROWS.join()) out.push('usage: surfaces must be exactly PUBLIC_USAGE_ROWS, in order');
  if (value.status === 'unavailable' && (cohorts.length > 0 || surfaces.length > 0)) out.push('usage: an unavailable report carries no rows');
  const paused = value.pausedDay;
  const today = isBag(w) && typeof w.throughDay === 'string' ? nextDay(w.throughDay) : null;
  if (paused !== null && !(typeof paused === 'string' && ((Array.isArray(days) && days.includes(paused)) || paused === today))) out.push('usage: pausedDay must be null, today or a day of the window');
  const published = (n: unknown): boolean => isCount(n) && n >= (rules.minCell as number) && n % (rules.roundTo as number) === 0;
  const measure = (m: unknown, at: string): (number | null)[] | null => {
    if (!isBag(m) || !Array.isArray(m.daily) || !Array.isArray(days) || m.daily.length !== days.length) { out.push(`${at}: daily must align with days`); return null; }
    const daily = m.daily as unknown[];
    if (daily.some((d) => d !== null && !published(d))) out.push(`${at}: a daily count is not publishable`);
    const sum = daily.reduce<number>((a, d) => a + (typeof d === 'number' ? d : 0), 0);
    const expected = daily.some((d) => d !== null) ? sum : null;
    if (m.total !== expected) out.push(`${at}: total must be the published days summed, or null`);
    return daily.map((d) => (typeof d === 'number' ? d : null));
  };
  for (const key of ['qualified', 'interacted'] as const) {
    const rows = surfaces.map((c: unknown, i: number) => measure(isBag(c) ? c[key] : null, `surfaces[${i}].${key}`));
    cohorts.forEach((c: unknown, i: number) => {
      const daily = measure(isBag(c) ? c[key] : null, `cohorts[${i}].${key}`);
      if (daily === null || value.status !== 'ready' || rows.some((r) => r === null)) return;
      // Every page together is exactly the published surface cells summed, never a figure of its own.
      const summed = daily.map((_, d) => {
        const cells = rows.map((r) => r![d]).filter((v): v is number => v !== null);
        return cells.length ? cells.reduce((a, b) => a + b, 0) : null;
      });
      if (summed.join() !== daily.join()) out.push(`cohorts[${i}].${key}: must be the surfaces' published cells summed`);
    });
  }
  return out;
}
