// The days of day-facts.ts folded into the one file the statistics page reads. Averages take only whole days, the
// newest WINDOW_DAYS of them; the day-by-day row shows every day of PAGE_DAYS, the broken ones marked. A number that too few
// days or too few trams stand behind is null, and the page then leaves its sentence out.
import { isPublicHoliday } from '../city/holidays';
import { addHistogram, LATE_BINS, LATE_FROM_SEC, LATE_STEP_SEC, type DayFacts, type Histogram } from './day-facts';

/** Whole days in an average, and calendar days the page's file is made from: older files are never opened again. */
export const WINDOW_DAYS = 90, PAGE_DAYS = 110;
/** The fewest whole days a finding may stand on. */
export const MIN_DAYS = 7;
const MIN_LINE_MEASURED = 500, MIN_STOP_MEASURED = 100, MIN_CROSSING_PASSES = 700;

export type DayKind = 'workday' | 'saturday' | 'sunday';
export interface Spread { /** Seconds after the timetable, minus is early. */ median: number; p10: number; p90: number }
/** Shares, 0 to 1. */
export interface Punctuality extends Spread { early: number; late: number }

export interface PageDay {
  day: string; kind: DayKind; complete: boolean; timetabled: number; seen: number;
  /** Seconds; null on a day that is not whole. */
  median: number | null;
  /** Hours all trams together stood at crossings, at least and at most. */
  wait: [number, number] | null;
}
export interface PageLine extends Punctuality { line: string; timetabled: number; seen: number; /** Median per day of `days`, null where unknown. */ days: (number | null)[] }
export interface PageStop extends Partial<Spread> { id: string; timetabled: number; seen: number; dwell: [number, number] | null }
export interface PageCrossing { id: string; /** Passages a day. */ passes: number; /** Average seconds, at least and at most. */ wait: [number, number]; /** All trams together, hours a day. */ hours: [number, number] }
/** How far the drawn position was from the reported one: shares of positions within so many metres. */
export interface PageAccuracy { seconds: number; within25: number; within50: number; within100: number; graded: number }

export interface AccuracyFacts { seconds: number; graded: number; lt25: number; lt50: number; lt100: number }
/** What the day's machinery did (MetricsDO, one closed day). */
export interface EngineFacts { /** New position frames of ZET's processed. */ frames: number; /** Requests to ZET. */ requests: number; /** Fetches from every other source: that worked, and all. */ sources: [number, number] }
/** A day file as stored: the trams, and with them what the app itself did that day. */
export interface StoredDay extends DayFacts { accuracy?: AccuracyFacts[]; engine?: EngineFacts }

/** What a day adds to the totals since the beginning; its file carries them as metadata, so a listing adds them up. */
export interface DayTotals { day: string; seen: number; passes: number; frames: number }

export interface PageFacts {
  version: 1;
  builtAt: string;
  /** The newest PAGE_DAYS days, oldest first. */
  days: PageDay[];
  /** The whole days the averages stand on. */
  window: { days: number; from: string; to: string } | null;
  /** Since the beginning, broken days included. */
  ever: { since: string; seen: number; passes: number; frames: number };
  punctuality: (Punctuality & { histogram: Histogram }) | null;
  /** Per Zagreb hour; null where too few trams run. */
  hours: { median: (number | null)[]; wait: [number, number][] } | null;
  /** Trams reaching a stop per hour, a day's average. */
  rhythm: Partial<Record<DayKind, number[]>>;
  lines: PageLine[];
  stops: PageStop[];
  crossings: PageCrossing[];
  accuracy: PageAccuracy[];
  engine: EngineFacts | null;
}

export function dayKind(day: string): DayKind {
  const weekday = new Date(`${day}T12:00:00Z`).getUTCDay();
  return weekday === 0 || isPublicHoliday(day) ? 'sunday' : weekday === 6 ? 'saturday' : 'workday';
}

const zeros = (length: number): number[] => Array.from({ length }, () => 0);
const sum = (values: readonly number[]): number => values.reduce((a, b) => a + b, 0);
const share = (part: number, whole: number): number => Math.round((1000 * part) / whole) / 1000;
const tenth = (value: number): number => Math.round(value * 10) / 10;

