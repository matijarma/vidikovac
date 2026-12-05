// The recorder in 2-minute batches (rework L5). Every acquisition the twin
// makes is one record; every 2 minutes the records go to R2 as ONE gzipped
// object instead of two to four objects per tick:
//
//   zet-rt/v2/YYYY/MM/DD/HHMM-<firstSeq>.kjr.gz        (UTC of the first record)
//
// A record is [u32 jsonLen][JSON][u32 rawLen][raw protobuf], lengths big-endian.
// The JSON is `{receipt, processing, legacyKey}`: `receipt` is exactly the
// object the per-tick recorder wrote as `<base>.json`, `processing` exactly the
// `<base>.processing.json` object (null when processing never finished), and
// `legacyKey` the header-named `zet-rt/YYYY/MM/DD/HHMMSS-<header>.pb` the raw
// bytes were also filed under, or null. scripts/unpack-recordings.mjs turns a
// batch back into those files, byte for byte, for the corpus tooling.
//
// Recording is never the reason a tick fails: a failed put is a logged,
// counted loss of at most one batch.

import { gzipSync } from 'node:zlib';
import type { Env } from '../env';
import { logError } from '../log';
import { twinRecordingBucket } from './seams';
import type { RecordOutcome, RecordingIssue } from './record';
import { RECORDING_BATCH_MS, batchKey, encodeRecord, type RecordingEntry } from './recording-format';

export { RECORDING_BATCH_MS, RECORDING_V2_PREFIX, batchKey, decodeRecords, encodeRecord, type RecordingEntry } from './recording-format';
/** A batch larger than this is flushed early rather than held in memory (spike S4: at most 4 MB). */
export const RECORDING_BATCH_MAX_BYTES = 4 * 1024 * 1024;
/** How long one batch put may take before the tick stops waiting for it. */
export const RECORDING_PUT_TIMEOUT_MS = 10_000;

/** How the last flush went, for the collector's health block. */
export interface FlushOutcome {
  outcome: RecordOutcome;
  issue: RecordingIssue;
}

export class RecordingBatch {
  private records: Uint8Array[] = [];
  private bytes = 0;
  private first: { attemptedAtMs: number; sequence: number } | null = null;
  /** The last flush's outcome; `skipped` before any. */
  last: FlushOutcome = { outcome: 'skipped', issue: null };

  get size(): number {
    return this.records.length;
  }

  add(entry: RecordingEntry, raw: Uint8Array): void {
    if (!this.first) this.first = { attemptedAtMs: entry.receipt.attemptedAtMs, sequence: entry.receipt.sequence };
    const record = encodeRecord(entry, raw);
    this.records.push(record);
    this.bytes += record.byteLength;
  }

  /** True once a 2-minute boundary has passed since the first record (or the batch is too big to hold). */
  due(nowMs: number): boolean {
    if (!this.first) return false;
    return this.bytes >= RECORDING_BATCH_MAX_BYTES
      || Math.floor(nowMs / RECORDING_BATCH_MS) > Math.floor(this.first.attemptedAtMs / RECORDING_BATCH_MS);
  }

  /** Puts the batch and starts a new one: the key, or null when there was nothing or the put failed. */
  async flush(env: Env): Promise<string | null> {
    const result = await this.put(env);
    if (result.outcome !== 'skipped' || result.issue !== null) this.last = { outcome: result.outcome, issue: result.issue };
    return result.key;
  }

  private async put(env: Env): Promise<FlushOutcome & { key: string | null }> {
    const first = this.first;
    const records = this.records;
    this.records = [];
    this.bytes = 0;
    this.first = null;
    if (!first || records.length === 0) return { key: null, outcome: 'skipped', issue: null };
    const bucket = twinRecordingBucket(env);
    if (!bucket) return { key: null, outcome: 'skipped', issue: 'unavailable' };
    const key = batchKey(first.attemptedAtMs, first.sequence);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const total = records.reduce((n, r) => n + r.byteLength, 0);
      const joined = new Uint8Array(total);
      let at = 0;
      for (const record of records) {
        joined.set(record, at);
        at += record.byteLength;
      }
      const body = gzipSync(joined);
      const put = bucket.put(key, body, { httpMetadata: { contentType: 'application/gzip' } }).then(() => 'done' as const);
      const outcome = await Promise.race([put, new Promise<'timeout'>((resolve) => { timer = setTimeout(() => resolve('timeout'), RECORDING_PUT_TIMEOUT_MS); })]);
      if (outcome === 'timeout') return { key: null, outcome: 'failed', issue: 'timeout' };
      return { key, outcome: 'stored', issue: null };
    } catch (error) {
      logError('twin_recording_batch_failed', error, { key });
      return { key: null, outcome: 'failed', issue: null };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
}
