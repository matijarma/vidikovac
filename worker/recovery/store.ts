// Recovery snapshots of one Durable Object's SQLite, to and from a private R2
// prefix. The core only: no HTTP, no authorization, no alarms, no runtime.
//
// EXPORT (on the live source object): `start` copies every allowlisted
// application table into fixed `__recovery_copy_<table>` tables inside ONE
// synchronous transaction under blockConcurrencyWhile, so the capture is a
// consistent cut and the source tables are never written. `step` then streams
// the copies as canonical NDJSON records `[table, values]\n` in source rowid
// order, cut on raw UTF-8 bytes into chunks of at most CHUNK_MAX_BYTES (a large
// record simply spans chunks), and finally writes manifest.json. Every R2 put
// precedes the checkpoint that records it; a chunk is a pure function of the
// persisted cursor and the immutable copies, so a put that succeeded under a
// checkpoint that did not is retried with the same key and the same bytes.
//
// IMPORT (on an empty, inert sandbox object): `importStep` trusts nothing in
// R2 until the manifest bytes hash to the caller's externally kept receipt,
// then verifies each chunk against that manifest, inserts rows into the FIXED
// tables/columns with bound parameters, and finally reads every table back in
// rowid order and recomputes the per-table content hash chains. Only a full
// readback match reaches phase 'verified'. The captured alarm is recorded as
// data and never restored; manifest SQL is recorded as data and never run.
//
// The caller (the DO wrapper) owns authorization, sandbox identity, and the
// serialization of maintenance calls; this class never ticks, publishes,
// records metrics, or touches alarms.

import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { LEARNING_TABLE_SPECS } from '../twin/learning-schema';
import { TRANSIT_TABLE_SPECS } from '../twin/transit-schema';
import { FORECAST_TABLE_SPECS } from '../twin/forecast-schema';

// ---- constants --------------------------------------------------------------

export type SnapshotKind = 'twin' | 'metrics';

export const RECOVERY_PREFIX = '__recovery_';
export const R2_ROOT = 'private/recovery/snapshots';
export const MANIFEST_FORMAT = 'kajima-recovery-snapshot/1';
/** Every table/column profile this code can continue, serialize, import and verify. */
export type SnapshotProfileVersion = 1 | 2 | 3;
/** The profile NEW captures use. Existing jobs and manifests keep their own; receipts pin it. */
export const SNAPSHOT_PROFILE_VERSION = 3 as const;
/** The first profile whose Twin capture includes the learning tables (a learning baseline needs one). */
export const FIRST_LEARNING_PROFILE: SnapshotProfileVersion = 2;
/** Largest R2 chunk body, and largest bookkeeping BLOB row on import. */
export const CHUNK_MAX_BYTES = 256 * 1024;
/** Source rows started (or continued) in one chunk, at most. */
export const ROWS_PER_CHUNK = 256;
/** Chunks written (export) or applied (import) per call, at most. */
export const CHUNKS_PER_STEP = 4;
export const MANIFEST_MAX_BYTES = 16 * 1024 * 1024;
export const MAX_CHUNKS = 65536;
/** Largest single serialized record ever assembled in memory. */
export const RECORD_MAX_BYTES = 16 * 1024 * 1024;
/** Rows read back per verification call, at most. */
export const VERIFY_ROWS_PER_CALL = 1000;
/** Bytes hashed per verification call, at most (a call stops early past it). */
const VERIFY_BYTES_PER_CALL = 32 * 1024 * 1024;
/** Seed of every table content chain: h0, then h(i) = sha256(h(i-1) hex + record bytes). */
export const CHAIN_SEED = '0'.repeat(64);

const BOOKMARK_MAX_CHARS = 1024;
const SCHEMA_SQL_MAX_CHARS = 64 * 1024;
const SCHEMA_OBJECTS_MAX = 1000;
const ERROR_TEXT_MAX_CHARS = 300;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const HEX64_RE = /^[0-9a-f]{64}$/;
const IDENT_RE = /^[a-z_][a-z0-9_]*$/;
// eslint-disable-next-line no-control-regex
const SOURCE_ID_RE = /^[^\u0000-\u001f\u007f]{1,256}$/;

const ENCODER = new TextEncoder();

// ---- the allowlist ------------------------------------------------------------

/** [name, declared type, notnull, pk ordinal] exactly as PRAGMA table_info reports it. */
export type ColumnSpec = readonly [name: string, type: 'INTEGER' | 'TEXT' | 'REAL', notnull: 0 | 1, pk: number];

export interface TableSpec {
  readonly name: string;
  readonly columns: readonly ColumnSpec[];
}

export type ProfileTableSpecs = Readonly<Record<SnapshotKind, readonly TableSpec[]>>;

/** Profile 1, frozen: the schemas of worker/twin/persist.ts ensureSchema and
 *  worker/metrics-do.ts before the learning quarantine tables, in capture order. */
const PROFILE_1_SPECS: ProfileTableSpecs = {
  twin: [
    { name: 'state', columns: [['tick_at', 'INTEGER', 0, 1], ['header_ts', 'INTEGER', 0, 0], ['etag', 'TEXT', 0, 0], ['body', 'TEXT', 1, 0]] },
    { name: 'meta', columns: [['key', 'TEXT', 0, 1], ['value', 'TEXT', 1, 0]] },
    {
      name: 'patterns',
      columns: [
        ['idx', 'INTEGER', 0, 1],
        ['route', 'TEXT', 1, 0],
        ['direction', 'INTEGER', 1, 0],
        ['shape', 'TEXT', 0, 0],
        ['headsign', 'TEXT', 1, 0],
        ['stops', 'TEXT', 1, 0],
        ['sched', 'TEXT', 1, 0],
        ['dwell', 'TEXT', 1, 0],
      ],
    },
    { name: 'trips', columns: [['trip_id', 'TEXT', 0, 1], ['pattern', 'INTEGER', 1, 0], ['block', 'TEXT', 1, 0], ['start', 'INTEGER', 1, 0], ['service', 'TEXT', 1, 0]] },
    { name: 'blocks', columns: [['block', 'TEXT', 0, 1], ['trips', 'TEXT', 1, 0]] },
    { name: 'edge_time', columns: [['edge', 'INTEGER', 1, 1], ['band', 'INTEGER', 1, 2], ['daytype', 'INTEGER', 1, 3], ['hist', 'TEXT', 1, 0], ['n', 'INTEGER', 1, 0]] },
    { name: 'stop_dwell', columns: [['stop', 'TEXT', 1, 1], ['band', 'INTEGER', 1, 2], ['daytype', 'INTEGER', 1, 3], ['hist', 'TEXT', 1, 0], ['n', 'INTEGER', 1, 0]] },
    {
      name: 'node_wait',
      columns: [['node', 'INTEGER', 1, 1], ['band', 'INTEGER', 1, 2], ['daytype', 'INTEGER', 1, 3], ['hist', 'TEXT', 1, 0], ['n', 'INTEGER', 1, 0], ['passes', 'INTEGER', 1, 0]],
    },
    { name: 'stop_dwell_recent', columns: [['stop', 'TEXT', 1, 1], ['at', 'INTEGER', 1, 2], ['seconds', 'REAL', 1, 0]] },
  ],
  metrics: [
    {
      name: 'metrics_hourly',
      columns: [['day', 'TEXT', 1, 1], ['hour', 'INTEGER', 1, 2], ['event', 'TEXT', 1, 3], ['dim1', 'TEXT', 1, 4], ['dim2', 'TEXT', 1, 5], ['count', 'INTEGER', 1, 0]],
    },
  ],
};

/** Deliberately excluded short-lived state, never archive content. This is
 * not a general exemption for unknown tables: layout and indexes stay pinned.
 * The authoritative profile/format is unchanged, so older receipts remain usable. */
export const TRANSIENT_SPECS: Readonly<Record<SnapshotKind, readonly TableSpec[]>> = {
  twin: FORECAST_TABLE_SPECS.filter(s => s.name !== 'forecast_daily'),
  metrics: [{ name: 'engagement_nonces', columns: [
    ['nonce_hash', 'TEXT', 1, 1], ['milestone_bits', 'INTEGER', 1, 0], ['expires_at', 'INTEGER', 1, 0],
  ] }],
};

function freezeSpecs(specs: readonly TableSpec[]): readonly TableSpec[] {
  // Deep copies: freezing never reaches into another module's objects, and a
  // later mutation there cannot change a registered profile.
  return Object.freeze(specs.map((spec) => Object.freeze({
    name: spec.name,
    columns: Object.freeze(spec.columns.map((column) => Object.freeze([...column]) as unknown as ColumnSpec)),
  })));
}

/**
 * Every registered profile, immutable. A persisted export job, an import job
 * and a manifest each carry their own profile, and every stage derives its
 * table list from it, never from SNAPSHOT_PROFILE_VERSION. Profile 2 appends
 * the Twin learning quarantine tables; profile 3 appends small episode
 * processing state and daily forecast aggregates. Metrics is unchanged.
 */
export const SNAPSHOT_PROFILES: Readonly<Record<SnapshotProfileVersion, ProfileTableSpecs>> = Object.freeze({
  1: Object.freeze({ twin: freezeSpecs(PROFILE_1_SPECS.twin), metrics: freezeSpecs(PROFILE_1_SPECS.metrics) }),
  2: Object.freeze({ twin: freezeSpecs([...PROFILE_1_SPECS.twin, ...LEARNING_TABLE_SPECS]), metrics: freezeSpecs(PROFILE_1_SPECS.metrics) }),
  3: Object.freeze({ twin: freezeSpecs([...PROFILE_1_SPECS.twin, ...LEARNING_TABLE_SPECS, ...TRANSIT_TABLE_SPECS, ...FORECAST_TABLE_SPECS.filter(s => s.name === 'forecast_daily')]), metrics: freezeSpecs(PROFILE_1_SPECS.metrics) }),
});

const PROFILE_VERSIONS: readonly SnapshotProfileVersion[] = Object.freeze([1, 2, 3] as const);

export function isSnapshotProfileVersion(value: unknown): value is SnapshotProfileVersion {
  return typeof value === 'number' && Number.isInteger(value) && Object.prototype.hasOwnProperty.call(SNAPSHOT_PROFILES, value);
}

/** The CURRENT profile's specs (what a fresh capture requires). Any other application table, or any other layout, fails. */
export const TABLE_SPECS: ProfileTableSpecs = SNAPSHOT_PROFILES[SNAPSHOT_PROFILE_VERSION];

