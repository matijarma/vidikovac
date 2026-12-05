// The learned aggregates (C1, F11) in SQLite as partitions (rework L5): one
// row per (table, day type, hour band, part), its body the gzipped JSON of
// every cell of that table in that band and day type. A tick's evidence only
// ever touches the band and day type of its own hour, so the hourly flush
// rewrites a handful of partitions instead of a row per cell per minute.
//
//   learned(tbl, daytype, band, part, body BLOB)
//     tbl  'edge' (edge_time), 'stop' (stop_dwell) or 'node' (node_wait)
//     body gzip of [[id, histogram JSON, passes?], ...], ids sorted; a part
//          holds at most LEARNED_PART_MAX_BYTES of JSON, so no row nears the
//          storage's row limit
//
// The cell keys and histograms are shared/motion/learn.ts's, unchanged.

import { gunzipSync, gzipSync } from 'node:zlib';
import { emptyAggregates, emptyHistogram, parseHistogram, parseKey, serializeHistogram, type LearnedAggregates } from '../../shared/motion/learn';

export type LearnedTable = 'edge' | 'stop' | 'node';
export const LEARNED_TABLES: readonly LearnedTable[] = ['edge', 'stop', 'node'];
/** Uncompressed JSON per part; gzip only makes it smaller. */
export const LEARNED_PART_MAX_BYTES = 1_000_000;

export function ensureLearnedSchema(sql: SqlStorage): void {
  sql.exec(`CREATE TABLE IF NOT EXISTS learned (
    tbl TEXT NOT NULL,
    daytype INTEGER NOT NULL,
    band INTEGER NOT NULL,
    part INTEGER NOT NULL,
    body BLOB NOT NULL,
    PRIMARY KEY (tbl, daytype, band, part)
  )`);
}

/** One partition's identity. */
export interface PartitionId {
  tbl: LearnedTable;
  daytype: number;
  band: number;
}

const partitionKey = (p: PartitionId) => `${p.tbl}|${p.daytype}|${p.band}`;

function partitionOf(tbl: LearnedTable, key: string): PartitionId | null {
  const parsed = parseKey(key);
  return parsed ? { tbl, daytype: parsed.dayType, band: parsed.hourBand } : null;
}

/** The partitions the keys of `pending` fall in. */
export function touchedPartitions(pending: LearnedAggregates): PartitionId[] {
  const out = new Map<string, PartitionId>();
  const add = (tbl: LearnedTable, keys: Iterable<string>) => {
    for (const key of keys) {
      const p = partitionOf(tbl, key);
      if (p) out.set(partitionKey(p), p);
    }
  };
  add('edge', Object.keys(pending.edges));
  add('stop', Object.keys(pending.stops));
  add('node', [...Object.keys(pending.nodes ?? {}), ...Object.keys(pending.nodePasses ?? {})]);
  return [...out.values()].sort((a, b) => partitionKey(a).localeCompare(partitionKey(b)));
}

type Entry = [id: string, hist: string] | [id: string, hist: string, passes: number];

/** The cells of one partition, ids sorted, as stored. */
function entriesOf(learned: LearnedAggregates, p: PartitionId): Entry[] {
  const suffix = `|${p.band}|${p.daytype}`;
  const ids = (keys: string[]) => keys.filter((k) => k.endsWith(suffix) && parseKey(k)?.hourBand === p.band && parseKey(k)?.dayType === p.daytype)
    .map((k) => parseKey(k)!.id);
  const byId = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  if (p.tbl === 'edge') return ids(Object.keys(learned.edges)).sort(byId).map((id) => [id, serializeHistogram(learned.edges[`${id}${suffix}`])]);
  if (p.tbl === 'stop') return ids(Object.keys(learned.stops)).sort(byId).map((id) => [id, serializeHistogram(learned.stops[`${id}${suffix}`])]);
  const nodeIds = [...new Set([...ids(Object.keys(learned.nodes)), ...ids(Object.keys(learned.nodePasses))])].sort(byId);
  return nodeIds.map((id) => {
    const key = `${id}${suffix}`;
    return [id, serializeHistogram(learned.nodes[key] ?? emptyHistogram()), learned.nodePasses[key] ?? 0];
  });
}

