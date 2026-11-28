// "Danas do sada" and the measured-days count of /statistika/. Pure: no DOM,
// no clock of its own (every instant comes in as an argument).
//   - Today's block reads GET /api/statistika/v2/today (shared/statistika-v2-
//     today.ts): observed facts of the current Zagreb day only, provisional,
//     never a waiting estimate. It refreshes every minute while the page is
//     visible; an answer older than three minutes, or one whose own vehicle
//     data is stale, is drawn as stale, never as current.
//   - The period report covers completed Zagreb days only. How many of its
//     days were actually measured is counted from the report's own UTC windows
//     (window.windows, already filtered by day class and band) against the
//     first observation of the repaired measurement: a day counts once its
//     selected hours end after that instant. Civil days are text ("2026-11-28");
//     their midnights are resolved in Europe/Zagreb explicitly, as the Worker
//     does (worker/stats/transit-query.ts).
import { TRANSIT_BAND_HOURS, type PublicTransitWindow, type TransitDayClass, type TransitTimeBand } from '../../../shared/statistika-v2';
import type { PublicTransitToday } from '../../../shared/statistika-v2-today';

/** Refresh interval of today's block while it is on screen and the tab is visible. */
export const TODAY_POLL_MS = 60_000;
/** A today answer generated longer ago than this is drawn as stale. */
export const TODAY_STALE_MS = 3 * 60_000;
/** The first waiting estimate needs this many measured days (WAIT_PUBLICATION_POLICY.minServiceDates). */
export const ESTIMATE_DAYS = 3;

const HOUR_MS = 3_600_000;
const ZONE = 'Europe/Zagreb';
const HOUR = new Intl.DateTimeFormat('en-GB', { timeZone: ZONE, hour: '2-digit', hourCycle: 'h23' });
const DAY = new Intl.DateTimeFormat('en-CA', { timeZone: ZONE, year: 'numeric', month: '2-digit', day: '2-digit' });

/** The Zagreb civil date of an instant, "2026-11-28". */
export function zagrebDay(ms: number): string {
  const parts = DAY.formatToParts(ms);
  const get = (type: Intl.DateTimeFormatPartTypes): string => parts.find((p) => p.type === type)?.value ?? '';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

/** A civil date n days later (or earlier), as text. */
export function addDays(day: string, n: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
}

/** Zagreb midnight of a civil date, from the offset at midnight (the Worker's rule). */
export function zagrebMidnight(day: string): number {
  const previous = Date.parse(`${day}T00:00:00Z`) - 3 * HOUR_MS;
  return previous + (24 - Number(HOUR.format(previous))) * HOUR_MS;
}

function selectedDay(day: string, dayClass: TransitDayClass): boolean {
  if (dayClass === 'all') return true;
  const weekday = new Date(`${day}T00:00:00Z`).getUTCDay();
  return (dayClass === 'weekend') === (weekday === 0 || weekday === 6);
}

export interface MeasuredDays {
  /** Civil days of the period the report's windows select (all of them, or the weekdays, or the weekend days). */
  selected: number;
  /** Of those, the days whose selected hours end after the first observation. */
  measured: number;
}

/**
 * How many of the period's selected days were measured at all. A day whose
 * selected hours ended before observation began counts as not measured (the
 * morning band of the starting day, for one). No observation at all: none.
 */
export function measuredDays(window: Pick<PublicTransitWindow, 'fromDay' | 'throughDay' | 'windows'>, observedSinceMs: number | null): MeasuredDays {
  let selected = 0;
  let measured = 0;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(window.fromDay) || !/^\d{4}-\d{2}-\d{2}$/.test(window.throughDay)) return { selected, measured };
  let next = zagrebMidnight(window.fromDay);
  for (let day = window.fromDay, guard = 0; day <= window.throughDay && guard < 400; guard++) {
    const start = next;
    const following = addDays(day, 1);
    next = zagrebMidnight(following);
    let end: number | null = null;
    for (const w of window.windows) {
      if (w.fromMs >= next || w.toMs <= start) continue;
      end = Math.max(end ?? 0, Math.min(w.toMs, next));
    }
    if (end !== null) {
      selected += 1;
      if (observedSinceMs !== null && end > observedSinceMs) measured += 1;
    }
    day = following;
  }
  return { selected, measured };
}

/**
 * The first `count` civil days, from the day observation began, that a report
 * with this day class and band can count as measured: a selected day whose
 * band ends after the first observation.
 */
export function firstMeasuredDays(observedSinceMs: number, dayClass: TransitDayClass, band: TransitTimeBand, count: number): string[] {
  const out: string[] = [];
  const endHour = Math.max(...TRANSIT_BAND_HOURS[band].map(([, b]) => b));
  for (let day = zagrebDay(observedSinceMs), guard = 0; out.length < count && guard < 60; guard++, day = addDays(day, 1)) {
    if (!selectedDay(day, dayClass)) continue;
    const end = endHour === 24 ? zagrebMidnight(addDays(day, 1)) : zagrebMidnight(day) + endHour * HOUR_MS;
    if (end > observedSinceMs) out.push(day);
  }
  return out;
}

export interface MeasurementOutlook {
  /** The report's own "today": the day after its last completed day. */
  reportToday: string;
  /** The first day a report can include as measured, or null before any observation. */
  firstDay: string | null;
  /** The earliest day a report can hold ESTIMATE_DAYS measured days (the day after the third). */
  estimateFrom: string | null;
  /** The day the first measured day's tables can appear (the day after it). */
  tablesFrom: string | null;
}

export function measurementOutlook(window: Pick<PublicTransitWindow, 'throughDay' | 'dayClass' | 'timeBand'>, observedSinceMs: number | null): MeasurementOutlook {
  const reportToday = addDays(window.throughDay, 1);
  if (observedSinceMs === null) return { reportToday, firstDay: null, estimateFrom: null, tablesFrom: null };
  const days = firstMeasuredDays(observedSinceMs, window.dayClass, window.timeBand, ESTIMATE_DAYS);
  return {
    reportToday,
    firstDay: days[0] ?? null,
    estimateFrom: days.length === ESTIMATE_DAYS ? addDays(days[ESTIMATE_DAYS - 1]!, 1) : null,
    tablesFrom: days[0] ? addDays(days[0], 1) : null,
  };
}

/**
 * Where observation began, as far as the page knows: today's view says it
 * exactly (null: nothing observed yet); until that has loaded, or when it
 * cannot load, the report's own collected start stands in.
 */
export function observedStart(todayObservedSinceMs: number | null | undefined, collectedFromMs: number | null): number | null {
  return todayObservedSinceMs === undefined ? collectedFromMs : todayObservedSinceMs;
}

/** True when the view must not be drawn as current: the page could not refresh it, or its own vehicle data is stale. */
export function todayStale(today: Pick<PublicTransitToday, 'generatedAtMs' | 'reasons'>, now: number): boolean {
  return now - today.generatedAtMs > TODAY_STALE_MS || today.reasons.includes('observation-stale');
}
