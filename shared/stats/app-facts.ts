// How the app itself did, day by day, for the public statistics page: ZET's answers, the plans it had to correct, how
// far off they were, every source, and how often its pages were opened. Pure: the nightly step (worker/stats/
// publish-day.ts) folds the days' own counters, the page (app/src/statistika/) reads the result.
import { foldTraffic, type TrafficFacts } from './usage-facts';
import { MIN_DAYS, PAGE_DAYS, type StoredDay } from './page-facts';

export interface CounterCell { hour: number; event: string; dim1: string; dim2: string; count: number }

/** Every counter of one day as the app keeps it, plus four of them by the Zagreb hour. */
export interface DayApp {
  /** event -> its first name -> its second name -> how often. */
  counters: Record<string, Record<string, Record<string, number>>>;
  hours: { asked: number[]; frames: number[]; failed: number[]; opened: number[] };
}

/** Until the day before, the privacy page promised rounded page openings only, and none under ten: those days' openings
 *  enter the page as one sum. */
export const OPEN_SINCE = '2026-12-24';
export const isOpening = (event: string): boolean => event === 'page_visible' || event === 'page_engaged';
/** The other cohorts were the screens of autumn 2026, which are gone. */
const PUBLIC = 'public';

const zeros = (length: number): number[] => Array.from({ length }, () => 0);
const sum = (values: readonly number[]): number => values.reduce((a, b) => a + b, 0);
const share = (part: number, whole: number): number => Math.round((10_000 * part) / whole) / 10_000;

/** Answers of ZET that brought nothing usable: no answer, a refusal, a server error. */
const failed = (outcome: string): boolean => outcome !== 'http_success' && outcome !== 'not_modified';

/** Public openings in a day's counters, whatever the day may tell. */
export const openingsIn = (cells: readonly CounterCell[]): number => cells.reduce((n, c) => (c.event === 'page_visible' && c.dim2 === PUBLIC ? n + c.count : n), 0);

export function dayApp(day: string, cells: readonly CounterCell[]): DayApp | null {
  if (!cells.length) return null;
  const app: DayApp = { counters: {}, hours: { asked: zeros(24), frames: zeros(24), failed: zeros(24), opened: zeros(24) } };
  for (const { hour, event, dim1, dim2, count } of cells) {
    if (isOpening(event) && (day < OPEN_SINCE || dim2 !== PUBLIC)) continue;
    const names = (app.counters[event] ??= {})[dim1] ??= {};
    names[dim2] = (names[dim2] ?? 0) + count;
    if (hour < 0 || hour > 23) continue;
    if (event === 'twin_acquisition') { app.hours.asked[hour] += count; if (failed(dim1)) app.hours.failed[hour] += count; }
    if (event === 'twin_processing' && dim1 === 'accepted') app.hours.frames[hour] += count;
    if (event === 'page_visible') app.hours.opened[hour] += count;
  }
  return app;
}

export interface SourceFacts { id: string; /** Asked a day. */ asked: number; /** Of all that were asked, how many answered. */ ok: number; days: (number | null)[] }
export interface AccuracyTrend {
  seconds: number; graded: number;
  /** Average distance between where the tram was drawn and where it then was, metres. */
  mean: number; within25: number; within50: number; within100: number;
  /** Shares drawn at least 50 m ahead of and behind the tram; null where direction wasn't kept. */
  ahead: number | null; behind: number | null;
  /** Average distance per day of `days`. */
  days: (number | null)[];
}
export interface PageOpenings { id: string; opened: number; used: number }
export interface AppFacts {
  version: 1;
  builtAt: string;
  days: string[];
  /** Per day of `days`; null where nothing was counted. */
  zet: { asked: (number | null)[]; frames: (number | null)[]; failed: (number | null)[] };
  /** New positions of ZET's per hour, for each of `days`. */
  hours: (number[] | null)[];
  accuracy: AccuracyTrend[];
  /** What the plans were corrected for, on an average day: "order/hold", "plan/junction_wait" and so on. */
  corrections: Record<string, number>;
  sources: SourceFacts[];
  /** Cloudflare's own counts; null until it is asked. */
  traffic: TrafficFacts | null;
  /** Bytes in R2 at the end of each day. */
  stored: (number | null)[];
  openings: { since: string; /** Everything before `since`, to the nearest five; null under ten. */ before: number | null; days: ([number, number] | null)[]; pages: PageOpenings[]; hours: number[] };
}

