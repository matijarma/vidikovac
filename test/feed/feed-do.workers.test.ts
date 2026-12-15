/// <reference types="vite/client" />
// FeedDO (worker/do/feed-do.ts, worker/feed/cache.ts): every feed module fetched
// and parsed on demand inside the object, one refresh in flight, last-good copies
// in its SQLite table (R2 for a large body), the edge lifetime in x-kajima-ttl.
import { env, runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../../worker/env';
import type { FeedDO } from '../../worker/do/feed-do';
import { TwinDO, twinStub } from '../../worker/do/twin-do';
import type { ModuleId, ModuleSnapshot } from '../../worker/feed/schema';
import { MODULES, clearFetcherOverrides, setFetcherForTest } from '../../worker/feed/registry';
import { fetchDhmzCap } from '../../worker/feed/modules/dhmz-cap';
import { R2_BODY_BYTES, r2LastGoodKey } from '../../worker/feed/cache';
import { FEED_ORIGIN, TTL_HEADER } from '../../worker/feed/feed-stub';
import { FEED_TICK_MS, TICK_CUSHION_MS } from '../../worker/twin/clock';
import { setTwinIndexSourceForTest, setTwinUpstreamForTest } from '../../worker/twin/seams';
import { CALIBRATION, resetRadarMemo } from '../../worker/feed/modules/dhmz-radar';
import { decodePng, encodePng } from '../../worker/feed/png';
import { frame, v } from '../twin/frames';
import observationXml from '../fixtures/hrvatska1_n.xml?raw';

const testEnv = env as unknown as Env;
const NOW = Date.parse('2026-09-11T10:00:00.000Z');
let objects = 0;

/** A fresh FeedDO (its own storage) at `nowMs`; returns its stub and a clock setter. */
async function feed(nowMs = NOW) {
  const stub = testEnv.FEED_DO.get(testEnv.FEED_DO.idFromName(`feed-test-${++objects}`)) as DurableObjectStub<FeedDO>;
  let clock = nowMs;
  await runInDurableObject(stub, (instance: FeedDO) => { instance.now = () => new Date(clock); });
  return {
    stub,
    at: (ms: number) => { clock = ms; },
    get: (path: string) => stub.fetch(new Request(`${FEED_ORIGIN}${path}`)),
    inside: <T>(fn: (instance: FeedDO, state: DurableObjectState) => T | Promise<T>) => runInDurableObject(stub, fn),
  };
}

function good(id: ModuleId, fetchedAt: string, items = 1): Omit<ModuleSnapshot, 'status' | 'staleSince'> {
  const spec = MODULES[id];
  return {
    module: id, tier: spec.tier, fetchedAt, sourceUpdatedAt: fetchedAt, attribution: spec.attribution,
    items: Array.from({ length: items }, (_, i) => ({ id: `x${i}`, module: id, kind: 'poi' as const, tier: spec.tier, title: 'Jedna stavka' })),
  };
}

/** A fetcher that hangs until released, counting its calls. */
function hanging(id: ModuleId) {
  const state = { calls: 0, release: () => {} };
  setFetcherForTest(id, (ctx) => {
    state.calls += 1;
    return new Promise((resolve) => { state.release = () => resolve(good(id, ctx.now().toISOString(), 2)); });
  });
  return state;
}

beforeEach(() => clearFetcherOverrides());
afterEach(() => clearFetcherOverrides());

describe('GET /api/data/:id', () => {
  it('fetches once, serves the next call within the ttl from memory, and says how long the edge may keep it', async () => {
    let calls = 0;
    setFetcherForTest('emsc', async (ctx) => { calls += 1; return good('emsc', ctx.now().toISOString()); });
    const f = await feed();
    const first = await f.get('/api/data/emsc');
    expect(first.status).toBe(200);
    expect(first.headers.get(TTL_HEADER)).toBe('60');
    const body = (await first.json()) as ModuleSnapshot;
    expect(body.status).toBe('live');
    expect(body.fetchedAt).toBe('2026-09-11T10:00:00.000Z');
    f.at(NOW + 20_000);
    const second = await f.get('/api/data/emsc');
    expect(second.headers.get(TTL_HEADER)).toBe('40');
    expect(calls).toBe(1);
    // Past the ttl the module is fetched again.
    f.at(NOW + 61_000);
    await f.get('/api/data/emsc');
    expect(calls).toBe(2);
  });

  it('404s an unknown module and the removed hak and prekidi', async () => {
    const f = await feed();
    for (const id of ['nepostojeci', 'hak', 'prekidi']) {
      const response = await f.get(`/api/data/${id}`);
      expect(response.status, id).toBe(404);
      expect(response.headers.get(TTL_HEADER)).toBe('0');
    }
  });

  it('an upstream hang past 3 s: the last-good copy with stale:true and x-kajima-ttl 60, the refresh finishing behind it', async () => {
    setFetcherForTest('prometnice', async (ctx) => good('prometnice', ctx.now().toISOString()));
    const f = await feed();
    await f.get('/api/data/prometnice');
    f.at(NOW + 200_000); // past the 180 s ttl, inside the 1800 s maxStale
    const hang = hanging('prometnice');
    const started = Date.now();
    const response = await f.get('/api/data/prometnice');
    const waited = Date.now() - started;
    expect(waited).toBeGreaterThanOrEqual(2900);
    expect(waited).toBeLessThan(10_000);
    expect(response.headers.get(TTL_HEADER)).toBe('60');
    const stale = (await response.json()) as ModuleSnapshot;
    expect(stale.stale).toBe(true);
    expect(stale.status).toBe('stale');
    expect(stale.fetchedAt).toBe('2026-09-11T10:00:00.000Z');
    expect(stale.items).toHaveLength(1);
    // The refresh lands in the background; the next request gets it without a second upstream call.
    // Released inside the object: in production the upstream answers in the object's own context.
    await f.inside(() => hang.release());
    await vi.waitFor(async () => {
      const next = (await (await f.get('/api/data/prometnice')).json()) as ModuleSnapshot;
      expect(next.status).toBe('live');
      expect(next.items).toHaveLength(2);
    });
    expect(hang.calls).toBe(1);
  }, 20_000);

  it('two concurrent misses make one upstream fetch', async () => {
    const hang = hanging('dhmz-cap');
    const f = await feed();
    const both = Promise.all([f.get('/api/data/dhmz-cap'), f.get('/api/data/dhmz-cap')]);
    await vi.waitFor(() => expect(hang.calls).toBe(1));
    await f.inside(() => hang.release());
    const responses = await both;
    expect(hang.calls).toBe(1);
    for (const response of responses) expect(((await response.json()) as ModuleSnapshot).items).toHaveLength(2);
  });

  it('with no last-good copy waits for the refresh, and a failed one is down with its attribution, kept 60 s', async () => {
    let calls = 0;
    setFetcherForTest('dhmz-cap', async () => { calls += 1; throw new Error('upstream 500'); });
    const f = await feed();
    const response = await f.get('/api/data/dhmz-cap');
    expect(response.headers.get(TTL_HEADER)).toBe('60');
    const down = (await response.json()) as ModuleSnapshot;
    expect(down.status).toBe('down');
    expect(down.items).toEqual([]);
    expect(down.attribution).toEqual(MODULES['dhmz-cap'].attribution);
    await f.get('/api/data/dhmz-cap');
    expect(calls).toBe(1);
  });

  it('serves the last-good copy as stale inside maxStale after a failure, and down past it', async () => {
    setFetcherForTest('prometnice', async (ctx) => good('prometnice', ctx.now().toISOString()));
    const f = await feed();
    await f.get('/api/data/prometnice');
    setFetcherForTest('prometnice', async () => { throw new Error('upstream 503'); });
    f.at(NOW + 600_000);
    const stale = (await (await f.get('/api/data/prometnice')).json()) as ModuleSnapshot;
    expect(stale.status).toBe('stale');
    expect(stale.staleSince).toBe('2026-09-11T10:00:00.000Z');
    expect(stale.stale).toBeUndefined();
    expect(stale.items).toHaveLength(1);
    f.at(NOW + 4_000_000); // past 1800 s
    const down = (await (await f.get('/api/data/prometnice')).json()) as ModuleSnapshot;
    expect(down.status).toBe('down');
  });

  it('keeps partial subsource metadata, a short ttl, and the good source when everything fails later', async () => {
    const NOW_ISO = new Date(NOW).toISOString();
    setFetcherForTest('dogadanja', async () => ({
      ...good('dogadanja', NOW_ISO),
      sources: {
        kulturpunkt: { status: 'live', itemCount: 1, totalItems: 1, fetchedAt: NOW_ISO },
        skupstina: { status: 'down', itemCount: 0 },
      },
      coverage: { shown: 1, limited: true },
    }));
    const f = await feed();
    const response = await f.get('/api/data/dogadanja');
    expect(response.headers.get(TTL_HEADER)).toBe('60');
    const partial = (await response.json()) as ModuleSnapshot;
    expect(partial.status).toBe('stale');
    expect(partial.sources?.skupstina.status).toBe('down');
    setFetcherForTest('dogadanja', async () => { throw new Error('all down'); });
    f.at(NOW + 120_000);
    const fallback = (await (await f.get('/api/data/dogadanja')).json()) as ModuleSnapshot;
    expect(fallback.status).toBe('stale');
    expect(fallback.items).toEqual(partial.items);
    expect(fallback.sources?.kulturpunkt.status).toBe('stale');
    expect(fallback.sources?.skupstina.status).toBe('down');
  });
});

describe('source observation integrity', () => {
  it('does not serve a live weather cache entry past the observation-age boundary', async () => {
    const observed = new Date(NOW - 3 * 3_600_000 + 30_000).toISOString();
    setFetcherForTest('dhmz-now', async ctx => ({ ...good('dhmz-now', ctx.now().toISOString()), sourceUpdatedAt: observed }));
    const f = await feed();
    const first = await f.get('/api/data/dhmz-now');
    expect(first.headers.get(TTL_HEADER)).toBe('30');
    expect(((await first.json()) as ModuleSnapshot).status).toBe('live');
    f.at(NOW + 29_999);
    const lastLive = await f.get('/api/data/dhmz-now');
    expect(lastLive.headers.get(TTL_HEADER)).toBe('0');
    expect(((await lastLive.json()) as ModuleSnapshot).status).toBe('live');
    f.at(NOW + 30_000);
    const aged = (await (await f.get('/api/data/dhmz-now')).json()) as ModuleSnapshot;
    expect(aged.status).toBe('stale');
    expect(aged.fetchedAt).toBe(new Date(NOW).toISOString());
  });

  it('does not serve a cached observation as live if the clock goes back before it', async () => {
    const observed = new Date(NOW).toISOString();
    setFetcherForTest('dhmz-now', async ctx => ({ ...good('dhmz-now', ctx.now().toISOString()), sourceUpdatedAt: observed }));
    const f = await feed();
    expect(((await (await f.get('/api/data/dhmz-now')).json()) as ModuleSnapshot).status).toBe('live');
    f.at(NOW - 1);
    expect(((await (await f.get('/api/data/dhmz-now')).json()) as ModuleSnapshot).status).toBe('down');
  });

  it('frozen successful downloads cannot extend last-good weather indefinitely, including after restart', async () => {
    const observed = new Date(NOW - 3 * 3_600_000 + 60_000).toISOString();
    setFetcherForTest('dhmz-now', async ctx => ({ ...good('dhmz-now', ctx.now().toISOString()), sourceUpdatedAt: observed }));
    const f = await feed();
    await f.get('/api/data/dhmz-now');
    for (const seconds of [61, 122, 183]) {
      f.at(NOW + seconds * 1000);
      const stale = (await (await f.get('/api/data/dhmz-now')).json()) as ModuleSnapshot;
      expect(stale.status).toBe('stale');
      expect(stale.fetchedAt).toBe(new Date(NOW).toISOString());
    }
    const restarted = await f.inside(async (_instance, state) => {
      const { FeedDO: Class } = await import('../../worker/do/feed-do');
      const fresh = new Class(state, testEnv);
      fresh.now = () => new Date(NOW + 300_000);
      return (await (await fresh.fetch(new Request(`${FEED_ORIGIN}/api/data/dhmz-now`))).json()) as ModuleSnapshot;
    });
    expect(restarted.status).toBe('stale');
    expect(restarted.fetchedAt).toBe(new Date(NOW).toISOString());
    f.at(NOW + 7_201_000);
    expect(((await (await f.get('/api/data/dhmz-now')).json()) as ModuleSnapshot).status).toBe('down');
    setFetcherForTest('dhmz-now', async ctx => good('dhmz-now', ctx.now().toISOString()));
    f.at(NOW + 7_262_000);
    expect(((await (await f.get('/api/data/dhmz-now')).json()) as ModuleSnapshot).status).toBe('live');
  });

  it('keeps both timestamps when the real DHMZ fetcher downloads the same XML after cutoff', async () => {
    const f = await feed(Date.parse('2026-09-11T12:59:30Z'));
    let upstream = 0;
    await f.inside(instance => {
      instance.moduleContext = () => ({ now: () => instance.now(), fetch: async () => {
        upstream += 1;
        return new Response(observationXml);
      } });
    });
    const get = async () => (await (await f.get('/api/data/dhmz-now')).json()) as ModuleSnapshot;
    expect(await get()).toMatchObject({ status: 'live', fetchedAt: '2026-09-11T12:59:30.000Z', sourceUpdatedAt: '2026-09-11T10:00:00.000Z' });
    f.at(Date.parse('2026-09-11T13:00:00Z'));
    const held = await get();
    expect(upstream).toBe(2);
    expect(held).toMatchObject({ status: 'stale', fetchedAt: '2026-09-11T12:59:30.000Z', sourceUpdatedAt: '2026-09-11T10:00:00.000Z' });
    expect(held.items[0]?.at).toBe('2026-09-11T10:00:00.000Z');
  });

  it.each([undefined, 'not-a-time', '2026-09-12T10:00:00Z'])('cold invalid weather observation %s is down, not live', async sourceUpdatedAt => {
    setFetcherForTest('dhmz-now', async ctx => ({ ...good('dhmz-now', ctx.now().toISOString()), sourceUpdatedAt }));
    const f = await feed();
    expect(((await (await f.get('/api/data/dhmz-now')).json()) as ModuleSnapshot).status).toBe('down');
  });

  it('does not serve a persisted pre-gate weather copy already stale when downloaded', async () => {
    const observed = new Date(NOW - 4 * 3_600_000).toISOString();
    const f = await feed();
    const carried = { ...good('dhmz-now', new Date(NOW).toISOString()), sourceUpdatedAt: observed, status: 'live' };
    setFetcherForTest('dhmz-now', async () => { throw new Error('upstream unavailable'); });
    const restarted = await f.inside(async (_instance, state) => {
      state.storage.sql.exec('INSERT INTO snapshot (module, fetched_at, body) VALUES (?, ?, ?)', 'dhmz-now', NOW, JSON.stringify(carried));
      const { FeedDO: Class } = await import('../../worker/do/feed-do');
      const fresh = new Class(state, testEnv);
      fresh.now = () => new Date(NOW + 300_000);
      return (await (await fresh.fetch(new Request(`${FEED_ORIGIN}/api/data/dhmz-now`))).json()) as ModuleSnapshot;
    });
    expect(restarted.status).toBe('down');
    expect(restarted.items).toEqual([]);
  });

  it('an HTTP-200 non-CAP response preserves last-good warnings as stale and a cold failure as down', async () => {
    let body = '<alert xmlns="urn:oasis:names:tc:emergency:cap:1.2"><identifier>valid</identifier><sender>https://meteo.hr</sender><sent>2026-09-11T10:00:00Z</sent><status>Actual</status><msgType>Alert</msgType><scope>Public</scope><info><language>hr</language><event>Kiša</event><severity>Severe</severity><area><areaDesc>Zagrebačka regija</areaDesc></area></info></alert>';
    setFetcherForTest('dhmz-cap', async ctx => {
      const payload = await fetchDhmzCap({ now: ctx.now, fetch: async () => new Response(body) });
      return { ...good('dhmz-cap', ctx.now().toISOString()), ...payload, items: payload.items.map(item => ({ ...item, module: 'dhmz-cap' as const, tier: 'open' as const })) };
    });
    const f = await feed();
    expect(((await (await f.get('/api/data/dhmz-cap')).json()) as ModuleSnapshot).items[0].title).toBe('Kiša');
    body = '<html><body>Temporary maintenance</body></html>';
    f.at(NOW + (MODULES['dhmz-cap'].ttl + 1) * 1000);
    const stale = (await (await f.get('/api/data/dhmz-cap')).json()) as ModuleSnapshot;
    expect(stale.status).toBe('stale');
    expect(stale.items[0].title).toBe('Kiša');
    const cold = await feed();
    expect(((await (await cold.get('/api/data/dhmz-cap')).json()) as ModuleSnapshot).status).toBe('down');
  });
});

describe('last-good copies', () => {
  it('survive the object: a new instance on the same storage serves the table row as stale', async () => {
    setFetcherForTest('glasnik', async (ctx) => good('glasnik', ctx.now().toISOString()));
    const f = await feed();
    await f.get('/api/data/glasnik');
    setFetcherForTest('glasnik', async () => { throw new Error('gateway down'); });
    const restarted = await f.inside(async (_instance, state) => {
      const { FeedDO: Class } = await import('../../worker/do/feed-do');
      const fresh = new Class(state, testEnv);
      fresh.now = () => new Date(NOW + 7_200_000);
      return (await (await fresh.fetch(new Request(`${FEED_ORIGIN}/api/data/glasnik`))).json()) as ModuleSnapshot;
    });
    expect(restarted.status).toBe('stale');
    expect(restarted.fetchedAt).toBe('2026-09-11T10:00:00.000Z');
    expect(restarted.items).toHaveLength(1);
  });

  it('a body over 1.5 MB goes to R2 and the table keeps the key; a restart reads it back', async () => {
    const items = 9000;
    setFetcherForTest('kultura-zg', async (ctx) => {
      const snapshot = good('kultura-zg', ctx.now().toISOString(), items);
      return { ...snapshot, items: snapshot.items.map((item) => ({ ...item, summary: 'x'.repeat(200) })) };
    });
    const f = await feed();
    await f.get('/api/data/kultura-zg');
    const row = await f.inside((instance, state) => {
      expect(instance.r2Puts).toBe(1);
      return state.storage.sql.exec<{ body: string }>('SELECT body FROM snapshot WHERE module = ?', 'kultura-zg').one();
    });
    expect(row.body).toBe(`r2:${r2LastGoodKey('kultura-zg')}`);
    const object = await testEnv.MAPS!.get(r2LastGoodKey('kultura-zg'));
    expect(new TextEncoder().encode(await object!.text()).byteLength).toBeGreaterThan(R2_BODY_BYTES);
    setFetcherForTest('kultura-zg', async () => { throw new Error('down'); });
    const restarted = await f.inside(async (_instance, state) => {
      const { FeedDO: Class } = await import('../../worker/do/feed-do');
      const fresh = new Class(state, testEnv);
      fresh.now = () => new Date(NOW + 7_200_000);
      return (await (await fresh.fetch(new Request(`${FEED_ORIGIN}/api/data/kultura-zg`))).json()) as ModuleSnapshot;
    });
    expect(restarted.status).toBe('stale');
    expect(restarted.items).toHaveLength(items);
  });

  it('a minute-by-minute module writes its row at most once per ten minutes', async () => {
    setFetcherForTest('emsc', async (ctx) => good('emsc', ctx.now().toISOString()));
    const f = await feed();
    for (let minute = 0; minute < 12; minute += 1) {
      f.at(NOW + minute * 61_000);
      await f.get('/api/data/emsc');
    }
    const fetchedAt = await f.inside((_instance, state) =>
      state.storage.sql.exec<{ fetched_at: number }>('SELECT fetched_at FROM snapshot WHERE module = ?', 'emsc').one().fetched_at);
    // Written at minute 0 and again at the first refresh ten minutes on (minute 10, 610 s).
    expect(fetchedAt).toBe(NOW + 10 * 61_000);
  });
});

describe('source_fetch counters', () => {
  it('count every refresh by outcome and go to MetricsDO once, at the top of the next hour', async () => {
    setFetcherForTest('emsc', async (ctx) => good('emsc', ctx.now().toISOString()));
    setFetcherForTest('dhmz-cap', async () => { throw new Error('down'); });
    const f = await feed();
    await f.get('/api/data/emsc');
    await f.get('/api/data/dhmz-cap');
    const { rows, alarm } = await f.inside(async (instance, state) => ({ rows: instance.countersForTest(), alarm: await state.storage.getAlarm() }));
    expect(rows.map(({ event, dim1, dim2, count }) => [event, dim1, dim2, count]).sort()).toEqual([
      ['source_fetch', 'dhmz-cap', 'error', 1],
      ['source_fetch', 'emsc', 'ok', 1],
    ]);
    expect(rows[0]).toMatchObject({ day: '2026-09-11', hour: 12 });
    // Thirty seconds into the next hour, or a minute from the wall clock when the object's clock is behind it.
    expect(alarm).toBeGreaterThan(Date.now());
    const sent = await f.inside(async (instance) => {
      const batches: unknown[][] = [];
      vi.spyOn(instance as unknown as { sendCounters: (rows: unknown[]) => Promise<void> }, 'sendCounters')
        .mockImplementation(async (batch) => { batches.push(batch); });
      instance.now = () => new Date(Date.parse('2026-09-11T11:00:30.000Z'));
      await instance.alarm();
      return { batches, left: instance.countersForTest() };
    });
    expect(sent.batches).toHaveLength(1);
    expect(sent.batches[0]).toHaveLength(2);
    expect(sent.left).toEqual([]);
  });
});

// A4 (R-TE4, R-TE5): zet-rt is the twin's. FeedDO keeps it until the twin's next
// tick and never writes it to its table.
describe('the twin-fed zet-rt module', () => {
  // A day ahead of the real clock, so the alarms the twin arms never fire on their own.
  const T = Math.floor(Date.now() / 1000) + 86_400;
  afterEach(() => {
    setTwinUpstreamForTest(null);
    setTwinIndexSourceForTest(null);
  });

  it('serves the twin payload until the next tick, live, and never persists it', async () => {
    const nowMs = T * 1000 + 2_000;
    setTwinIndexSourceForTest(async () => null);
    setTwinUpstreamForTest(async () => new Response(frame(T, [v('a', T - 5, 15.97, 45.81, 't6', '6')]), { status: 200, headers: { etag: 'W/"feed-do"' } }));
    await runInDurableObject(twinStub(testEnv), (instance: TwinDO) => {
      instance.forgetForTest();
      const clock = vi.spyOn(instance, 'now').mockReturnValue(nowMs - 10_000);
      instance.setAcquisition(true);
      clock.mockReturnValue(nowMs);
    });
    const f = await feed(nowMs);
    const response = await f.get('/api/data/zet-rt');
    const snapshot = (await response.json()) as ModuleSnapshot;
    expect(snapshot.status).toBe('live');
    expect(snapshot.sources?.zet.status).toBe('live');
    expect(snapshot.items.some((item) => item.id === 'vehicle:a')).toBe(true);
    // Until the twin's own next wake on its phased poll grid (worker/twin/poll.ts), never past one tick and its cushion.
    const ttl = Number(response.headers.get(TTL_HEADER));
    expect(ttl).toBe(Math.ceil((Date.parse(snapshot.validUntil!) - nowMs) / 1000));
    expect(ttl).toBeGreaterThanOrEqual(1);
    expect(ttl).toBeLessThanOrEqual(Math.ceil((FEED_TICK_MS + TICK_CUSHION_MS) / 1000));
    const rows = await f.inside((_instance, state) => state.storage.sql.exec('SELECT module FROM snapshot').toArray());
    expect(rows).toEqual([]);
  });
});

describe('GET /api/radar/zagreb.png', () => {
  async function composite(): Promise<Uint8Array> {
    const [width, height] = CALIBRATION.imageSize;
    const data = new Uint8Array(width * height * 3).fill(0xd6);
    const [x0, y0] = CALIBRATION.inset.rect;
    data.set([255, 0, 0], (y0 * width + x0) * 3);
    return encodePng({ width, height, data });
  }
  async function radar(fetchImpl: () => Promise<Response>) {
    resetRadarMemo();
    const f = await feed();
    const fetch = vi.fn(fetchImpl);
    await f.inside((instance) => { instance.radarContext = () => ({ now: () => instance.now(), fetch }); });
    return { f, fetch };
  }

  it('serves the crop with the DHMZ credit, five minutes at most, and makes it once', async () => {
    const body = await composite();
    const { f, fetch } = await radar(async () => new Response(body, { headers: { 'last-modified': new Date(NOW - 4 * 60_000).toUTCString() } }));
    const response = await f.get('/api/radar/zagreb.png');
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('image/png');
    expect(response.headers.get('x-attribution')).toBe('Izvor: DHMZ');
    expect(response.headers.get(TTL_HEADER)).toBe('300');
    const crop = await decodePng(new Uint8Array(await response.arrayBuffer()));
    expect([crop.width, crop.height]).toEqual([120, 120]);
    f.at(NOW + 100_000);
    const again = await f.get('/api/radar/zagreb.png');
    expect(again.headers.get(TTL_HEADER)).toBe('200');
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('never keeps a crop past the composite\'s thirty minutes, and answers 503 for an old one', async () => {
    const body = await composite();
    const near = await radar(async () => new Response(body, { headers: { 'last-modified': new Date(NOW - 29 * 60_000).toUTCString() } }));
    expect((await near.f.get('/api/radar/zagreb.png')).headers.get(TTL_HEADER)).toBe('60');
    const old = await radar(async () => new Response(body, { headers: { 'last-modified': new Date(NOW - 31 * 60_000).toUTCString() } }));
    const response = await old.f.get('/api/radar/zagreb.png');
    expect(response.status).toBe(503);
    expect(response.headers.get(TTL_HEADER)).toBe('0');
    expect(response.headers.get('cache-control')).toBe('no-store');
  });
});

describe('GET /api/city/live and /api/city/air', () => {
  it('reads the four live sources once, keeps the answer until the soonest is due, and caches pollutants per station', async () => {
    const f = await feed();
    const urls: string[] = [];
    const agents = new Set<string>();
    await f.inside((instance) => {
      instance.cityFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        urls.push(String(input));
        agents.add(new Headers(init?.headers).get('user-agent') ?? '');
        if (String(input).includes('tvari')) return Response.json([['NO₂', 12, 1]]);
        throw new Error('offline');
      }) as typeof fetch;
    });
    const live = await f.get('/api/city/live');
    expect(live.status).toBe(200);
    expect(live.headers.get(TTL_HEADER)).toBe('60');
    const body = (await live.json()) as { sources: { status: string }[] };
    expect(body.sources.every((source) => source.status === 'down')).toBe(true);
    const calls = urls.length;
    await f.get('/api/city/live');
    expect(urls.length).toBe(calls);

    const air = await f.get('/api/city/air?station=155');
    expect(air.headers.get(TTL_HEADER)).toBe('600');
    expect(await air.json()).toEqual({ pollutants: [{ name: 'NO₂', value: 12, index: 1 }] });
    await f.get('/api/city/air?station=155');
    expect(urls.filter((url) => url.includes('tvari'))).toHaveLength(1);
    expect((await f.get('/api/city/air?station=x')).status).toBe(400);
    const { SITE } = await import('../../shared/site');
    expect([...agents]).toEqual([SITE.userAgent]);
  });
});

describe('/open through FeedDO', () => {
  it('renders an open module from the object\'s own cache with its dataset ttl', async () => {
    setFetcherForTest('dhmz-cap', async (ctx) => good('dhmz-cap', ctx.now().toISOString()));
    const f = await feed();
    const response = await f.get('/open/dhmz-cap.json');
    expect(response.status).toBe(200);
    expect(response.headers.get(TTL_HEADER)).toBe('300');
    expect(((await response.json()) as ModuleSnapshot).module).toBe('dhmz-cap');
    const catalogue = await f.get('/open/catalog.json');
    expect(catalogue.headers.get(TTL_HEADER)).toBe('3600');
    const missing = await f.get('/open/zet-rt.json');
    expect(missing.status).toBe(404);
    expect(missing.headers.get(TTL_HEADER)).toBe('0');
  });
});
