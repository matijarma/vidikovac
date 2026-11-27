// The snapshot receipt the maintenance runner saves outside the archive, and
// the independent recheck the learning-baseline activation performs on it.
// The wire shape is fixed: {"version":1,"profileVersion":N,"snapshotId":
// "<uuid>","roots":{"twin":"<sha256>","metrics":"<sha256>"}}.
import type { Env } from '../env';
import { RECOVERY_UUID, ROOT_HASH, recoveryName, recoveryNamespace, sourceId, type RecoveryKind } from './access';
import { FIRST_LEARNING_PROFILE, isSnapshotProfileVersion, type SnapshotProfileVersion } from './store';

export interface SnapshotReceipt { version: 1; profileVersion: SnapshotProfileVersion; snapshotId: string; roots: Record<RecoveryKind, string> }

/** What the verified restored Twin copy says about the world it captured. */
export interface SnapshotLearningContext { graphHash: string | null; learningBaseline: string | null }

/** The snapshot an activation rests on must be recent: at most one six-hour
 *  maintenance interval between its capture and the activation. */
export const BASELINE_SNAPSHOT_MAX_AGE_MS = 6 * 60 * 60 * 1000;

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

function unwrap(value: unknown): Record<string, unknown> {
  if (!record(value) || value.ok !== true || !record(value.value)) throw new Error('snapshot-verification-unavailable');
  return value.value;
}

interface Rpc {
  recoverySnapshotStatus(id: string): Promise<unknown>;
  recoveryImportStatus(id: string): Promise<unknown>;
  recoveryLearningContext(id: string, root: string): Promise<unknown>;
}

function stub(env: Env, kind: RecoveryKind, recoveryId?: string): Rpc {
  const ns = recoveryNamespace(env, kind);
  return ns.get(recoveryId === undefined ? sourceId(env, kind) : ns.idFromName(recoveryName(kind, recoveryId))) as unknown as Rpc;
}

/**
 * Rechecks a client-supplied receipt against the ledgers themselves, never a
 * client boolean: both source exports complete under the receipt's roots and
 * profile, both isolated restores verified under the same roots, the capture
 * recent, and the restored Twin copy's graph and learning baseline readable.
 * `ownExport` is the Twin's own export status (the caller IS the Twin source).
 */
export async function verifyBaselineReceipt(env: Env, receipt: SnapshotReceipt, nowMs: number, ownExport: unknown): Promise<SnapshotLearningContext> {
  if (receipt.profileVersion < FIRST_LEARNING_PROFILE) throw new Error('baseline-snapshot-profile-required');
  const [metricsExport, twinImport, metricsImport] = await Promise.all([
    stub(env, 'metrics').recoverySnapshotStatus(receipt.snapshotId),
    stub(env, 'twin', receipt.snapshotId).recoveryImportStatus(receipt.snapshotId),
    stub(env, 'metrics', receipt.snapshotId).recoveryImportStatus(receipt.snapshotId),
  ]);
  const exports = { twin: unwrap(ownExport), metrics: unwrap(metricsExport) };
  const imports = { twin: unwrap(twinImport), metrics: unwrap(metricsImport) };
  for (const kind of ['twin', 'metrics'] as const) {
    const source = exports[kind], restored = imports[kind];
    const expectedId = sourceId(env, kind).toString();
    if (source.phase !== 'complete' || restored.phase !== 'verified' || restored.verified !== true
      || source.manifestHash !== receipt.roots[kind] || restored.manifestHash !== receipt.roots[kind]
      || source.profileVersion !== receipt.profileVersion || restored.profileVersion !== receipt.profileVersion
      || source.sourceObjectId !== expectedId || restored.sourceObjectId !== expectedId
      || source.id !== receipt.snapshotId || restored.id !== receipt.snapshotId || source.kind !== kind || restored.kind !== kind
      || typeof source.captureAt !== 'number' || !Number.isSafeInteger(source.captureAt) || restored.captureAt !== source.captureAt
      || source.captureAt > nowMs || nowMs - source.captureAt > BASELINE_SNAPSHOT_MAX_AGE_MS) throw new Error('baseline-snapshot-mismatch-or-expired');
  }
  // Only after the restore is known verified under the receipt's own root.
  const context = unwrap(await stub(env, 'twin', receipt.snapshotId).recoveryLearningContext(receipt.snapshotId, receipt.roots.twin));
  if ((context.graphHash !== null && typeof context.graphHash !== 'string') || (context.learningBaseline !== null && typeof context.learningBaseline !== 'string')) {
    throw new Error('baseline-snapshot-context-invalid');
  }
  return { graphHash: context.graphHash as string | null, learningBaseline: context.learningBaseline as string | null };
}