const count = (app: DayApp | undefined, event: string, wanted: (dim1: string, dim2: string) => boolean = () => true): number => {
  let n = 0;
  for (const [dim1, names] of Object.entries(app?.counters[event] ?? {})) for (const [dim2, k] of Object.entries(names)) if (wanted(dim1, dim2)) n += k;
  return n;
};

export function foldApp(all: readonly StoredDay[], openedBefore: number, builtAt: string): AppFacts {
  const days = [...all].sort((a, b) => (a.day < b.day ? -1 : 1)).slice(-PAGE_DAYS), known = days.filter((d) => d.app);
  const each = <T>(value: (app: DayApp, day: StoredDay) => T): (T | null)[] => days.map((d) => (d.app ? value(d.app, d) : null));

  const accuracy: AccuracyTrend[] = [];
  for (const seconds of [10, 30, 60]) {
    const measured = days.flatMap((d) => d.accuracy?.filter((a) => a.seconds === seconds) ?? []), graded = sum(measured.map((a) => a.graded));
    if (!graded || measured.length < MIN_DAYS) continue;
    const signed = sum(measured.map((a) => a.signed));
    accuracy.push({ seconds, graded, mean: Math.round((10 * sum(measured.map((a) => a.sumM))) / graded) / 10,
      within25: share(sum(measured.map((a) => a.lt25)), graded), within50: share(sum(measured.map((a) => a.lt25 + a.lt50)), graded), within100: share(sum(measured.map((a) => a.lt25 + a.lt50 + a.lt100)), graded),
      ahead: signed ? share(sum(measured.map((a) => a.ahead50)), signed) : null, behind: signed ? share(sum(measured.map((a) => a.behind50)), signed) : null,
      days: days.map((d) => { const a = d.accuracy?.find((x) => x.seconds === seconds); return a ? Math.round((10 * a.sumM) / a.graded) / 10 : null; }) });
  }

  const corrections: Record<string, number> = {};
  for (const [event, name] of [['twin_order', 'order'], ['twin_plan', 'plan']] as const) {
    for (const kind of new Set(known.flatMap((d) => Object.keys(d.app!.counters[event] ?? {})))) corrections[`${name}/${kind}`] = Math.round(sum(known.map((d) => count(d.app, event, (dim1) => dim1 === kind))) / known.length);
  }

  const answered = (dim2: string): boolean => dim2 === 'ok' || dim2 === 'partial';
  const sources: SourceFacts[] = [...new Set(known.flatMap((d) => Object.keys(d.app!.counters.source_fetch ?? {})))].sort().map((id) => {
    const asked = known.map((d) => count(d.app, 'source_fetch', (dim1) => dim1 === id)), total = sum(asked);
    return { id, asked: Math.round(total / known.length), ok: share(sum(known.map((d) => count(d.app, 'source_fetch', (dim1, dim2) => dim1 === id && answered(dim2)))), total),
      days: each((app) => { const n = count(app, 'source_fetch', (dim1) => dim1 === id); return n ? share(count(app, 'source_fetch', (dim1, dim2) => dim1 === id && answered(dim2)), n) : null; }) };
  });

  const open = known.filter((d) => d.day >= OPEN_SINCE), pages = new Map<string, PageOpenings>();
  for (const d of open) for (const [event, field] of [['page_visible', 'opened'], ['page_engaged', 'used']] as const) for (const id of Object.keys(d.app!.counters[event] ?? {})) {
    const entry = pages.get(id) ?? { id, opened: 0, used: 0 };
    entry[field] += count(d.app, event, (dim1) => dim1 === id);
    pages.set(id, entry);
  }
  return {
    version: 1, builtAt, days: days.map((d) => d.day),
    zet: { asked: each((app) => sum(app.hours.asked)), frames: each((app) => sum(app.hours.frames)), failed: each((app) => sum(app.hours.failed)) },
    hours: each((app) => app.hours.frames), accuracy, corrections, sources, traffic: foldTraffic(days.map((d) => d.usage)), stored: days.map((d) => d.stored ?? null),
    openings: { since: OPEN_SINCE, before: openedBefore < 10 ? null : Math.round(openedBefore / 5) * 5,
      days: days.map((d) => (d.app && d.day >= OPEN_SINCE ? [count(d.app, 'page_visible'), count(d.app, 'page_engaged')] : null)),
      pages: [...pages.values()].sort((a, b) => b.opened - a.opened), hours: zeros(24).map((_, h) => sum(open.map((d) => d.app!.hours.opened[h]))) },
  };
}