/** Tables some registered profile newer than `profile` adds for `kind`. */
function higherProfileTables(kind: SnapshotKind, profile: SnapshotProfileVersion): TableSpec[] {
  const own = new Set(SNAPSHOT_PROFILES[profile][kind].map((s) => s.name));
  const extras = new Map<string, TableSpec>();
  for (const version of PROFILE_VERSIONS) {
    if (version <= profile) continue;
    for (const spec of SNAPSHOT_PROFILES[version][kind]) if (!own.has(spec.name) && !extras.has(spec.name)) extras.set(spec.name, spec);
  }
  return [...extras.values()];
}

/** Every table name any registered profile knows for `kind` (bounded cleanup and status reads). */
function knownTableNames(kind: SnapshotKind): string[] {
  const names = new Set<string>();
  for (const version of PROFILE_VERSIONS) for (const spec of SNAPSHOT_PROFILES[version][kind]) names.add(spec.name);
  return [...names];
}

/** The one row a fresh Twin's constructor writes (persist.ts ensureSchema). */
const TWIN_BOOTSTRAP_META = { key: 'index_schema_version', value: '0' } as const;

// ---- errors -------------------------------------------------------------------

export type SnapshotErrorCode =
  | 'invalid_argument'
  | 'invalid_id'
  | 'invalid_hash'
  | 'not_found'
  | 'export_conflict'
  | 'archive_exists'
  | 'object_conflict'
  | 'import_conflict'
  | 'step_conflict'
  | 'schema_unknown_table'
  | 'schema_mismatch'
  | 'profile_mismatch'
  | 'unsupported_value'
  | 'record_too_large'
  | 'too_many_chunks'
  | 'manifest_too_large'
  | 'manifest_missing'
  | 'manifest_hash_mismatch'
  | 'manifest_invalid'
  | 'destination_not_empty'
  | 'chunk_missing'
  | 'chunk_size_mismatch'
  | 'chunk_hash_mismatch'
  | 'record_invalid'
  | 'count_mismatch'
  | 'content_hash_mismatch'
  | 'bookkeeping_corrupt'
  | 'capture_failed'
  | 'export_failed'
  | 'import_failed'
  | 'r2_error'
  | 'storage_error';

const RETRYABLE_CODES: ReadonlySet<SnapshotErrorCode> = new Set(['r2_error', 'chunk_missing', 'manifest_missing', 'step_conflict', 'storage_error']);

export class SnapshotError extends Error {
  readonly code: SnapshotErrorCode;
  /** The unfinished job holding the slot, on a conflict; the job concerned otherwise, when known. */
  readonly activeId: string | null;
  /** True when the same call may succeed later with nothing changed (R2 hiccup, race). */
  readonly retryable: boolean;
  /** Fixed operation stage, never a source row or caller-provided value. */
  phase?: string;

  constructor(code: SnapshotErrorCode, message: string, activeId: string | null = null) {
    super(`${code}: ${message}`);
    this.name = 'SnapshotError';
    this.code = code;
    this.activeId = activeId;
    this.retryable = RETRYABLE_CODES.has(code);
  }
}

export function isSnapshotError(error: unknown): error is SnapshotError {
  return error instanceof SnapshotError;
}

function asSnapshotError(error: unknown, fallback: SnapshotErrorCode, activeId: string | null = null): SnapshotError {
  if (error instanceof SnapshotError) return error;
  const message = error instanceof Error ? error.message : String(error);
  return new SnapshotError(fallback, message.slice(0, ERROR_TEXT_MAX_CHARS), activeId);
}

// ---- small helpers -------------------------------------------------------------

export function isJobId(value: unknown): value is string {
  return typeof value === 'string' && UUID_RE.test(value);
}

export function isSha256Hex(value: unknown): value is string {
  return typeof value === 'string' && HEX64_RE.test(value);
}

export function assertJobId(value: unknown): asserts value is string {
  if (!isJobId(value)) throw new SnapshotError('invalid_id', 'job id must be a lowercase RFC 4122 UUID');
}

function assertSha256(value: unknown): asserts value is string {
  if (!isSha256Hex(value)) throw new SnapshotError('invalid_hash', 'expected manifest hash must be 64 lowercase hex characters');
}

export function chunkKey(id: string, kind: SnapshotKind, index: number): string {
  return `${R2_ROOT}/${id}/${kind}/chunks/${index}.bin`;
}

export function manifestKey(id: string, kind: SnapshotKind): string {
  return `${R2_ROOT}/${id}/${kind}/manifest.json`;
}

export function sha256Hex(data: Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex');
}

/** One link of a table content chain; `record` is the record WITHOUT its trailing newline. */
export function chainStep(previous: string, record: Uint8Array): string {
  return createHash('sha256').update(previous).update(record).digest('hex');
}

type CanonicalValue = string | number | null | { b64: string };

function canonicalValues(values: readonly SqlStorageValue[]): CanonicalValue[] {
  return values.map((v) => {
    if (v === null || typeof v === 'string') return v;
    if (typeof v === 'number') {
      if (!Number.isFinite(v)) throw new SnapshotError('unsupported_value', 'non-finite number in a row');
      return v;
    }
    if (v instanceof ArrayBuffer) return { b64: Buffer.from(v).toString('base64') };
    throw new SnapshotError('unsupported_value', 'unexpected SQL value type');
  });
}

/** The canonical NDJSON record `[table, values]\n` as UTF-8. */
export function encodeRecord(table: string, values: readonly SqlStorageValue[]): Uint8Array {
  const bytes = ENCODER.encode(`${JSON.stringify([table, canonicalValues(values)])}\n`);
  if (bytes.length > RECORD_MAX_BYTES) throw new SnapshotError('record_too_large', `a ${table} record exceeds ${RECORD_MAX_BYTES} bytes`);
  return bytes;
}

function decodeValue(v: unknown): SqlStorageValue {
  if (v === null || typeof v === 'string') return v;
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'object' && !Array.isArray(v)) {
    const keys = Object.keys(v);
    const b64 = (v as { b64?: unknown }).b64;
    if (keys.length === 1 && typeof b64 === 'string') {
      const buf = Buffer.from(b64, 'base64');
      if (buf.toString('base64') !== b64) throw new SnapshotError('record_invalid', 'non-canonical base64 value');
      return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length) as ArrayBuffer;
    }
  }
  throw new SnapshotError('record_invalid', 'value is not a SQL scalar');
}

/** A quoted identifier, from the fixed allowlist or our own prefix only. */
function ident(name: string): string {
  if (!IDENT_RE.test(name)) throw new SnapshotError('bookkeeping_corrupt', 'unsafe SQL identifier');
  return `"${name}"`;
}

function copyTable(table: string): string {
  return ident(`${RECOVERY_PREFIX}copy_${table}`);
}

/** The runtime's tables, never application data: SQLite's own, Cloudflare's, this
 *  module's recovery copies, and miniflare's (local `wrangler dev` wraps every
 *  SQLite Durable Object and records its name in __miniflare_do_name; production
 *  has no such table). Without the last a local rehearsal could not capture. */
function isInternalName(name: string): boolean {
  const lower = name.toLowerCase();
  return lower.startsWith('sqlite_') || lower.startsWith('_cf_') || lower.startsWith('__miniflare_') || lower.startsWith(RECOVERY_PREFIX);
}

function columnList(spec: TableSpec): string {
  return spec.columns.map((c) => ident(c[0])).join(', ');
}

function concatBytes(parts: readonly Uint8Array[], total: number): Uint8Array {
  if (parts.length === 1 && parts[0].length === total) return parts[0];
  const out = new Uint8Array(total);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

function errorText(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, ERROR_TEXT_MAX_CHARS);
}

/**
 * Checks the object's application schema against the allowlist and returns
 * each allowlisted table's original CREATE statement, in spec order. SQLite
 * and Cloudflare internals and our own prefix are ignored; any other table,
 * view or trigger, any missing table, WITHOUT ROWID/virtual tables, or any
 * column layout other than the expected one fails. Strict: `profile`'s tables
 * exactly, nothing more.
 */
export function inspectSchema(sql: SqlStorage, kind: SnapshotKind, profile: SnapshotProfileVersion = SNAPSHOT_PROFILE_VERSION): string[] {
  return inspectProfileSchema(sql, kind, profile, false).schemaSql;
}

function columnsMatch(sql: SqlStorage, spec: TableSpec): void {
  const actual = sql
    .exec<{ name: string; type: string; notnull: number; pk: number }>(`PRAGMA table_info(${ident(spec.name)})`)
    .toArray()
    .map((c) => [c.name, String(c.type).toUpperCase(), c.notnull ? 1 : 0, Number(c.pk)]);
  if (JSON.stringify(actual) !== JSON.stringify(spec.columns)) {
    // Schema metadata only, never row/default values. Keep this useful in
    // private operational logs when a historical production schema differs.
    const layout = actual.slice(0, 12).map(([name, type, notnull, pk]) =>
      `${IDENT_RE.test(String(name)) ? String(name).slice(0, 40) : '?'}:${/^[A-Z ]{0,20}$/.test(String(type)) ? type : '?'}:${notnull}:${pk}`).join(' ');
    throw new SnapshotError('schema_mismatch', `table ${spec.name} column layout ${layout}`);
  }
}

/**
 * As inspectSchema. With `allowHigher`, a table that only a NEWER registered
 * profile defines may also exist, but only with that profile's exact layout;
 * the present ones are returned so the caller can require them empty.
 */
