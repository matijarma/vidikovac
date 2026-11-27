import { describe, expect, it, vi } from 'vitest';
import { acquisitionBase, recordAcquisition, recordFrame, recordProcessing, recordingKey, type AcquisitionReceipt } from '../../worker/twin/record';

// Raw frames go to R2 under a key that sorts by time and names the header
// timestamp; recording is never the reason a tick fails.
describe('recordFrame', () => {
  it('stores under the UTC time key, skips without a bucket, reports a failed put instead of throwing', async () => {
    const bytes = new Uint8Array([1, 2, 3]);
    expect(recordingKey(1_789_514_335)).toBe('zet-rt/2026/09/15/231855-1789514335.pb'); // 2026-09-15T23:18:55Z
    const put = vi.fn(async (_key: string, _body: unknown, _options?: unknown) => ({}) as R2Object);
    await expect(recordFrame({ put } as unknown as R2Bucket, 1_789_514_335, bytes)).resolves.toBe('stored');
    expect(put).toHaveBeenCalledWith('zet-rt/2026/09/15/231855-1789514335.pb', bytes, expect.objectContaining({ httpMetadata: { contentType: 'application/x-protobuf' } }));
    await expect(recordFrame(undefined, 1_789_514_335, bytes)).resolves.toBe('skipped');
    const failing = { put: vi.fn(async () => { throw new Error('r2 down'); }) } as unknown as R2Bucket;
    await expect(recordFrame(failing, 1_789_514_335, bytes)).resolves.toBe('failed');
  });
});

describe('actual acquisition receipts', () => {
  const receipt: AcquisitionReceipt = { version: 1, sourceObjectId: 'a'.repeat(64), sequence: 1, attemptedAtMs: 1_789_514_335_000,
    responseAtMs: 1_789_514_336_000, receivedAtMs: 1_789_514_337_000, httpStatus: 200, outcome: 'http_success',
    nextFetchAtMs: 1_789_514_345_000, retryAfterAtMs: null, artifactFeedVersion: 'fixture' };

  it('stores bytes before metadata with independent request/receive clocks, then a separate processing receipt', async () => {
    const put = vi.fn(async (_key: string, _body: unknown, _options?: unknown) => ({}) as R2Object);
    const bucket = { put } as unknown as R2Bucket;
    const bytes = new Uint8Array([255, 254]); // need not be a decodable frame
    const result = await recordAcquisition(bucket, receipt, bytes);
    expect(result).toMatchObject({ raw: 'stored', receipt: 'stored' });
    expect(result.base).toMatch(/^zet-rt\/capture\/2026\/09\/15\//);
    expect(put.mock.calls[0][0]).toBe(`${result.base}.pb`);
    expect(put.mock.calls[1][0]).toBe(`${result.base}.json`);
    const metadata = JSON.parse(String(put.mock.calls[1][1]));
    expect(metadata).toMatchObject({ attemptedAtMs: receipt.attemptedAtMs, receivedAtMs: receipt.receivedAtMs, rawBytes: 2 });
    expect(metadata.rawSha256).toMatch(/^[a-f0-9]{64}$/);
    await recordProcessing(bucket, result.base, { headerSec: null, outcome: 'decode_error', processedAtMs: receipt.receivedAtMs!, publishedAtMs: null, accepted: false });
    expect(put.mock.calls[2][0]).toBe(`${result.base}.processing.json`);
  });

  it('isolates recorder failures from processing and keeps acquisition identities separate', async () => {
    const bucket = { put: vi.fn(async () => { throw new Error('unavailable storage'); }) } as unknown as R2Bucket;
    await expect(recordAcquisition(bucket, receipt, new Uint8Array([1]))).resolves.toMatchObject({ raw: 'failed', receipt: 'failed' });
    await expect(recordAcquisition(undefined, receipt)).resolves.toMatchObject({ raw: 'skipped', receipt: 'skipped' });
    expect(acquisitionBase(receipt)).not.toBe(acquisitionBase({ ...receipt, sequence: 2 }));
    expect(acquisitionBase(receipt)).not.toBe(acquisitionBase({ ...receipt, sourceObjectId: 'b'.repeat(64) }));
  });
});
