import { SELF, createExecutionContext, env, runInDurableObject, waitOnExecutionContext } from 'cloudflare:test';
import { describe, expect, expectTypeOf, it } from 'vitest';
import type { PublicTransitReport, TransitCatalogueEnvelope, TransitReportQuery } from '../../shared/statistika-v2';
import { HOUR_MS } from '../../shared/motion/transit-history';
import type { Env } from '../../worker/env';
import { twinStub } from '../../worker/do/twin-do';
import { handleStatistikaV2, STATISTIKA_V2_API, type StatistikaV2Deps } from '../../worker/routes/statistika-v2';
import { MAX_REPORT_CELLS, TransitHistoryStore, transitStreamKey } from '../../worker/twin/transit-history-store';
import { START, context, lookupOf, report, stopContext } from '../motion/episode-fixture';

const ENV = env as unknown as Env;
const now = () => new Date('2026-11-27T12:00:00Z');
const blank = { fromMs: null, toMs: null, persistedThroughMs: null };
const catalogue = { catalogueVersion: 'test-catalogue', releaseId: null, platforms: [
  { id: 'platform', name: 'Trg', platformName: null, lat: 45.8, lon: 16, routeDirections: [] },
], routes: [{ id: '3', mode: 'tram' as const, name: '3', shortName: '3' }],
crossings: [{ id: 'crossing', name: 'Savska / Tratinska', lat: 45.8, lon: 16, approaches: [{ id: 'west', name: 'Tratinska, sa zapada' }] }] };
const load = async () => catalogue;
const stub = () => twinStub(ENV, `statistika-v2-${crypto.randomUUID()}`);
const options = { learningVersion: 'learning', catalogueVersion: 'test-catalogue', learningEpoch: null };

async function api(host: string, query: string, deps: StatistikaV2Deps = {}, init?: RequestInit) {
  const req = new Request(`https://${host}.test${STATISTIKA_V2_API}${query}`, init);
  const ctx = createExecutionContext();
  const out = await handleStatistikaV2(req, ENV, ctx, new URL(req.url), { now, catalogue: load, ...deps });
  await waitOnExecutionContext(ctx);
  return out!;
}

