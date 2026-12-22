// The nightly step of the statistics page inside HistoryDO: the day's export and the page's files say the same.
import { env, runInDurableObject } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Env } from '../../worker/env';
import { historyStub, type HistoryDO } from '../../worker/do/history-do';
import { publishDay, STATS_APP, STATS_DAYS, STATS_MODEL, STATS_PAGE, VISITS_DAYS, type DaySources } from '../../worker/stats/publish-day';
import { zagrebHour, zagrebMidnight } from '../../worker/twin/history-batch';
import { DayFactsBuilder, type DayFacts } from '../../shared/stats/day-facts';
import type { AppFacts, CounterCell } from '../../shared/stats/app-facts';
import type { PageFacts, StoredDay } from '../../shared/stats/page-facts';
import { DAY_MS, HOUR_MS } from '../../shared/motion/transit-history';
import { syntheticDelivery } from './history-delivery-fixture';

const testEnv = env as unknown as Env;
const JUNCTIONS = { crossings: Array.from({ length: 4 }, (_, c) => ({ id: `x6-${c}`, role: 'junction' })) };
const assets = (answer: () => Response) => ({ fetch: async (input: RequestInfo | URL) => (String(input).endsWith('/zet-crossings.json') ? answer() : new Response(null, { status: 404 })) }) as unknown as Fetcher;

async function clear() {
  for (const [bucket, prefix] of [[testEnv.MAPS!, 'stats/'], [testEnv.RECORDINGS!, 'private/stats/']] as const)
    for (const { key } of (await bucket.list({ prefix })).objects) await bucket.delete(key);
}
beforeEach(clear);

const read = async <T>(key: string) => (await (await testEnv.MAPS!.get(key))!.json()) as T;
const none: DaySources = { accuracy: async () => { throw new Error('not now'); }, counters: async () => [], model: async () => null, usage: async () => null };

async function exported(day: string): Promise<DayFacts> {
  const facts = new DayFactsBuilder(day, zagrebHour, new Set(JUNCTIONS.crossings.map((c) => c.id)));
  const object = await testEnv.RECORDINGS!.get(`private/history/${day}.jsonl.gz`);
  const text = await new Response(object!.body.pipeThrough(new DecompressionStream('gzip'))).text();
  const records = text.trim().split('\n').map((line) => JSON.parse(line) as { kind: string; value: never });
  for (const { kind, value } of records) if (kind === 'expected') facts.expected(value);
  for (const { kind, value } of records) if (kind === 'visit') facts.visit(value); else if (kind === 'cell') facts.cell(value); else if (kind === 'coverage') facts.coverage(value);
  return facts.finish();
}

describe('the nightly step', () => {
  it('writes the day its export holds, in the turn after it, and tries again after a failure', async () => {
    const day = '2026-10-14', start = zagrebMidnight(day), stub = historyStub(testEnv, '2026-10');
    let works = false;
    await runInDurableObject(stub, (instance: HistoryDO) => {
      const target = instance as unknown as { env: Env };
      target.env = { ...target.env, DEPLOYMENT_MODE: 'live', HISTORY_CANONICAL_FROM: '2026-10-01', ASSETS: assets(() => (works ? Response.json(JUNCTIONS) : new Response('no', { status: 500 }))) } as Env;
    });
    for (let i = 24; i < 40; i++) expect((await stub.deliver(syntheticDelivery(start, i))).accepted).toBe(true);
    const night = start + DAY_MS + 8 * HOUR_MS;
    let turns = 0;
    const tick = () => runInDurableObject(stub, (instance: HistoryDO) => instance.tick(night));
    while (!(await tick()).exported.includes(day)) expect(++turns).toBeLessThan(20);
    expect(await testEnv.MAPS!.head(STATS_PAGE)).toBeNull();
    await tick();
    expect(await testEnv.MAPS!.head(STATS_PAGE)).toBeNull();
    works = true;
    await tick();
    const stored = await read<StoredDay>(`${STATS_DAYS}${day}.json`), { accuracy: _a, app: _b, usage: _u, stored: _s, ...facts } = stored;
    expect(facts.seen).toBeGreaterThan(5_000);
    expect(Object.keys(facts.crossings)).toEqual(['x6-0', 'x6-1', 'x6-2', 'x6-3']);
    expect(facts).toEqual(await exported(day));
    expect((await read<PageFacts>(STATS_PAGE)).days.map((d) => d.day)).toEqual([day]);
    await testEnv.MAPS!.delete(STATS_PAGE);
    await tick();
    expect(await testEnv.MAPS!.head(STATS_PAGE)).toBeNull(); // done once, not every quarter of an hour
  });
});

