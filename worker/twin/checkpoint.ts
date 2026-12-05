// The twin's restore point (rework L5): everything it holds in memory between
// two hourly SQLite flushes, as one gzipped JSON object in R2, rewritten every
// 2 minutes. A fresh object (a deploy, an eviction) reads it back and carries
// on. One older than 15 minutes is not resumed from, because the fleet it
// describes has gone and the episodes it would resume would span a gap the
// twin never saw; what it had accumulated for others (closed history
// deliveries, unsent counters, unflushed learned evidence and forecast
// rollups) is still owed, and the twin takes that from it (`fresh: false`).
//
// Keys: `private/twin/checkpoint.json.gz`, the one the twin reads; on-demand
// copies (POST /api/admin/twin/checkpoint) go to
// `private/twin/checkpoints/<iso>.json.gz` and are never read back by the twin.

import { gunzipSync, gzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import type { Env } from '../env';
import { logError } from '../log';
import { twinRecordingBucket } from './seams';
import type { CollectorState } from './collector-state';
import type { ForecastMemorySnapshot } from './forecast-store';
import type { ObservationSnapshot } from './transit-history-store';
import type { HourCountersSnapshot } from './hour-counters';

export const CHECKPOINT_KEY = 'private/twin/checkpoint.json.gz';
export const CHECKPOINT_COPY_PREFIX = 'private/twin/checkpoints/';
export const CHECKPOINT_MS = 2 * 60_000;
export const CHECKPOINT_MAX_AGE_MS = 15 * 60_000;
export const CHECKPOINT_VERSION = 1;

export interface TwinCheckpoint {
  version: typeof CHECKPOINT_VERSION;
  savedAtMs: number;
  deploymentId: string | null;
  releaseId: string | null;
  collector: CollectorState;
  /** persist.ts serializeState of the fleet, or null before the first frame. */
  state: string | null;
  forecast: ForecastMemorySnapshot | null;
  observation: ObservationSnapshot | null;
  counters: HourCountersSnapshot;
}

export function checkpointCopyKey(atMs: number): string {
  return `${CHECKPOINT_COPY_PREFIX}${new Date(atMs).toISOString()}.json.gz`;
}

/** Writes the snapshot; the key and the SHA-256 of the stored bytes. Throws when the put fails. */
export async function writeCheckpoint(env: Env, snapshot: TwinCheckpoint, key: string = CHECKPOINT_KEY): Promise<{ key: string; sha256: string }> {
  const bucket = twinRecordingBucket(env);
  if (!bucket) throw new Error('checkpoint: no bucket');
  const body = gzipSync(Buffer.from(JSON.stringify(snapshot)));
  const sha256 = createHash('sha256').update(body).digest('hex');
  await bucket.put(key, body, { sha256, httpMetadata: { contentType: 'application/gzip' } });
  return { key, sha256 };
}

/** The checkpoint at any age, `fresh` when it is at most 15 minutes old; null when there is none, it is unreadable or from the future. */
export async function readCheckpointAtAnyAge(env: Env, nowMs: number): Promise<{ checkpoint: TwinCheckpoint; fresh: boolean } | null> {
  const bucket = twinRecordingBucket(env);
  if (!bucket) return null;
  try {
    const object = await bucket.get(CHECKPOINT_KEY);
    if (!object) return null;
    const value = JSON.parse(new TextDecoder().decode(gunzipSync(Buffer.from(await object.arrayBuffer())))) as Partial<TwinCheckpoint>;
    if (value.version !== CHECKPOINT_VERSION || typeof value.savedAtMs !== 'number' || !value.collector || !value.counters) return null;
    if (value.savedAtMs > nowMs + CHECKPOINT_MS) return null;
    return { checkpoint: value as TwinCheckpoint, fresh: value.savedAtMs >= nowMs - CHECKPOINT_MAX_AGE_MS };
  } catch (error) {
    logError('twin_checkpoint_unreadable', error);
    return null;
  }
}

/** The checkpoint, or null when there is none, it is unreadable, or it is older than 15 minutes. */
export async function readCheckpoint(env: Env, nowMs: number): Promise<TwinCheckpoint | null> {
  const read = await readCheckpointAtAnyAge(env, nowMs);
  return read?.fresh ? read.checkpoint : null;
}
