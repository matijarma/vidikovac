import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { SnapshotStore, TABLE_SPECS, CHUNK_MAX_BYTES, chunkKey, manifestKey, sha256Hex, type ExportStatus, type ImportStatus } from '../../worker/recovery/store';
import { RecoveryMaintenance } from '../../worker/recovery/access';
import type { Env } from '../../worker/env';

// Real SQLite tests for transaction rollback, schema inspection, fragment
// storage and readback. Worker tests additionally cover DO/R2 runtime limits.
function database(kind: 'twin' | 'metrics') {
  const db = new DatabaseSync(':memory:');
  for (const table of TABLE_SPECS[kind]) {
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
    expect((await store.start(crypto.randomUUID())).profileVersion).toBe(1);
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
