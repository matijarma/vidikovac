// What the twin records of every acquisition, so the engine can be replayed
// over a real day (scripts/replay-twin.mjs, task B8) and graded by hindsight
// rather than by impression. Since the free-plan rework (L5) the records
// travel in 2-minute batches (recording-batch.ts); this module names the
// per-acquisition files those batches unpack into (scripts/unpack-recordings.mjs),
// exactly as the per-tick recorder wrote them, so the corpus tooling reads one
// layout across the change.

import { createHash } from 'node:crypto';
import type { RelayProvenance } from './raw-relay';

export const RECORDING_PREFIX = 'zet-rt';

export type RecordOutcome = 'stored' | 'skipped' | 'failed';
export type RecordingIssue = 'timeout' | 'busy' | 'unavailable' | null;

function pad(value: number): string {
  return String(value).padStart(2, '0');
}

/** `zet-rt/YYYY/MM/DD/HHMMSS-<headerTs>.pb`, UTC. */
export function recordingKey(headerTs: number): string {
  const d = new Date(headerTs * 1000);
  const day = `${d.getUTCFullYear()}/${pad(d.getUTCMonth() + 1)}/${pad(d.getUTCDate())}`;
  const clock = `${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`;
  return `${RECORDING_PREFIX}/${day}/${clock}-${headerTs}.pb`;
}

/** The header-named file a new frame's raw bytes are also filed under. */
export const legacyFrameKey = recordingKey;

/** Actual acquisition clocks; old header-only recordings remain legacy. */
export interface AcquisitionReceipt {
  version: 1;
  sourceObjectId: string;
  sequence: number;
  attemptedAtMs: number;
  responseAtMs: number | null;
  receivedAtMs: number | null;
  httpStatus: number | null;
  outcome: string;
  nextFetchAtMs: number;
  retryAfterAtMs: number | null;
  artifactFeedVersion: string;
  /** Distinguishes even failed production relay reads from direct upstream acquisitions. */
  acquisitionSource?: 'old-raw-relay' | 'direct-zet';
  relay?: RelayProvenance;
}

/** `zet-rt/capture/YYYY/MM/DD/<attemptedAtMs>-<seq>-<objectId>`, outside legacy day listings. */
export function acquisitionBase(receipt: Pick<AcquisitionReceipt, 'sourceObjectId' | 'sequence' | 'attemptedAtMs'>): string {
  if (!/^[a-f0-9]{64}$/.test(receipt.sourceObjectId) || !Number.isSafeInteger(receipt.sequence) || receipt.sequence < 1
    || !Number.isSafeInteger(receipt.attemptedAtMs) || receipt.attemptedAtMs < 0) throw new Error('invalid-acquisition-identity');
  const date = new Date(receipt.attemptedAtMs);
  const day = `${date.getUTCFullYear()}/${pad(date.getUTCMonth() + 1)}/${pad(date.getUTCDate())}`;
  return `${RECORDING_PREFIX}/capture/${day}/${receipt.attemptedAtMs}-${receipt.sequence}-${receipt.sourceObjectId}`;
}

/** The `<base>.json` object: the receipt and what the raw bytes were. Raw bytes travel in the same record, so they are `stored` when present. */
export function receiptFile(receipt: AcquisitionReceipt, bytes?: Uint8Array): AcquisitionReceipt & Record<string, unknown> {
  const base = acquisitionBase(receipt);
  const rawKey = bytes ? `${base}.pb` : null;
  const sha256 = bytes ? createHash('sha256').update(bytes).digest('hex') : null;
  return { ...receipt, rawKey, rawBytes: bytes?.byteLength ?? 0, rawSha256: sha256, rawRecording: bytes ? 'stored' : 'skipped',
    forecastMethod: 'legacy-v0-mixed-mode-feed-clock' };
}

/** The `<base>.processing.json` object: separate from the receipt so an engine failure cannot erase capture evidence. */
export function processingFile(report: {
  headerSec: number | null; outcome: string; processedAtMs: number; publishedAtMs: number | null; accepted: boolean;
}): Record<string, unknown> {
  return { version: 1, ...report, forecastMethod: 'legacy-v0-mixed-mode-feed-clock' };
}
