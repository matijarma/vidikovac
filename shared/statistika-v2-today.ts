// Public "today so far" view for one selection of /statistika:
// GET /api/statistika/v2/today?platform=&route=&direction=&proxy=&mode=
//
// A sibling of the v2 report (shared/statistika-v2.ts), deliberately separate
// from it: the report covers COMPLETED Zagreb days only and publishes passenger
// waiting under a fixed rule (30 verified headways on 3 service dates, coverage
// gates). Today is still growing, so this view publishes no waiting estimate at
// all, only what has been observed so far today for the selected platform,
// route and direction: passages, the gaps between them as bounds, stop dwell at
// the platform, and the route's crossings. Every figure is provisional and
// never enters the period report until the day is complete.
//
// Privacy: counts, times and durations only. No vehicle, trip, run or event id
// ever leaves the history store; the projection happens there.
//
// Append-only: never rename or remove a field or a reason code.

import type { BoardingProxyKind, TransitDirection, TransitMode } from './transit-observations';

export const STATISTIKA_V2_TODAY_PATH = '/api/statistika/v2/today';
export const TRANSIT_TODAY_VERSION = 2 as const;
/** Query parameters the route accepts; any other key is a 400. */
export const TRANSIT_TODAY_PARAMS = ['platform', 'route', 'direction', 'proxy', 'mode'] as const;
/** At most this many crossings are listed, longest standing first. */
export const TRANSIT_TODAY_MAX_CROSSINGS = 5;
/** Observation older than this (relative to generatedAtMs) is reported as stale: two of the twin's
 * 15-minute history deliveries, so the normal delivery lag never reads as stale. */
export const TRANSIT_TODAY_STALE_MS = 30 * 60_000;

export const TRANSIT_TODAY_REASONS = [
  /** The history store could not be read; nothing is claimed. */
  'history-unavailable',
  /** The repaired measurement has not observed anything yet, anywhere. */
  'no-observation-yet',
  /** Nothing was observed today for this platform, route and direction. */
  'no-passages-today',
  /** One passage only: no gap between passages can be bounded yet. */
  'single-passage',
  /** The newest observation is older than TRANSIT_TODAY_STALE_MS. */
  'observation-stale',
  /** A bounded read hit its limit; the figures cover only what was read. */
  'read-truncated',
  /** The selection is not a known pickup platform/route/direction. */
  'selection-unknown',
] as const;
export type TransitTodayReason = (typeof TRANSIT_TODAY_REASONS)[number];

export type TransitTodayStatus = 'ready' | 'collecting' | 'unavailable';

/** Seconds as bounds: the true value lies between lowerSec and upperSec. */
export interface TodaySecondsBounds { lowerSec: number; upperSec: number }

export interface TodayPassages {
  /** Observed passages of the boarding proxy (arrival at an intermediate
   * platform, departure from an outbound terminal) since local midnight. */
  observed: number;
  /** Timetable occurrences for the same selection between window.fromMs and
   * window.toMs; null when the timetable for today is unknown. */
  scheduled: number | null;
  /** Earliest possible time of the first observed passage. */
  firstAtMs: number | null;
  /** Latest possible time of the last observed passage. */
  lastAtMs: number | null;
  /** Gaps between consecutive observed passages; null below two passages.
   * For passages with time bounds [l1,u1] then [l2,u2] a gap lies within
   * [max(0, l2 - u1), u2 - l1]. */
  gaps: {
    count: number;
    /** Median of the gap lower bounds .. median of the gap upper bounds. */
    medianSec: TodaySecondsBounds;
    /** Largest gap lower bound .. largest gap upper bound. */
    longestSec: TodaySecondsBounds;
  } | null;
}

export interface TodayDwell {
  /** Stop-dwell samples at this platform today (all routes pooled: the
   * platform fixes the direction). */
  samples: number;
  /** Outer bounds of the median dwell (histogram lower/upper distributions). */
  medianSec: TodaySecondsBounds | null;
}