function inspectProfileSchema(sql: SqlStorage, kind: SnapshotKind, profile: SnapshotProfileVersion, allowHigher: boolean): { schemaSql: string[]; extras: TableSpec[] } {
  const specs = SNAPSHOT_PROFILES[profile][kind];
  // Transient tables are profile-independent: pinned in layout and indexes,
  // never captured, and tolerated (not required) in every profile.
  const transient = new Map(TRANSIENT_SPECS[kind].map(spec => [spec.name, spec]));
  const seenTransient = new Set<string>(), seenTransientIndexes = new Set<string>();
  const index = new Map(specs.map((s, i) => [s.name, i] as const));
  const higher = new Map(allowHigher ? higherProfileTables(kind, profile).map((s) => [s.name, s] as const) : []);
  const present = new Set<string>();
  const schemaSql: (string | null)[] = specs.map(() => null);
  let seen = 0;
  for (const row of sql.exec<{ type: string; name: string; tbl_name: string; sql: string | null }>(
    `SELECT type, name, tbl_name, sql FROM sqlite_master LIMIT ${SCHEMA_OBJECTS_MAX + 1}`,
  )) {
    if (++seen > SCHEMA_OBJECTS_MAX) throw new SnapshotError('schema_unknown_table', 'too many schema objects');
    if (isInternalName(row.name) || isInternalName(row.tbl_name)) continue;
    const excluded = transient.get(row.tbl_name);
    if (excluded && row.type === 'table') {
      const table = sql.exec<{ schema: string; name: string; type: string; ncol: number; wr: number }>('PRAGMA table_list')
        .toArray().find(t => t.schema === 'main' && t.name === row.name);
      if (row.name !== excluded.name || !table || table.type !== 'table' || table.wr !== (row.name === 'engagement_nonces' ? 1 : 0) || table.ncol !== excluded.columns.length) {
        throw new SnapshotError('schema_mismatch', 'transient table layout changed');
      }
      const allColumns = sql.exec<{ name: string; type: string; notnull: number; pk: number; hidden: number }>(`PRAGMA table_xinfo(${ident(row.name)})`).toArray();
      if (allColumns.some(c => c.hidden !== 0)) throw new SnapshotError('schema_mismatch', 'generated transient column');
      const columns = allColumns.map(c => [c.name, c.type.toUpperCase(), c.notnull ? 1 : 0, Number(c.pk)]);
      if (JSON.stringify(columns) !== JSON.stringify(excluded.columns)) throw new SnapshotError('schema_mismatch', 'transient columns changed');
      seenTransient.add(row.name);
      continue;
    }
    if (excluded && row.type === 'index') {
      if (row.name !== ({ engagement_nonces: 'engagement_nonces_expiry', forecast_grades: 'forecast_grades_slot' } as Record<string,string>)[row.tbl_name]) throw new SnapshotError('schema_mismatch', 'unknown transient index');
      const index = sql.exec<{ name: string; unique: number; partial: number; origin: string }>(`PRAGMA index_list(${ident(row.tbl_name)})`)
        .toArray().find(i => i.name === row.name);
      if (!index || index.unique !== 0 || index.partial !== 0 || index.origin !== 'c') throw new SnapshotError('schema_mismatch', 'transient index constraints changed');
      const columns = sql.exec<{ name: string }>(`PRAGMA index_info(${ident(row.name)})`).toArray().map(c => c.name);
      if (JSON.stringify(columns) !== JSON.stringify(row.tbl_name === 'forecast_grades' ? ['slot'] : ['expires_at'])) throw new SnapshotError('schema_mismatch', 'transient index changed');
      seenTransientIndexes.add(row.tbl_name);
      continue;
    }
    if (row.type === 'table') {
      const i = index.get(row.name);
      const extra = i === undefined && higher.has(row.name);
      if (i === undefined && !extra) throw new SnapshotError('schema_unknown_table', `unknown application table ${IDENT_RE.test(row.name) ? row.name.slice(0, 64) : '[identifier omitted]'}`);
      const text = row.sql ?? '';
      if (/without\s+rowid/i.test(text) || /^\s*create\s+virtual/i.test(text)) throw new SnapshotError('schema_mismatch', `${row.name} is not an ordinary rowid table`);
      if (text.length > SCHEMA_SQL_MAX_CHARS) throw new SnapshotError('schema_mismatch', `${row.name} schema text too long`);
      if (i !== undefined) schemaSql[i] = text;
      else present.add(row.name);
    } else if (row.type === 'index') {
      if (!index.has(row.tbl_name) && !higher.has(row.tbl_name)) throw new SnapshotError('schema_unknown_table', 'index on an unknown table');
    } else {
      throw new SnapshotError('schema_unknown_table', `unexpected schema ${row.type} ${JSON.stringify(row.name.slice(0, 64))}`);
    }
  }
  for (const table of seenTransient) if (['engagement_nonces','forecast_grades'].includes(table) && !seenTransientIndexes.has(table)) throw new SnapshotError('schema_mismatch', 'transient index missing');
  specs.forEach((spec, i) => {
    if (schemaSql[i] === null) throw new SnapshotError('schema_mismatch', `table ${spec.name} is missing`);
    columnsMatch(sql, spec);
  });
  const extras = [...higher.values()].filter((spec) => present.has(spec.name));
  for (const spec of extras) columnsMatch(sql, spec);
  return { schemaSql: schemaSql as string[], extras };
}

// ---- public shapes --------------------------------------------------------------

export interface BookmarkRecord {
  status: 'recorded' | 'unavailable';
  value: string | null;
}

export interface ManifestTable {
  name: string;
  columns: ColumnSpec[];
  /** The source's CREATE statement, as data. Never executed. */
  schemaSql: string;
  rowCount: number;
  /** Final link of the table's content chain (CHAIN_SEED for an empty table). */
  contentHash: string;
}

export interface ManifestChunk {
  index: number;
  key: string;
  bytes: number;
  sha256: string;
}

export interface SnapshotManifest {
  format: typeof MANIFEST_FORMAT;
  /** The profile the job was CAPTURED under, not the code's current one. */
  profileVersion: SnapshotProfileVersion;
  id: string;
  kind: SnapshotKind;
  sourceObjectId: string;
  captureAt: number;
  /** The source's alarm at capture, as data. Never restored. */
  alarmAt: number | null;
  bookmark: BookmarkRecord;
  tables: ManifestTable[];
  chunks: ManifestChunk[];
  totalRows: number;
  totalBytes: number;
}

export interface TableProgress {
  name: string;
  rowCount: number;
  done: boolean;
}

export type ExportPhase = 'exporting' | 'complete' | 'failed';

export interface ExportStatus {
  role: 'export';
  profileVersion: number;
  id: string;
  kind: SnapshotKind;
  sourceObjectId: string;
  phase: ExportPhase;
  captureAt: number;
  alarmAt: number | null;
  bookmark: BookmarkRecord;
  tableCount: number;
  tableIndex: number;
  rowsTotal: number;
  rowsEmitted: number;
  chunkCount: number;
  bytesEmitted: number;
  /** Root hash of manifest.json; set only once the manifest is written. Keep it as the receipt. */
  manifestHash: string | null;
  manifestBytes: number | null;
  errorCode: string | null;
  /** Last retryable failure (cleared by the next successful checkpoint). */
  lastError: string | null;
  tables: TableProgress[];
}

export type ImportPhase = 'importing' | 'verifying' | 'verified' | 'failed';

export interface ImportStatus {
  role: 'import';
  profileVersion: number;
  id: string;
  kind: SnapshotKind;
  sourceObjectId: string;
  phase: ImportPhase;
  /** The caller's trusted receipt the manifest bytes matched. */
  manifestHash: string;
  captureAt: number;
  /** The source's alarm at capture, recorded only. Never restored. */
  alarmAt: number | null;
  chunkCount: number;
  chunksImported: number;
  bytesTotal: number;
  rowsTotal: number;
  rowsInserted: number;
  rowsVerified: number;
  tableCount: number;
  verifyTableIndex: number;
  bufferedBytes: number;
  /** True only after every table was read back and matched count and content chain. */
  verified: boolean;
  errorCode: string | null;
  lastError: string | null;
}

// ---- bookkeeping rows -------------------------------------------------------------

const EXPORT_JOBS = `${RECOVERY_PREFIX}export_jobs`;
const EXPORT_TABLES = `${RECOVERY_PREFIX}export_tables`;
const EXPORT_CHUNKS = `${RECOVERY_PREFIX}export_chunks`;
const IMPORT_JOBS = `${RECOVERY_PREFIX}import_jobs`;
const IMPORT_TABLES = `${RECOVERY_PREFIX}import_tables`;
const IMPORT_CHUNKS = `${RECOVERY_PREFIX}import_chunks`;
const IMPORT_BUFFER = `${RECOVERY_PREFIX}import_buffer`;

type ExportJobRow = {
  id: string;
  kind: string;
  source_object_id: string;
  profile_version: number;
  phase: string;
  created_at: number;
  capture_at: number;
  alarm_at: number | null;
  bookmark: string | null;
  bookmark_status: string;
  table_index: number;
  row_id: number | null;
  byte_offset: number;
  cur_chain: string;
  cur_rows: number;
  chunk_count: number;
  rows_total: number;
  rows_emitted: number;
  bytes_emitted: number;
  manifest_hash: string | null;
  manifest_bytes: number | null;
  error_code: string | null;
  last_error: string | null;
  updated_at: number;
  completed_at: number | null;
};

type TableRow = { table_index: number; name: string; schema_sql: string; row_count: number; content_hash: string | null };
type ChunkRow = { idx: number; bytes: number; sha256: string };

type ImportJobRow = {
  id: string;
  kind: string;
  source_object_id: string;
  profile_version: number;
  manifest_hash: string;
  phase: string;
  created_at: number;
  updated_at: number;
  capture_at: number;
  alarm_at: number | null;
  bookmark_status: string;
  chunk_count: number;
  next_chunk: number;
  total_bytes: number;
  rows_total: number;
  rows_inserted: number;
  cur_table: number;
  cur_table_rows: number;
  buffer_bytes: number;
  verify_table: number;
  verify_after: number | null;
  verify_chain: string;
  verify_rows: number;
  rows_verified: number;
  error_code: string | null;
  last_error: string | null;
  verified_at: number | null;
};

interface ExportCursor {
  tableIndex: number;
  /** Last emitted rowid, or the partial row's id; null before a table starts. */
  rowId: number | null;
  /** Bytes emitted from the partial row; 0 means resume AFTER rowId. */
  byteOffset: number;
  /** Current table's chain over every record already started. */
  chain: string;
  tableRows: number;
  rowsEmitted: number;
}

const EXPORT_TERMINAL: ReadonlySet<SnapshotErrorCode> = new Set([
  'unsupported_value',
  'record_too_large',
  'too_many_chunks',
  'manifest_too_large',
  'count_mismatch',
  'bookkeeping_corrupt',
  'object_conflict',
]);

const IMPORT_TERMINAL: ReadonlySet<SnapshotErrorCode> = new Set([
  'chunk_size_mismatch',
  'chunk_hash_mismatch',
  'record_invalid',
  'record_too_large',
  'count_mismatch',
  'content_hash_mismatch',
  'unsupported_value',
  'bookkeeping_corrupt',
  'schema_mismatch',
]);

// ---- the store ----------------------------------------------------------------------

export class SnapshotStore {
  private readonly storage: DurableObjectStorage;
  private readonly sql: SqlStorage;
  // Deliberately no instance-wide table list: each operation derives its specs
  // from the persisted job (or manifest) it acts on, so concurrent calls on
  // jobs of different profiles can never observe each other's profile.

  /**
   * @param sourceObjectId On export, this object's id. On import, the id of
   *   the object the snapshot was CAPTURED from: the manifest must name it.
   */
  constructor(
    private readonly ctx: DurableObjectState,
    private readonly bucket: R2Bucket,
    private readonly kind: SnapshotKind,
    private readonly sourceObjectId: string,
  ) {
    if (kind !== 'twin' && kind !== 'metrics') throw new SnapshotError('invalid_argument', 'kind must be twin or metrics');
    if (typeof sourceObjectId !== 'string' || !SOURCE_ID_RE.test(sourceObjectId)) throw new SnapshotError('invalid_argument', 'sourceObjectId must be 1-256 printable characters');
    this.storage = ctx.storage;
    this.sql = ctx.storage.sql;
  }