describe('the files', () => {
  const now = Date.parse('2026-12-10T05:00:00Z');
  const day = (name: string): DayFacts => ({ ...new DayFactsBuilder(name, zagrebHour, new Set()).finish(), seen: 10, crossings: { x: [3, 3, 9, 9] } });

  const cell = (event: string, dim1: string, count: number, dim2 = '', hour = 9): CounterCell => ({ hour, event, dim1, dim2, count });

  it('gives yesterday its missing numbers when they can be had again', async () => {
    await publishDay(testEnv, day('2026-12-08'), none, now - DAY_MS);
    expect(await read<StoredDay>(`${STATS_DAYS}2026-12-08.json`)).not.toHaveProperty('app');
    const counters: DaySources = { ...none, counters: async () => [cell('twin_acquisition', 'http_success', 7000, '200'), cell('twin_acquisition', 'http_error', 1000, '500', 10), cell('twin_processing', 'accepted', 5000),
      cell('source_fetch', 'emsc', 9, 'ok'), cell('source_fetch', 'emsc', 1, 'error'), cell('twin_order', 'hold', 40)] };
    await publishDay(testEnv, day('2026-12-09'), counters, now);
    for (const name of ['2026-12-08', '2026-12-09']) expect((await read<StoredDay>(`${STATS_DAYS}${name}.json`)).app!.counters.twin_acquisition).toEqual({ http_success: { 200: 7000 }, http_error: { 500: 1000 } });
    expect((await read<PageFacts>(STATS_PAGE)).ever).toEqual({ since: '2026-12-08', seen: 20, passes: 6, frames: 10_000 });
    const app = await read<AppFacts>(STATS_APP);
    expect(app.zet).toEqual({ asked: [8000, 8000], frames: [5000, 5000], failed: [1000, 1000] });
    expect(app.sources).toEqual([{ id: 'emsc', asked: 10, ok: 0.9, days: [0.9, 0.9] }]);
    expect(app.corrections).toEqual({ 'order/hold': 40 });
  });
  it('publishes page openings from the day the privacy page says so, and one rounded sum of those before', async () => {
    const opened = (n: number): DaySources => ({ ...none, counters: async () => [cell('twin_acquisition', 'http_success', 1), cell('page_visible', 'dashboard', n, 'public'), cell('page_visible', 'dashboard', 9, 'session-venue'), cell('page_engaged', 'dashboard', 1, 'public')] });
    await publishDay(testEnv, day('2026-12-23'), opened(13), Date.parse('2026-12-24T01:30:00Z'));
    expect(await (await testEnv.MAPS!.get(`${STATS_DAYS}2026-12-23.json`))!.text()).not.toContain('page_');
    expect((await read<AppFacts>(STATS_APP)).openings).toMatchObject({ before: 15, days: [null], pages: [] });
    await publishDay(testEnv, day('2026-12-24'), opened(4), Date.parse('2026-12-25T01:30:00Z'));
    const { openings } = await read<AppFacts>(STATS_APP);
    expect(openings).toMatchObject({ since: '2026-12-24', before: 15, days: [null, [4, 1]], pages: [{ id: 'dashboard', opened: 4, used: 1 }] });
    expect(openings.hours[9]).toBe(4);
    expect((await testEnv.RECORDINGS!.list({ prefix: VISITS_DAYS })).objects).toHaveLength(1);
  });
  it('keeps the last learned speeds when the twin cannot answer', async () => {
    const model = { version: 1 as const, at: 'x', graph: 'g', speeds: [[3, 18.5, 40]] as [number, number, number][], learned: { stretches: 1, passages: 40, stops: 0, stands: 0, crossings: 0, crossingPasses: 0 } };
    await publishDay(testEnv, day('2026-12-08'), { ...none, model: async () => model }, now);
    await publishDay(testEnv, day('2026-12-09'), { ...none, model: async () => { throw new Error('not now'); } }, now);
    expect(await read(STATS_MODEL)).toEqual(model);
  });
  it('opens only the newest files, yet counts from the beginning', async () => {
    for (let i = 0; i < 115; i++) {
      const name = new Date(Date.parse('2026-08-17T12:00:00Z') + i * DAY_MS).toISOString().slice(0, 10);
      await testEnv.MAPS!.put(`${STATS_DAYS}${name}.json`, JSON.stringify(day(name)), { customMetadata: { seen: '10', passes: '3', frames: '2' } });
    }
    const opened: string[] = [], maps = testEnv.MAPS!;
    const counted = { get: (key: string) => { opened.push(key); return maps.get(key); }, put: maps.put.bind(maps), list: maps.list.bind(maps) } as unknown as R2Bucket;
    await publishDay({ ...testEnv, MAPS: counted }, day('2026-12-10'), none, now + DAY_MS);
    expect(opened.filter((key) => key.startsWith(STATS_DAYS))).toHaveLength(109);
    const page = await read<PageFacts>(STATS_PAGE);
    expect(page.days).toHaveLength(110);
    expect(page.ever).toMatchObject({ since: '2026-08-17', seen: 1160, passes: 348 });
  });
});
