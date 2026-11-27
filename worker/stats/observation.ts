// Which Zagreb hours the tram engine actually observed ZET, read from its own
// counters (MetricsDO.observationHours). Pure, so the unit project pins it.
//
// Every hour of the window up to now gets exactly one class:
//   observed     the engine accepted at least one new frame that hour;
//   zero         the engine recorded the hour (ticks, requests, processing)
//                but accepted no new frame: a MEASURED zero, the source or the
//                acquisition failed while the engine watched;
//   missing      no engine counter at all for that hour, after the engine first
//                wrote: a gap in the record, which says nothing either way
//                about the source;
//   before       before the first engine counter the store ever held;
//   provisional  the current hour, still counting.
// An hour holding only twin_tick rows is a legacy hour (the method before the
// collector repair) and is read by its ticks; the flag travels with the cell.
import type { ObservationHour, ObservationRecord } from '../metrics-rows';
import { addCivilDays, civilDays } from '../open/time';

export type HourClass = 'observed' | 'zero' | 'missing' | 'before' | 'provisional';

export interface HourCell {
  day: string;
  hour: number;
  cls: HourClass;
  /** Read by the legacy method (ticks only). False for an hour without a record. */
  legacy: boolean;
  /** New frames: accepted (new method) or ok/stale_index ticks (legacy). */
  fresh: number;
  /** Failed acquisitions (new method) or error ticks (legacy). */
  failures: number;
  /** HTTP 429 answers (new method only; the legacy ticks never said why). */
  rateLimited: number;
}

/** The last Sunday of March, when Zagreb's clocks jump from 02:00 to 03:00 (EU rule). */
function isSpringForward(day: string): boolean {
  const [y, m, d] = day.split('-').map(Number);
  if (m !== 3) return false;
  const lastOfMarch = new Date(Date.UTC(y, 2, 31));
  const lastSunday = 31 - lastOfMarch.getUTCDay();
  return d === lastSunday;
}

/**
 * The Zagreb local hours a civil day has: 0..23, except on the last Sunday of
 * March, when 02:00 never happens. The October day has 25 hours, but the store
 * keys by local hour, so its repeated 02:00 is summed into hour 2 and the day
 * still has 24 stored hours.
 */
export function zagrebHoursOf(day: string): number[] {
  const hours = Array.from({ length: 24 }, (_, h) => h);
  return isSpringForward(day) ? hours.filter((h) => h !== 2) : hours;
}

function before(a: { day: string; hour: number }, b: { day: string; hour: number }): boolean {
  return a.day < b.day || (a.day === b.day && a.hour < b.hour);
}

function cellOf(day: string, hour: number, row: ObservationHour | undefined, cls: HourClass): HourCell {
  if (row === undefined) return { day, hour, cls, legacy: false, fresh: 0, failures: 0, rateLimited: 0 };
  const legacy = row.attempts + row.processed === 0;
  return {
    day,
    hour,
    cls,
    legacy,
    fresh: legacy ? row.ticksFresh : row.accepted,
    failures: legacy ? row.ticksError : row.failures,
    rateLimited: legacy ? 0 : row.rateLimited,
  };
}

/** Every hour from `since` 00 h to `today` at `currentHour` (inclusive, provisional), oldest first. */
export function classifyHours(record: ObservationRecord, since: string, today: string, currentHour: number): HourCell[] {
  const rows = new Map<string, ObservationHour>();
  for (const r of record.hours) rows.set(`${r.day}|${r.hour}`, r);
  const out: HourCell[] = [];
  for (const day of civilDays(since, today, 400)) {
    for (const hour of zagrebHoursOf(day)) {
      if (day === today && hour > currentHour) break;
      const row = rows.get(`${day}|${hour}`);
      if (day === today && hour === currentHour) {
        out.push(cellOf(day, hour, row, 'provisional'));
        continue;
      }
      if (row !== undefined) {
        const cell = cellOf(day, hour, row, 'zero');
        cell.cls = cell.fresh > 0 ? 'observed' : 'zero';
        out.push(cell);
      } else if (record.first === null || before({ day, hour }, record.first)) {
        out.push(cellOf(day, hour, undefined, 'before'));
      } else {
        out.push(cellOf(day, hour, undefined, 'missing'));
      }
    }
  }
  return out;
}

export interface HourCounts {
  observed: number;
  zero: number;
  missing: number;
  before: number;
  /** Recorded hours read by the legacy method. */
  legacy: number;
  /** Complete hours counted (provisional excluded). */
  total: number;
}

function count(cells: readonly HourCell[]): HourCounts {
  const out: HourCounts = { observed: 0, zero: 0, missing: 0, before: 0, legacy: 0, total: 0 };
  for (const c of cells) {
    if (c.cls === 'provisional') continue;
    out.total += 1;
    out[c.cls] += 1;
    if (c.legacy) out.legacy += 1;
  }
  return out;
}

export interface GapSummary {
  /** Complete hours of the selected window. */
  window: HourCounts;
  /** The last 24 complete hours, wherever the window starts. */
  last24: HourCounts;
  /** The newest complete hour, or null when there is none. */
  latestComplete: HourCell | null;
  /** The newest complete hour of the window that is missing or a measured zero. */
  lastGap: HourCell | null;
  /** True when the engine has written at least one counter, ever. */
  recorded: boolean;
}

/** Gap counts of the classified hours (`cells` may start before the window, so the last 24 h are always whole). */
export function summarizeGaps(cells: readonly HourCell[], windowSince: string, record: ObservationRecord): GapSummary {
  const complete = cells.filter((c) => c.cls !== 'provisional');
  const inWindow = cells.filter((c) => c.day >= windowSince);
  let lastGap: HourCell | null = null;
  for (let i = complete.length - 1; i >= 0; i--) {
    const c = complete[i]!;
    if (c.day < windowSince) break;
    if (c.cls === 'missing' || c.cls === 'zero') {
      lastGap = c;
      break;
    }
  }
  return {
    window: count(inWindow),
    last24: count(complete.slice(-24)),
    latestComplete: complete[complete.length - 1] ?? null,
    lastGap,
    recorded: record.first !== null,
  };
}

export interface DayObservation {
  day: string;
  counts: HourCounts;
  provisional: boolean;
  fresh: number;
  failures: number;
  rateLimited: number;
  /** Some hours legacy and some not: the day the method changed. */
  mixed: boolean;
}

/** Per-day rollup of the classified hours, oldest first. */
export function observationDays(cells: readonly HourCell[]): DayObservation[] {
  const byDay = new Map<string, HourCell[]>();
  for (const c of cells) {
    const list = byDay.get(c.day);
    if (list) list.push(c);
    else byDay.set(c.day, [c]);
  }
  return [...byDay.entries()].map(([day, list]) => {
    const recorded = list.filter((c) => c.cls === 'observed' || c.cls === 'zero' || (c.cls === 'provisional' && (c.fresh > 0 || c.failures > 0)));
    const legacy = recorded.filter((c) => c.legacy).length;
    return {
      day,
      counts: count(list),
      provisional: list.some((c) => c.cls === 'provisional'),
      fresh: list.reduce((t, c) => t + c.fresh, 0),
      failures: list.reduce((t, c) => t + c.failures, 0),
      rateLimited: list.reduce((t, c) => t + c.rateLimited, 0),
      mixed: legacy > 0 && legacy < recorded.length,
    };
  });
}

/** The first day /stats must read so the last 24 complete hours are whole: the window's first day or yesterday. */
export function observationSince(windowSince: string, today: string): string {
  const yesterday = addCivilDays(today, -1);
  return windowSince < yesterday ? windowSince : yesterday;
}
