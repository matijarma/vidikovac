import { env, SELF, runInDurableObject } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../../worker/env';
import { twinStub, type TwinDO } from '../../worker/do/twin-do';
import { BASELINE_KEY, BASELINE_MARKER_KEY, activateLearningBaseline, kvMarker, parseBaselineIdentity } from '../../worker/twin/learning-baseline';
import { emptyState, type TwinState } from '../../worker/twin/state';
import { serializeState } from '../../worker/twin/persist';
import type { SnapshotReceipt } from '../../worker/recovery/receipt';
import { setTwinIndexSourceForTest, setTwinNetworkSourceForTest, setTwinUpstreamForTest } from '../../worker/twin/seams';
import { corridorIndex } from '../twin/engine-fixture';
import { frame } from '../twin/frames';
import { corridorSpec, lonLatOf, syntheticNetwork } from '../motion/synthetic-network';

// Fault injection around the learning-baseline activation (review finding
// A1). A failure must leave either the untouched legacy world or a fully
// adopted epoch; a warm object must never flush legacy evidence into the
// tables an activation cleared.
const e = env as unknown as Env;
const base = '/api/admin/recovery/snapshots';
function call(path: string, id?: string, body: unknown = {}) {
  return SELF.fetch('https://vidikovac.test' + path, { method: 'POST', headers: {
    'x-e2e-admin-bypass': String(e.E2E_ADMIN_BYPASS), 'content-type': 'application/json', ...(id ? { 'idempotency-key': id } : {}),
  }, body: JSON.stringify(body) });
}
async function snapshot(): Promise<SnapshotReceipt> {
  const id = crypto.randomUUID();
  expect((await call(base, id)).status).toBe(202);
  let receipt: SnapshotReceipt | undefined;
  for (let i = 0; i < 100 && !receipt; i++) {
    const response = await call(`${base}/${id}/step`);
    const body = await response.json() as { exported: boolean; receipt?: SnapshotReceipt };
    expect(response.status, JSON.stringify(body)).toBe(200);
    if (body.exported) receipt = body.receipt;
  }
  for (let i = 0; i < 100; i++) {
    const response = await call(`${base}/${id}/verify`, undefined, { receipt });
    const body = await response.json() as { verified: boolean };
    expect(response.status, JSON.stringify(body)).toBe(200);
    if (body.verified) return receipt!;
  }
  throw new Error('verification-did-not-finish');
}

type Warm = { state: TwinState; learned: { stops: Record<string, number[]> }; flushLearnedIfDue(state: TwinState, now: number): boolean };
const rows = (ctx: DurableObjectState, query: string, ...args: (string | number)[]) => ctx.storage.sql.exec(query, ...args).toArray();

afterEach(() => {
  setTwinUpstreamForTest(null);
  setTwinIndexSourceForTest(null);
  setTwinNetworkSourceForTest(null);
});