  /** The registered specs of a persisted profile, or null for profile 0/unknown. */
  private specsOf(profile: number): readonly TableSpec[] | null {
    return isSnapshotProfileVersion(profile) ? SNAPSHOT_PROFILES[profile][this.kind] : null;
  }

  // ======================= export ==========================================================

  /** Captures a consistent copy and opens export job `id`. Idempotent for an existing id (any phase). */
  async start(id: string): Promise<ExportStatus> {
    assertJobId(id);
    const existing = this.readExportJob(id);
    if (existing) return this.exportStatusOf(existing);
    const active = this.activeExportId();
    if (active) throw new SnapshotError('export_conflict', 'another export is unfinished', active);
    // A source restored from PITR may have lost its job ledger while the
    // completed private archive still exists. Never reuse that identity.
    try {
      if (await this.bucket.head(manifestKey(id, this.kind))) throw new SnapshotError('archive_exists', 'completed archive exists without a source job ledger', id);
    } catch (error) {
      if (error instanceof SnapshotError) throw error;
      throw new SnapshotError('r2_error', `archive lookup failed: ${errorText(error)}`, id);
    }

    // Errors are caught INSIDE the callback and thrown outside: a throw out of
    // blockConcurrencyWhile resets the object, which a refused capture does not merit.
    let captureFailed = false;
    let captureError: unknown;
    let phase = 'capture-gate';
    await this.ctx.blockConcurrencyWhile(async (): Promise<void> => {
      try {
        phase = 'capture-alarm';
        const alarmAt = await this.storage.getAlarm();
        phase = 'capture-bookmark';
        const bookmark = await this.readBookmark();
        const captureAt = Date.now();
        // No await from here on: every source table is copied in one synchronous transaction.
        phase = 'capture-transaction';
        this.storage.transactionSync(() => this.captureSync(id, captureAt, alarmAt, bookmark, value => { phase = value; }));
      } catch (error) {
        captureFailed = true;
        captureError = error;
      }
    });
    // Capture the error through the closure: never mask the actual native
    // failure by relying on a runtime-specific callback result value.
    if (captureFailed) {
      const failure = asSnapshotError(captureError, 'capture_failed', id);
      failure.phase = phase;
      throw failure;
    }
    return this.status(id);
  }

  /** Bounded summary of export job `id`. */
  async status(id: string): Promise<ExportStatus> {
    assertJobId(id);
    const job = this.readExportJob(id);
    if (!job) throw new SnapshotError('not_found', 'no such export job', id);
    return this.exportStatusOf(job);
  }

  /** Writes up to CHUNKS_PER_STEP chunks, then the manifest once every chunk is in R2. */
  async step(id: string): Promise<ExportStatus> {
    assertJobId(id);
    let job = this.readExportJob(id);
    if (!job) throw new SnapshotError('not_found', 'no such export job', id);
    if (job.phase !== 'exporting') return this.exportStatusOf(job);
    // The capture's own profile governs the whole continuation: an unfinished
    // profile-1 capture finishes as profile 1 from its existing copies.
    const profile = job.profile_version;
    if (!isSnapshotProfileVersion(profile)) {
      const failure = new SnapshotError('profile_mismatch', 'unfinished capture belongs to an unsupported profile', id);
      this.failExport(id, failure);
      throw failure;
    }
    const specs = SNAPSHOT_PROFILES[profile][this.kind];
    try {
      const tables = this.readTables(EXPORT_TABLES, id, specs);
      if (tables.length !== specs.length) throw new SnapshotError('bookkeeping_corrupt', 'export table rows do not match the allowlist');
      for (const spec of specs) {
        if (!this.tableExists(`${RECOVERY_PREFIX}copy_${spec.name}`)) throw new SnapshotError('bookkeeping_corrupt', `capture copy of ${spec.name} is missing`);
      }
      for (let n = 0; n < CHUNKS_PER_STEP && job.table_index < specs.length; n++) {
        const built = this.buildChunk(job, tables, specs);
        const index = job.chunk_count;
        let descriptor: ChunkRow | null = null;
        if (built.body.length > 0) {
          if (index >= MAX_CHUNKS) throw new SnapshotError('too_many_chunks', `snapshot needs more than ${MAX_CHUNKS} chunks`);
          descriptor = { idx: index, bytes: built.body.length, sha256: sha256Hex(built.body) };
          await this.put(chunkKey(id, this.kind, index), built.body, descriptor.sha256);
        }
        // Progress only after the put succeeded; a failed checkpoint regenerates the same bytes.
        const expected = job.chunk_count;
        this.storage.transactionSync(() => {
          const now = this.readExportJob(id);
          if (!now || now.phase !== 'exporting' || now.chunk_count !== expected) throw new SnapshotError('step_conflict', 'export job moved under this step', id);
          if (now.profile_version !== profile) throw new SnapshotError('bookkeeping_corrupt', 'export job profile changed under this step', id);
          if (descriptor) this.sql.exec(`INSERT OR REPLACE INTO ${EXPORT_CHUNKS} (job_id, idx, bytes, sha256) VALUES (?, ?, ?, ?)`, id, descriptor.idx, descriptor.bytes, descriptor.sha256);
          for (const f of built.finished) this.sql.exec(`UPDATE ${EXPORT_TABLES} SET content_hash = ? WHERE job_id = ? AND table_index = ?`, f.hash, id, f.index);
          const c = built.next;
          this.sql.exec(
            `UPDATE ${EXPORT_JOBS} SET table_index = ?, row_id = ?, byte_offset = ?, cur_chain = ?, cur_rows = ?, chunk_count = ?, rows_emitted = ?,
               bytes_emitted = bytes_emitted + ?, last_error = NULL, updated_at = ? WHERE id = ?`,
            c.tableIndex,
            c.rowId,
            c.byteOffset,
            c.chain,
            c.tableRows,
            descriptor ? expected + 1 : expected,
            c.rowsEmitted,
            built.body.length,
            Date.now(),
            id,
          );
        });
        for (const f of built.finished) tables[f.index].content_hash = f.hash;
        job = this.mustReadExportJob(id);
      }
      if (job.table_index >= specs.length) await this.finishExport(job, tables, profile, specs);
    } catch (error) {
      const failure = asSnapshotError(error, 'storage_error', id);
      if (EXPORT_TERMINAL.has(failure.code)) this.failExport(id, failure);
      else this.noteExportError(id, failure);
      throw failure;
    }
    return this.status(id);
  }

  /** Gives up unfinished export `id`: marks it failed, drops its copies, frees the slot. R2 objects stay. */
  async abandon(id: string): Promise<ExportStatus> {
    assertJobId(id);
    const job = this.readExportJob(id);
    if (!job) throw new SnapshotError('not_found', 'no such export job', id);
    if (job.phase === 'exporting') this.failExport(id, new SnapshotError('export_failed', 'abandoned', id));
    return this.status(id);
  }

  private captureSync(id: string, captureAt: number, alarmAt: number | null, bookmark: BookmarkRecord, mark: (phase: string) => void): void {
    mark('capture-bookkeeping');
    this.ensureExportTables();
    if (this.readExportJob(id)) return;
    const active = this.activeExportId();
    if (active) throw new SnapshotError('export_conflict', 'another export is unfinished', active);
    mark('capture-schema');
    // A fresh capture always uses, and requires exactly, the current profile.
    const profile = SNAPSHOT_PROFILE_VERSION;
    const specs = SNAPSHOT_PROFILES[profile][this.kind];
    const schemaSql = inspectSchema(this.sql, this.kind, profile);
    const counts: number[] = [];
    for (const spec of specs) {
      mark(`capture-copy-${spec.name}`);
      const copy = copyTable(spec.name);
      const cols = columnList(spec);
      // Preserve the native layout, including INTEGER PRIMARY KEY's rowid
      // alias. Adding a sequence column would add payload bytes to a legal
      // near-2MiB state row and make an otherwise valid capture fail.
      const definitions = spec.columns.map(([name, type, notnull]) => `${ident(name)} ${type}${notnull ? ' NOT NULL' : ''}`);
      const primary = spec.columns.filter(column => column[3] > 0).sort((a, b) => a[3] - b[3]).map(column => ident(column[0]));
      this.sql.exec(`DROP TABLE IF EXISTS ${copy}`);
      this.sql.exec(`CREATE TABLE ${copy} (${definitions.join(', ')}, PRIMARY KEY (${primary.join(', ')}))`);
      this.sql.exec(`INSERT INTO ${copy} (rowid, ${cols}) SELECT rowid, ${cols} FROM ${ident(spec.name)} ORDER BY rowid`);
      counts.push(this.sql.exec<{ c: number }>(`SELECT count(*) AS c FROM ${copy}`).one().c);
    }
    const total = counts.reduce((a, b) => a + b, 0);
    mark('capture-metadata');
    this.sql.exec(
      `INSERT INTO ${EXPORT_JOBS} (id, kind, source_object_id, profile_version, phase, created_at, capture_at, alarm_at, bookmark, bookmark_status,
         table_index, row_id, byte_offset, cur_chain, cur_rows, chunk_count, rows_total, rows_emitted, bytes_emitted, updated_at)
       VALUES (?, ?, ?, ?, 'exporting', ?, ?, ?, ?, ?, 0, NULL, 0, ?, 0, 0, ?, 0, 0, ?)`,
      id,
      this.kind,
      this.sourceObjectId,
      profile,
      captureAt,
      captureAt,
      alarmAt,
      bookmark.value,
      bookmark.status,
      CHAIN_SEED,
      total,
      captureAt,
    );
    specs.forEach((spec, i) => {
      this.sql.exec(`INSERT INTO ${EXPORT_TABLES} (job_id, table_index, name, schema_sql, row_count) VALUES (?, ?, ?, ?, ?)`, id, i, spec.name, schemaSql[i], counts[i]);
    });
  }

