import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import {
  SnapshotStore, TABLE_SPECS, SNAPSHOT_PROFILES, SNAPSHOT_PROFILE_VERSION, CHUNK_MAX_BYTES, chunkKey, manifestKey, sha256Hex, isSnapshotProfileVersion,
  type ExportStatus, type ImportStatus, type SnapshotKind, type SnapshotProfileVersion, type TableSpec,
} from '../../worker/recovery/store';
import { LEARNING_TABLE_SPECS, ensureLearningSchema } from '../../worker/twin/learning-schema';
import { ensureTransitSchema } from '../../worker/twin/transit-schema';
import { ensureForecastSchema } from '../../worker/twin/forecast-schema';
import { RecoveryMaintenance } from '../../worker/recovery/access';
import type { Env } from '../../worker/env';

// Real SQLite tests for transaction rollback, schema inspection, fragment
// storage and readback. Worker tests additionally cover DO/R2 runtime limits.
function database(kind: 'twin' | 'metrics', profile: SnapshotProfileVersion = SNAPSHOT_PROFILE_VERSION) {
  const db = new DatabaseSync(':memory:');
  for (const table of SNAPSHOT_PROFILES[profile][kind]) {
    const keys = table.columns.filter(column => column[3] > 0).sort((a, b) => a[3] - b[3]).map(column => column[0]);
    const columns = table.columns.map(([name, type, notnull]) => `${name} ${type}${notnull ? ' NOT NULL' : ''}`);
    db.exec(`CREATE TABLE ${table.name} (${columns.join(', ')}, PRIMARY KEY (${keys.join(', ')}))`);
  }
  if (kind === 'twin') db.exec("INSERT INTO meta VALUES ('index_schema_version', '0')");
  const convert = (value: unknown): SqlStorageValue => value instanceof Uint8Array
    ? value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength) as ArrayBuffer : value as SqlStorageValue;
  const sql = {
    exec(query: string, ...bindings: unknown[]) {
      const stmt = db.prepare(query);
      const names = stmt.columns().map(column => column.name);
      const args = bindings.map(value => value instanceof ArrayBuffer ? new Uint8Array(value) : value) as (string | number | null | Uint8Array)[];
      let values: SqlStorageValue[][] = [];
      let changes = 0;
      if (names.length) {
        stmt.setReturnArrays(true);
        values = (stmt.all(...args) as unknown as unknown[][]).map(row => row.map(convert));
      } else changes = Number(stmt.run(...args).changes);
      const rows = values.map(row => Object.fromEntries(names.map((name, i) => [name, row[i]])));
      return { columnNames: names, rowsRead: rows.length, rowsWritten: changes,
        toArray: () => rows, one: () => { if (rows.length !== 1) throw new Error('expected-one-row'); return rows[0]; },
        raw: () => values[Symbol.iterator](), [Symbol.iterator]: () => rows[Symbol.iterator]() };
    },
  } as unknown as SqlStorage;
  const kv = new Map<string, unknown>();
  const state = { alarm: 123456, resets: 0, alarmsWritten: 0 };
  const storage = { sql, kv: { get: (key: string) => kv.get(key), put: (key: string, value: unknown) => kv.set(key, value) },
    getAlarm: async () => state.alarm,
    getCurrentBookmark: async () => { throw new Error('unsupported in local test'); },
    setAlarm: async () => { state.alarmsWritten++; }, deleteAlarm: async () => { state.alarmsWritten++; },
    transactionSync<T>(work: () => T) { db.exec('BEGIN IMMEDIATE'); try { const value = work(); db.exec('COMMIT'); return value; } catch (error) { db.exec('ROLLBACK'); throw error; } },
  } as unknown as DurableObjectStorage;
  const ctx = { storage,
    id: { equals: (other: { toString(): string }) => other.toString() === 'source', toString: () => 'source' },
    async blockConcurrencyWhile<T>(work: () => Promise<T>) { try { return await work(); } catch (error) { state.resets++; throw error; } },
  } as unknown as DurableObjectState;
  return { db, sql, ctx, state };
}
function bucket() {
  const data = new Map<string, Uint8Array>();
  const attempts: { key: string; sha: string }[] = [];
  let fail = false, lostAcknowledgement = false;
  const binding = {
    async put(key: string, body: Uint8Array, options?: { sha256?: string; onlyIf?: { etagDoesNotMatch?: string } }) {
      const bytes = new Uint8Array(body); attempts.push({ key, sha: sha256Hex(bytes) });
      if (fail) { fail = false; throw new Error('temporary storage failure'); }
      if (options?.onlyIf?.etagDoesNotMatch === '*' && data.has(key)) return null;
      if (options?.sha256 && sha256Hex(bytes) !== options.sha256) throw new Error('R2 checksum mismatch');
      data.set(key, bytes);
      if (lostAcknowledgement) { lostAcknowledgement = false; throw new Error('write succeeded but acknowledgement was lost'); }
      return {};
    },
    async get(key: string) {
      const bytes = data.get(key);
      return bytes ? { size: bytes.length, arrayBuffer: async () => bytes.slice().buffer } : null;
    },
    async head(key: string) { const bytes = data.get(key); return bytes ? { size: bytes.length } : null; },
  } as unknown as R2Bucket;
  return { binding, data, attempts, failNextPut: () => { fail = true; }, loseNextAcknowledgement: () => { lostAcknowledgement = true; } };
}
function seedMetrics(sql: SqlStorage, rows: number) {
  for (let i = 0; i < rows; i++) sql.exec('INSERT INTO metrics_hourly VALUES (?, ?, ?, ?, ?, ?)', '2026-11-26', i % 24, 'twin_tick', 'ok', String(i), i + 1);
}
async function exported(store: SnapshotStore, id: string): Promise<ExportStatus> {
  for (let i = 0; i < 100; i++) { const status = await store.step(id); if (status.phase === 'complete') return status; }
  throw new Error('export-timeout');
}
async function imported(store: SnapshotStore, id: string, root: string): Promise<ImportStatus> {
  for (let i = 0; i < 100; i++) { const status = await store.importStep(id, root); if (status.verified) return status; }
  throw new Error('import-timeout');
}

