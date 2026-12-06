import type { ForecastAccuracy } from './forecast-measurement';
import type { CollectorHealth } from './collector-health';
// The wire shape of /api/statistika, the system report: the sources' fetches
// and the tram model's own measurements, built by worker/stats/public.ts. No
// person is in them, so they are exact. Page openings, the only numbers about
// people, are GET /api/statistika/v2/usage (shared/statistika-v2.ts).

/** The windows the page offers; any other `dani` reads as the default. */
export const STATISTIKA_WINDOWS = [7, 30, 90, 365] as const;
export type StatistikaWindow = (typeof STATISTIKA_WINDOWS)[number];
export const STATISTIKA_DEFAULT_WINDOW: StatistikaWindow = 90;

export function statistikaWindow(raw: string | null | undefined): StatistikaWindow {
  const n = Number(raw);
  return (STATISTIKA_WINDOWS as readonly number[]).includes(n) ? (n as StatistikaWindow) : STATISTIKA_DEFAULT_WINDOW;
}

/** One bar of a breakdown: a dimension value and its sum over the window. */
export interface Share {
  key: string;
  /** A human name where the key is a slug the server can name (districts). */
  label?: string;
  count: number;
}

export interface SourceStats {
  module: string;
  ok: number;
  partial: number;
  stale: number;
  error: number;
}

export interface HindsightStats {
  horizon: string;
  /** Graded plans per error band, lt25 .. ge200. */
  buckets: Record<string, number>;
  /** The same plans by sign: ahead_ge50, within50, behind_ge50. */
  sign: Record<string, number>;
}

export interface LiveStop {
  name: string;
  /** Median and planning quantile of the measured stands, seconds; null where thin. */
  p50: number | null;
  pPlan: number | null;
  /** What the planner books at this platform right now, seconds. */
  plannedSec: number;
  samples: number;
}

export interface LiveJunction {
  /** The nearest named stop within JUNCTION_NAME_RADIUS_M, or null. */
  near: string | null;
  lon: number;
  lat: number;
  passes: number;
  waits: number;
  /** waits / passes. */
  share: number;
  /** Median wait of the trams that stood, seconds; null when none did. */
  p50: number | null;
}

export interface LiveTables {
  collector?: CollectorHealth;
  /** Epoch seconds the tables were read at. */
  at: number;
  stops: LiveStop[];
  junctions: LiveJunction[];
  /** How many platforms and crossings the model knows anything about. */
  stopsKnown: number;
  junctionsKnown: number;
}

export interface SystemStats {
  acquisition?: Record<string, number>;
  processing?: Record<string, number>;
  hindsightMethod?: 'legacy-v0-mixed-mode-feed-clock';
  /** Separate issued-clock tram evidence. Null/absent when unavailable. */
  tramForecastAccuracy?: (ForecastAccuracy & { mode: 'tram' }) | null;
  sources: SourceStats[];
  /** Tick outcomes over the window: ok, unchanged, error, stale_index, overrides_unreadable. */
  ticks: Record<string, number>;
  /** Ticks that followed a cold start of the object. */
  coldTicks: number;
  /** Aligned with PublicStats.days: ticks that read the feed (ok + unchanged), and all ticks. */
  ticksGood: number[];
  ticksAll: number[];
  hindsight: HindsightStats[];
  plan: Share[];
  order: Share[];
  /** The hourly timetable check: current, newer, unknown, error. */
  timetable: Record<string, number>;
  /** The model's live tables, or null when the twin did not answer. */
  live: LiveTables | null;
}

export interface PublicStats {
  version: 1;
  legacy: true;
  generatedAt: string;
  window: { days: StatistikaWindow; since: string; today: string; timeZone: 'Europe/Zagreb' };
  /** Every Zagreb day of the window, oldest first. */
  days: string[];
  system: SystemStats;
}
