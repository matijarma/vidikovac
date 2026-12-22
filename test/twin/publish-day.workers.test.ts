// The nightly step of the statistics page inside HistoryDO: the day's export and the page's files say the same.
import { env, runInDurableObject } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Env } from '../../worker/env';
import { historyStub, type HistoryDO } from '../../worker/do/history-do';
import { publishDay, STATS_DAYS, STATS_PAGE, VISITS_DAYS, type DaySources } from '../../worker/stats/publish-day';
import { zagrebHour, zagrebMidnight } from '../../worker/twin/history-batch';
import { DayFactsBuilder, type DayFacts } from '../../shared/stats/day-facts';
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
const none: DaySources = { accuracy: async () => { throw new Error('not now'); }, counters: async () => [] };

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
    const stored = await read<StoredDay>(`${STATS_DAYS}${day}.json`), { accuracy: _a, engine: _e, ...facts } = stored;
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

  it('gives yesterday its missing numbers when they can be had again', async () => {
    await publishDay(testEnv, day('2026-12-08'), none, now - DAY_MS);
    expect(await read<StoredDay>(`${STATS_DAYS}2026-12-08.json`)).not.toHaveProperty('engine');
    const counters: DaySources = { ...none, counters: async (d) => [{ event: 'twin_acquisition', dim1: 'http_success', dim2: '200', count: 8000 }, { event: 'twin_processing', dim1: 'accepted', dim2: '', count: 5000 },
      { event: 'source_fetch', dim1: 'emsc', dim2: 'ok', count: 9 }, { event: 'source_fetch', dim1: 'emsc', dim2: 'error', count: 1 }, { event: 'page_visible', dim1: 'app', dim2: d, count: 4 }] };
    await publishDay(testEnv, day('2026-12-09'), counters, now);
    for (const name of ['2026-12-08', '2026-12-09']) expect((await read<StoredDay>(`${STATS_DAYS}${name}.json`)).engine).toEqual({ requests: 8000, frames: 5000, sources: [9, 10] });
    expect((await read<PageFacts>(STATS_PAGE)).ever).toEqual({ since: '2026-12-08', seen: 20, passes: 6, frames: 10_000 });
  });
  it('keeps the counts of openings out of the public bucket', async () => {
    await publishDay(testEnv, day('2026-12-09'), { ...none, counters: async () => [{ event: 'twin_acquisition', dim1: 'http_success', dim2: '200', count: 1 }, { event: 'page_visible', dim1: 'app', dim2: '', count: 4 }] }, now);
    expect(await (await testEnv.RECORDINGS!.get(`${VISITS_DAYS}2026-12-09.json`))!.json()).toEqual({ app: { opened: 4, read: 0 } });
    for (const { key } of (await testEnv.MAPS!.list({ prefix: 'stats/' })).objects) expect(await (await testEnv.MAPS!.get(key))!.text()).not.toContain('opened');
  });
  it('opens only the newest files, yet counts from the beginning', async () => {
    for (let i = 0; i < 115; i++) {
      const name = new Date(Date.parse('2026-08-17T12:00:00Z') + i * DAY_MS).toISOString().slice(0, 10);
      await testEnv.MAPS!.put(`${STATS_DAYS}${name}.json`, JSON.stringify(day(name)), { customMetadata: { seen: '10', passes: '3', frames: '2' } });
    }
    const opened: string[] = [], maps = testEnv.MAPS!;
    const counted = { get: (key: string) => { opened.push(key); return maps.get(key); }, put: maps.put.bind(maps), list: maps.list.bind(maps) } as unknown as R2Bucket;
    await publishDay({ ...testEnv, MAPS: counted }, day('2026-12-10'), none, now + DAY_MS);
    expect(opened).toHaveLength(109);
    const page = await read<PageFacts>(STATS_PAGE);
    expect(page.days).toHaveLength(110);
    expect(page.ever).toMatchObject({ since: '2026-08-17', seen: 1160, passes: 348 });
  });
});
