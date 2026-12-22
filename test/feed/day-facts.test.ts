import { describe, expect, it } from 'vitest';
import { addHistogram, DayFactsBuilder, LATE_BINS, lateBin, packHistogram, type DayFacts, type ExpectedLike, type VisitLike } from '../../shared/stats/day-facts';
import { dayKind, dayTotals, foldPage, quantile, type StoredDay } from '../../shared/stats/page-facts';

// 3 December 2026 in Zagreb is UTC+1.
const DAY = '2026-12-03', at = (hour: number, minute = 0, second = 0) => Date.UTC(2026, 11, 3, hour - 1, minute, second);
const zagrebHour = (ms: number) => new Date(ms + 3_600_000).getUTCHours();
const key = (n: number) => n.toString(16).padStart(13, '0') + 'f'.repeat(51);
const due = (n: number, routeId: string, platformId: string, ms: number, proxy = 'arrival'): ExpectedLike => ({ key: key(n), scope: { routeId, platformId, proxy }, originalScheduledMs: ms });
const bounds = (from: number, to: number) => ({ lowerMs: from, upperMs: to });
const stop = (routeId: string, platformId: string, arrive: number, leave: [number, number], expected?: number): VisitLike => ({
  kind: 'stop', routeId, platformId, terminal: 'none', status: 'complete', arrival: bounds(arrive, arrive), departure: bounds(...leave),
  dwell: { lowerSec: 10, upperSec: 40 }, ...(expected === undefined ? {} : { expectedKey: key(expected) }) });

function day(): DayFactsBuilder { return new DayFactsBuilder(DAY, zagrebHour, new Set(['junction'])); }

describe('a day counted by hand', () => {
  const b = day();
  b.expected(due(1, '6', 'a', at(8)));
  b.expected(due(2, '6', 'b', at(8, 10)));
  b.expected(due(3, '11', 'a', at(9)));
  b.expected(due(4, '11', 'a', at(9), 'terminal-departure')); // the start of a run is not an arrival
  // Line 6 leaves `a` between 7:58:00 and 7:58:20: middle 110 s early, and more than a minute early whatever the truth.
  b.visit(stop('6', 'a', at(7, 57, 50), [at(7, 58), at(7, 58, 20)], 1));
  // Line 11 leaves `a` between 9:06:00 and 9:06:30: middle 375 s late, at least 360 s.
  b.visit(stop('11', 'a', at(9, 5, 40), [at(9, 6), at(9, 6, 30)], 3));
  // Known only to within three minutes: seen, but no lateness.
  b.visit(stop('6', 'b', at(8, 9), [at(8, 9), at(8, 12)], 2));
  b.visit({ ...stop('6', 'b', at(8, 9), [at(8, 9), at(8, 12)]), terminal: 'inbound' });
  b.visit({ ...stop('6', 'b', at(8, 9), [at(8, 9), at(8, 12)]), kind: 'crossing' });
  const cell = { kind: 'crossing-wait', entityId: 'junction', classification: null, bucketStartMs: at(8), samples: 4, counts: { complete: 3, ambiguous: 1 }, lowerDurationSumSec: 60, finiteUpperDurationSumSec: 200 };
  b.cell(cell);
  b.cell({ ...cell, entityId: 'terminus-loop' });
  b.cell({ ...cell, classification: 'terminal-layover' });
  const facts = b.finish();

  it('counts what was timetabled and what was seen', () => {
    expect([facts.timetabled, facts.seen]).toEqual([3, 3]);
    expect([facts.hours.timetabled[8], facts.hours.timetabled[9], facts.hours.seen[7], facts.hours.seen[8], facts.hours.seen[9]]).toEqual([2, 1, 1, 1, 1]);
    expect([facts.lines['6'].timetabled, facts.lines['6'].seen, facts.lines['11'].timetabled, facts.lines['11'].seen]).toEqual([2, 2, 1, 1]);
  });
  it('measures lateness only where a departure is known to a minute, under the hour it was due', () => {
    expect(facts.late).toEqual(packHistogram(Array.from({ length: LATE_BINS }, (_, i) => Number(i === lateBin(-110)) + Number(i === lateBin(375)))));
    expect(facts.hours.late[8]).toEqual([lateBin(-110), 1]);
    expect(facts.lines['6']).toMatchObject({ measured: 1, surelyEarly: 1, surelyLate: 0 });
    expect(facts.lines['11']).toMatchObject({ measured: 1, surelyEarly: 0, surelyLate: 1 });
  });
  it('keeps both bounds of a dwell and of a wait, and only junctions', () => {
    expect(facts.stops.a.dwell).toEqual([2, 20, 80]);
    expect(Object.keys(facts.crossings)).toEqual(['junction']);
    expect(facts.crossings.junction).toEqual([4, 4, 60, 200]);
    expect([facts.hours.waitLowSec[8], facts.hours.waitHighSec[8]]).toEqual([60, 200]);
  });
  it('is not a whole day without anybody watching', () => { expect([facts.complete, facts.watchedMinutes]).toEqual([false, 0]); });
});

