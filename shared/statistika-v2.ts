// Versioned public reporting vocabulary plus the minimal private RPC input.
// UTC windows are resolved by the Worker. No private observation identifiers
// may be copied from ArrivalEvidenceEnvelope into public report/arrival JSON.
import type { PassengerWaitSummary, PublicationDecision } from './passenger-wait';
import type { BoardingProxyKind, BoardingScope, EpisodeCounts, OperationOutcome, TimeWindow, TransitDirection, TransitMode } from './transit-observations';

export const STATISTIKA_V2 = 2 as const;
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
export interface DurationPublication extends ValueBounds {
  status: 'point' | 'range' | 'insufficient';
  reasons: readonly string[];
  qualifiedSamples: number;
  serviceDates: readonly string[];
}

export interface TransitRowBase {
  mode: TransitMode;
  routeId: string;
  direction: TransitDirection;
  provenance: TransitProvenance;
  status: ReportDataStatus;
  reasons: readonly string[];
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
}

export interface PassengerWaitReportRow extends TransitRowBase {
  kind: 'passenger-wait';
  platformId: string;
  name: string;
  proxy: BoardingProxyKind;
  summary: PassengerWaitSummary | null;
  publication: PublicationDecision | null;
}

export type TransitReportRow = DurationReportRow | PassengerWaitReportRow;
export interface TransitReportEnvelope {
  version: typeof STATISTIKA_V2;
  status: ReportDataStatus;
  reasons: readonly string[];
  generatedAtMs: number;
  requested: TransitReportQuery;
  activeProvenance: TransitProvenance | null;
  collected: CollectedBounds;
  completeness: ReportCompleteness;
  rows: readonly TransitReportRow[];
}

/** HTTP projection augments the UTC-only store envelope with the explicitly
 * selected civil period and band. The UI never infers that a partial sample
 * covers every requested day or describes a year-round usual value. */
export interface PublicTransitReport extends TransitReportEnvelope {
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
  reasons: readonly string[];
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
  reasons: readonly string[];
}
export interface PublicArrivals {
  version: typeof STATISTIKA_V2;
  generatedAtMs: number;
  platformId: string;
  status: 'ready' | 'timetable' | 'unavailable';
  reasons: readonly string[];
  catalogueVersion: string | null;
  releaseId: string | null;
  rows: readonly PublicArrivalRow[];
}
