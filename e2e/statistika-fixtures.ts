// Whole days made by hand and folded by the page's own code (shared/stats/page-facts.ts), so a test never shows numbers
// the nightly step couldn't write.
import { LATE_BINS, lateBin, packHistogram, type LineFacts, type StopFacts } from '../shared/stats/day-facts';
import { dayTotals, foldPage, type PageFacts, type StoredDay } from '../shared/stats/page-facts';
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

export function dayFixture(day: string, complete = true): StoredDay {
  const hours: number[] = Array.from({ length: 24 }, (_, h) => (h >= 5 && h <= 23 ? 100 : 0));
  hours[8] = 200;
  return {
    version: 1, day, complete, watchedMinutes: 1080, timetabled: 2400, seen: 2000, late: around(-50, 2000),
    hours: { timetabled: hours, seen: hours, late: hours.map((n, h) => (n ? around(h < 6 ? -150 : -40, 1000) : packHistogram(Array.from({ length: LATE_BINS }, () => 0)))), waitLowSec: hours.map((n) => n * 10), waitHighSec: hours.map((n) => n * 40) },
    lines: { 6: line(-60, 50), 11: line(-10, 160) }, stops: { '106_1': stop(-50), '106_2': stop(-30) }, crossings: { [CROSSING]: [900, 900, 31500, 74700] },
    accuracy: [10, 30, 60].map((seconds) => ({ seconds, graded: 1000, lt25: 700 - 5 * seconds, lt50: 200, lt100: 80 })), engine: { frames: 7800, requests: 8600, sources: [980, 1000] },
  };
}
/** Days up to 20 December 2026, the oldest first; the second one has a gap. */
export function pageFixture(count = 12): PageFacts {
  const days = Array.from({ length: count }, (_, i) => dayFixture(new Date(Date.UTC(2026, 11, 20 - (count - 1 - i))).toISOString().slice(0, 10), i !== 1));
  return foldPage(days, days.map(dayTotals), '2026-12-21T01:30:00.000Z');
}
export const nowFixture: NowFacts = { version: 1, at: '2026-12-21T09:00:00.000Z', timetable: { version: '000400', publishedAt: '2026-12-21T09:54:55.000Z', validUntil: '2027-01-05T04:19:50.000Z' },
  sources: [{ id: 'zet-rt', live: true, at: '2026-12-21T08:59:50.000Z' }, { id: 'dhmz', live: false, at: null }] };
