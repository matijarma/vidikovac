import type { TableSpec } from '../recovery/store';

/** Profile 3 appends these to Lane A's frozen profile 2 Twin list. Normal
 * startup creates empty tables; collection needs explicit runtime adapters. */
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
  sql.exec('CREATE TABLE IF NOT EXISTS transit_episode_learning (cell TEXT NOT NULL PRIMARY KEY, body TEXT NOT NULL)');
  sql.exec('CREATE TABLE IF NOT EXISTS transit_observation_meta (key TEXT NOT NULL PRIMARY KEY, value TEXT NOT NULL)');
}

/** Called INSIDE lane A's quarantine transaction. Keep measured history and
 * anti-replay cursors, but no planner sample or open visit may cross epochs. */
export function clearTransitLearning(sql: SqlStorage): void {
  sql.exec('DELETE FROM transit_episode_learning');
  for (const row of sql.exec<{ stream: string; body: string }>('SELECT stream, body FROM transit_episode_checkpoint')) {
    const saved = JSON.parse(row.body) as { checkpoint: { previous: unknown; pending: unknown[]; passedAlongM: number } };
    saved.checkpoint.previous = null;
    saved.checkpoint.pending = [];
    saved.checkpoint.passedAlongM = -1;
    sql.exec('UPDATE transit_episode_checkpoint SET body = ? WHERE stream = ?', JSON.stringify(saved), row.stream);
  }
}