  /** Builds the next chunk from the persisted cursor, deterministically. Reads copies only. */
  private buildChunk(job: ExportJobRow, tables: TableRow[], specs: readonly TableSpec[]): { body: Uint8Array; next: ExportCursor; finished: { index: number; hash: string }[] } {
    const next: ExportCursor = {
      tableIndex: job.table_index,
      rowId: job.row_id,
      byteOffset: job.byte_offset,
      chain: job.cur_chain,
      tableRows: job.cur_rows,
      rowsEmitted: job.rows_emitted,
    };
    const finished: { index: number; hash: string }[] = [];
    const parts: Uint8Array[] = [];
    let size = 0;
    let rows = 0;
    while (next.tableIndex < specs.length && size < CHUNK_MAX_BYTES && rows < ROWS_PER_CHUNK) {
      const spec = specs[next.tableIndex];
      const select = `SELECT rowid AS __recovery_rowid, ${columnList(spec)} FROM ${copyTable(spec.name)}`;
      // A fully consumed LIMIT 1 cursor is important here: breaking raw()
      // iteration on a large partial record can leave a SQLite statement
      // alive until GC, which prevents dropping completed capture tables.
      // Reading one row also bounds memory even when every row is near2MiB.
      const row = next.rowId === null
        ? this.sql.exec(`${select} ORDER BY rowid LIMIT 1`).toArray()[0]
        : this.sql.exec(`${select} WHERE rowid ${next.byteOffset > 0 ? '>=' : '>'} ? ORDER BY rowid LIMIT 1`, next.rowId).toArray()[0];
      if (!row) {
        if (next.byteOffset !== 0 || next.tableRows !== tables[next.tableIndex].row_count) {
          throw new SnapshotError('count_mismatch', `${spec.name}: emitted ${next.tableRows} of ${tables[next.tableIndex].row_count} rows`);
        }
        finished.push({ index: next.tableIndex, hash: next.chain });
        next.tableIndex++;
        next.rowId = null;
        next.byteOffset = 0;
        next.chain = CHAIN_SEED;
        next.tableRows = 0;
        continue;
      }
      if (next.byteOffset > 0 && row.__recovery_rowid !== next.rowId) throw new SnapshotError('bookkeeping_corrupt', `partial row of ${spec.name} is missing`);
      next.rowId = row.__recovery_rowid as number;
      const line = encodeRecord(spec.name, spec.columns.map(([name]) => row[name]));
      if (next.byteOffset === 0) {
        next.chain = chainStep(next.chain, line.subarray(0, line.length - 1));
        next.tableRows++;
        next.rowsEmitted++;
      } else if (next.byteOffset >= line.length) {
        throw new SnapshotError('bookkeeping_corrupt', 'byte offset past the end of its record');
      }
      rows++;
      const take = Math.min(line.length - next.byteOffset, CHUNK_MAX_BYTES - size);
      parts.push(line.subarray(next.byteOffset, next.byteOffset + take));
      size += take;
      if (next.byteOffset + take === line.length) next.byteOffset = 0;
      else { next.byteOffset += take; break; }
    }
    return { body: concatBytes(parts, size), next, finished };
  }

  private async finishExport(job: ExportJobRow, tables: TableRow[], profile: SnapshotProfileVersion, specs: readonly TableSpec[]): Promise<void> {
    const id = job.id;
    if (job.rows_emitted !== job.rows_total) throw new SnapshotError('count_mismatch', `emitted ${job.rows_emitted} of ${job.rows_total} rows`);
    const chunks = this.sql.exec<ChunkRow>(`SELECT idx, bytes, sha256 FROM ${EXPORT_CHUNKS} WHERE job_id = ? ORDER BY idx LIMIT ${MAX_CHUNKS + 1}`, id).toArray();
    if (chunks.length !== job.chunk_count || chunks.some((c, i) => c.idx !== i)) throw new SnapshotError('bookkeeping_corrupt', 'chunk descriptors are not a contiguous sequence');
    const manifest: SnapshotManifest = {
      format: MANIFEST_FORMAT,
      profileVersion: profile,
      id,
      kind: this.kind,
      sourceObjectId: job.source_object_id,
      captureAt: job.capture_at,
      alarmAt: job.alarm_at,
      bookmark: { status: job.bookmark_status === 'recorded' ? 'recorded' : 'unavailable', value: job.bookmark_status === 'recorded' ? job.bookmark : null },
      tables: tables.map((t, i) => {
        if (t.content_hash === null) throw new SnapshotError('bookkeeping_corrupt', `${t.name} has no content hash`);
        return { name: t.name, columns: specs[i].columns.map((c) => [...c] as unknown as ColumnSpec), schemaSql: t.schema_sql, rowCount: t.row_count, contentHash: t.content_hash };
      }),
      chunks: chunks.map((c) => ({ index: c.idx, key: chunkKey(id, this.kind, c.idx), bytes: c.bytes, sha256: c.sha256 })),
      totalRows: job.rows_total,
      totalBytes: job.bytes_emitted,
    };
    const bytes = ENCODER.encode(JSON.stringify(manifest));
    if (bytes.length > MANIFEST_MAX_BYTES) throw new SnapshotError('manifest_too_large', `manifest would be ${bytes.length} bytes`);
    const hash = sha256Hex(bytes);
    await this.put(manifestKey(id, this.kind), bytes, hash);
    this.storage.transactionSync(() => {
      const now = this.readExportJob(id);
      if (!now || now.phase !== 'exporting' || now.chunk_count !== job.chunk_count) throw new SnapshotError('step_conflict', 'export job moved under this step', id);
      if (now.profile_version !== profile) throw new SnapshotError('bookkeeping_corrupt', 'export job profile changed under this step', id);
      this.sql.exec(
        `UPDATE ${EXPORT_JOBS} SET phase = 'complete', manifest_hash = ?, manifest_bytes = ?, last_error = NULL, completed_at = ?, updated_at = ? WHERE id = ?`,
        hash,
        bytes.length,
        Date.now(),
        Date.now(),
        id,
      );
      // The descriptors live on in manifest.json; the job row keeps the root hash.
      this.sql.exec(`DELETE FROM ${EXPORT_CHUNKS} WHERE job_id = ?`, id);
      this.dropCopies();
    });
  }

  private failExport(id: string, failure: SnapshotError): void {
    try {
      this.storage.transactionSync(() => {
        this.sql.exec(`UPDATE ${EXPORT_JOBS} SET phase = 'failed', error_code = ?, last_error = ?, updated_at = ? WHERE id = ? AND phase = 'exporting'`, failure.code, failure.message.slice(0, ERROR_TEXT_MAX_CHARS), Date.now(), id);
        this.sql.exec(`DELETE FROM ${EXPORT_CHUNKS} WHERE job_id = ?`, id);
        this.dropCopies();
      });
    } catch {
      // The original failure is the one the caller needs to see.
    }
  }

  private noteExportError(id: string, failure: SnapshotError): void {
    try {
      this.sql.exec(`UPDATE ${EXPORT_JOBS} SET last_error = ?, updated_at = ? WHERE id = ? AND phase = 'exporting'`, failure.code, Date.now(), id);
    } catch {
      // Best effort only.
    }
  }

  /** Drops our own copies of every table ANY registered profile knows (at most one capture is unfinished). */
  private dropCopies(): void {
    for (const name of knownTableNames(this.kind)) this.sql.exec(`DROP TABLE IF EXISTS ${copyTable(name)}`);
  }

  private async put(key: string, body: Uint8Array, sha256: string): Promise<void> {
    try {
      const created = await this.bucket.put(key, body, { sha256, onlyIf: { etagDoesNotMatch: '*' } });
      if (created !== null) return;
      // A lost acknowledgement/checkpoint retries the same immutable bytes.
      // Validate the real existing body, not metadata an unrelated writer
      // could have supplied, and bound reads by our expected chunk size.
      const existing = await this.bucket.get(key);
      if (!existing) throw new SnapshotError('r2_error', 'existing object disappeared during retry');
      if (existing.size !== body.length) throw new SnapshotError('object_conflict', 'existing snapshot object has a different size');
      const bytes = new Uint8Array(await existing.arrayBuffer());
      if (bytes.length !== body.length || sha256Hex(bytes) !== sha256) throw new SnapshotError('object_conflict', 'existing snapshot object has different bytes');
    } catch (error) {
      if (error instanceof SnapshotError) throw error;
      throw new SnapshotError('r2_error', `put failed: ${errorText(error)}`);
    }
  }

  private async readBookmark(): Promise<BookmarkRecord> {
    const fn = (this.storage as { getCurrentBookmark?: unknown }).getCurrentBookmark;
    if (typeof fn !== 'function') return { status: 'unavailable', value: null };
    try {
      const value: unknown = await (fn as () => Promise<unknown>).call(this.storage);
      if (typeof value === 'string' && value.length > 0 && value.length <= BOOKMARK_MAX_CHARS) return { status: 'recorded', value };
    } catch {
      // Unsupported in this runtime (local dev, tests): recorded as unavailable.
    }
    return { status: 'unavailable', value: null };
  }

  private ensureExportTables(): void {
    this.sql.exec(
      `CREATE TABLE IF NOT EXISTS ${EXPORT_JOBS} (
         id TEXT PRIMARY KEY, kind TEXT NOT NULL, source_object_id TEXT NOT NULL, profile_version INTEGER NOT NULL, phase TEXT NOT NULL,
         created_at INTEGER NOT NULL, capture_at INTEGER NOT NULL, alarm_at INTEGER, bookmark TEXT, bookmark_status TEXT NOT NULL,
         table_index INTEGER NOT NULL, row_id INTEGER, byte_offset INTEGER NOT NULL, cur_chain TEXT NOT NULL, cur_rows INTEGER NOT NULL,
         chunk_count INTEGER NOT NULL, rows_total INTEGER NOT NULL, rows_emitted INTEGER NOT NULL, bytes_emitted INTEGER NOT NULL,
         manifest_hash TEXT, manifest_bytes INTEGER, error_code TEXT, last_error TEXT, updated_at INTEGER NOT NULL, completed_at INTEGER
       )`,
    );
    this.sql.exec(
      `CREATE TABLE IF NOT EXISTS ${EXPORT_TABLES} (
         job_id TEXT NOT NULL, table_index INTEGER NOT NULL, name TEXT NOT NULL, schema_sql TEXT NOT NULL,
         row_count INTEGER NOT NULL, content_hash TEXT, PRIMARY KEY (job_id, table_index)
       )`,
    );
    this.sql.exec(
      `CREATE TABLE IF NOT EXISTS ${EXPORT_CHUNKS} (
         job_id TEXT NOT NULL, idx INTEGER NOT NULL, bytes INTEGER NOT NULL, sha256 TEXT NOT NULL, PRIMARY KEY (job_id, idx)
       )`,
    );
  }

  private readExportJob(id: string): ExportJobRow | null {
    if (!this.tableExists(EXPORT_JOBS)) return null;
    const row = this.sql.exec<ExportJobRow>(`SELECT * FROM ${EXPORT_JOBS} WHERE id = ? LIMIT 1`, id).toArray()[0];
    if (!row) return null;
    if (row.kind !== this.kind) throw new SnapshotError('bookkeeping_corrupt', 'export job belongs to another kind', id);
    return row;
  }

  private mustReadExportJob(id: string): ExportJobRow {
    const job = this.readExportJob(id);
    if (!job) throw new SnapshotError('bookkeeping_corrupt', 'export job vanished', id);
    return job;
  }

