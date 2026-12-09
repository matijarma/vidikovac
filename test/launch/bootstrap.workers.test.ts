import { env, runInDurableObject } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../../worker/env';
import worker from '../../worker/index';
import { twinStub, TwinDO } from '../../worker/do/twin-do';
import { catalogueStub } from '../../worker/do/catalogue-do';
import { cityResponse } from '../../worker/do/city-do';
import type { FeedDO } from '../../worker/do/feed-do';
import { historyStub, type HistoryDO } from '../../worker/do/history-do';
import { setTwinUpstreamForTest } from '../../worker/twin/seams';
import { emptyManifest, MANIFEST_KEY } from '../../worker/city/catalogue';
import { delivery } from '../twin/history-delivery-fixture';
import { stopDwell } from '../twin/history-today-fixture';
import type { MetricsDO } from '../../worker/metrics-do';
import { issueEngagementClaims, signEngagementToken } from '../../worker/engagement';

type LaunchEnv = Env & { DEPLOYMENT_MODE?: string };
const BASE = env as unknown as LaunchEnv;
let seq = 0;
afterEach(() => { setTwinUpstreamForTest(null); vi.restoreAllMocks(); });

// The real producer sees an independent environment: changing one object's mode
// cannot change another object's test or turn production auth into a test bypass.
function mode(instance: unknown, value: string | undefined) {
  const object = instance as { env: LaunchEnv };
  object.env = { ...object.env, DEPLOYMENT_MODE: value };
}