describe('learning-baseline activation under faults', () => {
  it('a failing key-value marker write leaves the legacy world untouched; the same-key retry then adopts fully, and a retry repairs a lost marker', async () => {
    const now = Date.now();
    await runInDurableObject(twinStub(e), (instance: TwinDO, ctx) => {
      const saved = emptyState();
      saved.tickAtMs = now - 1000;
      saved.pendingLearned.stops['legacy|1|0'] = [7];
      ctx.storage.sql.exec('INSERT INTO state VALUES (?, NULL, NULL, ?)', saved.tickAtMs, serializeState(saved));
      ctx.storage.sql.exec("INSERT INTO stop_dwell VALUES ('legacy', 1, 0, '[3]', 3)");
      ctx.storage.sql.exec("INSERT OR REPLACE INTO meta VALUES ('learn_flushed_at', ?)", String(now - 120_000));
      // The in-memory fields a restore populates in a warm object.
      const warm = instance as unknown as Warm;
      warm.state = saved;
      warm.learned.stops['legacy|1|0'] = [10];
    });
    const receipt = await snapshot();
    const key = crypto.randomUUID();
    await runInDurableObject(twinStub(e), async (instance: TwinDO, ctx) => {
      const kv = ctx.storage.kv;
      const originalPut = kv.put.bind(kv);
      const spy = vi.spyOn(kv, 'put').mockImplementation((name, value) => {
        if (name === BASELINE_MARKER_KEY) throw new Error('injected KV write failure');
        originalPut(name, value);
      });
      try {
        expect(await instance.activateLearningBaseline(receipt, key)).toEqual({ ok: false, error: 'baseline-activation-failed' });
      } finally { spy.mockRestore(); }
      // Entirely the legacy world: nothing committed, nothing adopted.
      expect(rows(ctx, 'SELECT * FROM meta WHERE key = ?', BASELINE_KEY)).toHaveLength(0);
      for (const table of ['learning_epochs', 'learning_quarantines', 'legacy_learning_state', 'legacy_learning_stop_dwell']) expect(rows(ctx, `SELECT * FROM ${table}`)).toHaveLength(0);
      expect(rows(ctx, 'SELECT stop FROM stop_dwell')).toEqual([{ stop: 'legacy' }]);
      expect(kv.get(BASELINE_MARKER_KEY)).toBeUndefined();
      expect(instance.learningBaseline()).toEqual({ status: 'legacy' });
      const warm = instance as unknown as Warm;
      expect(warm.state.pendingLearned.stops['legacy|1|0']).toEqual([7]);
      // Legacy learning goes on as before the attempt (a legitimate flush).
      warm.flushLearnedIfDue(warm.state, now + 120_000);
      expect(rows(ctx, 'SELECT stop FROM stop_dwell')).toEqual([{ stop: 'legacy' }]);

      // The same key, the marker write working: a complete activation.
      const retry = await instance.activateLearningBaseline(receipt, key);
      expect(retry).toMatchObject({ ok: true, value: { created: true, epoch: 1 } });
      expect(rows(ctx, 'SELECT * FROM stop_dwell')).toHaveLength(0);
      expect(rows(ctx, 'SELECT stop FROM legacy_learning_stop_dwell')).toEqual([{ stop: 'legacy' }]);
      expect(parseBaselineIdentity(kv.get(BASELINE_MARKER_KEY))).toMatchObject({ epoch: 1, requestKey: key });
      expect(instance.learningBaseline()).toMatchObject({ status: 'active', epoch: 1 });
      expect(warm.state.pendingLearned.stops).toEqual({});
      expect(warm.state.learningEpoch).toBe(1);
      expect(warm.learned.stops).toEqual({});
      // No legacy flush is possible any more.
      warm.flushLearnedIfDue(warm.state, now + 240_000);
      expect(rows(ctx, 'SELECT * FROM stop_dwell')).toHaveLength(0);

      // A marker lost later is repaired by a same-key retry.
      kv.delete(BASELINE_MARKER_KEY);
      expect(await instance.activateLearningBaseline(receipt, key)).toMatchObject({ ok: true, value: { created: false, epoch: 1 } });
      expect(parseBaselineIdentity(kv.get(BASELINE_MARKER_KEY))).toEqual(parseBaselineIdentity(rows(ctx, 'SELECT value FROM meta WHERE key = ?', BASELINE_KEY)[0]!.value));
    });
  }, 120_000);

  it('a warm object adopts an epoch committed behind its back before its next tick can flush its legacy minute', async () => {
    const NET = syntheticNetwork(corridorSpec());
    const T = Math.floor(Date.now() / 1000) + 86_400;
    const { lon, lat } = lonLatOf({ x: 100, y: 0 });
    let header = T;
    setTwinIndexSourceForTest(async () => corridorIndex(NET, [{ tripId: 't1a', pathId: '1_0' }]));
    setTwinNetworkSourceForTest(async () => NET);
    setTwinUpstreamForTest(async () => new Response(frame(header, [{ vehicleId: 'v1', tripId: 't1a', routeId: '1', lon, lat, at: header }], []), { status: 200 }));
    const stub = twinStub(e, 'baseline-fault-warm');
    await runInDurableObject(stub, (instance: TwinDO) => { vi.spyOn(instance, 'now').mockReturnValue((T + 2) * 1000); });
    await stub.publish();
    await runInDurableObject(stub, (instance: TwinDO, ctx) => {
      // Legacy evidence in the warm object's memory only, and a flush due.
      const warm = instance as unknown as Warm;
      warm.state.pendingLearned.stops['legacy|1|0'] = [7];
      warm.learned.stops['legacy|1|0'] = [7];
      ctx.storage.sql.exec("INSERT OR REPLACE INTO meta VALUES ('learn_flushed_at', ?)", String((T - 120) * 1000));
      // The epoch commits in storage without this object adopting it.
      activateLearningBaseline(ctx.storage, kvMarker(ctx.storage), (T + 3) * 1000, { receipt: '{"fault":true}', requestKey: crypto.randomUUID() });
      expect(warm.state.learningEpoch).toBeUndefined();
      vi.spyOn(instance, 'now').mockReturnValue((T + 30) * 1000);
    });
    header = T + 20;
    const report = await stub.tick();
    expect(report.outcome).toBe('ok');
    await runInDurableObject(stub, (instance: TwinDO, ctx) => {
      const warm = instance as unknown as Warm;
      expect(instance.learningBaseline()).toMatchObject({ status: 'active', epoch: 1 });
      expect(rows(ctx, 'SELECT * FROM stop_dwell')).toHaveLength(0);
      expect(warm.learned.stops).toEqual({});
      const row = JSON.parse(rows(ctx, 'SELECT body FROM state ORDER BY tick_at DESC LIMIT 1')[0]!.body as string) as TwinState;
      expect(row.learningEpoch).toBe(1);
      expect(row.pendingLearned.stops).toEqual({});
      ctx.storage.deleteAlarm();
    });
  }, 60_000);
});
