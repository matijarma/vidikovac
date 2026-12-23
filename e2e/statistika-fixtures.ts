// Whole days made by hand and folded by the page's own code (shared/stats/page-facts.ts), so a test never shows numbers
// the nightly step couldn't write.
import { LATE_BINS, lateBin, packHistogram, type LineFacts, type StopFacts } from '../shared/stats/day-facts';
import { dayTotals, foldPage, type PageFacts, type StoredDay } from '../shared/stats/page-facts';
import { dayApp, foldApp, type AppFacts, type CounterCell } from '../shared/stats/app-facts';
import type { CrossingsFacts } from '../shared/stats/crossing-facts';
import type { ModelFacts } from '../shared/stats/model-facts';
import type { NowFacts } from '../shared/stats/now-facts';

/** Savska / Vukovarska in zet-crossings.json. */
export const CROSSING = 'x96cc74d7fe';
/** `count` departures, most of them `middle` seconds off the timetable and the rest spread around it. */
function around(middle: number, count: number): number[] {
  const bins = Array.from({ length: LATE_BINS }, () => 0);
  for (const [off, part] of [[-180, 0.1], [-60, 0.2], [0, 0.4], [60, 0.2], [420, 0.1]] as const) bins[lateBin(middle + off)] += Math.round(count * part);
  return packHistogram(bins);
}
const line = (middle: number, late: number): LineFacts => ({ timetabled: 1200, seen: 1000, late: around(middle, 1000), surelyLate: late, surelyEarly: 400, measured: 1000 });
const stop = (middle: number): StopFacts => ({ timetabled: 600, seen: 500, late: around(middle, 500), dwell: [500, 9000, 21000] });

/** What one day of the app itself counts, hour after hour. */
function counters(): CounterCell[] {
  const cell = (hour: number, event: string, dim1: string, dim2: string, count: number): CounterCell => ({ hour, event, dim1, dim2, count });
  return [...Array.from({ length: 24 }, (_, hour) => [cell(hour, 'twin_acquisition', 'http_success', '200', 355), cell(hour, 'twin_acquisition', 'timeout', 'none', 5), cell(hour, 'twin_processing', 'accepted', '', 270)]).flat(),
    cell(9, 'twin_order', 'hold', 'tram', 1200), cell(9, 'twin_plan', 'floor', 'tram', 2400), cell(9, 'source_fetch', 'emsc', 'ok', 90), cell(9, 'source_fetch', 'emsc', 'error', 10), cell(9, 'page_visible', 'dashboard', 'public', 6), cell(10, 'page_visible', 'statistika', 'public', 3), cell(9, 'page_engaged', 'dashboard', 'public', 4)];
}
export function dayFixture(day: string, complete = true): StoredDay {
  const hours: number[] = Array.from({ length: 24 }, (_, h) => (h >= 5 && h <= 23 ? 100 : 0));
  hours[8] = 200;
  return {
    version: 1, day, complete, watchedMinutes: 1080, timetabled: 2400, seen: 2000, late: around(-50, 2000),
    hours: { timetabled: hours, seen: hours, late: hours.map((n, h) => (n ? around(h < 6 ? -150 : -40, 1000) : packHistogram(Array.from({ length: LATE_BINS }, () => 0)))), waitLowSec: hours.map((n) => n * 10), waitHighSec: hours.map((n) => n * 40) },
    lines: { 6: line(-60, 50), 11: line(-10, 160) }, stops: { '106_1': stop(-50), '106_2': stop(-30) }, crossings: { [CROSSING]: [900, 900, 31500, 74700] },
    accuracy: [10, 30, 60].map((seconds) => ({ seconds, graded: 1000, lt25: 700 - 5 * seconds, lt50: 200, lt100: 80, sumM: 700 * seconds, signed: 900, ahead50: 45, behind50: 63 })), app: dayApp(day, counters())!, stored: 1.65e9,
  };
}
/** Days up to 27 December 2026, the oldest first; the second one has a gap. */
const daysFixture = (count: number): StoredDay[] => Array.from({ length: count }, (_, i) => dayFixture(new Date(Date.UTC(2026, 11, 27 - (count - 1 - i))).toISOString().slice(0, 10), i !== 1));
export const pageFixture = (count = 12): PageFacts => { const days = daysFixture(count); return foldPage(days, days.map(dayTotals), '2026-12-28T01:30:00.000Z'); };
export const appFixture = (count = 12): AppFacts => foldApp(daysFixture(count), 14, '2026-12-28T01:30:00.000Z');
/** Speeds for every stretch of the network as built, so the map has something to colour. */
export const modelFixture = (network: { graphHash: string; edges: { from: number[] } }): ModelFacts => ({ version: 1, at: '2026-12-28T01:30:00.000Z', graph: network.graphHash,
  speeds: network.edges.from.map((_, i) => [i, 8 + (i % 28), 500 + i]), learned: { stretches: 366, passages: 1_540_000, stops: 250, stands: 890_000, crossings: 60, crossingPasses: 610_000 } });
/** One crossing with three sides, for the chooser. */
export const crossingsFixture: CrossingsFacts = { version: 1, builtAt: '2026-12-28T01:30:00.000Z', days: 12, crossings: [{ id: CROSSING, hours: Array.from({ length: 24 }, (_, i) => (i > 4 ? [40, 30 + i, 70 + i] : null)), from: [['SW', 370, 44, 100], ['N', 404, 29, 73], ['E', 178, 30, 72]], lines: [['5', 165, 39, 89], ['4', 160, 37, 87]] }] };
export const codeFixture = { files: 1100, lines: { tests: 100_000, app: 54_000, scripts: 30_000, worker: 25_000, shared: 17_000 }, history: { commits: 2289, since: '2026-09-11', weeks: [['2026-09-07', 274], ['2026-09-14', 472], ['2026-09-21', 0]] } };
export const nowFixture: NowFacts = { version: 1, at: '2026-12-21T09:00:00.000Z', timetable: { version: '000400', publishedAt: '2026-12-21T09:54:55.000Z', validUntil: '2027-01-05T04:19:50.000Z' },
  sources: [{ id: 'emsc', live: true, at: '2026-12-21T08:59:50.000Z' }, { id: 'glasnik', live: false, at: null }, { id: 'dogadanja/muzej', live: false, at: null }],
  renewals: [{ version: '000399', at: '2026-12-15T13:38:02.000Z' }, { version: '000400', at: '2026-12-22T19:00:41.000Z' }],
  checks: { liveAge: 8, trips: { total: 214, unknown: 3 }, stored: 1.65e9, dayLimit: false, problems: [], wroteAt: null } };
