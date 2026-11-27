import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import {
  BASELINE_KEY, LEARNING_METHOD, activateLearningBaseline, parseBaselineIdentity, reconcileLearningEpoch, storedBaseline,
  type BaselineIdentity, type BaselineMarker,
} from '../../worker/twin/learning-baseline';
import { ensureSchema, loadLatestState, loadLearned, loadDwellRecent, serializeState } from '../../worker/twin/persist';
import { emptyState, type TwinState } from '../../worker/twin/state';
import { emptyAggregates } from '../../shared/motion/learn';
import { inspectSchema } from '../../worker/recovery/store';

// Real SQLite (node:sqlite) under the Durable Object storage surface the
// module uses: exec cursors, transactionSync with rollback, and a separate
// key-value marker standing in for ctx.storage.kv (outside the SQL tables).
function fixture() {
  const db = new DatabaseSync(':memory:');
  const sql = {
    exec(query: string, ...args: (string | number | null)[]) {
      const stmt = db.prepare(query);
      const rows = stmt.columns().length ? stmt.all(...args) : (stmt.run(...args), []);
      return { toArray: () => rows, one: () => { if (rows.length !== 1) throw new Error('expected-one'); return rows[0]; }, [Symbol.iterator]: () => rows[Symbol.iterator]() };
    },
  } as unknown as SqlStorage;
  const storage = {
    sql,
    transactionSync<T>(work: () => T) { db.exec('BEGIN IMMEDIATE'); try { const result = work(); db.exec('COMMIT'); return result; } catch (error) { db.exec('ROLLBACK'); throw error; } },
  } as unknown as DurableObjectStorage;
  let markerValue: unknown;
  const marker: BaselineMarker & { value(): unknown; clear(): void } = {
    get: () => markerValue, put: (identity) => { markerValue = JSON.stringify(identity); },
    value: () => markerValue, clear: () => { markerValue = undefined; },
  };
  ensureSchema(sql);
  const count = (table: string) => sql.exec<{ n: number }>(`SELECT count(*) AS n FROM ${table}`).one().n;
  return { db, sql, storage, marker, count };
}

const RECEIPT = JSON.stringify({ version: 1, profileVersion: 2, snapshotId: 'a3f08c90-c06b-4cc2-ae39-a0ef82335bee', roots: { twin: 'a'.repeat(64), metrics: 'b'.repeat(64) } });
const KEY = '7d4f3c2a-1b0e-4f5d-9c8b-7a6f5e4d3c2b';
const request = { receipt: RECEIPT, requestKey: KEY };

/** The evidence a legacy learner left: every table and an unflushed minute. */
function seedLegacy(f: ReturnType<typeof fixture>, tick = 100_000): TwinState {
  f.sql.exec("INSERT OR REPLACE INTO meta VALUES ('graph_hash', 'graph-a')");
  f.sql.exec("INSERT INTO edge_time VALUES (4, 1, 0, '[1]', 1)");
  f.sql.exec("INSERT INTO stop_dwell VALUES ('p', 1, 0, '[2]', 2)");
  f.sql.exec("INSERT INTO node_wait VALUES (5, 1, 0, '[3]', 3, 7)");
  f.sql.exec("INSERT INTO stop_dwell_recent VALUES ('p', 100, 17.25)");
  const state = emptyState();
  state.tickAtMs = tick;
  state.headerTs = tick / 1000;
  state.etag = 'W/"legacy"';
  state.pendingLearned.edges['4|1|0'] = [8];
  state.pendingLearned.stops['p|1|0'] = [4];
  state.pendingLearned.nodes['5|1|0'] = [2];
  state.pendingLearned.nodePasses['5|1|0'] = 11;
  state.dwellRecent.p = [[101, 21]];
  state.learnedUpTo.v1 = 99;
  state.published.v1 = [{ headerSec: 99, plan: { on: 'free', anchorSec: 99, knots: [] } as unknown as TwinState['published'][string][number]['plan'] }];
  f.sql.exec('INSERT INTO state VALUES (?, ?, ?, ?)', tick - 10_000, tick / 1000 - 10, 'older', serializeState({ ...state, tickAtMs: tick - 10_000 }));
  f.sql.exec('INSERT INTO state VALUES (?, ?, ?, ?)', state.tickAtMs, state.headerTs, state.etag, serializeState(state));
  return state;
}