describe('snapshot consistency, integrity and bounded recovery', () => {
  it('captures a consistent native copy and retries an R2 failure without advancing the cursor or publishing a manifest', async () => {
    const source = database('metrics'), r2 = bucket(), id = crypto.randomUUID();
    seedMetrics(source.sql, 1200);
    const store = new SnapshotStore(source.ctx, r2.binding, 'metrics', 'source');
    const capture = await store.start(id);
    expect(capture.bookmark).toEqual({ status: 'unavailable', value: null });
    source.sql.exec("INSERT INTO metrics_hourly VALUES ('2026-11-27', 0, 'hitno_view', '', '', 9)");
    r2.failNextPut();
    await expect(store.step(id)).rejects.toMatchObject({ code: 'r2_error' });
    expect((await store.status(id)).rowsEmitted).toBe(0);
    expect(r2.data.has(manifestKey(id, 'metrics'))).toBe(false);
    const done = await exported(store, id);
    expect(r2.attempts[0]).toEqual(r2.attempts[1]);
    expect(done.rowsTotal).toBe(1200);
    expect(done.chunkCount).toBeGreaterThan(4);
    expect([...r2.data].filter(([key]) => key.endsWith('.bin')).every(([, value]) => value.length <= CHUNK_MAX_BYTES)).toBe(true);
    expect(source.state.alarmsWritten).toBe(0);
    const destination = database('metrics');
    const restore = new SnapshotStore(destination.ctx, r2.binding, 'metrics', 'source');
    const missingKey = chunkKey(id, 'metrics', 1), saved = r2.data.get(missingKey)!;
    r2.data.delete(missingKey);
    await expect(restore.importStep(id, done.manifestHash!)).rejects.toMatchObject({ code: 'chunk_missing' });
    expect((await restore.importStatus(id)).chunksImported).toBe(1);
    r2.data.set(missingKey, saved);
    expect((await imported(restore, id, done.manifestHash!)).rowsVerified).toBe(1200);
    expect(destination.sql.exec<{ count: number }>('SELECT count(*) AS count FROM metrics_hourly').one().count).toBe(1200);
    expect(destination.state.alarmsWritten).toBe(0);
  });

  it('fragments a large Unicode/escaped state row into bounded chunks and verifies every restored SQL table', async () => {
    const source = database('twin'), destination = database('twin'), r2 = bucket(), id = crypto.randomUUID();
    const body = JSON.stringify({ pendingLearned: { edges: [1] }, recent: [[3, 4]], text: '"💡'.repeat(180_000) });
    source.sql.exec('INSERT INTO state VALUES (?, ?, ?, ?)', 100, 99, null, body);
    const store = new SnapshotStore(source.ctx, r2.binding, 'twin', 'source');
    await store.start(id);
    const done = await exported(store, id);
    expect(done.chunkCount).toBeGreaterThan(4);
    const restore = new SnapshotStore(destination.ctx, r2.binding, 'twin', 'source');
    expect((await imported(restore, id, done.manifestHash!)).verified).toBe(true);
    expect(destination.sql.exec<{ body: string }>('SELECT body FROM state').one().body).toBe(body);
    expect(source.state.alarmsWritten + destination.state.alarmsWritten).toBe(0);
  });

  it('preserves native integer primary keys and paginates negative or deleted-row gaps', async () => {
    const source = database('twin'), target = database('twin'), r2 = bucket(), id = crypto.randomUUID();
    for (const key of [-10, 0, 9000]) source.sql.exec('INSERT INTO state VALUES (?, NULL, NULL, ?)', key, `row-${key}`);
    source.sql.exec("INSERT INTO meta (rowid, key, value) VALUES (-100, 'negative-rowid', 'yes')");
    const store = new SnapshotStore(source.ctx, r2.binding, 'twin', 'source'); await store.start(id);
    expect(source.sql.exec<{ name: string }>('PRAGMA table_info(__recovery_copy_state)').toArray().map(column => column.name)).toEqual(['tick_at', 'header_ts', 'etag', 'body']);
    const done = await exported(store, id);
    expect((await imported(new SnapshotStore(target.ctx, r2.binding, 'twin', 'source'), id, done.manifestHash!)).verified).toBe(true);
    expect(target.sql.exec<{ tick_at: number }>('SELECT tick_at FROM state ORDER BY tick_at').toArray().map(row => row.tick_at)).toEqual([-10, 0, 9000]);
  });

  it('rejects unknown authoritative tables without resetting the actor or leaving partial copies', async () => {
    const source = database('metrics'), r2 = bucket();
    source.sql.exec('CREATE TABLE future_metrics (value TEXT)');
    const store = new SnapshotStore(source.ctx, r2.binding, 'metrics', 'source');
    await expect(store.start(crypto.randomUUID())).rejects.toMatchObject({ code: 'schema_unknown_table' });
    expect(source.state.resets).toBe(0);
    expect(source.sql.exec("SELECT name FROM sqlite_master WHERE name LIKE '__recovery_%'").toArray()).toEqual([]);
    expect(r2.data.size).toBe(0);
  });

  it('leaves the table local wrangler dev adds to every Durable Object out of the capture, on both sides', async () => {
    const source = database('metrics'), target = database('metrics'), r2 = bucket(), id = crypto.randomUUID(); seedMetrics(source.sql, 3);
    for (const db of [source, target]) {
      db.sql.exec('CREATE TABLE IF NOT EXISTS __miniflare_do_name (id INTEGER PRIMARY KEY, name TEXT)');
      db.sql.exec("INSERT INTO __miniflare_do_name (id, name) VALUES (1, 'metrics')");
    }
    const store = new SnapshotStore(source.ctx, r2.binding, 'metrics', 'source'); await store.start(id);
    const done = await exported(store, id);
    expect((await imported(new SnapshotStore(target.ctx, r2.binding, 'metrics', 'source'), id, done.manifestHash!)).verified).toBe(true);
    expect(target.sql.exec<{ n: number }>('SELECT SUM(count) AS n FROM metrics_hourly').one().n).toBe(6);
    expect(target.sql.exec<{ name: string }>('SELECT name FROM __miniflare_do_name').toArray()).toEqual([{ name: 'metrics' }]);
  });

  it('refuses nonempty destinations and a manifest or chunk changed after the trusted receipt', async () => {
    const source = database('metrics'), r2 = bucket(), id = crypto.randomUUID(); seedMetrics(source.sql, 5);
    const store = new SnapshotStore(source.ctx, r2.binding, 'metrics', 'source'); await store.start(id);
    const done = await exported(store, id);
    const nonempty = database('metrics'); seedMetrics(nonempty.sql, 1);
    await expect(new SnapshotStore(nonempty.ctx, r2.binding, 'metrics', 'source').importStep(id, done.manifestHash!)).rejects.toMatchObject({ code: 'destination_not_empty' });
    expect(nonempty.sql.exec<{ n: number }>('SELECT count(*) AS n FROM metrics_hourly').one().n).toBe(1);
    const manifest = manifestKey(id, 'metrics'), original = r2.data.get(manifest)!;
    r2.data.set(manifest, new TextEncoder().encode(new TextDecoder().decode(original) + ' '));
    const empty = database('metrics');
    await expect(new SnapshotStore(empty.ctx, r2.binding, 'metrics', 'source').importStep(id, done.manifestHash!)).rejects.toMatchObject({ code: 'manifest_hash_mismatch' });
    r2.data.set(manifest, original);
    const bytes = r2.data.get(chunkKey(id, 'metrics', 0))!.slice(); bytes[1] ^= 1; r2.data.set(chunkKey(id, 'metrics', 0), bytes);
    const restore = new SnapshotStore(empty.ctx, r2.binding, 'metrics', 'source');
    await expect(restore.importStep(id, done.manifestHash!)).rejects.toMatchObject({ code: 'chunk_hash_mismatch' });
    expect((await restore.importStatus(id)).phase).toBe('failed');
    expect((await restore.importStatus(id)).verified).toBe(false);
  });

  it('readback detects a stored value changed after import, even when row counts still match', async () => {
    const source = database('metrics'), target = database('metrics'), r2 = bucket(), id = crypto.randomUUID(); seedMetrics(source.sql, 2);
    const store = new SnapshotStore(source.ctx, r2.binding, 'metrics', 'source'); await store.start(id); const done = await exported(store, id);
    const restore = new SnapshotStore(target.ctx, r2.binding, 'metrics', 'source');
    expect((await restore.importStep(id, done.manifestHash!)).phase).toBe('verifying');
    target.sql.exec('UPDATE metrics_hourly SET count = count + 1');
    await expect(restore.importStep(id, done.manifestHash!)).rejects.toMatchObject({ code: 'content_hash_mismatch' });
    expect((await restore.importStatus(id)).verified).toBe(false);
  });

  it('keeps production recovery identities inert before import and after a cold start', () => {
    const target = database('metrics');
    const namespace = { idFromName: () => ({ toString: () => 'fixed-source' }) };
    const environment = { METRICS_DO: namespace, TWIN_DO: namespace } as unknown as Env;
    expect(() => new RecoveryMaintenance(target.ctx, environment, 'metrics').assertRuntimeActive()).toThrow('recovery-object-inert');
    target.ctx.storage.kv.put('__recovery_inert', true);
    expect(() => new RecoveryMaintenance(target.ctx, { ...environment, APP_ENV: 'test' }, 'metrics').assertRuntimeActive()).toThrow('recovery-object-inert');
  });

  it('retains a captured profile identity and releases an incompatible unfinished capture without relabelling it', async () => {
    const source = database('metrics'), r2 = bucket(), id = crypto.randomUUID();
    const store = new SnapshotStore(source.ctx, r2.binding, 'metrics', 'source');
    await store.start(id);
    source.sql.exec('UPDATE __recovery_export_jobs SET profile_version = 0 WHERE id = ?', id);
    expect((await store.status(id)).profileVersion).toBe(0);
    await expect(store.step(id)).rejects.toMatchObject({ code: 'profile_mismatch' });
    expect((await store.status(id)).phase).toBe('failed');
    expect((await store.status(id)).profileVersion).toBe(0);
    expect(source.sql.exec("SELECT name FROM sqlite_master WHERE name LIKE '__recovery_copy_%'").toArray()).toEqual([]);
    expect((await store.start(crypto.randomUUID())).profileVersion).toBe(3);
  });

  it('accepts identical immutable retries after a lost acknowledgement and refuses UUID reuse after ledger loss', async () => {
    const source = database('metrics'), r2 = bucket(), id = crypto.randomUUID(); seedMetrics(source.sql, 2);
    const store = new SnapshotStore(source.ctx, r2.binding, 'metrics', 'source'); await store.start(id);
    r2.loseNextAcknowledgement();
    await expect(store.step(id)).rejects.toMatchObject({ code: 'r2_error' });
    expect(r2.data.has(chunkKey(id, 'metrics', 0))).toBe(true);
    const done = await exported(store, id);
    expect(r2.attempts[0]).toEqual(r2.attempts[1]);
    source.sql.exec('DELETE FROM __recovery_export_jobs WHERE id = ?', id);
    await expect(store.start(id)).rejects.toMatchObject({ code: 'archive_exists' });
    expect(sha256Hex(r2.data.get(manifestKey(id, 'metrics'))!)).toBe(done.manifestHash);
  });

  it('does not overwrite a conflicting immutable chunk', async () => {
    const source = database('metrics'), r2 = bucket(), id = crypto.randomUUID(); seedMetrics(source.sql, 2);
    const store = new SnapshotStore(source.ctx, r2.binding, 'metrics', 'source'); await store.start(id);
    const old = new TextEncoder().encode('unrelated bytes'); r2.data.set(chunkKey(id, 'metrics', 0), old);
    await expect(store.step(id)).rejects.toMatchObject({ code: 'object_conflict' });
    expect((await store.status(id)).phase).toBe('failed');
    expect(r2.data.get(chunkKey(id, 'metrics', 0))).toEqual(old);
    expect(r2.data.has(manifestKey(id, 'metrics'))).toBe(false);
  });

  it('preserves the native capture failure even if a runtime discards blockConcurrencyWhile callback return values', async () => {
    const source = database('metrics'), r2 = bucket();
    source.ctx.blockConcurrencyWhile = (async (work: () => Promise<unknown>) => { await work(); }) as DurableObjectState['blockConcurrencyWhile'];
    source.sql.exec('CREATE TABLE unexpected_authoritative_table (value TEXT)');
    const store = new SnapshotStore(source.ctx, r2.binding, 'metrics', 'source');
    await expect(store.start(crypto.randomUUID())).rejects.toMatchObject({ code: 'schema_unknown_table', phase: 'capture-schema' });
    source.sql.exec('DROP TABLE unexpected_authoritative_table');
    expect((await store.start(crypto.randomUUID())).phase).toBe('exporting');
  });
});

