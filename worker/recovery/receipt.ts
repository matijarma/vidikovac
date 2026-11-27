// The snapshot receipt the maintenance runner saves outside the archive. The
// wire shape is fixed: {"version":1,"profileVersion":N,"snapshotId":"<uuid>",
// "roots":{"twin":"<sha256>","metrics":"<sha256>"}}.
import { RECOVERY_UUID, ROOT_HASH, type RecoveryKind } from './access';
import { isSnapshotProfileVersion, type SnapshotProfileVersion } from './store';

export interface SnapshotReceipt { version: 1; profileVersion: SnapshotProfileVersion; snapshotId: string; roots: Record<RecoveryKind, string> }

export function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Exactly the receipt shape, nothing more; `id` additionally pins the snapshot. */
export function parseSnapshotReceipt(value: unknown, id?: string): SnapshotReceipt | null {
  if (!record(value) || Object.keys(value).sort().join(',') !== 'profileVersion,roots,snapshotId,version') return null;
  if (value.version !== 1 || !isSnapshotProfileVersion(value.profileVersion)) return null;
  if (typeof value.snapshotId !== 'string' || !RECOVERY_UUID.test(value.snapshotId) || (id !== undefined && value.snapshotId !== id)) return null;
  const roots = value.roots;
  if (!record(roots) || Object.keys(roots).sort().join(',') !== 'metrics,twin') return null;
  if (!(['twin', 'metrics'] as const).every(kind => typeof roots[kind] === 'string' && ROOT_HASH.test(roots[kind] as string))) return null;
  return { version: 1, profileVersion: value.profileVersion, snapshotId: value.snapshotId, roots: { twin: roots.twin as string, metrics: roots.metrics as string } };
}

/** The canonical text of a receipt: the same receipt always gives the same key. */
export function receiptKey(receipt: SnapshotReceipt): string {
  return JSON.stringify({ version: 1, profileVersion: receipt.profileVersion, snapshotId: receipt.snapshotId, roots: { twin: receipt.roots.twin, metrics: receipt.roots.metrics } });
}
