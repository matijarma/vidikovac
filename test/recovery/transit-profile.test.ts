import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import { SnapshotStore, TABLE_SPECS, SNAPSHOT_PROFILES, SNAPSHOT_PROFILE_VERSION, sha256Hex, type ExportStatus, type ImportStatus } from '../../worker/recovery/store';
import { FORECAST_TABLE_SPECS, ensureForecastSchema } from '../../worker/twin/forecast-schema';
import { TRANSIT_TABLE_SPECS } from '../../worker/twin/transit-schema';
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
  if(kind==='twin')ensureForecastSchema(sql);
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


it('profile 3 preserves older immutable registries and appends all transit tables', () => {
 expect(SNAPSHOT_PROFILE_VERSION).toBe(3);
 expect(Object.keys(SNAPSHOT_PROFILES)).toEqual(['1','2','3']);
 expect(SNAPSHOT_PROFILES[3].twin).toEqual([...SNAPSHOT_PROFILES[2].twin,...TRANSIT_TABLE_SPECS,...FORECAST_TABLE_SPECS.filter(s=>s.name==='forecast_daily')]);
 expect(SNAPSHOT_PROFILES[3].metrics).toEqual(SNAPSHOT_PROFILES[1].metrics);
 expect(Object.isFrozen(SNAPSHOT_PROFILES[3].twin)).toBe(true);
});
it('profile 3 captures and restores private processing and public aggregate rows coherently', async () => {
 const src=database('twin'), dst=database('twin'), r2=bucket(), id=crypto.randomUUID();
 src.sql.exec('INSERT INTO transit_episode_checkpoint VALUES (?, ?, ?, ?)', 'opaque', 123, 999, '{"cursor":123}');
 src.sql.exec('INSERT INTO transit_episode_learning VALUES (?, ?)', 'scope', '{"planner":true}');
 src.sql.exec('INSERT INTO transit_observation_meta VALUES (?, ?)', 'configuration', '{}');
 src.sql.exec("INSERT INTO forecast_issues VALUES (1, 1000, '{\"issuedAtMs\":1000}')");
 src.sql.exec("INSERT INTO forecast_truth VALUES (2000, '{\"reports\":[]}')");
 src.sql.exec("INSERT INTO forecast_grades VALUES (30, 1, '[]')");
 src.sql.exec("INSERT INTO forecast_daily VALUES ('tram', '2026-11-27', 30, '{}', '[]')");
 const store=new SnapshotStore(src.ctx,r2.binding,'twin','source');
 expect((await store.start(id)).profileVersion).toBe(3);
 const done=await exported(store,id);
 const restored=await imported(new SnapshotStore(dst.ctx,r2.binding,'twin','source'),id,done.manifestHash!);
 expect(restored.verified).toBe(true);
 for(const table of [...TRANSIT_TABLE_SPECS, ...FORECAST_TABLE_SPECS]) expect(dst.sql.exec('SELECT * FROM '+table.name).toArray()).toEqual(['forecast_issues','forecast_truth','forecast_grades'].includes(table.name)?[]:src.sql.exec('SELECT * FROM '+table.name).toArray());
});
it.each([1,2] as const)('continues a captured profile %s and restores it into profile 3', async profile => {
 const src=database('twin'), dst=database('twin'), r2=bucket(), id=crypto.randomUUID();
 src.sql.exec("INSERT INTO state VALUES (1,1,NULL,'legacy')");
 if (profile === 2) src.sql.exec("INSERT INTO legacy_learning_state VALUES (7, 1, NULL, 'quarantined')");
 const store=new SnapshotStore(src.ctx,r2.binding,'twin','source');
 await store.start(id);
 const keep=SNAPSHOT_PROFILES[profile].twin.length;
 src.ctx.storage.transactionSync(()=>{
   for(const spec of SNAPSHOT_PROFILES[3].twin.slice(keep)){
     src.sql.exec('DROP TABLE __recovery_copy_'+spec.name);
     src.sql.exec('DROP TABLE '+spec.name);
   }
   src.sql.exec('DELETE FROM __recovery_export_tables WHERE job_id=? AND table_index>=?',id,keep);
   src.sql.exec('UPDATE __recovery_export_jobs SET profile_version=?,rows_total=(SELECT sum(row_count) FROM __recovery_export_tables WHERE job_id=?) WHERE id=?',profile,id,id);
 });
 const done=await exported(store,id);
 expect(done.profileVersion).toBe(profile);
 expect((await imported(new SnapshotStore(dst.ctx,r2.binding,'twin','source'),id,done.manifestHash!)).verified).toBe(true);
 if (profile === 2) expect(dst.sql.exec('SELECT body FROM legacy_learning_state').toArray()).toEqual([{ body: 'quarantined' }]);
 for(const spec of [...TRANSIT_TABLE_SPECS, ...FORECAST_TABLE_SPECS]) expect(dst.sql.exec('SELECT * FROM '+spec.name).toArray()).toEqual([]);
});


it.each(['nonempty', 'altered', 'unknown'] as const)('refuses profile-2 import with %s higher-profile state before creating a job', async fault => {
  const src = database('twin'), dst = database('twin'), r2 = bucket(), id = crypto.randomUUID();
  const store = new SnapshotStore(src.ctx, r2.binding, 'twin', 'source');
  await store.start(id);
  const keep = SNAPSHOT_PROFILES[2].twin.length;
  for (const spec of SNAPSHOT_PROFILES[3].twin.slice(keep)) {
    src.sql.exec('DROP TABLE __recovery_copy_' + spec.name);
    src.sql.exec('DROP TABLE ' + spec.name);
  }
  src.sql.exec('DELETE FROM __recovery_export_tables WHERE job_id=? AND table_index>=?', id, keep);
  src.sql.exec('UPDATE __recovery_export_jobs SET profile_version=2 WHERE id=?', id);
  const done = await exported(store, id);
  if (fault === 'nonempty') dst.sql.exec("INSERT INTO forecast_daily VALUES ('tram','2026-11-23',30,'p','{}')");
  if (fault === 'altered') dst.sql.exec('ALTER TABLE forecast_truth ADD COLUMN unexpected TEXT');
  if (fault === 'unknown') dst.sql.exec('CREATE TABLE future_authoritative_history (body TEXT)');
  await expect(new SnapshotStore(dst.ctx, r2.binding, 'twin', 'source').importStep(id, done.manifestHash!))
    .rejects.toMatchObject({ code: fault === 'nonempty' ? 'destination_not_empty' : fault === 'altered' ? 'schema_mismatch' : 'schema_unknown_table' });
  expect(dst.sql.exec("SELECT name FROM sqlite_master WHERE name LIKE '__recovery_%'").toArray()).toEqual([]);
});
