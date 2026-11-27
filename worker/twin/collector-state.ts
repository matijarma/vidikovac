import type { CollectorHealth } from '../../shared/collector-health';
import { logError } from '../log';
import { BACKOFF_MAX_MS, emptyPollState, MIN_FETCH_INTERVAL_MS, parsePollState, type PollState } from './poll';
import type { RecordingIssue } from './record';

export const COLLECTOR_META_KEY = 'collector:v1';
export type ProcessingOutcome = 'never' | 'accepted' | 'unchanged' | 'aged' | 'regressed' | 'future' | 'decode_error' | 'engine_error';
type Recording = 'never' | 'stored' | 'failed' | 'skipped';
export interface CollectorState {
  version: 1;
  poll: PollState;
  lastReceivedAtMs: number | null;
  lastObservedHeaderSec: number | null;
  lastAcceptedHeaderSec: number | null;
  lastGoodProcessingAtMs: number | null;
  lastPublishedAtMs: number | null;
  lastProcessingOutcome: ProcessingOutcome;
  lastProcessingError: string | null;
  rawRecording: Recording;
  receiptRecording: Recording;
  recordingIssue: RecordingIssue;
  tripCount: number;
  unknownTripCount: number;
  metadataInvalid: boolean;
  forceUnconditional: boolean;
}

export function emptyCollectorState(): CollectorState {
  return { version: 1, poll: emptyPollState(), lastReceivedAtMs: null, lastObservedHeaderSec: null, lastAcceptedHeaderSec: null,
    lastGoodProcessingAtMs: null, lastPublishedAtMs: null, lastProcessingOutcome: 'never', lastProcessingError: null,
    rawRecording: 'never', receiptRecording: 'never', recordingIssue: null, tripCount: 0, unknownTripCount: 0, metadataInvalid: false, forceUnconditional: false };
}

const STAMPS = ['lastReceivedAtMs', 'lastObservedHeaderSec', 'lastAcceptedHeaderSec', 'lastGoodProcessingAtMs', 'lastPublishedAtMs'] as const;
const PROCESSING: ProcessingOutcome[] = ['never', 'accepted', 'unchanged', 'aged', 'regressed', 'future', 'decode_error', 'engine_error'];
const RECORDING: Recording[] = ['never', 'stored', 'failed', 'skipped'];
const count = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0;

/** Uses existing SQL meta/state only: the Wave0 snapshot profile includes it. */
export function loadCollectorState(sql: SqlStorage, nowMs: number): CollectorState {
  const row = sql.exec<{ value: string }>('SELECT value FROM meta WHERE key = ?', COLLECTOR_META_KEY).toArray()[0];
  if (row) {
    try {
      const value = JSON.parse(row.value) as Partial<CollectorState>;
      const poll = parsePollState(value.poll);
      if (value.version !== 1 || !poll || !STAMPS.every(key => value[key] === null || count(value[key]))
        || !PROCESSING.includes(value.lastProcessingOutcome as ProcessingOutcome)
        || !RECORDING.includes(value.rawRecording as Recording) || !RECORDING.includes(value.receiptRecording as Recording)
        || !count(value.tripCount) || !count(value.unknownTripCount) || value.unknownTripCount > value.tripCount
        || typeof value.metadataInvalid !== 'boolean' || typeof value.forceUnconditional !== 'boolean'
        || !(value.lastProcessingError === null || (typeof value.lastProcessingError === 'string' && value.lastProcessingError.length <= 80))) throw new Error('invalid collector metadata');
      return { ...value, poll, recordingIssue: ['timeout', 'busy', 'unavailable'].includes(value.recordingIssue ?? '') ? value.recordingIssue : null } as CollectorState;
    } catch {
      logError('collector_state_invalid', new Error('persisted collector metadata is invalid'));
      const value = emptyCollectorState();
      value.metadataInvalid = true;
      value.poll.nextFetchAtMs = nowMs + BACKOFF_MAX_MS;
      value.poll.backoffUntilMs = value.poll.nextFetchAtMs;
      value.forceUnconditional = true;
      return value;
    }
  }
  const value = emptyCollectorState();
  const previous = sql.exec<{ header_ts: number | null; tick_at: number }>('SELECT header_ts, tick_at FROM state ORDER BY tick_at DESC LIMIT 1').toArray()[0];
  if (previous) {
    // Upgrade from a header-clock-only collector: no HTTP acquisition time
    // can be reconstructed. Wait one full floor before a new request.
    value.lastAcceptedHeaderSec = previous.header_ts;
    value.lastGoodProcessingAtMs = previous.tick_at;
    value.lastPublishedAtMs = previous.tick_at;
    value.poll.nextFetchAtMs = nowMs + MIN_FETCH_INTERVAL_MS;
  }
  return value;
}

export function saveCollectorState(sql: SqlStorage, value: CollectorState): void {
  sql.exec('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', COLLECTOR_META_KEY, JSON.stringify(value));
}

export function collectorHealth(value: CollectorState, nowMs: number, inFlight: boolean, deploymentId: string | null = null): CollectorHealth {
  const age = value.lastAcceptedHeaderSec === null ? null : Math.max(0, Math.floor(nowMs / 1000 - value.lastAcceptedHeaderSec));
  const backoff = value.poll.backoffUntilMs !== null && value.poll.nextFetchAtMs > nowMs;
  const state: CollectorHealth['state'] = value.metadataInvalid ? 'unavailable' : backoff ? 'backoff'
    : value.lastProcessingError !== null ? 'processing-error' : age === null || age >= 180 ? 'unavailable' : age > 30 ? 'stale' : 'fresh';
  return { version: 1, deploymentId, sampledAtMs: nowMs, state, requestInFlight: inFlight,
    sequence: value.poll.sequence, lastAttemptAtMs: value.poll.lastAttemptAtMs, lastResponseAtMs: value.poll.lastResponseAtMs,
    lastReceivedAtMs: value.lastReceivedAtMs, lastHttpSuccessAtMs: value.poll.lastHttpSuccessAtMs, lastHttpStatus: value.poll.lastHttpStatus,
    lastAcquisitionOutcome: value.poll.lastOutcome, consecutiveFailures: value.poll.consecutiveFailures, nextFetchAtMs: value.poll.nextFetchAtMs,
    backoffUntilMs: value.poll.backoffUntilMs, retryAfterAtMs: value.poll.retryAfterAtMs, lastObservedHeaderSec: value.lastObservedHeaderSec,
    lastAcceptedHeaderSec: value.lastAcceptedHeaderSec, lastGoodProcessingAtMs: value.lastGoodProcessingAtMs,
    lastPublishedAtMs: value.lastPublishedAtMs, lastProcessingOutcome: value.lastProcessingOutcome, lastProcessingError: value.lastProcessingError,
    rawRecording: value.rawRecording, receiptRecording: value.receiptRecording, recordingIssue: value.recordingIssue, tripCount: value.tripCount, unknownTripCount: value.unknownTripCount,
    acceptedDataAgeSeconds: age, metadataInvalid: value.metadataInvalid, hindsightMethod: 'legacy-v0-mixed-mode-feed-clock' };
}
