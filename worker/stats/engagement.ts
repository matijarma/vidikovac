// The page-engagement counters (page_visible, page_engaged; dim1 surface, dim2
// cohort) folded for the public usage report (GET /api/statistika/v2/usage,
// buildPublicUsage below): aggregate cells only, no nonce history.
// Each cohort is folded on its own with the City's foldCells (threshold
// CITY_MIN_CELL, rounded to CITY_ROUND_TO, days never merged), so a small cohort
// can never be revealed by being summed with, or subtracted from, another; and
// no cohort's cell is ever merged across days. A row whose surface and cohort
// do not belong together (isCohortForSurface, as signed ingestion requires) is
// dropped like an unknown one. Pure, so the unit project pins it.
//
// These events are in CITY_EXCLUDED_EVENTS: grad.csv, the legacy v1 report and
// MetricsDO.publicCells never carry them; only the v2 usage report does, per
// cohort and never summed with request traffic.
import {
  ENGAGEMENT_COHORTS,
  ENGAGEMENT_EVENTS,
  isEngagementSurface,
  type EngagementCohort,
  type EngagementEvent,
} from '../../shared/engagement';
import { PUBLIC_USAGE_COHORTS, PUBLIC_USAGE_DAYS, PUBLIC_USAGE_DEFAULT_DAYS, STATISTIKA_V2, type PublicUsageMeasure, type PublicUsageReport,
  type PublicUsageWindow } from '../../shared/statistika-v2';
import { isCohortForSurface } from '../engagement';
import type { MetricsDailyRow } from '../metrics-rows';
import { CITY_MIN_CELL, CITY_ROUND_TO, foldCells, type CityRow, type FoldCell } from './export';
import { addCivilDays, zagrebDay } from '../open/time';
import { dayList } from './public';

/** One folded list per cohort. Within a list dim1 is the surface and dim2 is '' (the list is the cohort), or both are
 *  'ostalo' for a folded cell. */
export type EngagementCells = Record<EngagementCohort, CityRow[]>;

const EVENTS: ReadonlySet<string> = new Set(ENGAGEMENT_EVENTS);

export function foldEngagement(rows: readonly MetricsDailyRow[]): EngagementCells {
  const byCohort = new Map<EngagementCohort, FoldCell[]>(ENGAGEMENT_COHORTS.map((c) => [c, []]));
  for (const r of rows) {
    if (!EVENTS.has(r.event) || !isEngagementSurface(r.dim1)) continue;
    const cells = byCohort.get(r.dim2 as EngagementCohort);
    if (cells === undefined) continue;
    // The pairing signed ingestion enforces (parseEngagementClaims): a mismatched row is no count of ours.
    if (!isCohortForSurface(r.dim1, r.dim2 as EngagementCohort)) continue;
    cells.push({ day: r.day, hour: String(r.hour), event: r.event, dim1: r.dim1, dim2: '', count: r.count });
  }
  const out = {} as EngagementCells;
  for (const cohort of ENGAGEMENT_COHORTS) out[cohort] = foldCells(byCohort.get(cohort)!);
  return out;
}

/**
 * The public usage report (GET /api/statistika/v2/usage) from the folded cells:
 * per cohort, qualified (page_visible) and interacted (page_engaged) openings,
 * per completed day and over the window. Only published cells are summed, a
 * cohort never with another; a day or window without one is null, not 0. Cells
 * outside [fromDay, throughDay] (the current day above all) are left out: the
 * fold never merges days, so leaving one out changes no other.
 */
export function buildPublicUsage(cells: EngagementCells, window: PublicUsageWindow, nowMs: number): PublicUsageReport {
  const days = dayList(window.fromDay, window.throughDay);
  const index = new Map(days.map((d, i) => [d, i]));
  const measure = (rows: readonly CityRow[], event: EngagementEvent): PublicUsageMeasure => {
    const daily: (number | null)[] = days.map(() => null);
    for (const r of rows) {
      const i = index.get(r.day);
      if (r.event !== event || i === undefined) continue;
      daily[i] = (daily[i] ?? 0) + r.count;
    }
    const published = daily.filter((d): d is number => d !== null);
    return { total: published.length ? published.reduce((a, b) => a + b, 0) : null, daily };
  };
  return {
    version: STATISTIKA_V2, status: 'ready', reasons: [], generatedAtMs: nowMs, window, days,
    rules: { minCell: CITY_MIN_CELL, roundTo: CITY_ROUND_TO },
    cohorts: PUBLIC_USAGE_COHORTS.map((cohort) => ({
      cohort, qualified: measure(cells[cohort], 'page_visible'), interacted: measure(cells[cohort], 'page_engaged'),
    })),
  };
}

export function unavailablePublicUsage(window: PublicUsageWindow, nowMs: number): PublicUsageReport {
  return { version: STATISTIKA_V2, status: 'unavailable', reasons: ['usage-unavailable'], generatedAtMs: nowMs, window,
    days: dayList(window.fromDay, window.throughDay), rules: { minCell: CITY_MIN_CELL, roundTo: CITY_ROUND_TO }, cohorts: [] };
}

/** Completed Zagreb days only: the current day's count would grow under watch. */
export function publicUsageWindow(url: URL, now: Date): PublicUsageWindow | null {
  const p = url.searchParams;
  if ([...p.keys()].some((k) => k !== 'days') || p.getAll('days').length > 1) return null;
  const days = PUBLIC_USAGE_DAYS.find((d) => String(d) === (p.get('days') ?? String(PUBLIC_USAGE_DEFAULT_DAYS)));
  if (days === undefined) return null;
  const today = zagrebDay(now);
  return { days, fromDay: addCivilDays(today, -days), throughDay: addCivilDays(today, -1), timeZone: 'Europe/Zagreb', completedDaysOnly: true };
}
