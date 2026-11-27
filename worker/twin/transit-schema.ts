import type { TableSpec } from '../recovery/store';

/** Profile 3 appends these to Lane A's frozen profile 2 Twin list. No table
 * creation at legacy startup: activate only after registering profile 3. */
export const TRANSIT_TABLE_SPECS: readonly TableSpec[] = [
  { name: 'transit_episode_checkpoint', columns: [['stream', 'TEXT', 1, 1], ['cursor', 'INTEGER', 1, 0], ['body', 'TEXT', 1, 0]] },
  { name: 'transit_history_hourly', columns: [['cell', 'TEXT', 1, 1], ['bucket', 'INTEGER', 1, 2], ['body', 'TEXT', 1, 0]] },
  { name: 'transit_history_daily', columns: [['cell', 'TEXT', 1, 1], ['bucket', 'INTEGER', 1, 2], ['body', 'TEXT', 1, 0]] },
  { name: 'transit_episode_learning', columns: [['cell', 'TEXT', 1, 1], ['body', 'TEXT', 1, 0]] },
  { name: 'transit_observation_meta', columns: [['key', 'TEXT', 1, 1], ['value', 'TEXT', 1, 0]] },
];

/** Structural profile extension, usable directly by A's immutable registry. */
export function transitSnapshotProfile(profile2: Readonly<Record<'twin' | 'metrics', readonly TableSpec[]>>) {
  return { twin: [...profile2.twin, ...TRANSIT_TABLE_SPECS], metrics: [...profile2.metrics] };
}

export function ensureTransitSchema(sql: SqlStorage): void {
  sql.exec('CREATE TABLE IF NOT EXISTS transit_episode_checkpoint (stream TEXT NOT NULL PRIMARY KEY, cursor INTEGER NOT NULL, body TEXT NOT NULL)');
  for (const table of ['transit_history_hourly', 'transit_history_daily']) {
    sql.exec(`CREATE TABLE IF NOT EXISTS ${table} (cell TEXT NOT NULL, bucket INTEGER NOT NULL, body TEXT NOT NULL, PRIMARY KEY (cell, bucket))`);
    sql.exec(`CREATE INDEX IF NOT EXISTS ${table}_bucket ON ${table} (bucket)`);
  }
  // These are derived from the fixed public cell key; no snapshot schema or
  // private observation data changes. Selectivity matters at 90-day scale.
  sql.exec("CREATE INDEX IF NOT EXISTS transit_hourly_entity ON transit_history_hourly (json_extract(cell, '$[4]'), bucket)");
  sql.exec("CREATE INDEX IF NOT EXISTS transit_hourly_route ON transit_history_hourly (json_extract(cell, '$[2]'), bucket)");
  sql.exec('CREATE TABLE IF NOT EXISTS transit_episode_learning (cell TEXT NOT NULL PRIMARY KEY, body TEXT NOT NULL)');
  sql.exec('CREATE TABLE IF NOT EXISTS transit_observation_meta (key TEXT NOT NULL PRIMARY KEY, value TEXT NOT NULL)');
}
