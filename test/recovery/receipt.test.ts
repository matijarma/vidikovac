import { describe, expect, it } from 'vitest';
import { parseSnapshotReceipt, receiptKey, type SnapshotReceipt } from '../../worker/recovery/receipt';

const id = 'a3f08c90-c06b-4cc2-ae39-a0ef82335bee';
const receipt: SnapshotReceipt = { version: 1, profileVersion: 2, snapshotId: id, roots: { twin: 'a'.repeat(64), metrics: 'b'.repeat(64) } };

describe('snapshot receipt', () => {
  it('keeps envelope version1 while accepting frozen profile1 and current profile2 receipts', () => {
    expect(parseSnapshotReceipt({ ...receipt, profileVersion: 1 })).toMatchObject({ version: 1, profileVersion: 1 });
    expect(parseSnapshotReceipt(receipt)).toEqual(receipt);
    expect(parseSnapshotReceipt({ ...receipt, version: 2 })).toBeNull();
    expect(parseSnapshotReceipt({ ...receipt, profileVersion: 99 })).toBeNull();
    expect(parseSnapshotReceipt({ ...receipt, target: 'other' })).toBeNull();
    expect(receiptKey({ ...receipt, roots: { metrics: receipt.roots.metrics, twin: receipt.roots.twin } })).toBe(receiptKey(receipt));
  });
});