const PROFILE_1_TWIN = ['state', 'meta', 'patterns', 'trips', 'blocks', 'edge_time', 'stop_dwell', 'node_wait', 'stop_dwell_recent'];
const names = (specs: readonly TableSpec[]) => specs.map(spec => spec.name);
const json = (bytes: Uint8Array) => JSON.parse(new TextDecoder().decode(bytes)) as { profileVersion: unknown; format: string; tables: { name: string }[] };

/**
 * Rewrites a fresh, not-yet-stepped capture into exactly the ledger profile-1
 * code persisted (same bookkeeping layout, nine copy tables, profile 1), and
 * removes the source's profile-2 tables: continuation must need neither.
 */
function asProfile1Capture(source: ReturnType<typeof database>, id: string, kind: SnapshotKind) {
  const keep = SNAPSHOT_PROFILES[1][kind].length;
  source.ctx.storage.transactionSync(() => {
    for (const spec of TABLE_SPECS[kind].slice(keep)) {
      source.sql.exec(`DROP TABLE __recovery_copy_${spec.name}`);
      source.sql.exec(`DROP TABLE ${spec.name}`);
    }
    source.sql.exec('DELETE FROM __recovery_export_tables WHERE job_id = ? AND table_index >= ?', id, keep);
    source.sql.exec('UPDATE __recovery_export_jobs SET profile_version = 1, rows_total = (SELECT sum(row_count) FROM __recovery_export_tables WHERE job_id = ?) WHERE id = ?', id, id);
  });
}