/** The value under which `p` of the histogram lies, seconds, placed inside its bin; the open bins answer their edge. */
export function quantile(counts: readonly number[], p: number): number | null {
  const total = sum(counts);
  if (!total) return null;
  let before = 0;
  for (let bin = 0; bin < counts.length; bin++) {
    if (before + counts[bin] >= p * total && counts[bin]) {
      if (bin === 0) return LATE_FROM_SEC;
      if (bin === counts.length - 1) return LATE_FROM_SEC + (bin - 1) * LATE_STEP_SEC;
      return Math.round(LATE_FROM_SEC + (bin - 1 + (p * total - before) / counts[bin]) * LATE_STEP_SEC);
    }
    before += counts[bin];
  }
  return null;
}
const spread = (counts: readonly number[]): Spread | null => {
  const median = quantile(counts, 0.5);
  return median === null ? null : { median, p10: quantile(counts, 0.1)!, p90: quantile(counts, 0.9)! };
};
const medianOf = (histogram: Histogram, fewest: number): number | null => {
  const counts = addHistogram(zeros(LATE_BINS), histogram);
  return sum(counts) >= fewest ? quantile(counts, 0.5) : null;
};

export const dayTotals = (d: StoredDay): DayTotals => ({ day: d.day, seen: d.seen, passes: sum(Object.values(d.crossings).map((c) => c[0])), frames: d.engine?.frames ?? 0 });

