// Constants and scoring definitions shared by live and offline position evaluation.
import { dist, type XY } from './motion/geo';
import { inDepot } from './motion/depots';

export const LEGACY_FORECAST_METHOD = 'legacy-v0-mixed-mode-feed-clock';
export const FORECAST_METHOD = 'receipt-physical-v1';
export const FORECAST_HORIZONS = [10, 30, 60] as const;
export type ForecastHorizon = (typeof FORECAST_HORIZONS)[number];
export const FORECAST_REPORT_MAX_AGE_MS = 180_000;
export const FORECAST_TRUTH_TOLERANCE_MS = 5_000;
export const FORECAST_PROJECTION_MAX_M = 50;

export type ForecastMode = 'tram' | 'bus';
export type ForecastMovement = 'moving' | 'standing' | 'unknown';
export type ForecastAgeBand = '0-10s' | '10-30s' | '30-60s' | '60-180s';
export type ForecastUngradable = 'candidate-did-not-issue' | 'no-later-raw-gps-within-tolerance';

export const validForecastId = (s: string | undefined): s is string => typeof s === 'string' && s.length > 0 && s.length <= 64;
export function forecastReportExclusion(raw: {
  vehicleId?: string; tripId?: string; routeId?: string; atSec: number | null; lon: number; lat: number;
}, receivedAtMs: number): 'invalid-report' | 'future-report' | 'stale-report' | 'depot' | null {
  const { vehicleId, tripId, routeId, atSec, lon, lat } = raw;
  if (!validForecastId(vehicleId) || !validForecastId(tripId) || !validForecastId(routeId) || atSec === null || !Number.isSafeInteger(atSec) ||
      !Number.isFinite(lon) || !Number.isFinite(lat) || Math.abs(lon) > 180 || Math.abs(lat) > 90) return 'invalid-report';
  const age = receivedAtMs - atSec * 1000;
  if (age < 0) return 'future-report';
  if (age > FORECAST_REPORT_MAX_AGE_MS) return 'stale-report';
  return inDepot(lon, lat) ? 'depot' : null;
}

export function forecastTargetAt(issuedAtMs: number, horizon: ForecastHorizon): number {
  return issuedAtMs + horizon * 1000;
}

export function forecastAgeBand(ms: number): ForecastAgeBand {
  return ms < 10_000 ? '0-10s' : ms < 30_000 ? '10-30s' : ms < 60_000 ? '30-60s' : '60-180s';
}

export function forecastMovement(now: XY, before: XY, elapsedSec: number, alongM: number | null): ForecastMovement {
  if (elapsedSec <= 0 || elapsedSec > 90) return 'unknown';
  const displacementM = dist(now, before);
  const speed = (alongM !== null && alongM >= 0 ? alongM : displacementM) / elapsedSec;
  if (speed > 35) return 'unknown';
  return speed >= 1 && displacementM >= 10 ? 'moving' : 'standing';
}

export function forecastMaturesAt(targetMs: number): number {
  return targetMs + FORECAST_TRUTH_TOLERANCE_MS + FORECAST_REPORT_MAX_AGE_MS;
}

export interface ForecastTimes { observedAtMs: number; receivedAtMs: number }

/** Truth is both observed and received after issuance. Tie-break by earlier
 * observation, then first receipt. The maturity cutoff is inclusive. */
export function nearestForecastTruth<T extends ForecastTimes>(reports: readonly T[], issuedAtMs: number, targetMs: number): T | null {
  let nearest: T | null = null;
  const cutoff = forecastMaturesAt(targetMs);
  for (const r of reports) {
    const gap = Math.abs(r.observedAtMs - targetMs);
    if (gap > FORECAST_TRUTH_TOLERANCE_MS || r.receivedAtMs <= issuedAtMs || r.receivedAtMs > cutoff
      || r.observedAtMs <= issuedAtMs || r.observedAtMs > r.receivedAtMs
      || r.receivedAtMs - r.observedAtMs > FORECAST_REPORT_MAX_AGE_MS) continue;
    if (nearest === null || gap < Math.abs(nearest.observedAtMs - targetMs)
      || gap === Math.abs(nearest.observedAtMs - targetMs) && (r.observedAtMs < nearest.observedAtMs
        || r.observedAtMs === nearest.observedAtMs && r.receivedAtMs < nearest.receivedAtMs)) nearest = r;
  }
  return nearest;
}

export interface ForecastCounts {
  eligible: number;
  graded: number;
  ungradable: number;
  reasons: Record<ForecastUngradable, number>;
  distanceSumM: number;
  distanceBuckets: Record<'lt25' | 'lt50' | 'lt100' | 'lt200' | 'ge200', number>;
  signedCount: number;
  signedSumM: number;
  ahead50: number;
  behind50: number;
}

export interface ForecastProvenance {
  measurementVersion: typeof FORECAST_METHOD;
  releaseId: string | null;
  feedVersion: string | null;
  graphHash: string | null;
  modelVersion: string;
  deploymentId: string | null;
}

export interface ForecastAccuracyCell extends ForecastCounts, ForecastProvenance {
  route: string;
  movement: ForecastMovement;
  reportAge: ForecastAgeBand;
  horizon: ForecastHorizon;
}

export interface ForecastAccuracy {
  mode: ForecastMode;
  measurementVersion: typeof FORECAST_METHOD;
  sinceDay: string;
  untilDay: string;
  /** Days with matured evidence for this mode; partial days are possible. */
  daysWithEvidence: string[];
  /** Empty means no retained matured scores in the requested window. */
  cells: ForecastAccuracyCell[];
}