describe('whether a day was watched', () => {
  const watched = (gaps: [number, number][]) => {
    const b = day();
    let from = at(0);
    for (const [start, end] of [...gaps, [at(24), at(24)] as [number, number]]) {
      if (start > from) b.coverage({ routeId: '', fromMs: from, toMs: start, fresh: true });
      if (end > start) b.coverage({ routeId: '', fromMs: start, toMs: end, fresh: false });
      from = end;
    }
    b.expected(due(1, '6', 'a', at(8)));
    b.visit(stop('6', 'a', at(8), [at(8), at(8)], 1));
    return b.finish();
  };
  it('counts 5 to 23 h and overlooks a pause under a minute', () => {
    expect(watched([])).toMatchObject({ watchedMinutes: 1080, complete: true });
    expect(watched([[at(2), at(4)]])).toMatchObject({ watchedMinutes: 1080, complete: true });
    expect(watched([[at(10), at(10, 0, 30)]])).toMatchObject({ watchedMinutes: 1080, complete: true });
  });
  it('is broken by an hour without data', () => { expect(watched([[at(10), at(11)]])).toMatchObject({ watchedMinutes: 1020, complete: false }); });
});

describe('the histogram', () => {
  it('comes back as it went in', () => {
    const counts = Array.from({ length: LATE_BINS }, (_, i) => (i > 10 && i < 20 && i !== 15 ? i : 0));
    expect(addHistogram(Array.from({ length: LATE_BINS }, () => 0), packHistogram(counts))).toEqual(counts);
    expect(packHistogram(Array.from({ length: LATE_BINS }, () => 0))).toEqual([0]);
  });
  it('gives a quantile inside its half minute, and the edge of an open bin', () => {
    const one = (bin: number) => Array.from({ length: LATE_BINS }, (_, i) => (i === bin ? 100 : 0));
    expect(quantile(one(lateBin(-60)), 0.5)).toBe(-45);
    expect([quantile(one(0), 0.5), quantile(one(LATE_BINS - 1), 0.5), quantile(one(0).fill(0), 0.5)]).toEqual([-600, 1200, null]);
  });
});

describe('the page out of the days', () => {
  const dated = (n: number) => new Date(Date.UTC(2026, 10, 1 + n)).toISOString().slice(0, 10);
  const stored = (n: number, over: Partial<StoredDay> = {}): StoredDay => {
    const none = Array.from({ length: 24 }, () => 0);
    const base: DayFacts = { version: 1, day: dated(n), complete: true, watchedMinutes: 1080, timetabled: 1000, seen: 800,
      hours: { timetabled: [...none], seen: none.map((_, h) => (h === 8 ? 50 : 0)), late: none.map((_, h) => (h === 8 ? [lateBin(-60), 200] : [0])), waitLowSec: none.map((_, h) => (h === 8 ? 3600 : 0)), waitHighSec: none.map((_, h) => (h === 8 ? 7200 : 0)) },
      late: [lateBin(-60), 200], lines: { '6': { timetabled: 1000, seen: 800, late: [lateBin(-60), 200], surelyLate: 10, surelyEarly: 60, measured: 200 } },
      stops: { a: { timetabled: 100, seen: 80, late: [lateBin(-60), 60], dwell: [50, 500, 1000] } }, crossings: { often: [200, 180, 1800, 3600], rarely: [2, 2, 200, 400] } };
    return { ...base, ...over };
  };
  const days = (n: number, over?: Partial<StoredDay>) => Array.from({ length: n }, (_, i) => stored(i, over));
  const fold = (all: StoredDay[]) => foldPage(all, all.map(dayTotals), 'now');

  it('finds nothing on fewer than seven whole days', () => {
    const page = fold([...days(6), stored(6, { complete: false })]);
    expect(page).toMatchObject({ punctuality: null, hours: null, lines: [], stops: [], crossings: [], accuracy: [], window: { days: 6 } });
    expect(page.days).toHaveLength(7);
    expect(page.days[6]).toMatchObject({ complete: false, median: null, wait: null, seen: 800 });
  });
  it('says the same numbers from seven', () => {
    const page = fold(days(7));
    expect(page.punctuality).toMatchObject({ median: -45, early: 0.3, late: 0.05 });
    expect(page.lines).toEqual([expect.objectContaining({ line: '6', timetabled: 1000, seen: 800, median: -45, early: 0.3, late: 0.05, days: Array(7).fill(-45) })]);
    expect(page.hours!.median[8]).toBe(-45);
    expect(page.hours!.median[9]).toBeNull();
    expect(page.hours!.wait[8]).toEqual([1, 2]);
    expect(page.stops).toEqual([{ id: 'a', timetabled: 100, seen: 80, median: -45, p10: expect.any(Number), p90: expect.any(Number), dwell: [10, 20] }]);
  });
  it('ranks no crossing that few trams pass', () => { expect(fold(days(7)).crossings).toEqual([{ id: 'often', passes: 200, wait: [10, 20], hours: [0.5, 1] }]); });
  it('keeps a broken day out of every average', () => {
    const wild = stored(7, { complete: false, late: [lateBin(900), 100_000], crossings: { often: [90_000, 90_000, 9e8, 9e9] } });
    const page = fold([...days(7), wild]);
    expect(page.punctuality!.median).toBe(-45);
    expect(page.crossings[0].wait).toEqual([10, 20]);
    expect(page.ever.passes).toBe(7 * 202 + 90_000);
  });
  it('shares out the accuracy cumulatively', () => {
    const page = fold(days(7, { accuracy: [{ seconds: 30, graded: 100, lt25: 40, lt50: 30, lt100: 20 }] }));
    expect(page.accuracy).toEqual([{ seconds: 30, graded: 700, within25: 0.4, within50: 0.7, within100: 0.9 }]);
  });
  it('knows a holiday from a workday', () => {
    expect([dayKind('2026-12-04'), dayKind('2026-12-05'), dayKind('2026-12-06'), dayKind('2026-12-25')]).toEqual(['workday', 'saturday', 'sunday', 'sunday']);
  });
});
