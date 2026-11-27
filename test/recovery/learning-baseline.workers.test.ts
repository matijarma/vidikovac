import { TRANSIT_TABLE_SPECS } from '../../worker/twin/transit-schema';
import { FORECAST_TABLE_SPECS } from '../../worker/twin/forecast-schema';
import { TransitHistoryStore, transitStreamKey } from '../../worker/twin/transit-history-store';
import { collectForecasts } from '../../worker/twin/forecast-store';
import { emptyState } from '../../worker/twin/state';
import { decodeFeed } from '../../worker/twin/feed-decode';
import { START, report, lookupOf } from '../motion/episode-fixture';
import { env, SELF, runInDurableObject } from 'cloudflare:test';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import type { Env } from '../../worker/env';
import { TwinDO, twinStub, type LearningBaselineActivation, type LearningBaselineStatus } from '../../worker/do/twin-do';
import { recoveryName } from '../../worker/recovery/access';
import { BASELINE_PATH, handleAuthorizedBaseline } from '../../worker/routes/learning-baseline';
import { BASELINE_KEY, BASELINE_MARKER_KEY, LEARNING_METHOD } from '../../worker/twin/learning-baseline';
import { setTwinIndexSourceForTest, setTwinNetworkSourceForTest, setTwinUpstreamForTest } from '../../worker/twin/seams';
import { binOf, edgeKey, emptyHistogram, stopKey } from '../../shared/motion/learn';
import { nodeKey } from '../../shared/motion/junction';
import { corridorIndex } from '../twin/engine-fixture';
import { frame } from '../twin/frames';
import { corridorSpec, lonLatOf, syntheticNetwork } from '../motion/synthetic-network';

// W2.1 end to end, on the production singletons and through the
// Access-gated routes: a real profile-3 snapshot is captured and verified,
// then the learning baseline is activated from its receipt. The tests in
// this file run in order on one storage (per-file isolation): first the
// refusals in the untouched pre-activation world, then the activation, then
// a restore of the pre-activation snapshot into the activated object.
const testEnv = env as unknown as Env;
const SNAPSHOTS = '/api/admin/recovery/snapshots';
const bypass = String(testEnv.E2E_ADMIN_BYPASS);
const NET = syntheticNetwork(corridorSpec());
const INDEX = corridorIndex(NET, [{ tripId: 't1a', pathId: '1_0' }]);
const T = Math.floor(Date.now() / 1000);

type Receipt = { version: 1; profileVersion: number; snapshotId: string; roots: { twin: string; metrics: string } };
interface SnapshotReply { snapshotId: string; exported: boolean; verified: boolean; receipt?: Receipt }

function call(path: string, options: { method?: string; key?: string; body?: unknown; raw?: string; auth?: boolean; origin?: string } = {}) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (options.auth !== false) headers['x-e2e-admin-bypass'] = bypass;
  if (options.key) headers['idempotency-key'] = options.key;
  if (options.origin) headers.origin = options.origin;
  const body = options.raw ?? (options.body !== undefined ? JSON.stringify(options.body) : undefined);
  return SELF.fetch('https://vidikovac.test' + path, { method: options.method ?? 'GET', headers, ...(body !== undefined ? { body } : {}) });
}
async function snapshot(verify: boolean): Promise<Receipt> {
  const id = crypto.randomUUID();
  expect((await call(SNAPSHOTS, { method: 'POST', key: id })).status).toBe(202);
  let reply: SnapshotReply | undefined;
  for (let i = 0; i < 300 && !reply?.exported; i++) {
    const response = await call(`${SNAPSHOTS}/${id}/step`, { method: 'POST' });
    reply = await response.json() as SnapshotReply;
    expect(response.status, JSON.stringify(reply)).toBe(200);
  }
  expect(reply?.receipt?.profileVersion).toBe(3);
  for (let i = 0; verify && i < 400 && !reply?.verified; i++) {
    const response = await call(`${SNAPSHOTS}/${id}/verify`, { method: 'POST', body: { receipt: reply!.receipt } });
    reply = await response.json() as SnapshotReply;
    expect(response.status, JSON.stringify(reply)).toBe(200);
  }
  if (verify) expect(reply?.verified).toBe(true);
  return reply!.receipt!;
}
const activate = (receipt: unknown, key: string) => call(BASELINE_PATH, { method: 'POST', key, body: { receipt } });