describe('production bootstrap barrier', () => {
  it.each([undefined, '', 'bootstrap', 'LIVE', 'invalid'])('does not dispatch producers from cron with mode %s', async (value) => {
    let calls = 0;
    const namespace = {
      idFromName: (name: string) => name,
      get: () => ({ ensureRunning: async () => { calls++; } }),
    } as unknown as DurableObjectNamespace;
    await worker.scheduled({ scheduledTime: Date.parse('2026-12-09T19:00:00Z'), cron: '*/10 * * * *' } as ScheduledController,
      { ...BASE, APP_ENV: undefined, DEPLOYMENT_MODE: value, TWIN_DO: namespace, HISTORY_DO: namespace, CATALOGUE_DO: namespace } as Env);
    expect(calls).toBe(0);
  });

  it('keeps the local test collector on a closed loopback source when no upstream seam is installed', async () => {
    // Even a late test alarm must never turn into an extra real ZET collector during recovery.
    const urls: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      urls.push(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      return new Response('no local replay', { status: 503 });
    });
    const twin = twinStub(BASE, `bootstrap-local-source-${++seq}`);
    await runInDurableObject(twin, (instance: TwinDO) => {
      vi.spyOn(instance, 'now').mockReturnValue(Date.parse('2030-01-01T00:00:05Z'));
      instance.setAcquisition(true);
    });
    await twin.tick();
    expect(urls).toEqual(['http://127.0.0.1:9/gtfs-rt-protobuf']);
  });

  it('cannot enable production acquisition without the OLD relay identity', async () => {
    const requests = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 503 }));
    const twin = twinStub(BASE, `relay-unconfigured-${++seq}`);
    await runInDurableObject(twin, (instance: TwinDO) => {
      const target = instance as unknown as { env: LaunchEnv };
      target.env = { ...target.env, APP_ENV: 'production', DEPLOYMENT_MODE: 'live' };
      vi.spyOn(instance, 'now').mockReturnValue(Date.parse('2030-01-01T00:00:05Z'));
    });
    expect(await twin.setAcquisition(true)).toEqual({ on: false });
    await twin.tick();
    expect(requests).not.toHaveBeenCalled();
  });

  it('keeps a cold public twin request, direct tick and queued alarm from acquiring or writing recordings', async () => {
    let requests = 0;
    setTwinUpstreamForTest(async () => { requests++; return new Response(null, { status: 304 }); });
    const twin = twinStub(BASE, `bootstrap-cold-${++seq}`);
    await runInDurableObject(twin, (instance: TwinDO) => { mode(instance, 'bootstrap'); });
    expect((await twin.publish()).items).toEqual([]);
    await twin.tick();
    await twin.ensureRunning();
    await runInDurableObject(twin, async (instance: TwinDO, state) => {
      await instance.alarm();
      expect(await state.storage.getAlarm()).toBeNull();
      expect(instance.countersForTest()).toEqual([]);
    });
    expect(requests).toBe(0);
    expect((await BASE.RECORDINGS!.list()).objects).toEqual([]);
  });

  it('does not revive acquisition merely because a fresh twin enters live mode', async () => {
    let requests = 0;
    setTwinUpstreamForTest(async () => { requests++; return new Response(null, { status: 304 }); });
    const twin = twinStub(BASE, `bootstrap-default-off-${++seq}`);
    await runInDurableObject(twin, (instance: TwinDO) => { mode(instance, 'live'); });
    await twin.publish();
    await twin.tick();
    expect(requests).toBe(0);
  });

  it('cannot queue an acquisition enable while bootstrap is closed', async () => {
    let requests = 0;
    setTwinUpstreamForTest(async () => { requests++; return new Response(null, { status: 304 }); });
    const twin = twinStub(BASE, `bootstrap-no-queued-enable-${++seq}`);
    await runInDurableObject(twin, (instance: TwinDO) => { mode(instance, 'bootstrap'); });
    expect(await twin.setAcquisition(true)).toEqual({ on: false });
    await runInDurableObject(twin, (instance: TwinDO) => { mode(instance, 'live'); });
    await twin.publish();
    expect(requests).toBe(0);
  });

  it('waits for the configured phase before the first enabled acquisition', async () => {
    let requests = 0;
    setTwinUpstreamForTest(async () => { requests++; return new Response(null, { status: 304 }); });
    const twin = twinStub(BASE, `bootstrap-phase-${++seq}`);
    let now = Date.parse('2030-01-01T00:00:01Z');
    await runInDurableObject(twin, (instance: TwinDO) => {
      mode(instance, 'live');
      vi.spyOn(instance, 'now').mockImplementation(() => now);
    });
    expect(await twin.setAcquisition(true)).toEqual({ on: true });
    await twin.publish();
    expect(requests).toBe(0);
    now += 4_000;
    await twin.tick();
    expect(requests).toBe(1);
  });

  it('keeps an already enabled cold instance on its first poll grid', async () => {
    let requests = 0;
    setTwinUpstreamForTest(async () => { requests++; return new Response(null, { status: 304 }); });
    const twin = twinStub(BASE, `bootstrap-cold-phase-${++seq}`);
    await runInDurableObject(twin, async (instance: TwinDO, state) => {
      mode(instance, 'live');
      instance.setAcquisition(true);
      let now = Date.parse('2030-01-01T00:00:01Z');
      vi.spyOn(TwinDO.prototype, 'now').mockImplementation(() => now);
      const cold = new TwinDO(state, (instance as unknown as { env: Env }).env);
      await cold.publish();
      expect(requests).toBe(0);
      now += 4_000;
      await cold.tick();
      expect(requests).toBe(1);
    });
  });

  it('restores the explicit acquisition switch from durable state in a fresh instance', async () => {
    let requests = 0;
    setTwinUpstreamForTest(async () => { requests++; return new Response(null, { status: 304 }); });
    const twin = twinStub(BASE, `bootstrap-restored-switch-${++seq}`);
    await runInDurableObject(twin, async (instance: TwinDO, state) => {
      mode(instance, 'live');
      const active = (instance as unknown as { env: Env }).env;
      instance.setAcquisition(true);
      const restoredOn = new TwinDO(state, active);
      vi.spyOn(restoredOn, 'now').mockReturnValue(Date.parse('2030-01-01T00:00:05Z'));
      await restoredOn.tick();
      expect(requests).toBe(1);
      instance.setAcquisition(false);
      const restoredOff = new TwinDO(state, active);
      vi.spyOn(restoredOff, 'now').mockReturnValue(Date.parse('2030-01-01T00:00:15Z'));
      await restoredOff.tick();
      expect(requests).toBe(1);
    });
  });

  it('serves staged city chunks without pulling through and writing a missing chunk in bootstrap', async () => {
    const body = '{"reference":[1]}';
    const hash = [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(body)))].map(b => b.toString(16).padStart(2, '0')).join('');
    const staged = 'd'.repeat(64);
    await BASE.MAPS!.put(`city/v1/chunks/${staged}.json`, 'staged bytes');
    const scoped = { ...BASE, DEPLOYMENT_MODE: 'bootstrap', LEGACY_ORIGIN: 'https://old.example.test' };
    const fetch = vi.fn(async () => new Response(body));
    const read = (id: string) => cityResponse(new Request(`https://new.example.test/api/city/chunks/${id}.json`), scoped, { fetch });
    expect(await (await read(staged)).text()).toBe('staged bytes');
    expect((await read(hash)).status).toBe(404);
    expect(await BASE.MAPS!.head(`city/v1/chunks/${hash}.json`)).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('blocks cold feed fetches and alarm writes in bootstrap', async () => {
    const ns = BASE.FEED_DO as DurableObjectNamespace<FeedDO>;
    const feed = ns.get(ns.idFromName(`bootstrap-feed-${++seq}`));
    const get = vi.fn(async () => { throw Error('external source must not be fetched'); });
    await runInDurableObject(feed, async (instance: FeedDO, state) => {
      mode(instance, 'bootstrap');
      instance.cityFetch = get;
      instance.moduleContext = () => ({ now: () => new Date(), fetch: get });
      instance.radarContext = () => ({ now: () => new Date(), fetch: get });
      const before = instance.rowsWritten;
      for (const path of ['/api/data/dhmz-radar', '/api/radar/zagreb.png', '/api/city/live', '/api/city/air?station=9', '/open/']) {
        const response = await instance.fetch(new Request(`https://new.example.test${path}`));
        expect(response.status).toBe(503);
        expect(response.headers.get('cache-control')).toBe('no-store');
      }
      await instance.alarm();
      expect(instance.rowsWritten).toBe(before);
      expect(await state.storage.getAlarm()).toBeNull();
      expect(get).not.toHaveBeenCalled();
    });
  });

  it('leaves the migrated catalogue untouched and never re-arms a paused alarm', async () => {
    const original = JSON.stringify(emptyManifest(Date.parse('2026-12-01T12:00:00Z')));
    await BASE.MAPS!.put(MANIFEST_KEY, original);
    const catalogue = catalogueStub(BASE)!;
    await runInDurableObject(catalogue, async (instance, state) => {
      mode(instance, 'bootstrap');
      // Only the external import is substituted; alarm ordering and R2 writes remain real.
      vi.spyOn(instance as unknown as { importSource(): Promise<unknown> }, 'importSource')
        .mockRejectedValue(new Error('source unavailable'));
      await instance.alarm();
      await instance.ensureRunning();
      expect(await state.storage.getAlarm()).toBeNull();
    });
    expect(await (await BASE.MAPS!.get(MANIFEST_KEY))!.text()).toBe(original);
  });

  it('refuses delivery during bootstrap without acknowledging or contaminating a legacy-import day', async () => {
    const history = historyStub(BASE, '2026-11');
    await runInDurableObject(history, (instance: HistoryDO) => { mode(instance, 'bootstrap'); });
    const at = Date.parse('2026-11-20T08:00:00Z');
    expect(await history.deliver(delivery(1, at, { cells: [stopDwell(at, 1, 2)] })))
      .toEqual({ accepted: false, duplicate: false });
    await runInDurableObject(history, async (instance: HistoryDO, state) => {
      await instance.alarm();
      expect(await state.storage.getAlarm()).toBeNull();
      expect(state.storage.sql.exec<{ n: number }>('SELECT count(*) AS n FROM "partition"').one().n).toBe(0);
      expect(state.storage.sql.exec<{ n: number }>('SELECT count(*) AS n FROM receipts').one().n).toBe(0);
    });
    expect((await BASE.RECORDINGS!.list({ prefix: 'private/history/' })).objects).toEqual([]);
  });

  it('does not ingest public engagement during bootstrap', async () => {
    const ns = BASE.METRICS_DO as DurableObjectNamespace<MetricsDO>;
    const metrics = ns.get(ns.idFromName(`bootstrap-engagement-${++seq}`));
    const at = Date.parse('2030-01-15T09:00:00Z');
    const token = await signEngagementToken(BASE, issueEngagementClaims('statistika', 'public', at));
    await runInDurableObject(metrics, (instance: MetricsDO) => {
      mode(instance, 'bootstrap');
      instance.clock = () => at + 11_000;
    });
    expect(await metrics.recordEngagement(token, 'visible')).toBe('unavailable');
    await runInDurableObject(metrics, async (_instance: MetricsDO, state) => {
      expect(state.storage.sql.exec<{ n: number }>('SELECT count(*) AS n FROM engagement_nonces').one().n).toBe(0);
      expect(state.storage.sql.exec<{ n: number }>('SELECT count(*) AS n FROM metrics_hourly').one().n).toBe(0);
      expect(await state.storage.getAlarm()).toBeNull();
    });
  });

  it('does not delete or re-arm existing engagement state in bootstrap', async () => {
    const ns = BASE.METRICS_DO as DurableObjectNamespace<MetricsDO>;
    const metrics = ns.get(ns.idFromName(`bootstrap-engagement-cleanup-${++seq}`));
    const at = Date.parse('2030-01-15T09:00:00Z');
    const token = await signEngagementToken(BASE, issueEngagementClaims('statistika', 'public', at));
    await runInDurableObject(metrics, (instance: MetricsDO) => {
      mode(instance, 'live');
      instance.clock = () => at + 11_000;
    });
    expect(await metrics.recordEngagement(token, 'visible')).toBe('recorded');
    await runInDurableObject(metrics, async (instance: MetricsDO, state) => {
      mode(instance, 'bootstrap');
      instance.clock = () => at + 86_400_000;
      await state.storage.deleteAlarm();
      await instance.alarm();
      expect(state.storage.sql.exec<{ n: number }>('SELECT count(*) AS n FROM engagement_nonces').one().n).toBe(1);
      expect(await state.storage.getAlarm()).toBeNull();
    });
  });

  it('pauses an existing history month before it can seal or export a day', async () => {
    const history = historyStub(BASE, '2026-10');
    const at = Date.parse('2026-10-20T08:00:00Z');
    await runInDurableObject(history, (instance: HistoryDO) => { mode(instance, 'live'); });
    expect((await history.deliver(delivery(1, at, { cells: [stopDwell(at, 1, 2)] }))).accepted).toBe(true);
    await runInDurableObject(history, async (instance: HistoryDO, state) => {
      await state.storage.deleteAlarm();
      mode(instance, 'bootstrap');
      expect(await instance.tick(Date.parse('2026-10-22T12:00:00Z'))).toEqual({ more: false, finalized: 0, exported: [] });
      await expect(instance.exportDay('2026-10-20', Date.parse('2026-10-22T12:00:00Z'))).rejects.toThrow('history: producers paused');
      await instance.ensureRunning();
      expect(await state.storage.getAlarm()).toBeNull();
      expect(state.storage.sql.exec<{ n: number }>('SELECT count(*) AS n FROM exports').one().n).toBe(0);
    });
    expect((await BASE.RECORDINGS!.list({ prefix: 'private/history/' })).objects).toEqual([]);
  });
});
