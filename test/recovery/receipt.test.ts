import { describe, expect, it } from 'vitest';
import type { Env } from '../../worker/env';
import { BASELINE_SNAPSHOT_MAX_AGE_MS, parseSnapshotReceipt, receiptKey, verifyBaselineReceipt, type SnapshotReceipt } from '../../worker/recovery/receipt';

const id = 'a3f08c90-c06b-4cc2-ae39-a0ef82335bee';
const receipt: SnapshotReceipt = { version: 1, profileVersion: 2, snapshotId: id, roots: { twin: 'a'.repeat(64), metrics: 'b'.repeat(64) } };
function fixture() {
  const now = 5_000_000, captureAt = now - 60_000;
  const base = (kind: 'twin' | 'metrics') => ({ id, kind, profileVersion: 2, captureAt, sourceObjectId: kind + ':' + (kind === 'twin' ? 'zet' : 'global'), manifestHash: receipt.roots[kind] });
  const source = { twin: { ...base('twin'), phase: 'complete' }, metrics: { ...base('metrics'), phase: 'complete' } };
  const restored = { twin: { ...base('twin'), phase: 'verified', verified: true }, metrics: { ...base('metrics'), phase: 'verified', verified: true } };
  const context = { graphHash: 'old-graph', learningBaseline: null as string | null };
  const result = (value: unknown) => ({ ok: true, value });
  const ns = (kind: 'twin' | 'metrics') => ({ idFromName: (name: string) => ({ toString: () => kind + ':' + name }), get: () => ({
    recoverySnapshotStatus: async () => result(source[kind]), recoveryImportStatus: async () => result(restored[kind]), recoveryLearningContext: async () => result(context),
  }) });
  const env = { TWIN_DO: ns('twin'), METRICS_DO: ns('metrics') } as unknown as Env;
  const verify = (value: SnapshotReceipt = receipt, own: unknown = result(source.twin)) => verifyBaselineReceipt(env, value, now, own);
  return { verify, source, restored, context, now, result };
}

describe('baseline snapshot receipt verification', () => {
  it('keeps envelope version1 while accepting frozen profile1 and current profile2 receipts', () => {
    for (const profileVersion of [1, 2, 3]) expect(parseSnapshotReceipt({ ...receipt, profileVersion })).toMatchObject({ version: 1, profileVersion });
    expect(parseSnapshotReceipt(receipt)).toEqual(receipt);
    expect(parseSnapshotReceipt({ ...receipt, version: 2 })).toBeNull();
    expect(parseSnapshotReceipt({ ...receipt, profileVersion: 99 })).toBeNull();
    expect(parseSnapshotReceipt({ ...receipt, target: 'other' })).toBeNull();
    expect(receiptKey({ ...receipt, roots: { metrics: receipt.roots.metrics, twin: receipt.roots.twin } })).toBe(receiptKey(receipt));
  });
  it('accepts only matching completed sources and verified isolated restores', async () => {
    const f = fixture();
    expect(await f.verify()).toEqual(f.context);
  });
  it.each(['root', 'profile', 'source', 'incomplete', 'unverified', 'stale', 'future', 'capture', 'id'] as const)('rejects a %s mismatch', async kind => {
    const f = fixture();
    if (kind === 'root') f.restored.twin.manifestHash = 'c'.repeat(64);
    if (kind === 'profile') f.restored.metrics.profileVersion = 1;
    if (kind === 'source') f.restored.twin.sourceObjectId = 'twin:other';
    if (kind === 'incomplete') f.source.twin.phase = 'exporting';
    if (kind === 'unverified') f.restored.metrics.verified = false;
    if (kind === 'stale') f.source.twin.captureAt = f.restored.twin.captureAt = f.now - BASELINE_SNAPSHOT_MAX_AGE_MS - 1;
    if (kind === 'future') f.source.metrics.captureAt = f.restored.metrics.captureAt = f.now + 1;
    if (kind === 'capture') f.restored.twin.captureAt--;
    if (kind === 'id') f.restored.metrics.id = 'different';
    await expect(f.verify()).rejects.toThrow('baseline-snapshot-mismatch-or-expired');
  });
  it('refuses a profile-1 receipt, an unavailable ledger and an unreadable restored context', async () => {
    const f = fixture();
    await expect(f.verify({ ...receipt, profileVersion: 1 })).rejects.toThrow('baseline-snapshot-profile-required');
    await expect(f.verify(receipt, { ok: false, error: 'not_found' })).rejects.toThrow('snapshot-verification-unavailable');
    (f.context as { graphHash: unknown }).graphHash = 7;
    await expect(f.verify()).rejects.toThrow('baseline-snapshot-context-invalid');
  });
  it('accepts a capture up to one maintenance interval old', async () => {
    const f = fixture();
    f.source.twin.captureAt = f.restored.twin.captureAt = f.now - BASELINE_SNAPSHOT_MAX_AGE_MS;
    f.source.metrics.captureAt = f.restored.metrics.captureAt = f.now - BASELINE_SNAPSHOT_MAX_AGE_MS;
    expect(await f.verify()).toEqual(f.context);
    expect(BASELINE_SNAPSHOT_MAX_AGE_MS).toBe(6 * 60 * 60 * 1000);
  });
});
