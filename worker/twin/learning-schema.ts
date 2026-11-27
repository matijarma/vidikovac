// The Twin's learning epochs and the quarantine archive (W2.1), which snapshot
// profile 2 appends to the profile-1 tables. Each archive row is the native
// row it preserves plus a quarantine batch number. The archived state body is
// stored in a table with the live `state` layout (an integer key, the header,
// the etag, the body) so a body at SQLite's row cap still fits: the batch and
// original tick of each body live in a separate small reference row, never in
// a wrapper around the body.
import type { TableSpec } from '../recovery/store';

/** In snapshot capture order. Columns: name, declared type, NOT NULL, primary-key position. */
export const LEARNING_TABLE_SPECS: readonly TableSpec[] = [
  { name: 'learning_epochs', columns: [['epoch', 'INTEGER', 0, 1], ['method', 'TEXT', 1, 0], ['graph_hash', 'TEXT', 0, 0], ['activated_at', 'INTEGER', 1, 0], ['receipt', 'TEXT', 1, 0], ['request_key', 'TEXT', 1, 0]] },
  { name: 'learning_quarantines', columns: [['batch', 'INTEGER', 0, 1], ['epoch', 'INTEGER', 1, 0], ['reason', 'TEXT', 1, 0], ['quarantined_at', 'INTEGER', 1, 0]] },
  { name: 'legacy_learning_state', columns: [['id', 'INTEGER', 0, 1], ['header_ts', 'INTEGER', 0, 0], ['etag', 'TEXT', 0, 0], ['body', 'TEXT', 1, 0]] },
  { name: 'legacy_learning_state_refs', columns: [['batch', 'INTEGER', 1, 1], ['original_tick', 'INTEGER', 1, 2], ['archive_id', 'INTEGER', 1, 0]] },
  { name: 'legacy_learning_stop_dwell', columns: [['batch', 'INTEGER', 1, 1], ['stop', 'TEXT', 1, 2], ['band', 'INTEGER', 1, 3], ['daytype', 'INTEGER', 1, 4], ['hist', 'TEXT', 1, 0], ['n', 'INTEGER', 1, 0]] },
  { name: 'legacy_learning_node_wait', columns: [['batch', 'INTEGER', 1, 1], ['node', 'INTEGER', 1, 2], ['band', 'INTEGER', 1, 3], ['daytype', 'INTEGER', 1, 4], ['hist', 'TEXT', 1, 0], ['n', 'INTEGER', 1, 0], ['passes', 'INTEGER', 1, 0]] },
  { name: 'legacy_learning_dwell_recent', columns: [['batch', 'INTEGER', 1, 1], ['stop', 'TEXT', 1, 2], ['at', 'INTEGER', 1, 3], ['seconds', 'REAL', 1, 0]] },
];

/** Created with the rest of the Twin schema, empty until an activation. */
export function ensureLearningSchema(sql: SqlStorage): void {
  // One row per learning epoch. `receipt` is the canonical verified snapshot
  // receipt the epoch was activated under; `request_key` the client's key.
  sql.exec(
    `CREATE TABLE IF NOT EXISTS learning_epochs (
       epoch INTEGER PRIMARY KEY,
       method TEXT NOT NULL,
       graph_hash TEXT,
       activated_at INTEGER NOT NULL,
       receipt TEXT NOT NULL,
       request_key TEXT NOT NULL
     )`,
  );
  // One row per quarantine: the activation itself, or a later return of
  // older evidence (a restored pre-activation world) into the live tables.
  sql.exec(
    `CREATE TABLE IF NOT EXISTS learning_quarantines (
       batch INTEGER PRIMARY KEY,
       epoch INTEGER NOT NULL,
       reason TEXT NOT NULL,
       quarantined_at INTEGER NOT NULL
     )`,
  );
  sql.exec(
    `CREATE TABLE IF NOT EXISTS legacy_learning_state (
       id INTEGER PRIMARY KEY,
       header_ts INTEGER,
       etag TEXT,
       body TEXT NOT NULL
     )`,
  );
  sql.exec(
    `CREATE TABLE IF NOT EXISTS legacy_learning_state_refs (
       batch INTEGER NOT NULL,
       original_tick INTEGER NOT NULL,
       archive_id INTEGER NOT NULL,
       PRIMARY KEY (batch, original_tick)
     )`,
  );
  sql.exec(
    `CREATE TABLE IF NOT EXISTS legacy_learning_stop_dwell (
       batch INTEGER NOT NULL,
       stop TEXT NOT NULL,
       band INTEGER NOT NULL,
       daytype INTEGER NOT NULL,
       hist TEXT NOT NULL,
       n INTEGER NOT NULL,
       PRIMARY KEY (batch, stop, band, daytype)
     )`,
  );
  sql.exec(
    `CREATE TABLE IF NOT EXISTS legacy_learning_node_wait (
       batch INTEGER NOT NULL,
       node INTEGER NOT NULL,
       band INTEGER NOT NULL,
       daytype INTEGER NOT NULL,
       hist TEXT NOT NULL,
       n INTEGER NOT NULL,
       passes INTEGER NOT NULL,
       PRIMARY KEY (batch, node, band, daytype)
     )`,
  );
  sql.exec(
    `CREATE TABLE IF NOT EXISTS legacy_learning_dwell_recent (
       batch INTEGER NOT NULL,
       stop TEXT NOT NULL,
       at INTEGER NOT NULL,
       seconds REAL NOT NULL,
       PRIMARY KEY (batch, stop, at)
     )`,
  );
}