export interface TodayCrossing {
  /** Canonical crossing id from the catalogue (the page resolves the name). */
  crossingId: string;
  /** Approach id from the catalogue, when the passages share one approach. */
  approachId: string | null;
  /** Traversals by this route and direction today. */
  passages: number;
  /** Traversals with a witnessed stand (lower bound of stopped passages). */
  stoppedAtLeast: number;
  /** Sum of the lower bounds of standing time, seconds. */
  standingLowerSec: number;
}

export interface PublicTransitToday {
  version: typeof TRANSIT_TODAY_VERSION;
  status: TransitTodayStatus;
  reasons: readonly TransitTodayReason[];
  generatedAtMs: number;
  /** Zagreb civil date (YYYY-MM-DD) the view covers. */
  serviceDate: string;
  timeZone: 'Europe/Zagreb';
  /** Always true: nothing here is final or part of the period report. */
  provisional: true;
  /** Collection began partway through this civil day on the new deployment, despite older imported history. */
  partialCollection?: boolean;
  selection: {
    mode: TransitMode;
    platformId: string;
    routeId: string;
    direction: TransitDirection;
    proxy: BoardingProxyKind;
  };
  /** First observation ever recorded by the repaired measurement (any
   * selection); null before the first. Scheduled-only backfill never counts. */
  observedSinceMs: number | null;
  /** Newest persisted observation (fleet-wide); null when none. */
  observedThroughMs: number | null;
  /** [local midnight, min(now, observedThroughMs)) */
  window: { fromMs: number; toMs: number };
  passages: TodayPassages;
  dwell: TodayDwell | null;
  /** At most TRANSIT_TODAY_MAX_CROSSINGS, sorted by standingLowerSec desc. */
  crossings: readonly TodayCrossing[];
  /** True when a bounded read hit its limit ('read-truncated' is listed too). */
  truncated: boolean;
}

// ---- runtime validation ------------------------------------------------------

type Bag = Record<string, unknown>;
const isBag = (v: unknown): v is Bag => typeof v === 'object' && v !== null && !Array.isArray(v);
const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const isMs = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
const isMsOrNull = (v: unknown): boolean => v === null || isMs(v);
const isSec = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;
const isDate = (v: unknown): boolean => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);

function boundsProblems(at: string, v: unknown): string[] {
  if (!isBag(v) || !isSec(v.lowerSec) || !isSec(v.upperSec)) return [`${at}: bounds malformed`];
  return v.lowerSec <= v.upperSec ? [] : [`${at}: lowerSec above upperSec`];
}

/** Field allowlist: a public payload must never grow an unreviewed field (ids!). */
const TOP_KEYS = ['version', 'status', 'reasons', 'generatedAtMs', 'serviceDate', 'timeZone', 'provisional', 'partialCollection', 'selection', 'observedSinceMs', 'observedThroughMs', 'window', 'passages', 'dwell', 'crossings', 'truncated'];
const CROSSING_KEYS = ['crossingId', 'approachId', 'passages', 'stoppedAtLeast', 'standingLowerSec'];