const live = () => twinStub(testEnv);
const count = (state: DurableObjectState, table: string) => state.storage.sql.exec<{ n: number }>(`SELECT count(*) AS n FROM ${table}`).one().n;
const liveRows = () => runInDurableObject(live(), (_i: TwinDO, state) => ({
  edges: count(state, 'edge_time'), stops: count(state, 'stop_dwell'), nodes: count(state, 'node_wait'), recent: count(state, 'stop_dwell_recent'),
}));
const memory = () => runInDurableObject(live(), (instance: TwinDO) => ({
  ...instance.learnedForTest(), junction: instance.junctionCellsForTest(), recent: Object.keys(instance.dwellRecentForTest()).length,
}));
const latestRow = () => runInDurableObject(live(), (_i: TwinDO, state) =>
  JSON.parse(state.storage.sql.exec<{ body: string }>('SELECT body FROM state ORDER BY tick_at DESC LIMIT 1').one().body) as {
    learningEpoch?: number; pendingLearned: Record<string, Record<string, unknown>>; dwellRecent: Record<string, unknown>;
  });

/** The legacy learner's evidence in every table and in the unflushed minute of the state row. */
async function seedLegacyEvidence(): Promise<void> {
  const hist = emptyHistogram();
  hist[binOf(40)] = 6;
  await runInDurableObject(live(), (_i: TwinDO, state) => {
    const sql = state.storage.sql;
    sql.exec('INSERT OR REPLACE INTO edge_time VALUES (?, ?, ?, ?, ?)', 0, 3, 0, JSON.stringify(hist), 6);
    sql.exec('INSERT OR REPLACE INTO stop_dwell VALUES (?, ?, ?, ?, ?)', 'A', 3, 0, JSON.stringify(hist), 6);
    sql.exec('INSERT OR REPLACE INTO node_wait VALUES (?, ?, ?, ?, ?, ?)', 1, 3, 0, JSON.stringify(hist), 6, 40);
    sql.exec('INSERT OR REPLACE INTO stop_dwell_recent VALUES (?, ?, ?)', 'A', T - 60, 35);
    const row = sql.exec<{ tick_at: number; body: string }>('SELECT tick_at, body FROM state ORDER BY tick_at DESC LIMIT 1').one();
    const body = JSON.parse(row.body) as Record<string, unknown>;
    body.pendingLearned = { edges: { [edgeKey(1, 3, 0)]: hist }, stops: { [stopKey('B', 3, 0)]: hist }, nodes: { [nodeKey(2, 3, 0)]: hist }, nodePasses: { [nodeKey(2, 3, 0)]: 9 } };
    body.dwellRecent = { B: [[T - 30, 44]] };
    sql.exec('UPDATE state SET body = ? WHERE tick_at = ?', JSON.stringify(body), row.tick_at);
  });
}

let preActivation: Receipt | null = null;
let activation: LearningBaselineActivation | null = null;

beforeEach(() => {
  setTwinIndexSourceForTest(async () => INDEX);
  setTwinNetworkSourceForTest(async () => NET);
  const { lon, lat } = lonLatOf({ x: 100, y: 0 });
  setTwinUpstreamForTest(async () => new Response(frame(T, [{ vehicleId: 'v1', tripId: 't1a', routeId: '1', lon, lat, at: T }], []), { status: 200, headers: { etag: 'W/"b1"' } }));
});
afterAll(async () => {
  // No alarm may outlive the seams and reach the real upstream.
  await runInDurableObject(live(), (_i: TwinDO, state) => state.storage.deleteAlarm());
  setTwinUpstreamForTest(null);
  setTwinIndexSourceForTest(null);
  setTwinNetworkSourceForTest(null);
});

