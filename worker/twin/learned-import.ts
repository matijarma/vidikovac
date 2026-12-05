// The old twin's learned state, brought over once at cutover (rework L5):
// the blob scripts/export-learned-state.mjs cut from a verified profile-3
// recovery snapshot. Every table's rows are chained again exactly as the
// snapshot writer chained them (SHA-256 over `[table, values]` records from a
// zero seed) and must reproduce the manifest's row count and content hash
// before anything is used. Plain data in, plain data out: the Durable Object
// merges the result and writes it.

import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { emptyAggregates, parseHistogram, type LearnedAggregates } from '../../shared/motion/learn';
import { IMPORT_MAX_BYTES } from './learned-import-limit';

export const IMPORT_FORMAT = 'kajima-twin-import/1';
export { IMPORT_MAX_BYTES } from './learned-import-limit';
const CHAIN_SEED = '0'.repeat(64);
const TABLES = ['edge_time', 'stop_dwell', 'node_wait', 'forecast_daily'] as const;
type TableName = (typeof TABLES)[number];
type Value = string | number | null;

interface ImportTable {
  columns: string[];
  rowCount: number;
  contentHash: string;
  rows: Value[][];
}

interface ImportBlob {
  format: string;
  snapshot: { id: string; manifestSha256: string; captureAt: number; sourceObjectId: string; profileVersion: number };
  graphHash: string | null;
  tables: Record<TableName, ImportTable>;
}

export interface LearnedImportResult {
  snapshotId: string;
  manifestSha256: string;
  captureAt: number;
  /** `same` when the snapshot's rail graph is the twin's; `other` drops its edge- and node-keyed cells. */
  graph: 'same' | 'other';
  edges: number;
  stops: number;
  nodes: number;
  forecastDaily: number;
}

export interface ForecastDailyRow {
  mode: string;
  day: string;
  horizon: number;
  provenance: string;
  body: string;
}

/** The snapshot writer's table chain over `rows`. */
export function tableChain(table: string, rows: readonly Value[][]): string {
  let chain = CHAIN_SEED;
  for (const values of rows) chain = createHash('sha256').update(chain).update(JSON.stringify([table, values])).digest('hex');
  return chain;
}

function column(table: ImportTable, name: string): number {
  const at = table.columns.indexOf(name);
  if (at < 0) throw new Error('import-column-missing');
  return at;
}

/** The blob's learned cells and forecast rows, after every chain checked out. Throws a code-shaped error otherwise. */
export function importLearnedBlob(blob: Uint8Array, graphHash: string | null): { learned: LearnedAggregates; forecastDaily: ForecastDailyRow[]; summary: LearnedImportResult } {
  if (blob.byteLength > IMPORT_MAX_BYTES) throw new Error('import-too-large');
  let parsed: ImportBlob;
  try {
    parsed = JSON.parse(new TextDecoder().decode(gunzipSync(blob))) as ImportBlob;
  } catch {
    throw new Error('import-unreadable');
  }
  if (parsed?.format !== IMPORT_FORMAT || !parsed.snapshot || typeof parsed.snapshot.id !== 'string' || !parsed.tables) throw new Error('import-format');
  for (const name of TABLES) {
    const table = parsed.tables[name];
    if (!table || !Array.isArray(table.rows) || !Array.isArray(table.columns)) throw new Error('import-table-missing');
    if (table.rows.length !== table.rowCount || tableChain(name, table.rows) !== table.contentHash) throw new Error('import-table-mismatch');
  }
  const sameGraph = parsed.graphHash !== null && parsed.graphHash === graphHash;
  const learned = emptyAggregates();
  const edges = parsed.tables.edge_time;
  if (sameGraph) {
    const [e, b, d, h] = ['edge', 'band', 'daytype', 'hist'].map((c) => column(edges, c));
    for (const row of edges.rows) learned.edges[`${row[e]}|${row[b]}|${row[d]}`] = parseHistogram(String(row[h]));
  }
  const stops = parsed.tables.stop_dwell;
  {
    const [s, b, d, h] = ['stop', 'band', 'daytype', 'hist'].map((c) => column(stops, c));
    for (const row of stops.rows) learned.stops[`${row[s]}|${row[b]}|${row[d]}`] = parseHistogram(String(row[h]));
  }
  const nodes = parsed.tables.node_wait;
  if (sameGraph) {
    const [n, b, d, h, p] = ['node', 'band', 'daytype', 'hist', 'passes'].map((c) => column(nodes, c));
    for (const row of nodes.rows) {
      const key = `${row[n]}|${row[b]}|${row[d]}`;
      learned.nodes[key] = parseHistogram(String(row[h]));
      const passes = Number(row[p]);
      learned.nodePasses[key] = Number.isFinite(passes) && passes > 0 ? Math.floor(passes) : 0;
    }
  }
  const daily = parsed.tables.forecast_daily;
  const [m, day, hz, pv, body] = ['mode', 'day', 'horizon', 'provenance', 'body'].map((c) => column(daily, c));
  const forecastDaily = daily.rows.map((row) => ({ mode: String(row[m]), day: String(row[day]), horizon: Number(row[hz]), provenance: String(row[pv]), body: String(row[body]) }));
  return {
    learned,
    forecastDaily,
    summary: {
      snapshotId: parsed.snapshot.id,
      manifestSha256: parsed.snapshot.manifestSha256,
      captureAt: parsed.snapshot.captureAt,
      graph: sameGraph ? 'same' : 'other',
      edges: Object.keys(learned.edges).length,
      stops: Object.keys(learned.stops).length,
      nodes: Object.keys(learned.nodes).length,
      forecastDaily: forecastDaily.length,
    },
  };
}
