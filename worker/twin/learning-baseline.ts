// Learning epochs (W2.1). Before an activation the Twin learns exactly as it
// always has. The Access-gated activation quarantines the node and dwell
// evidence learned so far -- the node-wait and stop-dwell histograms, the
// rolling dwell samples, and the stored state rows that carry the unflushed
// minute and the in-row dwell window -- into the legacy_learning_* archive,
// and starts a new epoch whose node and dwell knowledge begins empty. Cruise
// times per rail edge are not node or dwell evidence and stay; the graph
// migration (persist.ts adoptGraph) still governs them.
//
// The epoch is recorded twice: in the `meta` table, which snapshots carry, and
// in the object's own key-value storage, which snapshots do not carry and an
// in-place restore of the SQL tables does not reach. On every cold start the
// two are reconciled; tables from an older world than the object has
// activated (a restored pre-activation snapshot) are quarantined again before
// anything reads them. Plain SQL over the storage the Durable Object hands
// in; no Cloudflare import.

import { emptyAggregates } from '../../shared/motion/learn';
import { deserializeState, learnedGraphHash, serializeState } from './persist';
import type { TwinState } from './state';
import { clearTransitLearning } from './transit-schema';

/** What the new epoch learns with: shared/motion/learn.ts as it stands. A
 *  later repair of the extractor (crossing episodes) starts its own epoch. */
export const LEARNING_METHOD = 'learn-histograms-v1';
/** The `meta` row holding the active epoch's identity, inside snapshots. */
export const BASELINE_KEY = 'learning:baseline:v1';
/** The same identity in the object's key-value storage, outside snapshots. */
export const BASELINE_MARKER_KEY = 'learning:baseline:v1';

export interface BaselineIdentity {
  epoch: number;
  method: string;
  activatedAt: number;
  /** The rail graph the evidence was quarantined under. */
  graphHash: string | null;
  /** The canonical verified snapshot receipt (recovery/receipt.ts receiptKey). */
  receipt: string;
  /** The client's idempotency key for the activation request. */
  requestKey: string;
}

export interface ActivationRequest { receipt: string; requestKey: string }
export interface ActivationResult { identity: BaselineIdentity; created: boolean }

/** Where the out-of-snapshot copy of the identity lives. */
export interface BaselineMarker {
  get(): unknown;
  put(identity: BaselineIdentity): void;
}

export function kvMarker(storage: DurableObjectStorage): BaselineMarker {
  return {
    get: () => storage.kv.get<string>(BASELINE_MARKER_KEY),
    put: (identity) => storage.kv.put(BASELINE_MARKER_KEY, JSON.stringify(identity)),
  };
}

/** A stored identity, or null for none or an unreadable one: the epoch check
 *  must never take the live map down over a damaged record. */
export function parseBaselineIdentity(value: unknown): BaselineIdentity | null {
  if (typeof value !== 'string') return null;
  let parsed: unknown;
  try { parsed = JSON.parse(value); } catch { return null; }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
  const v = parsed as Record<string, unknown>;
  if (!Number.isSafeInteger(v.epoch) || (v.epoch as number) < 1 || typeof v.method !== 'string' || !Number.isSafeInteger(v.activatedAt)
    || (v.graphHash !== null && typeof v.graphHash !== 'string') || typeof v.receipt !== 'string' || typeof v.requestKey !== 'string') return null;
  return { epoch: v.epoch as number, method: v.method, activatedAt: v.activatedAt as number, graphHash: v.graphHash as string | null, receipt: v.receipt, requestKey: v.requestKey };
}

/** The identity the `meta` table records, or null before any activation. */
export function storedBaseline(sql: SqlStorage): BaselineIdentity | null {
  return parseBaselineIdentity(sql.exec<{ value: string }>('SELECT value FROM meta WHERE key = ?', BASELINE_KEY).toArray()[0]?.value);
}

function sameIdentity(a: BaselineIdentity, b: BaselineIdentity): boolean {
  return a.epoch === b.epoch && a.receipt === b.receipt && a.requestKey === b.requestKey && a.activatedAt === b.activatedAt;
}

/** A state row as the new epoch keeps it: the node and dwell parts of the
 *  unflushed minute and the in-row dwell window go; the edge minute, the
 *  tracks, the extraction marks and the published plans stay. */
export function cleanLearningState(state: TwinState, epoch: number): TwinState {
  return {
    ...state,
    pendingLearned: { ...emptyAggregates(), edges: state.pendingLearned.edges },
    dwellRecent: {},
    learningEpoch: epoch,
  };
}

/**
 * Archives the live node/dwell evidence and every stored state row under a
 * new quarantine batch, clears it, and rewrites the newest parseable state row
 * clean. The caller owns the transaction. State bodies are copied natively by
 * SQLite (no JavaScript copy, no wrapper), so a body at the row cap fits.
 */