/** `all` in any order, one per day; `ever` covers the days too old to be among them as well. */
export function foldPage(all: readonly StoredDay[], ever: readonly DayTotals[], builtAt: string): PageFacts {
  const days = [...all].sort((a, b) => (a.day < b.day ? -1 : 1)).slice(-PAGE_DAYS);
  const whole = days.filter((d) => d.complete).slice(-WINDOW_DAYS), n = whole.length, enough = n >= MIN_DAYS;
  const total = zeros(LATE_BINS);
  for (const d of whole) addHistogram(total, d.late);
  const measured = sum(total), lineIds = new Set(whole.flatMap((d) => Object.keys(d.lines))), stopIds = new Set(whole.flatMap((d) => Object.keys(d.stops)));

  const lines: PageLine[] = [];
  let surelyLate = 0, surelyEarly = 0;
  for (const line of lineIds) {
    const counts = zeros(LATE_BINS);
    let timetabled = 0, seen = 0, late = 0, early = 0;
    for (const d of whole) {
      const l = d.lines[line];
      if (!l) continue;
      addHistogram(counts, l.late);
      timetabled += l.timetabled; seen += l.seen; late += l.surelyLate; early += l.surelyEarly;
    }
    surelyLate += late; surelyEarly += early;
    const graded = sum(counts), s = spread(counts);
    if (!enough || !s || graded < MIN_LINE_MEASURED) continue;
    lines.push({ line, timetabled: Math.round(timetabled / n), seen: Math.round(seen / n), ...s, early: share(early, graded), late: share(late, graded),
      days: days.map((d) => (d.complete && d.lines[line] ? medianOf(d.lines[line].late, 50) : null)) });
  }
  lines.sort((a, b) => Number(a.line) - Number(b.line));

  const stops: PageStop[] = [];
  if (enough) for (const id of [...stopIds].sort()) {
    const counts = zeros(LATE_BINS), dwell = [0, 0, 0];
    let timetabled = 0, seen = 0;
    for (const d of whole) {
      const s = d.stops[id];
      if (!s) continue;
      addHistogram(counts, s.late);
      timetabled += s.timetabled; seen += s.seen;
      s.dwell.forEach((v, i) => { dwell[i] += v; });
    }
    if (seen < n) continue;
    stops.push({ id, timetabled: Math.round(timetabled / n), seen: Math.round(seen / n), ...(sum(counts) >= MIN_STOP_MEASURED ? spread(counts)! : {}),
      dwell: dwell[0] >= MIN_STOP_MEASURED ? [Math.round(dwell[1] / dwell[0]), Math.round(dwell[2] / dwell[0])] : null });
  }

  const crossingSums = new Map<string, number[]>();
  for (const d of whole) for (const [id, c] of Object.entries(d.crossings)) {
    const into = crossingSums.get(id) ?? zeros(4);
    c.forEach((v, i) => { into[i] += v; });
    crossingSums.set(id, into);
  }
  const crossings: PageCrossing[] = !enough ? [] : [...crossingSums].filter(([, c]) => c[0] >= MIN_CROSSING_PASSES && c[1] > 0).map(([id, [passes, timed, low, high]]) => ({
    id, passes: Math.round(passes / n), wait: [Math.round(low / timed), Math.round(high / timed)] as [number, number],
    hours: [tenth(low / 3600 / n), tenth(high / 3600 / n)] as [number, number] })).sort((a, b) => b.wait[0] + b.wait[1] - a.wait[0] - a.wait[1]);

  const rhythm: PageFacts['rhythm'] = {};
  for (const kind of ['workday', 'saturday', 'sunday'] as const) {
    const these = whole.filter((d) => dayKind(d.day) === kind);
    if (enough && these.length) rhythm[kind] = zeros(24).map((_, h) => Math.round(sum(these.map((d) => d.hours.seen[h])) / these.length));
  }

  const graded = whole.filter((d) => d.accuracy?.length), engines = whole.flatMap((d) => (d.engine ? [d.engine] : []));
  const accuracy: PageAccuracy[] = [];
  if (graded.length >= MIN_DAYS) for (const seconds of [10, 30, 60]) {
    const a = graded.flatMap((d) => d.accuracy!.filter((x) => x.seconds === seconds)), count = sum(a.map((x) => x.graded));
    if (count) accuracy.push({ seconds, graded: count, within25: share(sum(a.map((x) => x.lt25)), count), within50: share(sum(a.map((x) => x.lt25 + x.lt50)), count),
      within100: share(sum(a.map((x) => x.lt25 + x.lt50 + x.lt100)), count) });
  }

  return {
    version: 1, builtAt,
    days: days.map((d) => ({ day: d.day, kind: dayKind(d.day), complete: d.complete, timetabled: d.timetabled, seen: d.seen, median: d.complete ? medianOf(d.late, 1) : null,
      wait: d.complete ? [tenth(sum(d.hours.waitLowSec) / 3600), tenth(sum(d.hours.waitHighSec) / 3600)] : null })),
    window: n ? { days: n, from: whole[0].day, to: whole[n - 1].day } : null,
    ever: { since: ever.map((t) => t.day).sort()[0] ?? '', seen: sum(ever.map((t) => t.seen)), passes: sum(ever.map((t) => t.passes)), frames: sum(ever.map((t) => t.frames)) },
    punctuality: enough && measured ? { ...spread(total)!, early: share(surelyEarly, measured), late: share(surelyLate, measured), histogram: packed(total) } : null,
    hours: !enough ? null : {
      median: zeros(24).map((_, h) => { const counts = zeros(LATE_BINS); for (const d of whole) addHistogram(counts, d.hours.late[h]); return sum(counts) >= 100 * n ? quantile(counts, 0.5) : null; }),
      wait: zeros(24).map((_, h) => [tenth(sum(whole.map((d) => d.hours.waitLowSec[h])) / 3600 / n), tenth(sum(whole.map((d) => d.hours.waitHighSec[h])) / 3600 / n)] as [number, number]) },
    rhythm, lines, stops, crossings, accuracy,
    engine: engines.length ? { frames: Math.round(sum(engines.map((e) => e.frames)) / engines.length), requests: Math.round(sum(engines.map((e) => e.requests)) / engines.length),
      sources: [Math.round(sum(engines.map((e) => e.sources[0])) / engines.length), Math.round(sum(engines.map((e) => e.sources[1])) / engines.length)] } : null,
  };
}
const packed = (counts: number[]): Histogram => { const first = counts.findIndex(Boolean); return first < 0 ? [0] : [first, ...counts.slice(first, counts.length - [...counts].reverse().findIndex(Boolean))]; };
