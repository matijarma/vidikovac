// The page-engagement counters (page_visible, page_engaged; dim1 surface, dim2
// cohort) folded for a future reader: aggregate cells only, no nonce history.
// Each cohort is folded on its own with the City's foldCells (threshold
// CITY_MIN_CELL, rounded to CITY_ROUND_TO, days never merged), so a small cohort
// can never be revealed by being summed with, or subtracted from, another; and
// no cohort's cell is ever merged across days. A row whose surface and cohort
// do not belong together (isCohortForSurface, as signed ingestion requires) is
// dropped like an unknown one. Pure, so the unit project pins it.
//
// These events are in CITY_EXCLUDED_EVENTS: grad.csv, /statistika/ and
// MetricsDO.publicCells never carry them.
import {
  ENGAGEMENT_COHORTS,
  ENGAGEMENT_EVENTS,
  isEngagementSurface,
  type EngagementCohort,
} from '../../shared/engagement';
import { isCohortForSurface } from '../engagement';
import type { MetricsDailyRow } from '../metrics-rows';
import { foldCells, type CityRow, type FoldCell } from './export';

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