function quarantineInto(sql: SqlStorage, epoch: number, reason: string, nowMs: number): number {
  const batch = sql.exec<{ batch: number }>('INSERT INTO learning_quarantines (epoch, reason, quarantined_at) VALUES (?, ?, ?) RETURNING batch', epoch, reason, nowMs).one().batch;
  sql.exec('INSERT INTO legacy_learning_stop_dwell (batch, stop, band, daytype, hist, n) SELECT ?, stop, band, daytype, hist, n FROM stop_dwell', batch);
  sql.exec('INSERT INTO legacy_learning_node_wait (batch, node, band, daytype, hist, n, passes) SELECT ?, node, band, daytype, hist, n, passes FROM node_wait', batch);
  sql.exec('INSERT INTO legacy_learning_dwell_recent (batch, stop, at, seconds) SELECT ?, stop, at, seconds FROM stop_dwell_recent', batch);
  const ticks = sql.exec<{ tick_at: number }>('SELECT tick_at FROM state ORDER BY tick_at').toArray().map((row) => row.tick_at);
  for (const tick of ticks) {
    const id = sql.exec<{ id: number }>('INSERT INTO legacy_learning_state (header_ts, etag, body) SELECT header_ts, etag, body FROM state WHERE tick_at = ? RETURNING id', tick).one().id;
    sql.exec('INSERT INTO legacy_learning_state_refs (batch, original_tick, archive_id) VALUES (?, ?, ?)', batch, tick, id);
  }
  const latest = sql.exec<{ tick_at: number; header_ts: number | null; etag: string | null; body: string }>('SELECT tick_at, header_ts, etag, body FROM state ORDER BY tick_at DESC LIMIT 1').toArray()[0];
  sql.exec('DELETE FROM stop_dwell');
  sql.exec('DELETE FROM node_wait');
  sql.exec('DELETE FROM stop_dwell_recent');
  clearTransitLearning(sql);
  sql.exec('DELETE FROM state');
  if (latest) {
    // An unreadable newest row is kept byte for byte in the archive above;
    // the object then starts as a cold one would (loadLatestState's rule).
    let state: TwinState | null = null;
    try { state = deserializeState(latest.body); } catch { state = null; }
    if (state) sql.exec('INSERT INTO state (tick_at, header_ts, etag, body) VALUES (?, ?, ?, ?)', latest.tick_at, latest.header_ts, latest.etag, serializeState(cleanLearningState(state, epoch)));
  }
  return batch;
}

/** A repeated activation: the same key and receipt get the same answer. */
export function replayActivation(existing: BaselineIdentity, request: ActivationRequest): ActivationResult {
  if (existing.requestKey === request.requestKey && existing.receipt === request.receipt) return { identity: existing, created: false };
  throw new Error(existing.requestKey === request.requestKey ? 'baseline-request-key-reused' : 'baseline-already-active');
}

/**
 * Starts epoch 1 (or the next) in one transaction: the epoch row, the
 * quarantine, the clean state row, the `meta` identity and, last, the
 * key-value marker commit together or not at all. A failure anywhere --
 * the marker write included -- throws with the old world untouched. (Should
 * the marker ever outlive a failed commit, the next start reads it as a
 * restored older world and quarantines again: the safe direction.) Every
 * call first reconciles the two records, so a retry repairs a missing marker.
 */
export function activateLearningBaseline(storage: DurableObjectStorage, marker: BaselineMarker, nowMs: number, request: ActivationRequest): ActivationResult {
  const existing = reconcileLearningEpoch(storage, marker, nowMs);
  if (existing) return replayActivation(existing, request);
  const sql = storage.sql;
  const identity = storage.transactionSync(() => {
    const epoch = sql.exec<{ next: number }>('SELECT coalesce(max(epoch), 0) + 1 AS next FROM learning_epochs').one().next;
    const created: BaselineIdentity = { epoch, method: LEARNING_METHOD, activatedAt: nowMs, graphHash: learnedGraphHash(sql), receipt: request.receipt, requestKey: request.requestKey };
    sql.exec('INSERT INTO learning_epochs (epoch, method, graph_hash, activated_at, receipt, request_key) VALUES (?, ?, ?, ?, ?, ?)',
      created.epoch, created.method, created.graphHash, created.activatedAt, created.receipt, created.requestKey);
    quarantineInto(sql, epoch, 'activation', nowMs);
    sql.exec('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)', BASELINE_KEY, JSON.stringify(created));
    marker.put(created);
    return created;
  });
  return { identity, created: true };
}

/**
 * The cold-start check, before anything reads the learned tables. No identity
 * anywhere: the pre-activation world, nothing to do and nothing written. The
 * marker missing or behind: it catches up with `meta`. `meta` missing or
 * behind the marker: the SQL tables were restored from an older world, so
 * their node/dwell evidence and state rows are quarantined again under the
 * marker's epoch and `meta` is rewritten. Returns the active identity.
 */
export function reconcileLearningEpoch(storage: DurableObjectStorage, marker: BaselineMarker, nowMs: number): BaselineIdentity | null {
  const sql = storage.sql;
  const stored = storedBaseline(sql);
  const marked = parseBaselineIdentity(marker.get());
  if (!marked) {
    if (stored) marker.put(stored);
    return stored;
  }
  if (stored && (stored.epoch > marked.epoch || sameIdentity(stored, marked))) {
    if (!sameIdentity(stored, marked)) marker.put(stored);
    return stored;
  }
  storage.transactionSync(() => {
    sql.exec('INSERT OR IGNORE INTO learning_epochs (epoch, method, graph_hash, activated_at, receipt, request_key) VALUES (?, ?, ?, ?, ?, ?)',
      marked.epoch, marked.method, marked.graphHash, marked.activatedAt, marked.receipt, marked.requestKey);
    quarantineInto(sql, marked.epoch, 'restored-older-epoch', nowMs);
    sql.exec('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)', BASELINE_KEY, JSON.stringify(marked));
  });
  return marked;
}
