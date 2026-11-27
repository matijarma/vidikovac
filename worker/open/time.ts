// Everything a person reads on /hitno and /stats is in Europe/Zagreb local
// time. Counters are stored by Zagreb day and hour (worker/metrics-do.ts), so
// the same helpers decide the window boundaries of the operator page and of
// the public report (zagrebWindow).
const ZAGREB = 'Europe/Zagreb';

const PARTS = new Intl.DateTimeFormat('hr-HR', {
  timeZone: ZAGREB,
  year: 'numeric',
  month: 'numeric',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

export interface ZagrebParts {
  year: string;
  month: string;
  day: string;
  hour: string;
  minute: string;
}

export function zagrebParts(date: Date): ZagrebParts {
  const out: Record<string, string> = {};
  for (const part of PARTS.formatToParts(date)) {
    if (part.type !== 'literal') out[part.type] = part.value;
  }
  return {
    year: out.year ?? '',
    month: out.month ?? '',
    day: out.day ?? '',
    hour: out.hour ?? '',
    minute: out.minute ?? '',
  };
}

/** `YYYY-MM-DD` of the Zagreb calendar day the instant falls on. */
export function zagrebDay(date: Date): string {
  const p = zagrebParts(date);
  return `${p.year}-${p.month.padStart(2, '0')}-${p.day.padStart(2, '0')}`;
}

// ---- civil-day arithmetic -------------------------------------------------------
// A Zagreb day is a calendar date, not 24 hours: the day clocks go forward has
// 23 hours and the day they go back has 25. So a window of N days is found by
// taking today's Zagreb date and stepping the DATE back N - 1 days, never by
// subtracting N - 1 times 24 hours from the instant (which, near midnight on
// either side of a DST change, lands on the wrong date). The step is done on
// the date alone, in UTC where every day is 24 hours long.

const CIVIL_DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** True for a real calendar date written YYYY-MM-DD (so 2026-02-30 is false). */
export function isCivilDay(day: string): boolean {
  const m = CIVIL_DAY_RE.exec(day);
  if (!m) return false;
  const t = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === day;
}

/** The calendar date `delta` days after `day` (before, when negative). Throws on a non-date. */
export function addCivilDays(day: string, delta: number): string {
  if (!isCivilDay(day) || !Number.isInteger(delta)) throw new Error('invalid-civil-day');
  const [y, m, d] = day.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + delta)).toISOString().slice(0, 10);
}

/** Every calendar date from `since` to `until` inclusive, oldest first, at most `max` of them. */
export function civilDays(since: string, until: string, max = 366): string[] {
  if (!isCivilDay(since) || !isCivilDay(until)) throw new Error('invalid-civil-day');
  const out: string[] = [];
  for (let day = since; day <= until && out.length < max; day = addCivilDays(day, 1)) out.push(day);
  return out;
}

/** The Zagreb window of `days` calendar days that ends today (inclusive): today's
 *  Zagreb date and the date `days - 1` civil days before it. */
export function zagrebWindow(now: Date, days: number): { since: string; today: string } {
  const today = zagrebDay(now);
  return { since: addCivilDays(today, -(Math.max(1, Math.floor(days)) - 1)), today };
}

/** The Zagreb hour of the day (0-23) the instant falls in. */
export function zagrebHour(date: Date): number {
  return Number(zagrebParts(date).hour) % 24;
}

/** `HH:mm`, 24-hour clock. */
export function formatZagrebTime(date: Date): string {
  const p = zagrebParts(date);
  return `${p.hour.padStart(2, '0')}:${p.minute.padStart(2, '0')}`;
}

/** `11. 9. 05:00`: Croatian day-month order, no year (the page states the year once). */
export function formatZagrebDateTime(date: Date): string {
  const p = zagrebParts(date);
  return `${Number(p.day)}. ${Number(p.month)}. ${formatZagrebTime(date)}`;
}

/** `11. 9. 2026. 15:00`: the with-year form R-62's attribution fill needs
 *  (formatZagrebDateTime above deliberately omits the year: pages state it
 *  once, but a citation embedded in a template has to stand on its own). */
export function formatZagrebDateTimeWithYear(date: Date): string {
  const p = zagrebParts(date);
  return `${Number(p.day)}. ${Number(p.month)}. ${p.year}. ${formatZagrebTime(date)}`;
}

export function parseIso(value: string | undefined): Date | null {
  if (!value) return null;
  const t = Date.parse(value);
  return Number.isFinite(t) ? new Date(t) : null;
}