  private activeExportId(): string | null {
    if (!this.tableExists(EXPORT_JOBS)) return null;
    const row = this.sql.exec<{ id: string }>(`SELECT id FROM ${EXPORT_JOBS} WHERE phase = 'exporting' LIMIT 1`).toArray()[0];
    return row ? row.id : null;
  }

  private exportStatusOf(job: ExportJobRow): ExportStatus {
    const specs = this.specsOf(job.profile_version);
    const tables = this.readTables(EXPORT_TABLES, job.id, specs);
    return {
      role: 'export',
      profileVersion: job.profile_version,
      id: job.id,
      kind: this.kind,
      sourceObjectId: job.source_object_id,
      phase: job.phase === 'complete' ? 'complete' : job.phase === 'failed' ? 'failed' : 'exporting',
      captureAt: job.capture_at,
      alarmAt: job.alarm_at,
      bookmark: { status: job.bookmark_status === 'recorded' ? 'recorded' : 'unavailable', value: job.bookmark_status === 'recorded' ? job.bookmark : null },
      tableCount: specs ? specs.length : tables.length,
      tableIndex: job.table_index,
      rowsTotal: job.rows_total,
      rowsEmitted: job.rows_emitted,
      chunkCount: job.chunk_count,
      bytesEmitted: job.bytes_emitted,
      manifestHash: job.phase === 'complete' ? job.manifest_hash : null,
      manifestBytes: job.phase === 'complete' ? job.manifest_bytes : null,
      errorCode: job.error_code,
      lastError: job.last_error,
      tables: tables.map((t) => ({ name: t.name, rowCount: t.row_count, done: t.content_hash !== null })),
    };
  }

  // ======================= import ==========================================================

  /**
   * Advances import `id` into THIS object, which must be an empty, inert
   * sandbox (the caller validates its identity and keeps runtimes off it).
   * The first call verifies the manifest against `expectedManifestHash` and
   * opens the job; later calls apply up to CHUNKS_PER_STEP chunks, then read
   * back up to VERIFY_ROWS_PER_CALL rows per call until 'verified'.
   */
  async importStep(id: string, expectedManifestHash: string): Promise<ImportStatus> {
    assertJobId(id);
    assertSha256(expectedManifestHash);
    let job = this.readImportJob(id);
    if (!job) {
      const other = this.anyImportId();
      if (other) throw new SnapshotError('import_conflict', 'this object already holds another import', other);
      const manifest = await this.loadManifest(id, expectedManifestHash);
      this.storage.transactionSync(() => this.openImportSync(manifest, expectedManifestHash));
      job = this.mustReadImportJob(id);
    }
    if (job.manifest_hash !== expectedManifestHash) throw new SnapshotError('manifest_hash_mismatch', 'import was opened under a different manifest hash', id);
    // The captured profile governs insert, count and readback; never the code's current one.
    const specs = this.specsOf(job.profile_version);
    if (!specs) throw new SnapshotError('profile_mismatch', 'import belongs to an unsupported profile', id);
    if (job.phase === 'failed') throw new SnapshotError('import_failed', `import failed earlier (${job.error_code ?? 'unknown'})`, id);
    if (job.phase === 'verified') return this.importStatusOf(job);
    try {
      if (job.phase === 'importing') {
        for (let n = 0; n < CHUNKS_PER_STEP && job.next_chunk < job.chunk_count; n++) {
          await this.importChunk(job, specs);
          job = this.mustReadImportJob(id);
        }
        if (job.next_chunk >= job.chunk_count) this.storage.transactionSync(() => this.finishStreamSync(id, specs));
      } else if (job.phase === 'verifying') {
        this.storage.transactionSync(() => this.verifyBatchSync(id, specs));
      } else {
        throw new SnapshotError('bookkeeping_corrupt', `unknown import phase ${job.phase}`, id);
      }
    } catch (error) {
      const failure = asSnapshotError(error, 'storage_error', id);
      if (IMPORT_TERMINAL.has(failure.code)) this.failImport(id, failure);
      else this.noteImportError(id, failure);
      throw failure;
    }
    return this.importStatus(id);
  }

  /** Bounded summary of import `id` in this object. */
  async importStatus(id: string): Promise<ImportStatus> {
    assertJobId(id);
    const job = this.readImportJob(id);
    if (!job) throw new SnapshotError('not_found', 'no such import job', id);
    return this.importStatusOf(job);
  }