describe('learning epochs: activation', () => {
  it('creates the learning tables with exactly the profile-2 layout, empty, and changes nothing before an activation', () => {
    const f = fixture();
    expect(() => inspectSchema(f.sql, 'twin', 3)).not.toThrow();
    for (const table of ['learning_epochs', 'learning_quarantines', 'legacy_learning_state', 'legacy_learning_state_refs', 'legacy_learning_stop_dwell', 'legacy_learning_node_wait', 'legacy_learning_dwell_recent']) {
      expect(f.count(table)).toBe(0);
    }
    seedLegacy(f);
    const before = f.sql.exec('SELECT * FROM state ORDER BY tick_at').toArray();
    expect(reconcileLearningEpoch(f.storage, f.marker, 1)).toBeNull();
    expect(f.marker.value()).toBeUndefined();
    expect(f.sql.exec('SELECT * FROM state ORDER BY tick_at').toArray()).toEqual(before);
    expect(f.count('stop_dwell') + f.count('node_wait') + f.count('stop_dwell_recent')).toBe(3);
    expect(loadLatestState(f.sql)).not.toHaveProperty('learningEpoch');
  });

  it('archives node/dwell aggregates, recent samples and native state rows, then starts epoch 1 from empty node/dwell knowledge', () => {
    const f = fixture();
    seedLegacy(f);
    const bodies = f.sql.exec<{ body: string }>('SELECT body FROM state ORDER BY tick_at').toArray().map(row => row.body);
    const result = activateLearningBaseline(f.storage, f.marker, 110_000, request);
    expect(result.created).toBe(true);
    expect(result.identity).toEqual({ epoch: 1, method: LEARNING_METHOD, activatedAt: 110_000, graphHash: 'graph-a', receipt: RECEIPT, requestKey: KEY });
    // Quarantined and archived natively under one batch.
    for (const table of ['stop_dwell', 'node_wait', 'stop_dwell_recent']) expect(f.count(table)).toBe(0);
    expect(f.sql.exec('SELECT * FROM learning_quarantines').toArray()).toEqual([{ batch: 1, epoch: 1, reason: 'activation', quarantined_at: 110_000 }]);
    expect(f.sql.exec('SELECT * FROM legacy_learning_stop_dwell').toArray()).toEqual([{ batch: 1, stop: 'p', band: 1, daytype: 0, hist: '[2]', n: 2 }]);
    expect(f.sql.exec('SELECT * FROM legacy_learning_node_wait').toArray()).toEqual([{ batch: 1, node: 5, band: 1, daytype: 0, hist: '[3]', n: 3, passes: 7 }]);
    expect(f.sql.exec('SELECT * FROM legacy_learning_dwell_recent').toArray()).toEqual([{ batch: 1, stop: 'p', at: 100, seconds: 17.25 }]);
    const archived = f.sql.exec<{ original_tick: number; header_ts: number; etag: string; body: string }>(
      'SELECT r.original_tick, s.header_ts, s.etag, s.body FROM legacy_learning_state_refs r JOIN legacy_learning_state s ON s.id = r.archive_id WHERE r.batch = 1 ORDER BY r.original_tick').toArray();
    expect(archived.map(row => row.body)).toEqual(bodies); // byte for byte, both rows
    expect(archived.map(row => [row.original_tick, row.etag])).toEqual([[90_000, 'older'], [100_000, 'W/"legacy"']]);
    // Edge cruise times are not node/dwell evidence: they stay live.
    expect(f.count('edge_time')).toBe(1);
    // One clean row: node/dwell minute and in-row window gone, the rest kept.
    expect(f.count('state')).toBe(1);
    const restored = loadLatestState(f.sql)!;
    expect(restored.learningEpoch).toBe(1);
    expect(restored.tickAtMs).toBe(100_000);
    expect(restored.pendingLearned).toEqual({ ...emptyAggregates(), edges: { '4|1|0': [8] } });
    expect(restored.dwellRecent).toEqual({});
    expect(restored.learnedUpTo).toEqual({ v1: 99 });
    expect(Object.keys(restored.published)).toEqual(['v1']);
    // What a learner loads from the tables now.
    const learned = loadLearned(f.sql);
    expect([Object.keys(learned.stops), Object.keys(learned.nodes), Object.keys(learned.nodePasses), Object.keys(learned.edges)]).toEqual([[], [], [], ['4|1|0']]);
    expect(loadDwellRecent(f.sql, 150)).toEqual({});
    // The identity in `meta` (inside snapshots) and in the marker (outside them).
    expect(storedBaseline(f.sql)).toEqual(result.identity);
    expect(parseBaselineIdentity(f.marker.value())).toEqual(result.identity);
    expect(f.sql.exec('SELECT * FROM learning_epochs').toArray()).toEqual([{ epoch: 1, method: LEARNING_METHOD, graph_hash: 'graph-a', activated_at: 110_000, receipt: RECEIPT, request_key: KEY }]);
  });

  it('replays a retry with the same key and receipt as a no-op, and refuses anything else', () => {
    const f = fixture();
    seedLegacy(f);
    const first = activateLearningBaseline(f.storage, f.marker, 110_000, request);
    const snapshot = () => ['learning_epochs', 'learning_quarantines', 'legacy_learning_state', 'state', 'meta'].map(table => f.sql.exec(`SELECT * FROM ${table}`).toArray());
    const before = snapshot();
    expect(activateLearningBaseline(f.storage, f.marker, 999_000, request)).toEqual({ identity: first.identity, created: false });
    expect(snapshot()).toEqual(before);
    expect(() => activateLearningBaseline(f.storage, f.marker, 999_000, { ...request, requestKey: '00000000-0000-4000-8000-000000000000' })).toThrow('baseline-already-active');
    expect(() => activateLearningBaseline(f.storage, f.marker, 999_000, { ...request, receipt: '{}' })).toThrow('baseline-request-key-reused');
    expect(snapshot()).toEqual(before);
  });

  it('rolls everything back when a write fails mid-activation, and a retry then completes', () => {
    const f = fixture();
    seedLegacy(f);
    const tables = ['stop_dwell', 'node_wait', 'stop_dwell_recent', 'state', 'meta', 'learning_epochs', 'learning_quarantines', 'legacy_learning_state', 'legacy_learning_stop_dwell'];
    const before = tables.map(table => f.sql.exec(`SELECT * FROM ${table}`).toArray());
    // The last archive write fails, after every other archive row was written.
    f.db.exec("CREATE TRIGGER crash BEFORE INSERT ON legacy_learning_state_refs WHEN NEW.original_tick = 100000 BEGIN SELECT RAISE(ABORT, 'simulated-crash'); END");
    expect(() => activateLearningBaseline(f.storage, f.marker, 110_000, request)).toThrow('simulated-crash');
    expect(tables.map(table => f.sql.exec(`SELECT * FROM ${table}`).toArray())).toEqual(before);
    expect(f.marker.value()).toBeUndefined();
    // A cold start in between finds the pre-activation world, untouched.
    expect(reconcileLearningEpoch(f.storage, f.marker, 111_000)).toBeNull();
    f.db.exec('DROP TRIGGER crash');
    expect(activateLearningBaseline(f.storage, f.marker, 112_000, request)).toMatchObject({ created: true, identity: { epoch: 1, activatedAt: 112_000 } });
    expect(f.count('learning_quarantines')).toBe(1);
    expect(f.count('legacy_learning_state')).toBe(2);
  });

  it('rolls the whole activation back when the key-value marker write fails, and a retry with the same key then completes', () => {
    const f = fixture();
    seedLegacy(f);
    const tables = ['stop_dwell', 'node_wait', 'stop_dwell_recent', 'state', 'meta', 'learning_epochs', 'learning_quarantines', 'legacy_learning_state'];
    const before = tables.map(table => f.sql.exec(`SELECT * FROM ${table}`).toArray());
    const failing: BaselineMarker = { get: f.marker.get, put: () => { throw new Error('marker-write-failed'); } };
    expect(() => activateLearningBaseline(f.storage, failing, 110_000, request)).toThrow('marker-write-failed');
    expect(tables.map(table => f.sql.exec(`SELECT * FROM ${table}`).toArray())).toEqual(before);
    expect(activateLearningBaseline(f.storage, f.marker, 111_000, request)).toMatchObject({ created: true, identity: { epoch: 1 } });
    expect(parseBaselineIdentity(f.marker.value())).toMatchObject({ epoch: 1 });
  });

  it('repairs a missing marker on a replayed activation', () => {
    const f = fixture();
    seedLegacy(f);
    const { identity } = activateLearningBaseline(f.storage, f.marker, 110_000, request);
    f.marker.clear();
    expect(activateLearningBaseline(f.storage, f.marker, 120_000, request)).toEqual({ identity, created: false });
    expect(parseBaselineIdentity(f.marker.value())).toEqual(identity);
    expect(f.count('learning_quarantines')).toBe(1);
  });

  it('keeps an unreadable newest state body byte for byte and starts the epoch without a state row', () => {
    const f = fixture(), body = '{"broken":';
    f.sql.exec('INSERT INTO state VALUES (123, 22, ?, ?)', 'etag', body);
    activateLearningBaseline(f.storage, f.marker, 110_000, request);
    expect(f.sql.exec<{ body: string }>('SELECT body FROM legacy_learning_state').one().body).toBe(body);
    expect(f.count('state')).toBe(0);
  });
});