/** A partition's entries cut into parts of at most LEARNED_PART_MAX_BYTES of JSON each, gzipped. */
export function encodePartition(entries: Entry[]): Uint8Array[] {
  const parts: Uint8Array[] = [];
  let current: string[] = [];
  let size = 2;
  const close = () => {
    parts.push(gzipSync(Buffer.from(`[${current.join(',')}]`)));
    current = [];
    size = 2;
  };
  for (const entry of entries) {
    const json = JSON.stringify(entry);
    if (current.length > 0 && size + json.length + 1 > LEARNED_PART_MAX_BYTES) close();
    current.push(json);
    size += json.length + 1;
  }
  if (current.length > 0 || parts.length === 0) close();
  return parts;
}

function decodeBody(body: ArrayBuffer | Uint8Array): Entry[] {
  const bytes = body instanceof Uint8Array ? body : new Uint8Array(body);
  return JSON.parse(new TextDecoder().decode(gunzipSync(bytes))) as Entry[];
}

/** Adds one stored part's cells into `into`, the way the per-cell tables loaded. */
function addEntries(into: LearnedAggregates, p: PartitionId, entries: Entry[]): void {
  for (const [id, hist, passes] of entries) {
    const key = `${id}|${p.band}|${p.daytype}`;
    if (p.tbl === 'edge') into.edges[key] = parseHistogram(hist);
    else if (p.tbl === 'stop') into.stops[key] = parseHistogram(hist);
    else {
      into.nodes[key] = parseHistogram(hist);
      into.nodePasses[key] = Number.isFinite(passes) && (passes as number) > 0 ? Math.floor(passes as number) : 0;
    }
  }
}

/** Every learned cell the partitions hold. */
export function loadLearnedPartitions(sql: SqlStorage): LearnedAggregates {
  const agg = emptyAggregates();
  for (const row of sql.exec<{ tbl: string; daytype: number; band: number; body: ArrayBuffer }>(
    'SELECT tbl, daytype, band, body FROM learned ORDER BY tbl, daytype, band, part',
  ).toArray()) {
    if (!(LEARNED_TABLES as readonly string[]).includes(row.tbl)) continue;
    addEntries(agg, { tbl: row.tbl as LearnedTable, daytype: row.daytype, band: row.band }, decodeBody(row.body));
  }
  return agg;
}

/** Rewrites the given partitions from `learned`, each in one statement per part; returns the parts written. */
export function writePartitions(storage: DurableObjectStorage, learned: LearnedAggregates, partitions: readonly PartitionId[]): number {
  const sql = storage.sql;
  let written = 0;
  storage.transactionSync(() => {
    for (const p of partitions) {
      const parts = encodePartition(entriesOf(learned, p));
      parts.forEach((body, part) => {
        sql.exec('INSERT OR REPLACE INTO learned (tbl, daytype, band, part, body) VALUES (?, ?, ?, ?, ?)', p.tbl, p.daytype, p.band, part, body);
        written++;
      });
      // A partition that shrank leaves no stale tail behind.
      sql.exec('DELETE FROM learned WHERE tbl = ? AND daytype = ? AND band = ? AND part >= ?', p.tbl, p.daytype, p.band, parts.length);
    }
  });
  return written;
}

/** Every partition of `learned`, for an import or a full rewrite. */
export function allPartitions(learned: LearnedAggregates): PartitionId[] {
  return touchedPartitions(learned);
}

/** Drops the partitions keyed by edge or node index, which only mean something inside one rail graph. */
export function dropGraphPartitions(storage: DurableObjectStorage): number {
  const sql = storage.sql;
  return storage.transactionSync(() => sql.exec("DELETE FROM learned WHERE tbl IN ('edge', 'node')").rowsWritten);
}