  private async loadManifest(id: string, expectedHash: string): Promise<SnapshotManifest> {
    let object: R2ObjectBody | null;
    try {
      object = await this.bucket.get(manifestKey(id, this.kind));
    } catch (error) {
      throw new SnapshotError('r2_error', `manifest get failed: ${errorText(error)}`, id);
    }
    if (!object) throw new SnapshotError('manifest_missing', 'no manifest at the fixed key', id);
    if (object.size > MANIFEST_MAX_BYTES) throw new SnapshotError('manifest_too_large', `manifest is ${object.size} bytes`, id);
    let bytes: Uint8Array;
    try {
      bytes = new Uint8Array(await object.arrayBuffer());
    } catch (error) {
      throw new SnapshotError('r2_error', `manifest read failed: ${errorText(error)}`, id);
    }
    if (bytes.length !== object.size || bytes.length > MANIFEST_MAX_BYTES) throw new SnapshotError('manifest_invalid', 'manifest size does not match its object', id);
    // The trust anchor is the caller's receipt, never a hash the manifest declares about itself.
    if (sha256Hex(bytes) !== expectedHash) throw new SnapshotError('manifest_hash_mismatch', 'manifest bytes do not match the trusted hash', id);
    let parsed: unknown;
    try {
      parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes));
    } catch {
      throw new SnapshotError('manifest_invalid', 'manifest is not UTF-8 JSON', id);
    }
    return this.validateManifest(parsed, id);
  }

  private validateManifest(value: unknown, id: string): SnapshotManifest {
    const bad = (why: string): never => {
      throw new SnapshotError('manifest_invalid', why, id);
    };
    const record = (v: unknown, keys: readonly string[], what: string): Record<string, unknown> => {
      if (typeof v !== 'object' || v === null || Array.isArray(v)) return bad(`${what} is not an object`);
      const actual = Object.keys(v).sort();
      if (JSON.stringify(actual) !== JSON.stringify([...keys].sort())) return bad(`${what} has unexpected fields`);
      return v as Record<string, unknown>;
    };
    const count = (v: unknown, what: string): number => (Number.isSafeInteger(v) && (v as number) >= 0 ? (v as number) : bad(`${what} is not a count`));

    const m = record(value, ['format', 'profileVersion', 'id', 'kind', 'sourceObjectId', 'captureAt', 'alarmAt', 'bookmark', 'tables', 'chunks', 'totalRows', 'totalBytes'], 'manifest');
    if (m.format !== MANIFEST_FORMAT) bad('unknown format');
    const profileVersion = isSnapshotProfileVersion(m.profileVersion) ? m.profileVersion : bad('unsupported source schema profile');
    const specs = SNAPSHOT_PROFILES[profileVersion][this.kind];
    if (m.id !== id) bad('manifest names another job');
    if (m.kind !== this.kind) bad('manifest is of another kind');
    if (m.sourceObjectId !== this.sourceObjectId) bad('manifest names another source object');
    const captureAt = count(m.captureAt, 'captureAt');
    if (m.alarmAt !== null && !(typeof m.alarmAt === 'number' && Number.isFinite(m.alarmAt))) bad('alarmAt is not a time or null');
    const b = record(m.bookmark, ['status', 'value'], 'bookmark');
    const bookmarkOk =
      (b.status === 'recorded' && typeof b.value === 'string' && b.value.length > 0 && b.value.length <= BOOKMARK_MAX_CHARS) || (b.status === 'unavailable' && b.value === null);
    if (!bookmarkOk) bad('bookmark is malformed');

    if (!Array.isArray(m.tables) || m.tables.length !== specs.length) bad('table list does not match the allowlist');
    const tables: ManifestTable[] = (m.tables as unknown[]).map((raw, i) => {
      const t = record(raw, ['name', 'columns', 'schemaSql', 'rowCount', 'contentHash'], `table ${i}`);
      const spec = specs[i];
      if (t.name !== spec.name) bad(`table ${i} is not ${spec.name}`);
      if (JSON.stringify(t.columns) !== JSON.stringify(spec.columns)) bad(`${spec.name} columns do not match`);
      if (typeof t.schemaSql !== 'string' || t.schemaSql.length > SCHEMA_SQL_MAX_CHARS) bad(`${spec.name} schema text is malformed`);
      if (!isSha256Hex(t.contentHash)) bad(`${spec.name} content hash is malformed`);
      return {
        name: spec.name,
        columns: spec.columns.map((c) => [...c] as unknown as ColumnSpec),
        schemaSql: t.schemaSql as string,
        rowCount: count(t.rowCount, `${spec.name} rowCount`),
        contentHash: t.contentHash as string,
      };
    });

    if (!Array.isArray(m.chunks) || m.chunks.length > MAX_CHUNKS) bad('chunk list is malformed or too long');
    let bytesSum = 0;
    const chunks: ManifestChunk[] = (m.chunks as unknown[]).map((raw, i) => {
      const c = record(raw, ['index', 'key', 'bytes', 'sha256'], `chunk ${i}`);
      if (c.index !== i) bad(`chunk ${i} is out of sequence`);
      if (c.key !== chunkKey(id, this.kind, i)) bad(`chunk ${i} key is not the fixed key`);
      const size = count(c.bytes, `chunk ${i} bytes`);
      if (size < 1 || size > CHUNK_MAX_BYTES) bad(`chunk ${i} size out of range`);
      if (!isSha256Hex(c.sha256)) bad(`chunk ${i} hash is malformed`);
      bytesSum += size;
      return { index: i, key: c.key as string, bytes: size, sha256: c.sha256 as string };
    });

    const totalRows = count(m.totalRows, 'totalRows');
    const totalBytes = count(m.totalBytes, 'totalBytes');
    if (totalRows !== tables.reduce((a, t) => a + t.rowCount, 0)) bad('totalRows does not match the tables');
    if (totalBytes !== bytesSum) bad('totalBytes does not match the chunks');
    if ((totalRows === 0) !== (chunks.length === 0)) bad('rows and chunks disagree about emptiness');
    for (const t of tables) if (t.rowCount === 0 && t.contentHash !== CHAIN_SEED) bad(`${t.name} is empty but has a content hash`);

    return {
      format: MANIFEST_FORMAT,
      profileVersion,
      id,
      kind: this.kind,
      sourceObjectId: this.sourceObjectId,
      captureAt,
      alarmAt: m.alarmAt as number | null,
      bookmark: { status: b.status as BookmarkRecord['status'], value: b.value as string | null },
      tables,
      chunks,
      totalRows,
      totalBytes,
    };
  }

  /** Destination checks and job creation, atomically. Rolls back without a trace on refusal. */
  private openImportSync(manifest: SnapshotManifest, manifestHash: string): void {
    this.ensureImportTables();
    const other = this.anyImportId();
    if (other === manifest.id) return;
    if (other) throw new SnapshotError('import_conflict', 'this object already holds another import', other);
    // The destination must hold the captured profile's tables exactly. A
    // fresh destination built by newer code may additionally hold tables a
    // newer registered profile adds, with exact layout, and only if EMPTY.
    const specs = SNAPSHOT_PROFILES[manifest.profileVersion][this.kind];
    const { extras } = inspectProfileSchema(this.sql, this.kind, manifest.profileVersion, true);
    const bootstrap = this.assertDestinationEmpty(specs, extras);
    const now = Date.now();
    this.sql.exec(
      `INSERT INTO ${IMPORT_JOBS} (id, kind, source_object_id, profile_version, manifest_hash, phase, created_at, updated_at, capture_at, alarm_at, bookmark_status,
         chunk_count, next_chunk, total_bytes, rows_total, rows_inserted, cur_table, cur_table_rows, buffer_bytes,
         verify_table, verify_after, verify_chain, verify_rows, rows_verified)
       VALUES (?, ?, ?, ?, ?, 'importing', ?, ?, ?, ?, ?, ?, 0, ?, ?, 0, 0, 0, 0, 0, NULL, ?, 0, 0)`,
      manifest.id,
      this.kind,
      manifest.sourceObjectId,
      manifest.profileVersion,
      manifestHash,
      now,
      now,
      manifest.captureAt,
      manifest.alarmAt,
      manifest.bookmark.status,
      manifest.chunks.length,
      manifest.totalBytes,
      manifest.totalRows,
      CHAIN_SEED,
    );
    manifest.tables.forEach((t, i) => {
      this.sql.exec(
        `INSERT INTO ${IMPORT_TABLES} (job_id, table_index, name, schema_sql, row_count, content_hash) VALUES (?, ?, ?, ?, ?, ?)`,
        manifest.id,
        i,
        t.name,
        t.schemaSql,
        t.rowCount,
        t.contentHash,
      );
    });
    for (const c of manifest.chunks) {
      this.sql.exec(`INSERT INTO ${IMPORT_CHUNKS} (job_id, idx, bytes, sha256) VALUES (?, ?, ?, ?)`, manifest.id, c.index, c.bytes, c.sha256);
    }
    // The fresh Twin's bootstrap row gives way to the snapshot's meta, in this initial transaction only.
    if (bootstrap) this.sql.exec('DELETE FROM meta WHERE key = ? AND value = ?', TWIN_BOOTSTRAP_META.key, TWIN_BOOTSTRAP_META.value);
  }

  /** Every captured and tolerated table empty, except a Twin's lone bootstrap meta row. Returns whether that row is present. */
  private assertDestinationEmpty(specs: readonly TableSpec[], extras: readonly TableSpec[]): boolean {
    let bootstrap = false;
    for (const spec of [...specs, ...extras]) {
      if (this.kind === 'twin' && spec.name === 'meta') {
        const rows = this.sql.exec<{ key: string; value: string }>('SELECT key, value FROM meta LIMIT 2').toArray();
        if (rows.length === 0) continue;
        if (rows.length === 1 && rows[0].key === TWIN_BOOTSTRAP_META.key && rows[0].value === TWIN_BOOTSTRAP_META.value) {
          bootstrap = true;
          continue;
        }
        throw new SnapshotError('destination_not_empty', 'meta holds more than the bootstrap row');
      }
      if (this.sql.exec(`SELECT 1 AS x FROM ${ident(spec.name)} LIMIT 1`).toArray().length > 0) {
        throw new SnapshotError('destination_not_empty', `${spec.name} is not empty`);
      }
    }
    return bootstrap;
  }

  private async importChunk(job: ImportJobRow, specs: readonly TableSpec[]): Promise<void> {
    const id = job.id;
    const index = job.next_chunk;
    const descriptor = this.sql.exec<ChunkRow>(`SELECT idx, bytes, sha256 FROM ${IMPORT_CHUNKS} WHERE job_id = ? AND idx = ?`, id, index).toArray()[0];
    if (!descriptor) throw new SnapshotError('bookkeeping_corrupt', `no descriptor for chunk ${index}`, id);
    let object: R2ObjectBody | null;
    try {
      object = await this.bucket.get(chunkKey(id, this.kind, index));
    } catch (error) {
      throw new SnapshotError('r2_error', `chunk ${index} get failed: ${errorText(error)}`, id);
    }
    if (!object) throw new SnapshotError('chunk_missing', `chunk ${index} is missing`, id);
    if (object.size !== descriptor.bytes) throw new SnapshotError('chunk_size_mismatch', `chunk ${index} is ${object.size} bytes, manifest says ${descriptor.bytes}`, id);
    let bytes: Uint8Array;
    try {
      bytes = new Uint8Array(await object.arrayBuffer());
    } catch (error) {
      throw new SnapshotError('r2_error', `chunk ${index} read failed: ${errorText(error)}`, id);
    }
    if (bytes.length !== descriptor.bytes) throw new SnapshotError('chunk_size_mismatch', `chunk ${index} body has ${bytes.length} bytes`, id);
    if (sha256Hex(bytes) !== descriptor.sha256) throw new SnapshotError('chunk_hash_mismatch', `chunk ${index} does not match the manifest`, id);
    // Rows, the leftover partial record and the cursor commit together.
    this.storage.transactionSync(() => this.applyChunkSync(id, index, bytes, specs));
  }

  private applyChunkSync(id: string, index: number, bytes: Uint8Array, specs: readonly TableSpec[]): void {
    const job = this.mustReadImportJob(id);
    if (job.phase !== 'importing' || job.next_chunk !== index) throw new SnapshotError('step_conflict', 'import job moved under this step', id);
    if (this.specsOf(job.profile_version) !== specs) throw new SnapshotError('bookkeeping_corrupt', 'import job profile changed under this step', id);
    if (job.buffer_bytes > RECORD_MAX_BYTES) throw new SnapshotError('bookkeeping_corrupt', 'buffered partial record is too large', id);
    const tables = this.readTables(IMPORT_TABLES, id, specs);
    if (tables.length !== specs.length) throw new SnapshotError('bookkeeping_corrupt', 'import table rows do not match the allowlist', id);

    const parts: Uint8Array[] = [];
    let buffered = 0;
    for (const row of this.sql.exec<{ data: ArrayBuffer }>(`SELECT data FROM ${IMPORT_BUFFER} WHERE job_id = ? ORDER BY seq`, id)) {
      const part = new Uint8Array(row.data);
      buffered += part.length;
      if (buffered > RECORD_MAX_BYTES) throw new SnapshotError('bookkeeping_corrupt', 'buffered partial record is too large', id);
      parts.push(part);
    }
    if (buffered !== job.buffer_bytes) throw new SnapshotError('bookkeeping_corrupt', 'buffered byte count disagrees', id);
    parts.push(bytes);
    const data = concatBytes(parts, buffered + bytes.length);

    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    const inserts = specs.map((s) => `INSERT INTO ${ident(s.name)} (${columnList(s)}) VALUES (${s.columns.map(() => '?').join(', ')})`);
    let cur = job.cur_table;
    let curRows = job.cur_table_rows;
    let inserted = 0;
    let start = 0;
    for (;;) {
      const nl = data.indexOf(0x0a, start);
      if (nl < 0) break;
      if (nl - start + 1 > RECORD_MAX_BYTES) throw new SnapshotError('record_too_large', 'record exceeds the in-memory bound', id);
      let parsed: unknown;
      try {
        parsed = JSON.parse(decoder.decode(data.subarray(start, nl)));
      } catch {
        throw new SnapshotError('record_invalid', 'record is not UTF-8 JSON', id);
      }
      start = nl + 1;
      if (!Array.isArray(parsed) || parsed.length !== 2 || typeof parsed[0] !== 'string' || !Array.isArray(parsed[1])) {
        throw new SnapshotError('record_invalid', 'record is not [table, values]', id);
      }
      const record = parsed as [string, unknown[]];
      const t = specs.findIndex((s) => s.name === record[0]);
      if (t < 0) throw new SnapshotError('record_invalid', 'record names an unknown table', id);
      if (t < cur) throw new SnapshotError('record_invalid', 'records are out of table order', id);
      while (cur < t) {
        if (curRows !== tables[cur].row_count) throw new SnapshotError('count_mismatch', `${tables[cur].name}: ${curRows} of ${tables[cur].row_count} rows`, id);
        cur++;
        curRows = 0;
      }
      const spec = specs[t];
      const values = record[1];
      if (values.length !== spec.columns.length) throw new SnapshotError('record_invalid', `${spec.name} record has ${values.length} values`, id);
      if (curRows + 1 > tables[t].row_count) throw new SnapshotError('count_mismatch', `${spec.name} has more rows than the manifest`, id);
      try {
        this.sql.exec(inserts[t], ...values.map(decodeValue));
      } catch (error) {
        throw asSnapshotError(error, 'record_invalid', id);
      }
      curRows++;
      inserted++;
    }
    const rest = data.subarray(start);
    if (rest.length > RECORD_MAX_BYTES) throw new SnapshotError('record_too_large', 'partial record exceeds the in-memory bound', id);
    this.sql.exec(`DELETE FROM ${IMPORT_BUFFER} WHERE job_id = ?`, id);
    for (let at = 0, seq = 0; at < rest.length; at += CHUNK_MAX_BYTES, seq++) {
      this.sql.exec(`INSERT INTO ${IMPORT_BUFFER} (job_id, seq, data) VALUES (?, ?, ?)`, id, seq, rest.slice(at, at + CHUNK_MAX_BYTES).buffer);
    }
    this.sql.exec(
      `UPDATE ${IMPORT_JOBS} SET next_chunk = ?, cur_table = ?, cur_table_rows = ?, rows_inserted = rows_inserted + ?, buffer_bytes = ?, last_error = NULL, updated_at = ? WHERE id = ?`,
      index + 1,
      cur,
      curRows,
      inserted,
      rest.length,
      Date.now(),
      id,
    );
  }

  /** After the last chunk: no partial record left, every table's count exact, then readback. */
  private finishStreamSync(id: string, specs: readonly TableSpec[]): void {
    const job = this.mustReadImportJob(id);
    if (job.phase !== 'importing') return;
    if (this.specsOf(job.profile_version) !== specs) throw new SnapshotError('bookkeeping_corrupt', 'import job profile changed under this step', id);
    if (job.next_chunk !== job.chunk_count) throw new SnapshotError('step_conflict', 'chunks remain', id);
    if (job.buffer_bytes !== 0) throw new SnapshotError('record_invalid', 'stream ends inside a record', id);
    const tables = this.readTables(IMPORT_TABLES, id, specs);
    if (tables.length !== specs.length) throw new SnapshotError('bookkeeping_corrupt', 'import table rows do not match the allowlist', id);
    for (let t = job.cur_table; t < tables.length; t++) {
      const rows = t === job.cur_table ? job.cur_table_rows : 0;
      if (rows !== tables[t].row_count) throw new SnapshotError('count_mismatch', `${tables[t].name}: ${rows} of ${tables[t].row_count} rows`, id);
    }
    if (job.rows_inserted !== job.rows_total) throw new SnapshotError('count_mismatch', `inserted ${job.rows_inserted} of ${job.rows_total} rows`, id);
    this.sql.exec(
      `UPDATE ${IMPORT_JOBS} SET phase = 'verifying', cur_table = ?, cur_table_rows = 0, verify_table = 0, verify_after = NULL, verify_chain = ?, verify_rows = 0,
         rows_verified = 0, updated_at = ? WHERE id = ?`,
      tables.length,
      CHAIN_SEED,
      Date.now(),
      id,
    );
  }

  /** Reads back up to VERIFY_ROWS_PER_CALL stored rows in rowid order and extends the chains. */
  private verifyBatchSync(id: string, specs: readonly TableSpec[]): void {
    const job = this.mustReadImportJob(id);
    if (job.phase !== 'verifying') return;
    if (this.specsOf(job.profile_version) !== specs) throw new SnapshotError('bookkeeping_corrupt', 'import job profile changed under this step', id);
    // Only the captured profile's tables are read back: a profile-1 restore
    // verifies whether or not the destination has newer-profile tables.
    const tables = this.readTables(IMPORT_TABLES, id, specs);
    if (tables.length !== specs.length) throw new SnapshotError('bookkeeping_corrupt', 'import table rows do not match the allowlist', id);
    let t = job.verify_table;
    let after = job.verify_after;
    let chain = job.verify_chain;
    let rows = job.verify_rows;
    let verified = job.rows_verified;
    let budget = VERIFY_ROWS_PER_CALL;
    let byteBudget = VERIFY_BYTES_PER_CALL;
    while (t < specs.length && budget > 0 && byteBudget > 0) {
      const spec = specs[t];
      const select = `SELECT rowid AS __recovery_rowid, ${columnList(spec)} FROM ${ident(spec.name)}`;
      const row = after === null
        ? this.sql.exec(`${select} ORDER BY rowid LIMIT 1`).toArray()[0]
        : this.sql.exec(`${select} WHERE rowid > ? ORDER BY rowid LIMIT 1`, after).toArray()[0];
      if (row) {
        const line = encodeRecord(spec.name, spec.columns.map(([name]) => row[name]));
        chain = chainStep(chain, line.subarray(0, line.length - 1));
        after = row.__recovery_rowid as number;
        rows++;
        verified++;
        budget--;
        byteBudget -= line.length;
        continue;
      }
      // Table exhausted: count and chain must equal the capture.
      const stored = this.sql.exec<{ c: number }>(`SELECT count(*) AS c FROM ${ident(spec.name)}`).one().c;
      if (stored !== tables[t].row_count || rows !== tables[t].row_count) throw new SnapshotError('count_mismatch', `${spec.name} holds ${stored} rows, capture had ${tables[t].row_count}`, id);
      if (chain !== tables[t].content_hash) throw new SnapshotError('content_hash_mismatch', `${spec.name} content does not match the capture`, id);
      t++;
      after = null;
      chain = CHAIN_SEED;
      rows = 0;
    }
    const done = t >= specs.length;
    this.sql.exec(
      `UPDATE ${IMPORT_JOBS} SET verify_table = ?, verify_after = ?, verify_chain = ?, verify_rows = ?, rows_verified = ?, phase = ?, verified_at = ?, last_error = NULL, updated_at = ? WHERE id = ?`,
      t,
      after,
      chain,
      rows,
      verified,
      done ? 'verified' : 'verifying',
      done ? Date.now() : null,
      Date.now(),
      id,
    );
  }

  private failImport(id: string, failure: SnapshotError): void {
    try {
      // Rows already inserted stay: nothing here ever wipes destination content.
      this.sql.exec(
        `UPDATE ${IMPORT_JOBS} SET phase = 'failed', error_code = ?, last_error = ?, updated_at = ? WHERE id = ? AND phase IN ('importing', 'verifying')`,
        failure.code,
        failure.message.slice(0, ERROR_TEXT_MAX_CHARS),
        Date.now(),
        id,
      );
    } catch {
      // The original failure is the one the caller needs to see.
    }
  }

  private noteImportError(id: string, failure: SnapshotError): void {
    try {
      this.sql.exec(`UPDATE ${IMPORT_JOBS} SET last_error = ?, updated_at = ? WHERE id = ? AND phase IN ('importing', 'verifying')`, failure.code, Date.now(), id);
    } catch {
      // Best effort only.
    }
  }

  private ensureImportTables(): void {
    this.sql.exec(
      `CREATE TABLE IF NOT EXISTS ${IMPORT_JOBS} (
         id TEXT PRIMARY KEY, kind TEXT NOT NULL, source_object_id TEXT NOT NULL, profile_version INTEGER NOT NULL, manifest_hash TEXT NOT NULL, phase TEXT NOT NULL,
         created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, capture_at INTEGER NOT NULL, alarm_at INTEGER, bookmark_status TEXT NOT NULL,
         chunk_count INTEGER NOT NULL, next_chunk INTEGER NOT NULL, total_bytes INTEGER NOT NULL, rows_total INTEGER NOT NULL, rows_inserted INTEGER NOT NULL,
         cur_table INTEGER NOT NULL, cur_table_rows INTEGER NOT NULL, buffer_bytes INTEGER NOT NULL,
         verify_table INTEGER NOT NULL, verify_after INTEGER, verify_chain TEXT NOT NULL, verify_rows INTEGER NOT NULL, rows_verified INTEGER NOT NULL,
         error_code TEXT, last_error TEXT, verified_at INTEGER
       )`,
    );
    this.sql.exec(
      `CREATE TABLE IF NOT EXISTS ${IMPORT_TABLES} (
         job_id TEXT NOT NULL, table_index INTEGER NOT NULL, name TEXT NOT NULL, schema_sql TEXT NOT NULL,
         row_count INTEGER NOT NULL, content_hash TEXT NOT NULL, PRIMARY KEY (job_id, table_index)
       )`,
    );
    this.sql.exec(
      `CREATE TABLE IF NOT EXISTS ${IMPORT_CHUNKS} (
         job_id TEXT NOT NULL, idx INTEGER NOT NULL, bytes INTEGER NOT NULL, sha256 TEXT NOT NULL, PRIMARY KEY (job_id, idx)
       )`,
    );
    this.sql.exec(`CREATE TABLE IF NOT EXISTS ${IMPORT_BUFFER} (job_id TEXT NOT NULL, seq INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY (job_id, seq))`);
  }

  private readImportJob(id: string): ImportJobRow | null {
    if (!this.tableExists(IMPORT_JOBS)) return null;
    const row = this.sql.exec<ImportJobRow>(`SELECT * FROM ${IMPORT_JOBS} WHERE id = ? LIMIT 1`, id).toArray()[0];
    if (!row) return null;
    if (row.kind !== this.kind) throw new SnapshotError('bookkeeping_corrupt', 'import job belongs to another kind', id);
    return row;
  }

  private mustReadImportJob(id: string): ImportJobRow {
    const job = this.readImportJob(id);
    if (!job) throw new SnapshotError('bookkeeping_corrupt', 'import job vanished', id);
    return job;
  }

  /** Any import ever opened here, in any phase: a sandbox takes exactly one. */
  private anyImportId(): string | null {
    if (!this.tableExists(IMPORT_JOBS)) return null;
    const row = this.sql.exec<{ id: string }>(`SELECT id FROM ${IMPORT_JOBS} ORDER BY created_at LIMIT 1`).toArray()[0];
    return row ? row.id : null;
  }

  private importStatusOf(job: ImportJobRow): ImportStatus {
    const phase: ImportPhase = job.phase === 'verified' ? 'verified' : job.phase === 'verifying' ? 'verifying' : job.phase === 'failed' ? 'failed' : 'importing';
    const specs = this.specsOf(job.profile_version);
    const tableCount = specs ? specs.length : this.readTables(IMPORT_TABLES, job.id, null).length;
    return {
      role: 'import',
      profileVersion: job.profile_version,
      id: job.id,
      kind: this.kind,
      sourceObjectId: job.source_object_id,
      phase,
      manifestHash: job.manifest_hash,
      captureAt: job.capture_at,
      alarmAt: job.alarm_at,
      chunkCount: job.chunk_count,
      chunksImported: job.next_chunk,
      bytesTotal: job.total_bytes,
      rowsTotal: job.rows_total,
      rowsInserted: job.rows_inserted,
      rowsVerified: job.rows_verified,
      tableCount,
      verifyTableIndex: job.verify_table,
      bufferedBytes: job.buffer_bytes,
      verified: phase === 'verified',
      errorCode: job.error_code,
      lastError: job.last_error,
    };
  }

  // ======================= shared ==========================================================

  /**
   * A job's table rows, validated against its own profile's specs. With
   * `specs` null (profile 0/unknown, status only) the rows must still be a
   * contiguous sequence of table names some registered profile knows.
   */
  private readTables(table: string, id: string, specs: readonly TableSpec[] | null): TableRow[] {
    const known = specs ? null : new Set(knownTableNames(this.kind));
    const limit = specs ? specs.length : known!.size;
    const rows = this.sql
      .exec<TableRow>(`SELECT table_index, name, schema_sql, row_count, content_hash FROM ${ident(table)} WHERE job_id = ? ORDER BY table_index LIMIT ${limit + 1}`, id)
      .toArray();
    if (rows.length > limit) throw new SnapshotError('bookkeeping_corrupt', 'job table rows do not match the allowlist', id);
    rows.forEach((r, i) => {
      const ok = specs ? r.name === specs[i]?.name : known!.has(r.name);
      if (r.table_index !== i || !ok) throw new SnapshotError('bookkeeping_corrupt', 'job table rows do not match the allowlist', id);
    });
    return rows;
  }

  /** Uncached on purpose: a rolled-back transaction may have created and lost a table. */
  private tableExists(name: string): boolean {
    return this.sql.exec(`SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1`, name).toArray().length > 0;
  }
}
