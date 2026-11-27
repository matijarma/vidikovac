// Every new frame's raw bytes go to R2, so the engine can be replayed over a
// real day (scripts/replay-twin.mjs, task B8) and graded by hindsight rather
// than by impression. The key sorts by time and names the header timestamp;
// the bucket's own 7-day expiry rule (set out-of-band, see the plan's
// Workspace section) is the whole retention policy. Recording is never the
// reason a tick fails: no bucket means skipped, a failed put means a logged
// metric, and the tick goes on.

import { logError } from '../log';
import { createHash } from 'node:crypto';

export const RECORDING_PREFIX = 'zet-rt';

export type RecordOutcome = 'stored' | 'skipped' | 'failed';
export type RecordingIssue = 'timeout' | 'busy' | 'unavailable' | null;
type KeepAlive = (promise: Promise<unknown>) => void;
type BudgetResult<T> = { state: 'done'; value: T } | { state: 'timeout' | 'busy' };

/** Bound both waiting time and retained buffers when R2 stops settling. */
export class RecordingBudget {
  private active = 0;
  constructor(readonly timeoutMs = 2_000, readonly maxPending = 2) {}
  get pending(): number { return this.active; }

  async run<T>(work: () => Promise<T>, keepAlive?: KeepAlive): Promise<BudgetResult<T>> {
    if (this.active >= this.maxPending) return { state: 'busy' };
    this.active++;
    const pending = Promise.resolve().then(work).then(value => ({ state: 'done' as const, value })).finally(() => { this.active--; });
    // Late completion only releases this budget slot. It never owns caller
    // health/state, and every capture has its own acquisition identity.
    keepAlive?.(pending.then(() => undefined, () => undefined));
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([pending, new Promise<{ state: 'timeout' }>(resolve => { timer = setTimeout(() => resolve({ state: 'timeout' }), this.timeoutMs); })]);
    } finally { if (timer !== undefined) clearTimeout(timer); }
  }
}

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

export async function recordFrame(bucket: R2Bucket | undefined, headerTs: number, bytes: Uint8Array, budget = new RecordingBudget(), keepAlive?: KeepAlive): Promise<RecordOutcome> {
  if (!bucket) return 'skipped';
  try {
    const result = await budget.run(() => bucket.put(recordingKey(headerTs), bytes, { httpMetadata: { contentType: 'application/x-protobuf' } }), keepAlive);
    return result.state === 'done' ? 'stored' : result.state === 'busy' ? 'skipped' : 'failed';
  } catch (error) {
    logError('twin_record_failed', error, { headerTs });
    return 'failed';
  }
}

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
}

/** Under the existing seven-day zet-rt/ lifecycle, outside legacy day listings. */
export function acquisitionBase(receipt: Pick<AcquisitionReceipt, 'sourceObjectId' | 'sequence' | 'attemptedAtMs'>): string {
  if (!/^[a-f0-9]{64}$/.test(receipt.sourceObjectId) || !Number.isSafeInteger(receipt.sequence) || receipt.sequence < 1
    || !Number.isSafeInteger(receipt.attemptedAtMs) || receipt.attemptedAtMs < 0) throw new Error('invalid-acquisition-identity');
  const date = new Date(receipt.attemptedAtMs);
  const day = `${date.getUTCFullYear()}/${pad(date.getUTCMonth() + 1)}/${pad(date.getUTCDate())}`;
  return `${RECORDING_PREFIX}/capture/${day}/${receipt.attemptedAtMs}-${receipt.sequence}-${receipt.sourceObjectId}`;
}

/** Confirm raw persistence before processing, or explicitly report timeout/busy/failure. */
export async function recordAcquisition(bucket: R2Bucket | undefined, receipt: AcquisitionReceipt, bytes?: Uint8Array, budget = new RecordingBudget(), keepAlive?: KeepAlive): Promise<{ raw: RecordOutcome; receipt: RecordOutcome; base: string; issue: RecordingIssue }> {
  const base = acquisitionBase(receipt);
  if (!bucket) return { raw: 'skipped', receipt: 'skipped', base, issue: 'unavailable' };
  let raw: RecordOutcome = 'skipped';
  const rawKey = bytes ? `${base}.pb` : null;
  const sha256 = bytes ? createHash('sha256').update(bytes).digest('hex') : null;
  const result = await budget.run(async () => {
    if (bytes) {
      try {
        await bucket.put(rawKey!, bytes, { sha256: sha256!, httpMetadata: { contentType: 'application/x-protobuf' } });
        raw = 'stored';
      } catch (error) { raw = 'failed'; logError('twin_acquisition_record_failed', error); }
    }
    try {
      await bucket.put(`${base}.json`, JSON.stringify({ ...receipt, rawKey, rawBytes: bytes?.byteLength ?? 0, rawSha256: sha256, rawRecording: raw,
        forecastMethod: 'legacy-v0-mixed-mode-feed-clock' }), { httpMetadata: { contentType: 'application/json' } });
      return { raw, receipt: 'stored' as RecordOutcome, base, issue: null };
    } catch (error) {
      logError('twin_acquisition_receipt_failed', error);
      return { raw, receipt: 'failed' as RecordOutcome, base, issue: null };
    }
  }, keepAlive);
  if (result.state === 'done') return result.value;
  // Snapshot primitives now; the late operation's local `raw` may change,
  // but this returned result and a newer collector sequence never will.
  return { raw: result.state === 'busy' ? 'skipped' : (raw as RecordOutcome) === 'stored' ? 'stored' : bytes ? 'failed' : 'skipped',
    receipt: result.state === 'busy' ? 'skipped' : 'failed', base, issue: result.state };
}

/** Separate from the acquisition receipt so an engine failure cannot erase capture evidence. */
export async function recordProcessing(bucket: R2Bucket | undefined, base: string, report: {
  headerSec: number | null; outcome: string; processedAtMs: number; publishedAtMs: number | null; accepted: boolean;
}, budget = new RecordingBudget(), keepAlive?: KeepAlive): Promise<RecordOutcome> {
  if (!bucket) return 'skipped';
  try {
    const result = await budget.run(() => bucket.put(`${base}.processing.json`, JSON.stringify({ version: 1, ...report, forecastMethod: 'legacy-v0-mixed-mode-feed-clock' }),
      { httpMetadata: { contentType: 'application/json' } }), keepAlive);
    return result.state === 'done' ? 'stored' : result.state === 'busy' ? 'skipped' : 'failed';
  } catch (error) { logError('twin_processing_receipt_failed', error); return 'failed'; }
}