describe('/api/statistika/v2', () => {
  it('is public through the whole Worker and returns the frozen empty-history shape with explicit unknown buckets', async () => {
    const response = await SELF.fetch('https://stats-v2-empty.test/api/statistika/v2?days=7');
    expect(response.status).toBe(200);
    const body = await response.json<PublicTransitReport>();
    expectTypeOf(body).toEqualTypeOf<PublicTransitReport>();
    expect(Object.keys(body).sort()).toEqual(['activeProvenance', 'collected', 'completeness', 'generatedAtMs', 'reasons',
      'requested', 'rows', 'selection', 'status', 'version', 'window']);
    expect(body).toMatchObject({ version: 2, status: 'collecting', rows: [], activeProvenance: null, collected: blank,
      completeness: { expectedBuckets: 112, availableBuckets: 0, provisionalBuckets: 0, unknownBuckets: 112, truncated: false },
      window: { completedDaysOnly: true, timeZone: 'Europe/Zagreb', timeBand: 'day', dayClass: 'all', days: 7 } });
    expect(body.requested.windows).toEqual(body.window.windows);
  });

  it('normalizes cache keys, answers conditional GET and HEAD, and rotates at Zagreb midnight', async () => {
    const obj = stub();
    let calls = 0;
    const history = async (_env: Env, query: TransitReportQuery) => { calls++; return obj.transitHistory(query); };
    const host = 'stats-v2-cache';
    const cache = await api(host, '?band=day&day=all&days=14', { history });
    expect(cache.headers.get('cache-control')).toBe('public, max-age=0, s-maxage=300');
    expect(cache.headers.get('access-control-allow-origin')).toBe('*');
    expect(cache.headers.get('access-control-expose-headers')).toBe('etag');
    const tag = cache.headers.get('etag')!;
    expect(tag).toMatch(/^W\/"[0-9a-f]{64}"$/);
    const conditional = await api(host, '', { history }, { headers: { 'if-none-match': '"prior", ' + tag.slice(2) } });
    expect(conditional.status).toBe(304);
    expect(await conditional.text()).toBe('');
    const head = await api(host, '', { history }, { method: 'HEAD' });
    expect(head.headers.get('etag')).toBe(tag);
    expect(await head.text()).toBe('');
    expect(calls).toBe(1);
    const next = await api(host, '', { history, now: () => new Date('2026-11-27T23:00Z') });
    expect(next.headers.get('etag')).not.toBe(tag);
    expect(calls).toBe(2);
  });

  it('returns a typed unavailable response and does not cache an RPC failure', async () => {
    const obj = stub();
    const host = 'stats-v2-unavailable';
    const first = await api(host, '', { history: async () => { throw new Error('not yet adopted'); } });
    expect(first.status).toBe(503);
    expect(first.headers.get('cache-control')).toBe('no-store');
    expect(first.headers.get('etag')).toBeNull();
    expect(await first.json<PublicTransitReport>()).toMatchObject({ status: 'unavailable', reasons: ['history-unavailable'], collected: blank });
    expect((await api(host, '', { history: (_e, q) => obj.transitHistory(q) })).status).toBe(200);
  });

  it('rejects invalid HTTP requests before reading the DO', async () => {
    const history = async () => { throw new Error('must not reach the history DO'); };
    const invalid = await api('stats-v2-invalid', '?direction=2', { history });
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toEqual({ error: 'invalid-direction' });
    const post = await api('stats-v2-invalid', '', { history }, { method: 'POST' });
    expect(post.status).toBe(405);
    expect(post.headers.get('allow')).toBe('GET, HEAD');
  });

  it('serves a versioned and conditionally cacheable catalogue', async () => {
    const response = await api('stats-v2-cat', '/catalogue');
    const data = await response.json<TransitCatalogueEnvelope>();
    expectTypeOf(data).toEqualTypeOf<TransitCatalogueEnvelope>();
    expect(Object.keys(data).sort()).toEqual(['catalogueVersion', 'crossings', 'generatedAtMs',
      'platforms', 'reasons', 'releaseId', 'routes', 'status', 'version']);
    expect(data).toMatchObject({ ...catalogue, version: 2, status: 'ready', reasons: ['unpinned-timetable'] });
    const tag = response.headers.get('etag')!;
    expect((await api('stats-v2-cat', '/catalogue', {}, { headers: { 'if-none-match': tag } })).status).toBe(304);
  });

  it('keeps dwell, layover and crossing rows separate, and shows the coverage limitation', async () => {
    const obj = stub();
    await runInDurableObject(obj, (_instance, ctx) => {
      const store = new TransitHistoryStore(ctx.storage, options);
      const times = [0, 10, 50, 60], positions = [80, 140, 140, 220];
      const crossing = context();
      const stop = stopContext({ pathIdx: 1 });
      const terminal = stopContext({ runKey: 'terminal', pathIdx: 1, platforms: [{ ...stop.platforms[0], terminal: 'outbound' }] });
      const crossingLookup = lookupOf();
      const lookup = {
        traversalsOnPath: (path: number) => path ? [] : crossingLookup.traversalsOnPath(path),
        traversalAt: (path: number, s: number) => path ? null : crossingLookup.traversalAt(path, s),
        traversalsBetween: (path: number, a: number, b: number) => path ? [] : crossingLookup.traversalsBetween(path, a, b),
      };
      expect(store.consumeFrame([crossing, stop, terminal].map((c, i) => ({
        streamKey: transitStreamKey('private-vehicle-' + i), reports: times.map((t, j) => report(t, positions[j], c)),
      })), lookup, START + 60_000).episodes).toBe(3);
    });
    const history = (_e: Env, q: TransitReportQuery) => obj.transitHistory(q);
    const response = await api('stats-v2-cells', '?days=7&route=3&direction=0&platform=platform&proxy=arrival&crossing=crossing', { history });
    const body = await response.json<PublicTransitReport>();
    expect(body.status).toBe('collecting');
    expect(body.collected).toEqual({ fromMs: START, toMs: START + HOUR_MS, persistedThroughMs: START + 60_000 });
    expect(body.rows).toHaveLength(3);
    expect(body.rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'stop-dwell', name: 'Trg', terminalRole: 'none', samples: 1, coverage: null }),
      expect.objectContaining({ kind: 'stop-dwell', terminalRole: 'outbound', reasons: expect.arrayContaining(['terminal-layover']) }),
      expect.objectContaining({ kind: 'crossing-wait', terminalRole: null, name: 'Savska / Tratinska',
        approachId: 'west', approachName: 'Tratinska, sa zapada', completeness: expect.objectContaining({ availableBuckets: 1 }) }),
    ]));
    expect(JSON.stringify(body)).not.toMatch(/private-vehicle|tripId|eventId|serviceSpellId|continuityId/i);
    const filtered = await api('stats-v2-cells', '?days=7&crossing=crossing', { history });
    expect((await filtered.json<PublicTransitReport>()).rows.map((r) => r.kind)).toEqual(['crossing-wait']);
  });

  it('bounds an oversized real DO read and still allows an indexed narrow selection', async () => {
    const obj = stub();
    await runInDurableObject(obj, (_instance, ctx) => {
      const store = new TransitHistoryStore(ctx.storage, options);
      store.consumeFrame([{ streamKey: transitStreamKey('narrow'), reports: [report(0, 80), report(10, 140), report(50, 140), report(60, 220)] }],
        lookupOf(), START + 60_000);
      // These bodies are intentionally unreadable. A query for the crossing
      // must select by the indexed dimension without parsing any of them.
      ctx.storage.sql.exec(`WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n < ?)
        INSERT INTO transit_history_hourly SELECT json_array('stop-dwell','bus','400',0,'other-' || n,'none'), ?, 'invalid' FROM seq`,
      MAX_REPORT_CELLS, START + HOUR_MS);
      // A genuine large broad read uses well-formed duplicates of an existing
      // cell so validation reaches the size limit, instead of hitting JSON first.
      ctx.storage.sql.exec(`UPDATE transit_history_hourly SET body = (SELECT body FROM transit_history_hourly WHERE bucket = ?) WHERE bucket > ?`, START, START);
    });
    const history = (_e: Env, q: TransitReportQuery) => obj.transitHistory(q);
    const large = await api('stats-v2-size', '?days=7', { history });
    expect(large.status).toBe(422);
    expect(large.headers.get('cache-control')).toBe('no-store');
    expect(await large.json()).toMatchObject({ error: 'query-too-large' });
    const narrow = await api('stats-v2-size', '?days=7&crossing=crossing', { history });
    expect(narrow.status).toBe(200);
    expect((await narrow.json<PublicTransitReport>()).rows).toHaveLength(1);
  });
});