/** A completed profile-1 Twin archive, captured before the upgrade and finished after it. */
async function profile1TwinArchive(body = 'legacy-body') {
  const source = database('twin'), r2 = bucket(), id = crypto.randomUUID();
  source.sql.exec('INSERT INTO state VALUES (?, ?, ?, ?)', 7, 6, 'etag-7', body);
  source.sql.exec("INSERT INTO trips VALUES ('t1', 0, 'b1', 3600, 'weekday')");
  const store = new SnapshotStore(source.ctx, r2.binding, 'twin', 'source');
  await store.start(id);
  asProfile1Capture(source, id, 'twin');
  return { source, r2, id, store };
}

/** Re-publishes a modified manifest and returns the new (caller-trusted) root. */
function reissueManifest(r2: ReturnType<typeof bucket>, id: string, kind: SnapshotKind, patch: (manifest: Record<string, unknown>) => void): string {
  const key = manifestKey(id, kind), manifest = json(r2.data.get(key)!) as unknown as Record<string, unknown>;
  patch(manifest);
  const bytes = new TextEncoder().encode(JSON.stringify(manifest));
  r2.data.set(key, bytes);
  return sha256Hex(bytes);
}

describe('snapshot profile registry and upgrade from profile 1', () => {
  it('registers immutable profiles 1, 2 and 3, with profile 2 appending the learning tables to Twin only', () => {
    expect(SNAPSHOT_PROFILE_VERSION).toBe(3);
    expect(Object.keys(SNAPSHOT_PROFILES)).toEqual(['1', '2', '3']);
    expect(TABLE_SPECS).toBe(SNAPSHOT_PROFILES[3]);
    expect([0, 1, 2, 3, 1.5, -1, '2', null, undefined].map(isSnapshotProfileVersion)).toEqual([false, true, true, true, false, false, false, false, false]);
    expect(names(SNAPSHOT_PROFILES[1].twin)).toEqual(PROFILE_1_TWIN);
    expect(names(SNAPSHOT_PROFILES[2].twin)).toEqual([...PROFILE_1_TWIN, ...names(LEARNING_TABLE_SPECS)]);
    expect(SNAPSHOT_PROFILES[2].twin.slice(9)).toEqual(LEARNING_TABLE_SPECS);
    expect(SNAPSHOT_PROFILES[2].metrics).toEqual(SNAPSHOT_PROFILES[1].metrics);
    expect(names(SNAPSHOT_PROFILES[1].metrics)).toEqual(['metrics_hourly']);
    const column = SNAPSHOT_PROFILES[1].twin[0].columns[0];
    expect([SNAPSHOT_PROFILES, SNAPSHOT_PROFILES[1], SNAPSHOT_PROFILES[2].twin, SNAPSHOT_PROFILES[1].twin[0], SNAPSHOT_PROFILES[1].twin[0].columns, column].every(Object.isFrozen)).toBe(true);
    expect(() => { (SNAPSHOT_PROFILES[2].twin as TableSpec[]).push({ name: 'x', columns: [] }); }).toThrow();
    // The registry holds copies: the learning module's own objects stay unfrozen and unshared.
    expect(SNAPSHOT_PROFILES[2].twin[9]).not.toBe(LEARNING_TABLE_SPECS[0]);
  });

  it('finishes an unfinished profile-1 capture after the upgrade as profile 1 from its native copies, and keeps the completed job readable', async () => {
    const body = JSON.stringify({ legacy: '"💡'.repeat(300_000) });
    const { source, r2, id, store } = await profile1TwinArchive(body);
    const pending = await store.status(id);
    expect(pending).toMatchObject({ profileVersion: 1, phase: 'exporting', tableCount: 9, rowsTotal: 3 });
    expect(pending.tables.map(table => table.name)).toEqual(PROFILE_1_TWIN);
    const partial = await store.step(id);
    expect(partial).toMatchObject({ profileVersion: 1, phase: 'exporting', chunkCount: 4 });
    const done = await exported(store, id);
    expect(done).toMatchObject({ profileVersion: 1, phase: 'complete', tableCount: 9, rowsTotal: 3, rowsEmitted: 3 });
    const manifest = json(r2.data.get(manifestKey(id, 'twin'))!);
    expect(manifest.format).toBe('kajima-recovery-snapshot/1');
    expect(manifest.profileVersion).toBe(1);
    expect(manifest.tables.map(table => table.name)).toEqual(PROFILE_1_TWIN);
    expect(sha256Hex(r2.data.get(manifestKey(id, 'twin'))!)).toBe(done.manifestHash);
    expect(source.sql.exec("SELECT name FROM sqlite_master WHERE name LIKE '__recovery_copy_%'").toArray()).toEqual([]);
    // Old completed jobs stay profile 1 for status, idempotent start and further steps.
    expect(await store.start(id)).toEqual(done);
    expect(await store.step(id)).toEqual(done);
    // A new capture on the same instance is profile 3; interleaved calls never share a profile.
    ensureLearningSchema(source.sql);
    ensureTransitSchema(source.sql);
    ensureForecastSchema(source.sql);
    const next = crypto.randomUUID();
    expect((await store.start(next)).profileVersion).toBe(3);
    const [old, fresh] = await Promise.all([store.status(id), store.step(next)]);
    expect([old.profileVersion, old.tableCount, fresh.profileVersion, fresh.tableCount]).toEqual([1, 9, 3, TABLE_SPECS.twin.length]);
  });

  it('imports and verifies a profile-1 archive into a profile-1 object and into a fresh profile-3 object with empty learning tables', async () => {
    const { r2, id, store } = await profile1TwinArchive();
    const root = (await exported(store, id)).manifestHash!;
    const legacy = database('twin', 1);
    const first = await imported(new SnapshotStore(legacy.ctx, r2.binding, 'twin', 'source'), id, root);
    expect(first).toMatchObject({ profileVersion: 1, tableCount: 9, verified: true, rowsVerified: 3 });
    expect(legacy.sql.exec("SELECT name FROM sqlite_master WHERE name = 'learning_epochs'").toArray()).toEqual([]);

    const fresh = database('twin');
    const restore = new SnapshotStore(fresh.ctx, r2.binding, 'twin', 'source');
    const second = await imported(restore, id, root);
    expect(second).toMatchObject({ profileVersion: 1, tableCount: 9, verified: true, rowsVerified: 3 });
    expect(await restore.importStatus(id)).toEqual(second);
    expect(fresh.sql.exec<{ tick_at: number; body: string }>('SELECT tick_at, body FROM state').toArray()).toEqual([{ tick_at: 7, body: 'legacy-body' }]);
    expect(fresh.sql.exec<{ key: string }>('SELECT key FROM meta').toArray()).toEqual([{ key: 'index_schema_version' }]);
    for (const spec of LEARNING_TABLE_SPECS) expect(fresh.sql.exec<{ n: number }>(`SELECT count(*) AS n FROM ${spec.name}`).one().n).toBe(0);
  });

  it('refuses a profile-1 import when a known profile-2 table is nonempty or altered, or an unknown table exists, leaving no job', async () => {
    const { r2, id, store } = await profile1TwinArchive();
    const root = (await exported(store, id)).manifestHash!;
    const attempt = (target: ReturnType<typeof database>) => new SnapshotStore(target.ctx, r2.binding, 'twin', 'source').importStep(id, root);
    const noJob = (target: ReturnType<typeof database>) => expect(target.sql.exec("SELECT name FROM sqlite_master WHERE name LIKE '__recovery_%'").toArray()).toEqual([]);

    const nonempty = database('twin');
    nonempty.sql.exec("INSERT INTO legacy_learning_state VALUES (1, NULL, NULL, 'quarantined')");
    await expect(attempt(nonempty)).rejects.toMatchObject({ code: 'destination_not_empty' });
    expect(nonempty.sql.exec<{ body: string }>('SELECT body FROM legacy_learning_state').one().body).toBe('quarantined');
    expect(nonempty.sql.exec<{ n: number }>('SELECT count(*) AS n FROM meta').one().n).toBe(1);
    noJob(nonempty);

    const altered = database('twin', 1);
    altered.sql.exec('CREATE TABLE learning_epochs (epoch INTEGER PRIMARY KEY, method TEXT NOT NULL, graph_hash TEXT, activated_at INTEGER NOT NULL, receipt TEXT NOT NULL, request_key TEXT NOT NULL, extra TEXT)');
    await expect(attempt(altered)).rejects.toMatchObject({ code: 'schema_mismatch' });
    noJob(altered);

    const retyped = database('twin', 1);
    retyped.sql.exec('CREATE TABLE legacy_learning_state (id INTEGER PRIMARY KEY, header_ts INTEGER, etag TEXT, body BLOB NOT NULL)');
    await expect(attempt(retyped)).rejects.toMatchObject({ code: 'schema_mismatch' });
    noJob(retyped);

    const unknown = database('twin');
    unknown.sql.exec('CREATE TABLE learning_future (value TEXT)');
    await expect(attempt(unknown)).rejects.toMatchObject({ code: 'schema_unknown_table' });
    noJob(unknown);
  });

  it('requires the exact current profile for fresh captures and for profile-3 imports', async () => {
    const r2 = bucket();
    const legacy = database('twin', 1);
    await expect(new SnapshotStore(legacy.ctx, r2.binding, 'twin', 'source').start(crypto.randomUUID())).rejects.toMatchObject({ code: 'schema_mismatch', phase: 'capture-schema' });
    const altered = database('twin');
    altered.sql.exec('ALTER TABLE legacy_learning_state ADD COLUMN payload TEXT');
    await expect(new SnapshotStore(altered.ctx, r2.binding, 'twin', 'source').start(crypto.randomUUID())).rejects.toMatchObject({ code: 'schema_mismatch' });
    expect(r2.data.size).toBe(0);

    const source = database('twin'), id = crypto.randomUUID();
    const store = new SnapshotStore(source.ctx, r2.binding, 'twin', 'source'); await store.start(id);
    const root = (await exported(store, id)).manifestHash!;
    await expect(new SnapshotStore(database('twin', 1).ctx, r2.binding, 'twin', 'source').importStep(id, root)).rejects.toMatchObject({ code: 'schema_mismatch' });
  });

  it('round-trips a profile-3 archive with a near-limit native legacy state row, preserving columns, primary key and rowid', async () => {
    const source = database('twin'), target = database('twin'), r2 = bucket(), id = crypto.randomUUID();
    const body = JSON.stringify({ state: '"💡'.repeat(330_000) });
    expect(new TextEncoder().encode(body).length).toBeGreaterThan(1_950_000);
    expect(new TextEncoder().encode(body).length).toBeLessThan(2 * 1024 * 1024);
    source.sql.exec("INSERT INTO learning_epochs VALUES (3, 'learn-histograms-v1', NULL, 1000, '{}', 'key')");
    source.sql.exec('INSERT INTO legacy_learning_state VALUES (?, ?, ?, ?)', 41, 99, 'etag-41', body);
    source.sql.exec('INSERT INTO legacy_learning_state_refs VALUES (5, 100, 41)');
    source.sql.exec("INSERT INTO legacy_learning_node_wait VALUES (5, 12, 4, 1, '[1,2]', 2, 9)");
    const store = new SnapshotStore(source.ctx, r2.binding, 'twin', 'source');
    expect(await store.start(id)).toMatchObject({ profileVersion: 3, tableCount: TABLE_SPECS.twin.length, rowsTotal: 5 });
    // The copy keeps the native layout: no added payload/sequence column, id is still the rowid.
    expect(source.sql.exec<{ name: string; pk: number }>('PRAGMA table_info(__recovery_copy_legacy_learning_state)').toArray().map(c => [c.name, c.pk]))
      .toEqual([['id', 1], ['header_ts', 0], ['etag', 0], ['body', 0]]);
    expect(source.sql.exec<{ r: number; id: number; n: number }>('SELECT rowid AS r, id, length(CAST(body AS BLOB)) AS n FROM __recovery_copy_legacy_learning_state').toArray())
      .toEqual([{ r: 41, id: 41, n: new TextEncoder().encode(body).length }]);
    const done = await exported(store, id);
    expect(done).toMatchObject({ profileVersion: 3, tableCount: TABLE_SPECS.twin.length });
    expect(json(r2.data.get(manifestKey(id, 'twin'))!).profileVersion).toBe(3);
    expect([...r2.data].filter(([key]) => key.endsWith('.bin')).every(([, value]) => value.length <= CHUNK_MAX_BYTES)).toBe(true);
    const restored = await imported(new SnapshotStore(target.ctx, r2.binding, 'twin', 'source'), id, done.manifestHash!);
    expect(restored).toMatchObject({ profileVersion: 3, tableCount: TABLE_SPECS.twin.length, verified: true, rowsVerified: 5 });
    expect(target.sql.exec<{ r: number; id: number; etag: string; body: string }>('SELECT rowid AS r, id, etag, body FROM legacy_learning_state').toArray())
      .toEqual([{ r: 41, id: 41, etag: 'etag-41', body }]);
    expect(target.sql.exec<{ archive_id: number }>('SELECT archive_id FROM legacy_learning_state_refs').one().archive_id).toBe(41);
  });

  it('refuses profile 0 or unregistered profiles honestly and never relabels a profile-1 manifest', async () => {
    const { r2, id, store } = await profile1TwinArchive();
    await exported(store, id);
    const empty = () => new SnapshotStore(database('twin').ctx, r2.binding, 'twin', 'source');
    for (const profileVersion of [0, 4, '1']) {
      const root = reissueManifest(r2, id, 'twin', manifest => { manifest.profileVersion = profileVersion; });
      await expect(empty().importStep(id, root)).rejects.toMatchObject({ code: 'manifest_invalid' });
    }
    // Claiming profile 2 for a nine-table capture does not fit the profile-2 allowlist.
    const relabelled = reissueManifest(r2, id, 'twin', manifest => { manifest.profileVersion = 2; });
    await expect(empty().importStep(id, relabelled)).rejects.toMatchObject({ code: 'manifest_invalid' });

    // A persisted import job of an unregistered profile is reported as such and never continued.
    const metrics = database('metrics'), target = database('metrics'), m2 = bucket(), mid = crypto.randomUUID(); seedMetrics(metrics.sql, 3);
    const exporter = new SnapshotStore(metrics.ctx, m2.binding, 'metrics', 'source'); await exporter.start(mid);
    const root = (await exported(exporter, mid)).manifestHash!;
    const restore = new SnapshotStore(target.ctx, m2.binding, 'metrics', 'source');
    expect((await restore.importStep(mid, root)).profileVersion).toBe(3);
    target.sql.exec('UPDATE __recovery_import_jobs SET profile_version = 0 WHERE id = ?', mid);
    await expect(restore.importStep(mid, root)).rejects.toMatchObject({ code: 'profile_mismatch' });
    expect(await restore.importStatus(mid)).toMatchObject({ profileVersion: 0, tableCount: 1, verified: false });
  });
});
