// POST /api/admin/metrics/import end to end through the whole Worker (cutover step 3): behind Access,
// the old site's /stats/data.json streams on to MetricsDO, which adds the
// public openings at the day and hour the old store kept them. Importing the
// same export twice adds nothing; a later export adds only what grew.
import { createExecutionContext, env, runInDurableObject, waitOnExecutionContext } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import type { Env } from '../../worker/env';
import { metricsStub } from '../../worker/metrics';
import type { MetricsDO } from '../../worker/metrics-do';
import worker from '../../worker/index';

const testEnv = env as unknown as Env;
const BYPASS = { 'x-e2e-admin-bypass': 'test-admin-bypass-value-0123456789' };
const URL_IMPORT = 'https://kajima.test/api/admin/metrics/import';
import recorded from '../fixtures/metrics/old-stats-data.json';

// The recorded export re-serialised: the old exporter writes JSON.stringify of each part, with no whitespace, so
// stringifying the parsed document gives the same bytes (asserted in test/open/metrics-import.test.ts).
const RECORDED = JSON.stringify(recorded);

async function post(body: string, headers: Record<string, string> = BYPASS, method = 'POST'): Promise<Response> {
  const request = new Request(URL_IMPORT, { method, headers, body: method === 'POST' ? body : undefined });
  const ctx = createExecutionContext();
  // The whole Worker: the router checks Access, the admin route streams the body on to MetricsDO.fetch.
  const response = await worker.fetch(request, testEnv, ctx);
  await waitOnExecutionContext(ctx);
  return response;
}

async function pinClock(): Promise<void> {
  await runInDurableObject(metricsStub(testEnv), (instance: MetricsDO) => {
    instance.clock = () => Date.parse('2026-12-05T10:00:00Z');
  });
}

// One ordered flow over the one MetricsDO the route reaches: the store is shared by the tests of this file.
describe('POST /api/admin/metrics/import', () => {
  it('is a 404 without Access, and nothing is imported', async () => {
    const response = await post(RECORDED, {});
    expect(response.status).toBe(404);
    expect(await metricsStub(testEnv).query('2000-01-01')).toEqual([]);
  });

  it('answers only POST', async () => {
    expect((await post('', BYPASS, 'GET')).status).toBe(405);
  });

  it('refuses a cut-off or foreign body with a 400 and imports nothing', async () => {
    await pinClock();
    const cut = await post(RECORDED.slice(0, RECORDED.indexOf('"coverage"')));
    expect(cut.status).toBe(400);
    expect(await cut.json()).toEqual({ error: 'incomplete-export' });
    expect((await post('{"hello":"world"}')).status).toBe(400);
    expect(await metricsStub(testEnv).query('2000-01-01')).toEqual([]);
  });

  it('adds the public openings at the old day and hour, on top of what the new site counted, once', async () => {
    await pinClock();
    // The new site already counted 5 openings of /statistika/ in that hour: different visitors, one store.
    await runInDurableObject(metricsStub(testEnv), (_i: MetricsDO, state) => {
      state.storage.sql.exec(`INSERT INTO metrics_hourly (day, hour, event, dim1, dim2, count) VALUES ('2026-11-30', 9, 'page_visible', 'statistika', 'public', 5)`);
    });
    const first = await post(RECORDED);
    expect(first.status).toBe(200);
    expect(first.headers.get('cache-control')).toBe('no-store');
    expect(await first.json()).toEqual({
      rows: 18, cellsChanged: 18, countAdded: 3 * (3 + 4 + 9 + 11 + 5 + 2), outsideRetention: 0,
      firstDay: '2026-11-28', lastDay: '2026-11-30', skipped: 21,
    });
    const rows = await metricsStub(testEnv).query('2000-01-01');
    const cell = (day: string) => rows.find((r) => r.day === day && r.hour === 9 && r.event === 'page_visible' && r.dim1 === 'statistika');
    expect(cell('2026-11-29')).toEqual({ day: '2026-11-29', hour: 9, event: 'page_visible', dim1: 'statistika', dim2: 'public', count: 11 });
    expect(cell('2026-11-30')?.count).toBe(16);
    expect(rows).toHaveLength(18);
    expect(rows.some((r) => r.event !== 'page_visible' && r.event !== 'page_engaged')).toBe(false);
    expect(rows.some((r) => r.dim2 !== 'public' || r.dim1 === 'landing' || r.dim1 === 'code-entry')).toBe(false);

    const again = await post(RECORDED);
    expect(await again.json()).toMatchObject({ rows: 18, cellsChanged: 0, countAdded: 0 });
    expect(await metricsStub(testEnv).query('2000-01-01')).toEqual(rows);

    // A later export of the same old store: one cell grew by 4, so 4 are added and nothing else moves.
    const grown = RECORDED.replace(
      '{"day":"2026-11-30","hour":18,"event":"page_visible","dim1":"proposal","dim2":"public","count":2}',
      '{"day":"2026-11-30","hour":18,"event":"page_visible","dim1":"proposal","dim2":"public","count":6}',
    );
    expect(await (await post(grown)).json()).toMatchObject({ cellsChanged: 1, countAdded: 4 });
    const usage = await metricsStub(testEnv).usageCells('2026-11-28');
    // The usage report reads the imported openings. /statistika/'s 11 openings came with 4 interactions, so its day folds
    // as a pair (F6): with the app's 9, Snimka's 5 and Prijava's 2 into ostalo, 27 -> 25; the 7 interactions are dropped.
    const day = usage.cells.filter((c) => c.day === '2026-11-29');
    expect(day).toEqual([{ month: '2026-11', day: '2026-11-29', hour: '', event: 'page_visible', dim1: 'ostalo', dim2: 'ostalo', count: 25 }]);
  });
});
