import { describe, expect, it } from 'vitest';
import { dayApp, foldApp, OPEN_SINCE, type CounterCell } from '../../shared/stats/app-facts';
import { DayFactsBuilder } from '../../shared/stats/day-facts';
import { modelFacts } from '../../shared/stats/model-facts';
import type { AccuracyFacts, StoredDay } from '../../shared/stats/page-facts';
import { addSample, edgeKey, emptyAggregates, emptyHistogram, stopKey } from '../../shared/motion/learn';

const cell = (hour: number, event: string, dim1: string, dim2: string, count: number): CounterCell => ({ hour, event, dim1, dim2, count });
const empty = (day: string): StoredDay => new DayFactsBuilder(day, () => 9, new Set()).finish();
const name = (i: number): string => new Date(Date.UTC(2026, 11, 20 + i)).toISOString().slice(0, 10);
const measured = (sumM: number): AccuracyFacts => ({ seconds: 30, graded: 100, lt25: 50, lt50: 20, lt100: 20, sumM, signed: 80, ahead50: 8, behind50: 4 });

describe('a day of the app itself', () => {
  it('keeps every counter, and four of them by the hour', () => {
    const app = dayApp('2026-12-24', [cell(8, 'twin_acquisition', 'http_success', '200', 300), cell(8, 'twin_acquisition', 'not_modified', '304', 50), cell(9, 'twin_acquisition', 'timeout', 'none', 10),
      cell(8, 'twin_processing', 'accepted', '', 290), cell(9, 'page_visible', 'dashboard', 'public', 3), cell(10, 'page_visible', 'dashboard', 'public', 1)])!;
    expect(app.counters.twin_acquisition).toEqual({ http_success: { 200: 300 }, not_modified: { 304: 50 }, timeout: { none: 10 } });
    expect(app.counters.page_visible).toEqual({ dashboard: { public: 4 } });
    expect([app.hours.asked[8], app.hours.asked[9], app.hours.failed[8], app.hours.failed[9], app.hours.frames[8], app.hours.opened[9]]).toEqual([350, 10, 0, 10, 290, 3]);
  });
  it('is nothing without a counter, and says nothing about openings before the promise changed', () => {
    expect(dayApp('2026-12-24', [])).toBeNull();
    expect(JSON.stringify(dayApp('2026-12-22', [cell(9, 'page_visible', 'dashboard', 'public', 3), cell(9, 'twin_tick', 'ok', 'warm', 1)]))).not.toMatch(/page_|"opened":\[[^\]]*[1-9]/);
  });
});

describe('the days folded', () => {
  const days = Array.from({ length: 8 }, (_, i): StoredDay => ({ ...empty(name(i)), accuracy: [measured(i === 7 ? 4000 : 2000)], stored: 1_000 + i,
    app: dayApp(name(i), [cell(8, 'twin_acquisition', 'http_success', '200', 100), cell(8, 'source_fetch', 'emsc', 'ok', 9), cell(8, 'source_fetch', 'emsc', 'error', i === 0 ? 1 : 0), cell(8, 'twin_plan', 'floor', 'tram', 10 * i), cell(8, 'page_visible', 'dashboard', 'public', 2)])! }));
  const facts = foldApp([...days].reverse(), 13, 'now');

  it('measures how far off the drawn trams were, over all days and for each', () => {
    expect(facts.accuracy).toEqual([{ seconds: 30, graded: 800, mean: 22.5, within25: 0.5, within50: 0.7, within100: 0.9, ahead: 0.1, behind: 0.05, days: [20, 20, 20, 20, 20, 20, 20, 40] }]);
    expect(foldApp(days.slice(0, 6), 0, 'now').accuracy).toEqual([]);
  });
  it('averages corrections and sources over the days that counted them', () => {
    expect(facts.corrections).toEqual({ 'plan/floor': 35 });
    expect(facts.sources).toEqual([{ id: 'emsc', asked: 9, ok: 0.9863, days: [0.9, 1, 1, 1, 1, 1, 1, 1] }]);
    expect(facts.stored.at(-1)).toBe(1_007);
  });
  it('leaves a day without counters empty', () => {
    const gap = foldApp([...days.slice(0, 2), { ...empty(name(2)) }], 0, 'now');
    expect([gap.zet.asked, gap.hours[2], gap.openings.days[2]]).toEqual([[100, 100, null], null, null]);
  });
  it('counts openings from the day they may be told, and rounds the ones before', () => {
    expect(facts.openings).toMatchObject({ since: OPEN_SINCE, before: 15, days: [null, null, null, [2, 0], [2, 0], [2, 0], [2, 0], [2, 0]], pages: [{ id: 'dashboard', opened: 10, used: 0 }] });
    expect(foldApp(days, 7, 'now').openings.before).toBeNull();
  });
});

it('tells a stretch only from enough passages, all hours together', () => {
  const learned = emptyAggregates(), samples = (seconds: number, n: number) => { const h = emptyHistogram(); for (let i = 0; i < n; i++) addSample(h, seconds); return h; };
  learned.edges[edgeKey(0, 1, 0)] = samples(20, 20);
  learned.edges[edgeKey(0, 2, 1)] = samples(20, 20);
  learned.edges[edgeKey(1, 1, 0)] = samples(20, 29);
  learned.stops[stopKey('106_1', 1, 0)] = samples(30, 5);
  learned.nodePasses['7|1|0'] = 12;
  const facts = modelFacts(learned, { graphHash: 'g', edges: [{ len: 100 }, { len: 100 }] }, 'now');
  expect(facts.speeds).toHaveLength(1);
  expect(facts.speeds[0][0]).toBe(0);
  expect(facts.speeds[0][1]).toBeGreaterThan(15); // 100 m in about 20 s is 18 km/h, to the width of a learned bin
  expect(facts.speeds[0][1]).toBeLessThan(21);
  expect(facts.learned).toEqual({ stretches: 2, passages: 69, stops: 1, stands: 5, crossings: 1, crossingPasses: 12 });
});
