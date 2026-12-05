import { afterEach, describe, expect, it, vi } from 'vitest';
import { gunzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { acquisitionBase, legacyFrameKey, processingFile, receiptFile, recordingKey, type AcquisitionReceipt } from '../../worker/twin/record';
import { RecordingBatch, decodeRecords } from '../../worker/twin/recording-batch';
import { setTwinRecordingBucketForTest } from '../../worker/twin/seams';
import type { Env } from '../../worker/env';

// Every acquisition is one record of a 2-minute batch (rework L5); the files
// those batches unpack into are exactly the ones the per-tick recorder wrote.
const receipt: AcquisitionReceipt = { version: 1, sourceObjectId: 'a'.repeat(64), sequence: 1, attemptedAtMs: 1_789_514_335_000,
  responseAtMs: 1_789_514_336_000, receivedAtMs: 1_789_514_337_000, httpStatus: 200, outcome: 'http_success',
  nextFetchAtMs: 1_789_514_345_000, retryAfterAtMs: null, artifactFeedVersion: 'fixture' };

afterEach(() => setTwinRecordingBucketForTest(null));

describe('recording files', () => {
  it('names a new frame by its UTC header time, and an acquisition by its own clock, sequence and object', () => {
    expect(recordingKey(1_789_514_335)).toBe('zet-rt/2026/09/15/231855-1789514335.pb'); // 2026-09-15T23:18:55Z
    expect(legacyFrameKey(1_789_514_335)).toBe(recordingKey(1_789_514_335));
    expect(acquisitionBase(receipt)).toBe(`zet-rt/capture/2026/09/15/1789514335000-1-${'a'.repeat(64)}`);
    expect(acquisitionBase(receipt)).not.toBe(acquisitionBase({ ...receipt, sequence: 2 }));
    expect(acquisitionBase(receipt)).not.toBe(acquisitionBase({ ...receipt, sourceObjectId: 'b'.repeat(64) }));
    expect(() => acquisitionBase({ ...receipt, sourceObjectId: 'not-hex' })).toThrow('invalid-acquisition-identity');
  });

  it('builds the receipt and processing objects the per-tick recorder wrote, key for key', () => {
    const bytes = new Uint8Array([255, 254]);
    const base = acquisitionBase(receipt);
    // worker/twin/record.ts recordAcquisition and recordProcessing before rework L5, verbatim.
    const legacyReceipt = JSON.stringify({ ...receipt, rawKey: `${base}.pb`, rawBytes: 2, rawSha256: createHash('sha256').update(bytes).digest('hex'),
      rawRecording: 'stored', forecastMethod: 'legacy-v0-mixed-mode-feed-clock' });
    expect(JSON.stringify(receiptFile(receipt, bytes))).toBe(legacyReceipt);
    const notModified = { ...receipt, httpStatus: 304, receivedAtMs: null, outcome: 'not_modified' };
    expect(JSON.stringify(receiptFile(notModified))).toBe(JSON.stringify({ ...notModified, rawKey: null, rawBytes: 0, rawSha256: null,
      rawRecording: 'skipped', forecastMethod: 'legacy-v0-mixed-mode-feed-clock' }));
    const report = { headerSec: null, outcome: 'decode_error', processedAtMs: receipt.receivedAtMs!, publishedAtMs: null, accepted: false };
    expect(JSON.stringify(processingFile(report))).toBe(JSON.stringify({ version: 1, ...report, forecastMethod: 'legacy-v0-mixed-mode-feed-clock' }));
  });
});

describe('the 2-minute recording batch', () => {
  it('flushes once a 2-minute boundary has passed, as one gzipped object holding every record', async () => {
    const put = vi.fn(async (_key: string, _body: unknown, _options?: unknown) => ({}) as R2Object);
    setTwinRecordingBucketForTest({ put } as unknown as R2Bucket);
    const batch = new RecordingBatch();
    const t0 = Date.UTC(2026, 11, 14, 6, 10, 1);
    expect(batch.due(t0)).toBe(false);
    const raw = new Uint8Array([1, 2, 3]);
    batch.add({ receipt: receiptFile({ ...receipt, sequence: 7, attemptedAtMs: t0 }, raw) as never, processing: processingFile({ headerSec: 1, outcome: 'accepted', processedAtMs: t0, publishedAtMs: t0, accepted: true }), legacyKey: legacyFrameKey(1_789_514_335) }, raw);
    batch.add({ receipt: receiptFile({ ...receipt, sequence: 8, attemptedAtMs: t0 + 10_000 }) as never, processing: null, legacyKey: null }, new Uint8Array(0));
    expect(batch.due(t0 + 100_000)).toBe(false);
    expect(batch.due(Date.UTC(2026, 11, 14, 6, 12, 0))).toBe(true);
    const key = await batch.flush({} as Env);
    expect(key).toBe('zet-rt/v2/2026/12/14/0610-7.kjr.gz');
    expect(put).toHaveBeenCalledTimes(1);
    const records = decodeRecords(new Uint8Array(gunzipSync(put.mock.calls[0][1] as Uint8Array)));
    expect(records.map((r) => [r.entry.receipt.sequence, r.raw.length, r.entry.legacyKey])).toEqual([[7, 3, legacyFrameKey(1_789_514_335)], [8, 0, null]]);
    expect(batch.last).toEqual({ outcome: 'stored', issue: null });
    expect(batch.size).toBe(0);
    expect(await batch.flush({} as Env)).toBeNull();
  });

  it('never throws: no bucket is skipped, a failed put is counted and the batch is gone', async () => {
    const batch = new RecordingBatch();
    batch.add({ receipt: receiptFile(receipt) as never, processing: null, legacyKey: null }, new Uint8Array(0));
    expect(await batch.flush({} as Env)).toBeNull();
    expect(batch.last).toEqual({ outcome: 'skipped', issue: 'unavailable' });
    setTwinRecordingBucketForTest({ put: vi.fn(async () => { throw new Error('r2 down'); }) } as unknown as R2Bucket);
    batch.add({ receipt: receiptFile(receipt) as never, processing: null, legacyKey: null }, new Uint8Array(0));
    expect(await batch.flush({} as Env)).toBeNull();
    expect(batch.last).toEqual({ outcome: 'failed', issue: null });
    expect(batch.size).toBe(0);
  });
});