describe('learning baseline activation (W2.1)', () => {
  it('learns as before until an activation, and refuses every activation that lacks a verified learning-profile receipt or a settled deployment', async () => {
    await live().publish();
    await seedLegacyEvidence();
    // A cold restore puts the legacy evidence into the warm learner, as in production.
    await runInDurableObject(live(), (instance: TwinDO) => instance.forgetForTest());
    await live().publish();
    const warm = await memory();
    expect(warm.stopKeys).toBe(2);
    expect(warm.junction).toEqual({ nodes: 2, passes: 2 });
    expect(warm.recent).toBe(2);
    expect((await latestRow())).not.toHaveProperty('learningEpoch');

    const key = crypto.randomUUID();
    for (const method of ['GET', 'POST']) expect((await call(BASELINE_PATH, { method, key, auth: false, body: method === 'POST' ? {} : undefined })).status).toBe(404);
    expect(await (await call(BASELINE_PATH)).json()).toEqual({ status: 'legacy' });
    expect((await call(BASELINE_PATH, { method: 'PUT', key, body: {} })).status).toBe(405);
    expect((await call(BASELINE_PATH, { method: 'POST', key, body: {}, origin: 'https://elsewhere.test' })).status).toBe(403);
    expect((await call(BASELINE_PATH, { method: 'POST', body: { receipt: {} } })).status).toBe(400); // no key
    expect((await call(BASELINE_PATH, { method: 'POST', key, raw: '{' })).status).toBe(400);
    expect((await call(BASELINE_PATH, { method: 'POST', key, body: {} })).status).toBe(400); // no receipt
    expect((await call(BASELINE_PATH, { method: 'POST', key, body: { receipt: { target: 'zet' } } })).status).toBe(400);
    expect((await call(BASELINE_PATH, { method: 'POST', key, raw: JSON.stringify({ receipt: {}, pad: 'x'.repeat(2048) }) })).status).toBe(413);

    // Exported, not yet verified: the isolated restore has nothing to show.
    const exported = await snapshot(false);
    const unverified = await activate(exported, key);
    expect([unverified.status, await unverified.json()]).toEqual([409, { error: 'baseline-snapshot-mismatch-or-expired' }]);
    // Verified, but presented under the wrong root, or as profile 1.
    preActivation = await snapshot(true);
    const wrongRoot = await activate({ ...preActivation, roots: { ...preActivation.roots, twin: 'c'.repeat(64) } }, key);
    expect([wrongRoot.status, await wrongRoot.json()]).toEqual([409, { error: 'baseline-snapshot-mismatch-or-expired' }]);
    const profile1 = await activate({ ...preActivation, profileVersion: 1 }, key);
    expect([profile1.status, await profile1.json()]).toEqual([409, { error: 'baseline-snapshot-profile-required' }]);
    // A deployment still converging (an object answering for another version).
    const url = 'https://vidikovac.test' + BASELINE_PATH;
    const converging = await handleAuthorizedBaseline(
      new Request(url, { method: 'POST', headers: { 'idempotency-key': key, 'content-type': 'application/json' }, body: JSON.stringify({ receipt: preActivation }) }),
      testEnv, new URL(url),
      async () => ({ state: 'updating', expectedDeploymentId: 'new', settleWithinSeconds: 360,
        twin: { state: 'updating', deploymentId: 'old', reason: 'runtime-version-updating' }, metrics: { state: 'ready', deploymentId: 'new' } }),
    );
    expect(converging!.status).toBe(503);
    expect(converging!.headers.get('retry-after')).toBe('5');
    expect(await converging!.json()).toMatchObject({ error: 'baseline-runtime-updating', deployment: { state: 'updating' } });

    // Nothing above touched the learner or its tables.
    expect(await (await call(BASELINE_PATH)).json()).toEqual({ status: 'legacy' });
    expect(await liveRows()).toEqual({ edges: 1, stops: 1, nodes: 1, recent: 1 });
    expect((await memory()).stopKeys).toBe(2);
    expect(await runInDurableObject(live(), (_i: TwinDO, state) => state.storage.kv.get(BASELINE_MARKER_KEY))).toBeUndefined();
  }, 120_000);

  it('rolls back a crash mid-activation, resumes under the same key, archives the legacy evidence and restarts the warm learner empty', async () => {
    expect(preActivation).not.toBeNull();
    const key = crypto.randomUUID();
    // The very last archive write fails: every earlier write of the
    // activation transaction must be undone with it.
    await runInDurableObject(live(), (_i: TwinDO, state) => {
      state.storage.sql.exec("CREATE TRIGGER simulated_crash BEFORE INSERT ON legacy_learning_state_refs BEGIN SELECT RAISE(ABORT, 'simulated-crash'); END");
    });
    const crashed = await activate(preActivation, key);
    expect([crashed.status, await crashed.json()]).toEqual([409, { error: 'baseline-activation-failed' }]);
    expect(await liveRows()).toEqual({ edges: 1, stops: 1, nodes: 1, recent: 1 });
    expect(await runInDurableObject(live(), (_i: TwinDO, state) => ({
      quarantines: count(state, 'learning_quarantines'), archived: count(state, 'legacy_learning_state'), epochs: count(state, 'learning_epochs'),
      meta: state.storage.sql.exec('SELECT value FROM meta WHERE key = ?', BASELINE_KEY).toArray().length, marker: state.storage.kv.get(BASELINE_MARKER_KEY) ?? null,
    }))).toEqual({ quarantines: 0, archived: 0, epochs: 0, meta: 0, marker: null });
    expect(await (await call(BASELINE_PATH)).json()).toEqual({ status: 'legacy' });
    expect((await memory()).stopKeys).toBe(2);
    await runInDurableObject(live(), (_i: TwinDO, state) => { state.storage.sql.exec('DROP TRIGGER simulated_crash'); });

    const resumed = await activate(preActivation, key);
    activation = await resumed.json() as LearningBaselineActivation;
    expect(resumed.status, JSON.stringify(activation)).toBe(200);
    expect(activation).toMatchObject({ status: 'active', created: true, epoch: 1, method: LEARNING_METHOD, snapshotId: preActivation!.snapshotId, quarantines: 1 });

    // The warm learner, without a restart: no node or dwell knowledge, edges kept.
    const after = await memory();
    expect(after.stopKeys).toBe(0);
    expect(after.junction).toEqual({ nodes: 0, passes: 0 });
    expect(after.recent).toBe(0);
    expect(after.edgeKeys).toBeGreaterThan(0);
    const tables = await runInDurableObject(live(), (instance: TwinDO) => instance.tables());
    expect(tables.junctions).toEqual([]);
    expect(tables.dwell.filter(row => row.samples > 0 || row.recent > 0)).toEqual([]);
    // The live tables and the archive.
    expect(await liveRows()).toEqual({ edges: 1, stops: 0, nodes: 0, recent: 0 });
    expect(await runInDurableObject(live(), (_i: TwinDO, state) => ({
      stops: state.storage.sql.exec('SELECT batch, stop FROM legacy_learning_stop_dwell').toArray(),
      nodes: state.storage.sql.exec('SELECT batch, node, passes FROM legacy_learning_node_wait').toArray(),
      recent: state.storage.sql.exec('SELECT batch, stop, seconds FROM legacy_learning_dwell_recent').toArray(),
      bodies: state.storage.sql.exec<{ body: string }>('SELECT body FROM legacy_learning_state').toArray().map(row => (JSON.parse(row.body) as { dwellRecent: object }).dwellRecent),
      quarantine: state.storage.sql.exec('SELECT batch, epoch, reason FROM learning_quarantines').toArray(),
    }))).toEqual({
      stops: [{ batch: 1, stop: 'A' }], nodes: [{ batch: 1, node: 1, passes: 40 }], recent: [{ batch: 1, stop: 'A', seconds: 35 }],
      bodies: expect.arrayContaining([expect.objectContaining({ B: [[T - 30, 44]] })]),
      quarantine: [{ batch: 1, epoch: 1, reason: 'activation' }],
    });
    const row = await latestRow();
    expect(row.learningEpoch).toBe(1);
    expect(row.pendingLearned.stops).toEqual({});
    expect(row.pendingLearned.nodes).toEqual({});
    expect(row.pendingLearned.nodePasses).toEqual({});
    expect(row.dwellRecent).toEqual({});

    // Retries are no-ops; any other activation is refused.
    const retry = await activate(preActivation, key);
    expect([retry.status, await retry.json()]).toEqual([200, { ...activation, created: false }]);
    const other = await activate(preActivation, crypto.randomUUID());
    expect([other.status, await other.json()]).toEqual([409, { error: 'baseline-already-active' }]);
    const status = await (await call(BASELINE_PATH)).json() as LearningBaselineStatus;
    expect(status).toEqual({ status: 'active', epoch: 1, method: LEARNING_METHOD, activatedAt: activation.activatedAt, snapshotId: preActivation!.snapshotId, quarantines: 1 });
    expect(await runInDurableObject(live(), (_i: TwinDO, state) => state.storage.sql.exec('SELECT count(*) AS n FROM legacy_learning_state').one().n)).toBe(await runInDurableObject(live(), (_i: TwinDO, state) => count(state, 'legacy_learning_state_refs')));

    // The next tick and a cold restart stay in the epoch.
    await live().tick();
    expect((await latestRow()).learningEpoch).toBe(1);
    await runInDurableObject(live(), (instance: TwinDO) => instance.forgetForTest());
    await live().publish();
    const cold = await memory();
    expect([cold.stopKeys, cold.junction.passes, cold.recent]).toEqual([0, 0, 0]);
    expect(await (await call(BASELINE_PATH)).json()).toMatchObject({ status: 'active', epoch: 1, quarantines: 1 });
  }, 120_000);

  it('captures and verifies profile 3 after activation with checkpoints, learning and daily rows; forecast working rows are transient', async () => {
    expect(activation).not.toBeNull();
    const tables = [...TRANSIT_TABLE_SPECS, ...FORECAST_TABLE_SPECS.filter(s=>s.name==='forecast_daily')].map(spec => spec.name);
    const before = await runInDurableObject(live(), (_i: TwinDO, ctx) => {
      const time = Math.ceil((activation!.activatedAt + 1000) / 10_000) * 10_000;
      const history = new TransitHistoryStore(ctx.storage, {
        learningVersion: `${activation!.epoch}/transit-episodes-v1`, catalogueVersion: 'test-catalogue',
        learningEpoch: { baselineEpoch: activation!.epoch, activatedAtMs: activation!.activatedAt,
          method: 'transit-episodes-v1', catalogueVersion: 'test-catalogue' },
      });
      const reports = [report(0,80),...Array.from({length:5},(_,i)=>report(10+i*10,140)),report(60,220)]
        .map(r => ({ ...r, sourceAtMs: r.sourceAtMs - START + time, receivedAtMs: r.receivedAtMs - START + time }));
      history.consumeFrame([{ streamKey: transitStreamKey('profile3-vehicle'), reports }], lookupOf(), time + 60_000);
      const feed = decodeFeed(frame(time / 1000, [{ vehicleId: 'profile3-tram', tripId: 't1a', routeId: '1', at: time / 1000,
        ...lonLatOf({ x: 400, y: 0 }) }]));
      const input = { state: { ...emptyState(), headerTs: time / 1000 }, published: new Set<string>(),
        engine: null, routes: { '1': { shortName: '1', longName: 'tram', type: 0 } }, releaseId: null, deploymentId: 'test-build' };
      collectForecasts(ctx.storage, { ...input, issuedAtMs: time, frame: { feed, receivedAtMs: time } });
      collectForecasts(ctx.storage, { ...input, issuedAtMs: time + 250_000, frame: null });
      const rows = Object.fromEntries(tables.map(table => [table, ctx.storage.sql.exec(`SELECT * FROM ${table} ORDER BY rowid`).toArray()]));
      for (const table of tables) expect(rows[table].length, table).toBeGreaterThan(0);
      return rows;
    });
    const receipt = await snapshot(true);
    expect(receipt.profileVersion).toBe(3);
    const ns = testEnv.TWIN_DO as DurableObjectNamespace<TwinDO>;
    const restored = ns.get(ns.idFromName(recoveryName('twin', receipt.snapshotId)));
    await runInDurableObject(restored, (_i: TwinDO, ctx) => {
      for (const table of tables) expect(ctx.storage.sql.exec(`SELECT * FROM ${table} ORDER BY rowid`).toArray(), table).toEqual(before[table]);
      expect(JSON.parse(ctx.storage.sql.exec<{ value: string }>('SELECT value FROM meta WHERE key = ?', BASELINE_KEY).one().value).epoch).toBe(activation!.epoch);
      expect(ctx.storage.kv.get('__recovery_inert')).toBe(true);
    });
  }, 120_000);

  it('keeps quarantined evidence out of live learning when the pre-activation snapshot is restored into the activated object', async () => {
    expect(preActivation && activation).toBeTruthy();
    const ns = testEnv.TWIN_DO as DurableObjectNamespace<TwinDO>;
    const restored = ns.get(ns.idFromName(recoveryName('twin', preActivation!.snapshotId)));
    // The verified isolated copy holds the world as it was before activation.
    const tables = ['state', 'meta', 'edge_time', 'stop_dwell', 'node_wait', 'stop_dwell_recent', 'learning_epochs', 'learning_quarantines',
      'legacy_learning_state', 'legacy_learning_state_refs', 'legacy_learning_stop_dwell', 'legacy_learning_node_wait', 'legacy_learning_dwell_recent',
      ...TRANSIT_TABLE_SPECS.map(spec => spec.name), ...FORECAST_TABLE_SPECS.filter(s=>s.name==='forecast_daily').map(spec => spec.name)];
    const copy = await runInDurableObject(restored, (_i: TwinDO, state) => Object.fromEntries(tables.map(table => [table, state.storage.sql.exec(`SELECT * FROM ${table}`).toArray()])));
    expect(copy.stop_dwell).toHaveLength(1);
    expect(copy.learning_epochs).toHaveLength(0);
    expect((copy.meta as { key: string }[]).some(row => row.key === BASELINE_KEY)).toBe(false);
    // An in-place restore of every application table into the live object;
    // the object's own key-value storage is not part of a snapshot.
    await runInDurableObject(live(), (_i: TwinDO, state) => {
      state.storage.transactionSync(() => {
        for (const table of tables) {
          state.storage.sql.exec(`DELETE FROM ${table}`);
          for (const row of copy[table] as Record<string, SqlStorageValue>[]) {
            const columns = Object.keys(row);
            state.storage.sql.exec(`INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`, ...columns.map(column => row[column]));
          }
        }
      });
      // The real cold-constructor path on the restored tables.
      new TwinDO(state, testEnv);
    });
    expect(await liveRows()).toEqual({ edges: 1, stops: 0, nodes: 0, recent: 0 });
    expect(await runInDurableObject(live(), (_i: TwinDO, state) => ({
      epochs: state.storage.sql.exec('SELECT epoch FROM learning_epochs').toArray(),
      quarantines: state.storage.sql.exec('SELECT batch, epoch, reason FROM learning_quarantines').toArray(),
      archivedStops: count(state, 'legacy_learning_stop_dwell'),
      baseline: JSON.parse(state.storage.sql.exec<{ value: string }>('SELECT value FROM meta WHERE key = ?', BASELINE_KEY).one().value).epoch,
    }))).toEqual({ epochs: [{ epoch: 1 }], quarantines: [{ batch: 1, epoch: 1, reason: 'restored-older-epoch' }], archivedStops: 1, baseline: 1 });
    const row = await latestRow();
    expect(row.learningEpoch).toBe(1);
    expect([row.pendingLearned.stops, row.pendingLearned.nodes, row.dwellRecent]).toEqual([{}, {}, {}]);
    // And the learner that restarts on them sees none of it.
    await runInDurableObject(live(), (instance: TwinDO) => instance.forgetForTest());
    await live().publish();
    const learner = await memory();
    expect([learner.stopKeys, learner.junction.nodes, learner.junction.passes, learner.recent]).toEqual([0, 0, 0, 0]);
    expect(await (await call(BASELINE_PATH)).json()).toMatchObject({ status: 'active', epoch: 1 });
  }, 120_000);
});
