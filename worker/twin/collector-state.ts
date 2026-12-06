import type { CollectorHealth } from '../../shared/collector-health';
import { logError } from '../log';
import { MIN_FETCH_INTERVAL_MS, emptyPollState, parsePollState, type PollState } from './poll';
import type { RecordingIssue } from './record';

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

/** A collector state as the checkpoint carries it, strictly checked; null for anything malformed. */
export function parseCollectorState(raw: unknown): CollectorState | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const value = raw as Partial<CollectorState>;
  const poll = parsePollState(value.poll);
  if (value.version !== 1 || !poll || !STAMPS.every(key => value[key] === null || count(value[key]))
    || !PROCESSING.includes(value.lastProcessingOutcome as ProcessingOutcome)
    || !RECORDING.includes(value.rawRecording as Recording) || !RECORDING.includes(value.receiptRecording as Recording)
    || !count(value.tripCount) || !count(value.unknownTripCount) || value.unknownTripCount > value.tripCount
    || typeof value.metadataInvalid !== 'boolean' || typeof value.forceUnconditional !== 'boolean'
    || !(value.lastProcessingError === null || (typeof value.lastProcessingError === 'string' && value.lastProcessingError.length <= 80))) {
    logError('collector_state_invalid', new Error('checkpointed collector state is invalid'));
    return null;
  }
  return { ...value, poll, recordingIssue: ['timeout', 'busy', 'unavailable'].includes(value.recordingIssue ?? '') ? value.recordingIssue : null } as CollectorState;
}

/** Past this, the accepted data reads as unavailable (the stale threshold, three poll intervals, stays below it at every allowed interval). */
const UNAVAILABLE_AFTER_S = 180;

/**
 * The collector's health block. The accepted data reads as stale past three
 * poll intervals (30 s at the default 10 s): the health is sampled at any
 * moment between polls, so the age it sees is ZET's own republish lag plus
 * up to one interval, and a longer interval must not turn every ordinary
 * gap into "stale".
 */
export function collectorHealth(
  value: CollectorState,
  nowMs: number,
  inFlight: boolean,
  deploymentId: string | null = null,
  intervalMs = MIN_FETCH_INTERVAL_MS,
): CollectorHealth {
  const age = value.lastAcceptedHeaderSec === null ? null : Math.max(0, Math.floor(nowMs / 1000 - value.lastAcceptedHeaderSec));
  const backoff = value.poll.backoffUntilMs !== null && value.poll.nextFetchAtMs > nowMs;
  const staleAfterS = (3 * intervalMs) / 1000;
  const state: CollectorHealth['state'] = value.metadataInvalid ? 'unavailable' : backoff ? 'backoff'
    : value.lastProcessingError !== null ? 'processing-error' : age === null || age >= UNAVAILABLE_AFTER_S ? 'unavailable' : age > staleAfterS ? 'stale' : 'fresh';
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
