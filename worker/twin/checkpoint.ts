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
//
// The body is the snapshot's JSON, gzipped a megabyte at a time (rework F9,
// risk R-2): every CHECKPOINT_MEMBER_CHARS of text is one gzip member, and the
// members follow one another, which a gzip reader reads as one stream (RFC
// 1952 2.2; node:zlib's gunzip does, in node and in workerd). The JSON is never
// one string, so a checkpoint costs the isolate about one member of text and
// the compressed body, not the whole text twice over beside its gzip. It is
// still built in one synchronous pass: nothing the twin holds can change
// between two of its pieces.

import { gunzipSync, gzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import type { Env } from '../env';
import { logError } from '../log';
import { twinRecordingBucket } from './seams';
import { jsonPieces } from './json-pieces';
import type { CollectorState } from './collector-state';
import type { ForecastMemorySnapshot } from './forecast-store';
import type { ObservationSnapshot } from './transit-history-store';
import type { HourCountersSnapshot } from './hour-counters';

export const CHECKPOINT_KEY = 'private/twin/checkpoint.json.gz';
export const CHECKPOINT_COPY_PREFIX = 'private/twin/checkpoints/';
export const CHECKPOINT_MS = 2 * 60_000;
export const CHECKPOINT_MAX_AGE_MS = 15 * 60_000;
export const CHECKPOINT_VERSION = 1;
/** Characters of JSON per gzip member of the body. */
export const CHECKPOINT_MEMBER_CHARS = 1024 * 1024;
/** Past this many gzipped bytes a checkpoint is counted (`twin_measurement` `checkpoint` `oversize`). On the
 *  measured day (3 December 2026, scripts/twin-memory.mjs) the largest was 2.4 MB (17.6 MB of JSON), and 3.1 MB with
 *  the history object down for five hours: past 8 MB the twin holds far more than any day has made it hold, and is
 *  heading for its isolate's 128 MB. */
export const CHECKPOINT_OVERSIZE_GZ_BYTES = 8 * 1024 * 1024;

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

/** What a checkpoint write stored: its key, the SHA-256 of the stored bytes, and its size gzipped and raw. */
export interface CheckpointWrite {
  key: string;
  sha256: string;
  gzBytes: number;
  rawBytes: number;
}

/** The snapshot as the stored body: `JSON.stringify(snapshot)`, gzipped one CHECKPOINT_MEMBER_CHARS member at a time. */
export function checkpointBody(snapshot: TwinCheckpoint): { body: Uint8Array; rawBytes: number } {
  const encoder = new TextEncoder();
  const members: Uint8Array[] = [];
  let text = '';
  let rawBytes = 0;
  const flush = () => {
    const bytes = encoder.encode(text);
    text = '';
    rawBytes += bytes.byteLength;
    members.push(gzipSync(bytes));
  };
  for (const piece of jsonPieces(snapshot)) {
    text += piece;
    if (text.length >= CHECKPOINT_MEMBER_CHARS) flush();
  }
  if (text.length > 0 || members.length === 0) flush();
  if (members.length === 1) return { body: members[0], rawBytes };
  const body = new Uint8Array(members.reduce((n, member) => n + member.byteLength, 0));
  let at = 0;
  for (const member of members) {
    body.set(member, at);
    at += member.byteLength;
  }
  return { body, rawBytes };
}

/** Writes the snapshot. Throws when the put fails. */
export async function writeCheckpoint(env: Env, snapshot: TwinCheckpoint, key: string = CHECKPOINT_KEY): Promise<CheckpointWrite> {
  const bucket = twinRecordingBucket(env);
  if (!bucket) throw new Error('checkpoint: no bucket');
  const { body, rawBytes } = checkpointBody(snapshot);
  const sha256 = createHash('sha256').update(body).digest('hex');
  await bucket.put(key, body, { sha256, httpMetadata: { contentType: 'application/gzip' }, customMetadata: { rawBytes: String(rawBytes) } });
  return { key, sha256, gzBytes: body.byteLength, rawBytes };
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