describe('learning epochs: cold-start reconciliation', () => {
  function activated() {
    const f = fixture();
    seedLegacy(f);
    const { identity } = activateLearningBaseline(f.storage, f.marker, 110_000, request);
    return { ...f, identity };
  }

  it('repairs a marker lost between the commit and the key-value write, without quarantining anything again', () => {
    const f = activated();
    f.marker.clear();
    expect(reconcileLearningEpoch(f.storage, f.marker, 120_000)).toEqual(f.identity);
    expect(parseBaselineIdentity(f.marker.value())).toEqual(f.identity);
    expect(f.count('learning_quarantines')).toBe(1);
  });

  it('leaves an activated world alone on every later start, including evidence learned in the epoch', () => {
    const f = activated();
    f.sql.exec("INSERT INTO stop_dwell VALUES ('q', 2, 1, '[9]', 9)");
    const state = loadLatestState(f.sql)!;
    state.pendingLearned.stops['q|2|1'] = [5];
    f.sql.exec('UPDATE state SET body = ?', serializeState(state));
    for (const at of [120_000, 130_000]) expect(reconcileLearningEpoch(f.storage, f.marker, at)).toEqual(f.identity);
    expect(f.count('learning_quarantines')).toBe(1);
    expect(f.count('stop_dwell')).toBe(1);
    expect(loadLatestState(f.sql)!.pendingLearned.stops).toEqual({ 'q|2|1': [5] });
  });

  it('quarantines a pre-activation world restored into the SQL tables again, before anything reads it', () => {
    const f = activated();
    // An in-place restore of the pre-activation snapshot: every application
    // table goes back to what it held, the key-value marker is not touched.
    for (const table of ['stop_dwell', 'node_wait', 'stop_dwell_recent', 'state', 'edge_time', 'learning_epochs', 'learning_quarantines', 'legacy_learning_state', 'legacy_learning_state_refs', 'legacy_learning_stop_dwell', 'legacy_learning_node_wait', 'legacy_learning_dwell_recent']) {
      f.sql.exec(`DELETE FROM ${table}`);
    }
    f.sql.exec('DELETE FROM meta WHERE key = ?', BASELINE_KEY);
    seedLegacy(f, 200_000);
    expect(reconcileLearningEpoch(f.storage, f.marker, 300_000)).toEqual(f.identity);
    expect(storedBaseline(f.sql)).toEqual(f.identity);
    expect(f.sql.exec('SELECT epoch, receipt FROM learning_epochs').toArray()).toEqual([{ epoch: 1, receipt: RECEIPT }]);
    expect(f.sql.exec('SELECT batch, epoch, reason FROM learning_quarantines').toArray()).toEqual([{ batch: 1, epoch: 1, reason: 'restored-older-epoch' }]);
    for (const table of ['stop_dwell', 'node_wait', 'stop_dwell_recent']) expect(f.count(table)).toBe(0);
    expect(f.count('legacy_learning_node_wait')).toBe(1);
    expect(f.count('legacy_learning_state')).toBe(2);
    const state = loadLatestState(f.sql)!;
    expect(state.learningEpoch).toBe(1);
    expect(state.pendingLearned.nodes).toEqual({});
    expect(state.pendingLearned.stops).toEqual({});
    expect(state.dwellRecent).toEqual({});
    // Idempotent: the next start finds a coherent world.
    expect(reconcileLearningEpoch(f.storage, f.marker, 310_000)).toEqual(f.identity);
    expect(f.count('learning_quarantines')).toBe(1);
  });

  it('adopts a newer restored identity into the marker, and treats damaged records as absent rather than failing the start', () => {
    const f = activated();
    const newer: BaselineIdentity = { ...f.identity, epoch: 2, activatedAt: 500_000 };
    f.sql.exec('UPDATE meta SET value = ? WHERE key = ?', JSON.stringify(newer), BASELINE_KEY);
    expect(reconcileLearningEpoch(f.storage, f.marker, 600_000)).toEqual(newer);
    expect(parseBaselineIdentity(f.marker.value())).toEqual(newer);
    expect(f.count('learning_quarantines')).toBe(1);
    for (const damaged of [undefined, 7, '{', '[]', '{"epoch":0}', JSON.stringify({ ...newer, receipt: 5 })]) expect(parseBaselineIdentity(damaged)).toBeNull();
  });
});
