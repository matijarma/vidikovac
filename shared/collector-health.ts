/** Collector observations, distinct from source freshness and model accuracy. */
export interface CollectorHealth {
  version: 1;
  deploymentId: string | null;
  sampledAtMs: number;
  state: 'fresh' | 'stale' | 'unavailable' | 'backoff' | 'processing-error';
  requestInFlight: boolean;
  sequence: number;
  lastAttemptAtMs: number | null;
  lastResponseAtMs: number | null;
  lastReceivedAtMs: number | null;
  lastHttpSuccessAtMs: number | null;
  lastHttpStatus: number | null;
  lastAcquisitionOutcome: string;
  consecutiveFailures: number;
  nextFetchAtMs: number;
  backoffUntilMs: number | null;
  retryAfterAtMs: number | null;
  lastObservedHeaderSec: number | null;
  lastAcceptedHeaderSec: number | null;
  lastGoodProcessingAtMs: number | null;
  lastPublishedAtMs: number | null;
  lastProcessingOutcome: string;
  lastProcessingError: string | null;
  rawRecording: 'never' | 'stored' | 'failed' | 'skipped';
  receiptRecording: 'never' | 'stored' | 'failed' | 'skipped';
  recordingIssue: 'timeout' | 'busy' | 'unavailable' | null;
  tripCount: number;
  unknownTripCount: number;
  acceptedDataAgeSeconds: number | null;
  metadataInvalid: boolean;
  /** Existing hindsight still mixes modes and uses the feed-header clock. */
  hindsightMethod: 'legacy-v0-mixed-mode-feed-clock';
}
