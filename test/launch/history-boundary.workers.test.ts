import { env, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import type { Env } from '../../worker/env';
import worker from '../../worker/index';
import { historyStub, type HistoryDO } from '../../worker/do/history-do';
import { HistoryStore } from '../../worker/twin/history-archive';
import { delivery } from '../twin/history-delivery-fixture';
import { stopDwell } from '../twin/history-today-fixture';

type BoundaryEnv = Env & { HISTORY_CANONICAL_FROM?: string };
const BASE = env as unknown as BoundaryEnv;

async function configured(month: string, day: string, mode = 'live') {
  const stub = historyStub(BASE, month);
  await runInDurableObject(stub, (instance: HistoryDO) => {
    const target = instance as unknown as { env: BoundaryEnv };
    target.env = { ...target.env, DEPLOYMENT_MODE: mode, HISTORY_CANONICAL_FROM: day };
  });
  return stub;
}

const status = (stub: DurableObjectStub<HistoryDO>) => stub.fetch(new Request('https://h/api/admin/history/status'));

describe('canonical Zagreb history boundary', () => {
  it.each([undefined, '', '2026-02-30', '2026-13-01', '2026-12-10extra'])('cannot start producers with invalid/missing boundary %s', async (day) => {
    let calls = 0;
    const namespace = { idFromName: (name: string) => name, get: () => ({ ensureRunning: async () => { calls++; } }) } as unknown as DurableObjectNamespace;
    await worker.scheduled({ scheduledTime: Date.parse('2026-12-09T19:00:00Z'), cron: '*/10 * * * *' } as ScheduledController,
      { ...BASE, DEPLOYMENT_MODE: 'live', HISTORY_CANONICAL_FROM: day, TWIN_DO: namespace, CATALOGUE_DO: namespace, HISTORY_DO: namespace } as Env);
    expect(calls).toBe(0);
  });

  it.each([
    { month: '2026-12', day: '2026-12-10', before: '2026-12-09T22:00:00Z', after: '2026-12-09T23:00:00Z' },
    { month: '2026-03', day: '2026-03-29', before: '2026-03-28T22:00:00Z', after: '2026-03-28T23:00:00Z' },
  ])('keeps only canonical evidence after Zagreb midnight at $day', async ({ month, day, before, after }) => {
    const stub = await configured(month, day);
    for (const [sequence, clock] of [[1, before], [2, after]] as const) {
      const at = Date.parse(clock);
      expect((await stub.deliver(delivery(sequence, at, { cells: [stopDwell(at, 1, 2)] }))).accepted).toBe(true);
    }
    const rows = await runInDurableObject(stub, (_instance: HistoryDO, state) =>
      state.storage.sql.exec<{ bucket: number }>('SELECT bucket FROM "partition" ORDER BY bucket').toArray());
    expect(rows.map((row) => row.bucket)).toEqual([Date.parse(after)]);
    expect(await (await status(stub)).json()).toMatchObject({ floor: day, configuredFrom: day, partialDay: day });
  });

  it('initialises a lazily created later month with the same boundary', async () => {
    const stub = await configured('2027-01', '2026-12-10');
    const at = Date.parse('2027-01-10T08:00:00Z');
    expect((await stub.deliver(delivery(1, at, { cells: [stopDwell(at, 1, 2)] }))).accepted).toBe(true);
    expect(await (await status(stub)).json()).toMatchObject({ floor: '2026-12-10', configuredFrom: '2026-12-10' });
  });

  it('refuses to turn a floor request into deletion of existing own observations', async () => {
    const stub = await configured('2026-11', '2026-11-23', 'bootstrap');
    const at = Date.parse('2026-11-22T08:00:00Z');
    // A pre-bootstrap writer's actual SQLite state, not a mock of the guarded handler.
    await runInDurableObject(stub, (_instance: HistoryDO, state) => {
      new HistoryStore(state.storage).deliver(delivery(1, at, { cells: [stopDwell(at, 1, 2)] }), at);
    });
    const response = await stub.fetch(new Request('https://h/api/admin/history/floor?day=2026-11-23', { method: 'POST' }));
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: 'boundary requires empty shard' });
    expect(await runInDurableObject(stub, (_instance: HistoryDO, state) =>
      state.storage.sql.exec<{ n: number }>('SELECT count(*) AS n FROM "partition"').one().n)).toBe(1);
  });

  it('sets a separate target month before imports, and refuses a later boundary rewrite', async () => {
    const stub = await configured('2026-10', '2026-12-10', 'bootstrap');
    const request = () => new Request('https://h/api/admin/history/floor?day=2026-10-01&floor=2026-12-10', { method: 'POST' });
    expect(await (await stub.fetch(request())).json()).toEqual({ floor: '2026-12-10' });
    expect(await (await stub.fetch(request())).json()).toEqual({ floor: '2026-12-10' });
    const changed = await stub.fetch(new Request('https://h/api/admin/history/floor?day=2026-10-01&floor=2026-12-11', { method: 'POST' }));
    expect(changed.status).toBe(409);
    expect(await (await status(stub)).json()).toMatchObject({ floor: '2026-12-10' });
  });

  it('never exports a pre-boundary day as a new empty or complete day', async () => {
    const stub = await configured('2026-07', '2026-07-15');
    await runInDurableObject(stub, async (instance: HistoryDO) => {
      await expect(instance.exportDay('2026-07-14', Date.parse('2026-07-17T12:00:00Z')))
        .rejects.toThrow('history: day belongs to legacy');
    });
    expect(await BASE.RECORDINGS!.get('private/history/2026-07-14.jsonl.gz')).toBeNull();
  });

  it('keeps the activation day partial when its immutable export finishes', async () => {
    const stub = await configured('2026-08', '2026-08-12');
    const at = Date.parse('2026-08-12T12:00:00Z');
    expect((await stub.deliver(delivery(1, at, { cells: [stopDwell(at, 1, 2)] }))).accepted).toBe(true);
    await stub.exportDay('2026-08-12', Date.parse('2026-08-14T12:00:00Z'));
    const object = await BASE.RECORDINGS!.get('private/history/2026-08-12.jsonl.gz');
    expect(object).not.toBeNull();
    expect(object!.customMetadata).toMatchObject({ canonicalFrom: '2026-08-12', partialCollection: 'true' });
    expect(await (await status(stub)).json()).toMatchObject({ partialDay: '2026-08-12' });
    // Export retries stay immutable; the annotation cannot become a claim of a complete collection day.
    expect(await stub.exportDay('2026-08-12', Date.parse('2026-08-15T12:00:00Z'))).toBe(false);
    expect((await BASE.RECORDINGS!.head('private/history/2026-08-12.jsonl.gz'))!.customMetadata!.partialCollection).toBe('true');
  });
});
