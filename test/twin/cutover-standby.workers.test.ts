import { env, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';
import type { Env } from '../../worker/env';

const route = 'https://old.example.test';
const bindingNames = ['BeaconDO', 'RoomDO', 'IndexDO', 'MetricsDO', 'TwinDO', 'HistoryDO', 'CatalogueDO'] as const;

describe('OLD cutover standby', () => {
  it('serves a version receipt and refuses all other requests without touching a binding', async () => {
    const { default: worker } = await import('../../worker/cutover-standby');
    const env = new Proxy({ CF_VERSION_METADATA: { id: 'standby-v1' } }, {
      get(target, name) { if (name === 'CF_VERSION_METADATA') return target.CF_VERSION_METADATA; throw Error(`used ${String(name)} binding`); },
    }) as Env;
    const ctx = {} as ExecutionContext;
    expect(await (await worker.fetch(new Request(route + '/api/health'), env, ctx)).json()).toMatchObject({
      deploymentId: 'standby-v1', quiescent: true,
    });
    for (const path of ['/', '/api/admin/transit/raw/latest', '/api/admin/history/export', '/data/transit-release.json', '/maps/1.mvt']) {
      const response = await worker.fetch(new Request(route + path), env, ctx);
      expect(response.status).toBe(503);
      expect(response.headers.get('cache-control')).toBe('no-store');
    }
    await worker.scheduled({} as ScheduledController, env, ctx);
  });

  it('exports all existing class names, with idle alarms and no storage initialisation', async () => {
    const standby = await import('../../worker/cutover-standby');
    const bindings = env as unknown as Env;
    const ns = bindings.HISTORY_DO!;
    await runInDurableObject(ns.get(ns.idFromName('standby-test')), async (_active, ctx) => {
      const before = ctx.storage.sql.exec('SELECT name FROM sqlite_master ORDER BY name').toArray();
      expect(await ctx.storage.getAlarm()).toBeNull();
      for (const name of bindingNames) {
        const instance = new standby[name](ctx, bindings);
        await instance.alarm();
        const socket = { close: vi.fn() } as unknown as WebSocket;
        instance.webSocketMessage(socket, 'late frame');
        expect(socket.close).toHaveBeenCalledWith(1001, 'application paused');
      }
      expect(await ctx.storage.getAlarm()).toBeNull();
      expect(ctx.storage.sql.exec('SELECT name FROM sqlite_master ORDER BY name').toArray()).toEqual(before);
    });
  });
});