export function publicTransitTodayProblems(value: unknown): string[] {
  if (!isBag(value) || value.version !== TRANSIT_TODAY_VERSION) return ['today: not a v2 object'];
  const out: string[] = [];
  for (const key of Object.keys(value)) if (!TOP_KEYS.includes(key)) out.push(`today: unexpected field ${key}`);
  if (!['ready', 'collecting', 'unavailable'].includes(value.status as string)) out.push('today: unknown status');
  const reasons = value.reasons;
  if (!Array.isArray(reasons) || reasons.some((r) => !(TRANSIT_TODAY_REASONS as readonly unknown[]).includes(r))) out.push('today: reasons must be listed codes');
  else if (new Set(reasons).size !== reasons.length) out.push('today: duplicate reason');
  if (!isMs(value.generatedAtMs)) out.push('today: generatedAtMs malformed');
  if (value.partialCollection !== undefined && typeof value.partialCollection !== 'boolean') out.push('today: partial collection malformed');
  if (!isDate(value.serviceDate) || value.timeZone !== 'Europe/Zagreb' || value.provisional !== true) out.push('today: date/zone/provisional malformed');
  const s = value.selection;
  if (!isBag(s) || (s.mode !== 'tram' && s.mode !== 'bus') || typeof s.platformId !== 'string' || typeof s.routeId !== 'string'
    || (s.direction !== 0 && s.direction !== 1) || (s.proxy !== 'arrival' && s.proxy !== 'terminal-departure')) out.push('today: selection malformed');
  if (!isMsOrNull(value.observedSinceMs) || !isMsOrNull(value.observedThroughMs)) out.push('today: observed bounds malformed');
  const w = value.window;
  if (!isBag(w) || !isMs(w.fromMs) || !isMs(w.toMs) || w.toMs < w.fromMs) out.push('today: window malformed');
  const p = value.passages;
  if (!isBag(p) || !isCount(p.observed) || !(p.scheduled === null || isCount(p.scheduled)) || !isMsOrNull(p.firstAtMs) || !isMsOrNull(p.lastAtMs)) {
    out.push('today: passages malformed');
  } else {
    if (p.gaps !== null) {
      const g = p.gaps;
      if (!isBag(g) || !isCount(g.count)) out.push('today: gaps malformed');
      else {
        out.push(...boundsProblems('today.gaps.medianSec', g.medianSec), ...boundsProblems('today.gaps.longestSec', g.longestSec));
        if (g.count !== (p.observed as number) - 1) out.push('today: gaps.count must be observed - 1');
      }
    } else if ((p.observed as number) >= 2) out.push('today: two or more passages need gaps');
  }
  const d = value.dwell;
  if (d !== null && (!isBag(d) || !isCount(d.samples) || (d.medianSec !== null && boundsProblems('today.dwell.medianSec', d.medianSec).length > 0))) out.push('today: dwell malformed');
  const c = value.crossings;
  if (!Array.isArray(c) || c.length > TRANSIT_TODAY_MAX_CROSSINGS) out.push('today: crossings malformed');
  else c.forEach((x: unknown, i: number) => {
    if (!isBag(x) || typeof x.crossingId !== 'string' || !(x.approachId === null || typeof x.approachId === 'string')
      || !isCount(x.passages) || !isCount(x.stoppedAtLeast) || !isSec(x.standingLowerSec) || x.stoppedAtLeast > x.passages) out.push(`today.crossings[${i}]: malformed`);
    else for (const key of Object.keys(x)) if (!CROSSING_KEYS.includes(key)) out.push(`today.crossings[${i}]: unexpected field ${key}`);
  });
  if (typeof value.truncated !== 'boolean') out.push('today: truncated must be boolean');
  else if (value.truncated !== (Array.isArray(reasons) && reasons.includes('read-truncated'))) out.push('today: truncated and read-truncated must agree');
  if (value.status === 'ready' && (!isBag(p) || !isCount(p.observed) || p.observed < 2)) out.push('today: ready needs at least two passages');
  return out;
}

/** Gap bounds between consecutive passages with time bounds, in seconds. */
export function todayGapBounds(passages: readonly { lowerMs: number; upperMs: number }[]): TodayPassages['gaps'] {
  if (passages.length < 2) return null;
  const sorted = [...passages].sort((a, b) => a.lowerMs - b.lowerMs || a.upperMs - b.upperMs);
  const lowers: number[] = [];
  const uppers: number[] = [];
  for (let i = 1; i < sorted.length; i++) {
    lowers.push(Math.max(0, sorted[i].lowerMs - sorted[i - 1].upperMs) / 1000);
    uppers.push(Math.max(0, sorted[i].upperMs - sorted[i - 1].lowerMs) / 1000);
  }
  const median = (xs: number[]): number => {
    const s = [...xs].sort((a, b) => a - b);
    const m = s.length >> 1;
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
  };
  return {
    count: lowers.length,
    medianSec: { lowerSec: median(lowers), upperSec: Math.max(median(lowers), median(uppers)) },
    longestSec: { lowerSec: Math.max(...lowers), upperSec: Math.max(...lowers, ...uppers) },
  };
}
