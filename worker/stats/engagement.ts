// The page-engagement counters (page_visible, page_engaged; dim1 surface, dim2
// the cohort, `public` since December 2026) folded for the public usage report
// (GET /api/statistika/v2/usage, buildPublicUsage below): aggregate cells only,
// no nonce history.
//
// The hours of a day are summed first, so a cell is (day, event, surface); then
// the publication rule (export.ts foldCells: threshold PUBLISH_MIN_CELL, rounded
// to PUBLISH_ROUND_TO, days never merged) folds a surface's day under the
// threshold into that day's `ostalo` cell, and drops what even that cannot
// protect. A surface's day folds as a pair: if its openings or its interactions
// are under the threshold, both go to `ostalo` (F6), so no row, `ostalo`
// included, ever shows more interactions than openings (an `engaged` milestone
// always counts its `visible` on the same day, metrics-do.ts). "Every page together" is the published cells summed, never a figure
// of its own, so subtracting the surfaces from it reveals nothing that was
// dropped. A row of any other cohort, or a surface outside the vocabulary, is no
// count of ours. Pure, so the unit project pins it.
import { ENGAGEMENT_EVENTS, isEngagementSurface, type EngagementEvent } from '../../shared/engagement';
import {
  PUBLIC_USAGE_COHORTS,
  PUBLIC_USAGE_DAYS,
  PUBLIC_USAGE_DEFAULT_DAYS,
  PUBLIC_USAGE_FOLDED,
  PUBLIC_USAGE_ROWS,
  STATISTIKA_V2,
  type PublicUsageMeasure,
  type PublicUsageReport,
  type PublicUsageWindow,
} from '../../shared/statistika-v2';
import type { MetricsDailyRow } from '../metrics-rows';
import { OSTALO, PUBLISH_MIN_CELL, PUBLISH_ROUND_TO, foldCells, type FoldCell, type FoldedRow } from './export';
import { addCivilDays, zagrebDay } from '../open/time';

const EVENTS: ReadonlySet<string> = new Set(ENGAGEMENT_EVENTS);

/** What MetricsDO hands the usage report: the folded day cells (dim1 the surface or `ostalo`, dim2 ''), and the
 *  latest day the engagement cap stopped counting. */
export interface UsageCells {
  cells: FoldedRow[];
  pausedDay: string | null;
}

/** Every Zagreb day from since to through, oldest first. */
export function dayList(since: string, through: string): string[] {
  const days: string[] = [];
  for (let day = since; day <= through && days.length <= 366; day = addCivilDays(day, 1)) days.push(day);
  return days;
}

/** The public cohort's rows, summed over the hours of each day, folded under the publication rule, openings and
 *  interactions of a surface's day as a pair. */
export function foldUsage(rows: readonly MetricsDailyRow[]): FoldedRow[] {
  // hour '' from the start: the day is the finest grain the report publishes.
  const days = new Map<string, { day: string; surface: string; visible: number; engaged: number }>();
  for (const r of rows) {
    if (!EVENTS.has(r.event) || !isEngagementSurface(r.dim1) || r.dim2 !== 'public') continue;
    const k = `${r.day}|${r.dim1}`;
    const at = days.get(k) ?? { day: r.day, surface: r.dim1, visible: 0, engaged: 0 };
    if (r.event === 'page_visible') at.visible += r.count; else at.engaged += r.count;
    days.set(k, at);
  }
  const cells: FoldCell[] = [];
  for (const { day, surface, visible, engaged } of days.values()) {
    if (visible > 0) cells.push({ day, hour: '', event: 'page_visible', dim1: surface, dim2: '', count: visible });
    // An interaction is one of the day's openings (metrics-do.ts counts its visible with it); the cap only guards rows
    // that say otherwise, so that no row, the folded rest included, can show more interactions than openings.
    const interacted = Math.min(engaged, visible);
    if (interacted > 0) cells.push({ day, hour: '', event: 'page_engaged', dim1: surface, dim2: '', count: interacted });
  }
  return foldCells(cells, ENGAGEMENT_EVENTS);
}

/**
 * The public usage report from the folded cells: per surface (the folded rest last), qualified (page_visible) and
 * interacted (page_engaged) openings per completed day and over the window, and every page together as the one
 * public cohort. A day or window without a published cell is null, not 0. Cells outside [fromDay, throughDay] (the
 * current day above all) are left out: the fold never merges days, so leaving one out changes no other.
 */
export function buildPublicUsage(usage: UsageCells, window: PublicUsageWindow, nowMs: number): PublicUsageReport {
  const days = dayList(window.fromDay, window.throughDay);
  const index = new Map(days.map((d, i) => [d, i]));
  const measure = (event: EngagementEvent, surface: string | null): PublicUsageMeasure => {
    const daily: (number | null)[] = days.map(() => null);
    for (const r of usage.cells) {
      const i = index.get(r.day);
      if (r.event !== event || i === undefined) continue;
      if (surface !== null && (r.dim1 === OSTALO ? PUBLIC_USAGE_FOLDED : r.dim1) !== surface) continue;
      daily[i] = (daily[i] ?? 0) + r.count;
    }
    const published = daily.filter((d): d is number => d !== null);
    return { total: published.length ? published.reduce((a, b) => a + b, 0) : null, daily };
  };
  const today = addCivilDays(window.throughDay, 1);
  const paused = usage.pausedDay !== null && (usage.pausedDay === today || index.has(usage.pausedDay)) ? usage.pausedDay : null;
  return {
    version: STATISTIKA_V2, status: 'ready', reasons: [], generatedAtMs: nowMs, window, days,
    rules: { minCell: PUBLISH_MIN_CELL, roundTo: PUBLISH_ROUND_TO },
    cohorts: PUBLIC_USAGE_COHORTS.map((cohort) => ({
      cohort, qualified: measure('page_visible', null), interacted: measure('page_engaged', null),
    })),
    surfaces: PUBLIC_USAGE_ROWS.map((surface) => ({
      surface, qualified: measure('page_visible', surface), interacted: measure('page_engaged', surface),
    })),
    pausedDay: paused,
  };
}

export function unavailablePublicUsage(window: PublicUsageWindow, nowMs: number): PublicUsageReport {
  return { version: STATISTIKA_V2, status: 'unavailable', reasons: ['usage-unavailable'], generatedAtMs: nowMs, window,
    days: dayList(window.fromDay, window.throughDay), rules: { minCell: PUBLISH_MIN_CELL, roundTo: PUBLISH_ROUND_TO }, cohorts: [],
    surfaces: [], pausedDay: null };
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
