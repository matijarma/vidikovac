// Called only after the /api/admin Cloudflare Access JWT gate. No public
// route serves the private R2 snapshot bodies or accepts SQL/object names.
import type { Env } from '../env';
import { json } from '../http';
import { RECOVERY_UUID, ROOT_HASH, recoveryName, recoveryNamespace, sourceId, type RecoveryKind } from '../recovery/access';
import { SNAPSHOT_PROFILE_VERSION } from '../recovery/store';
import { readCappedBody } from './pairing';

const PREFIX = '/api/admin/recovery/snapshots';
const BODY_MAX = 512;
const HEADERS = { 'cache-control': 'no-store', 'x-robots-tag': 'noindex' };
const KINDS = ['twin', 'metrics'] as const;

interface SnapshotRpc {
  recoverySnapshotStart(id: string): Promise<unknown>;
  recoverySnapshotStatus(id: string): Promise<unknown>;
  recoverySnapshotStep(id: string): Promise<unknown>;
  recoveryImportStep(id: string, rootHash: string): Promise<unknown>;
  recoveryImportStatus(id: string): Promise<unknown>;
}
interface Receipt {
  version: 1;
  profileVersion: typeof SNAPSHOT_PROFILE_VERSION;
  snapshotId: string;
  roots: Record<RecoveryKind, string>;
}
type Outcome = { ok: true; value: unknown } | { ok: false; error: string; diagnostic?: string; activeId?: string };

function reply(body: unknown, status = 200): Response { return json(body, status, HEADERS); }
function record(value: unknown): value is Record<string, unknown> { return typeof value === 'object' && value !== null && !Array.isArray(value); }
function stub(env: Env, kind: RecoveryKind, id?: string): SnapshotRpc {
  const namespace = recoveryNamespace(env, kind);
  return namespace.get(id === undefined ? sourceId(env, kind) : namespace.idFromName(recoveryName(kind, id))) as unknown as SnapshotRpc;
}
async function attempt(work: () => Promise<unknown>): Promise<Outcome> {
  try {
    const result = await work();
    if (record(result) && result.ok === true && 'value' in result) return { ok: true, value: result.value };
    if (record(result) && result.ok === false && typeof result.error === 'string') return {
      ok: false, error: result.error,
      ...(typeof result.diagnostic === 'string' && /^[a-z-]{1,60}$/.test(result.diagnostic) ? { diagnostic: result.diagnostic } : {}),
      ...(typeof result.activeId === 'string' && RECOVERY_UUID.test(result.activeId) ? { activeId: result.activeId } : {}),
    };
    return { ok: false, error: 'invalid-maintenance-response' };
  }
  catch (error) {
    const data = error as { code?: unknown; activeId?: unknown; message?: unknown };
    // RPC preserves Error.message but may not preserve custom properties.
    const code = typeof data.code === 'string' ? data.code
      : typeof data.message === 'string' && /^[a-z][a-z0-9-]{1,80}$/.test(data.message) ? data.message : 'snapshot-operation-failed';
    return { ok: false, error: code, ...(typeof data.activeId === 'string' && RECOVERY_UUID.test(data.activeId) ? { activeId: data.activeId } : {}) };
  }
}
function rootOf(result: Outcome): string | null {
  if (!result.ok || !record(result.value)) return null;
  if (result.value.profileVersion !== SNAPSHOT_PROFILE_VERSION) return null;
  const hash = result.value.manifestHash;
  return typeof hash === 'string' && ROOT_HASH.test(hash) ? hash : null;
}
function verified(result: Outcome, expectedRoot: string | null): boolean {
  return expectedRoot !== null && result.ok && record(result.value) && result.value.phase === 'verified'
    && result.value.verified === true && result.value.manifestHash === expectedRoot && result.value.profileVersion === SNAPSHOT_PROFILE_VERSION;
}
function receiptOf(value: unknown, id: string): Receipt | null {
  if (!record(value) || Object.keys(value).sort().join(',') !== 'profileVersion,roots,snapshotId,version'
    || value.version !== 1 || value.profileVersion !== SNAPSHOT_PROFILE_VERSION || value.snapshotId !== id || !record(value.roots)
    || Object.keys(value.roots).sort().join(',') !== 'metrics,twin') return null;
  const roots = value.roots;
  if (!KINDS.every(kind => typeof roots[kind] === 'string' && ROOT_HASH.test(roots[kind] as string))) return null;
  return value as unknown as Receipt;
}
function pair(id: string, exports: Record<RecoveryKind, Outcome>, imports?: Record<RecoveryKind, Outcome>) {
  const twin = rootOf(exports.twin), metrics = rootOf(exports.metrics);
  const receipt: Receipt | null = twin && metrics ? { version: 1, profileVersion: SNAPSHOT_PROFILE_VERSION, snapshotId: id, roots: { twin, metrics } } : null;
  return { snapshotId: id, exported: receipt !== null, verified: imports !== undefined && verified(imports.twin, twin) && verified(imports.metrics, metrics),
    exports, ...(imports ? { imports } : {}), ...(receipt ? { receipt } : {}) };
}
async function exportStatus(env: Env, id: string): Promise<Record<RecoveryKind, Outcome>> {
  const [twin, metrics] = await Promise.all(KINDS.map(kind => attempt(() => stub(env, kind).recoverySnapshotStatus(id))));
  return { twin, metrics };
}

export async function handleAuthorizedRecovery(request: Request, env: Env, url: URL): Promise<Response | null> {
  if (url.pathname !== PREFIX && !url.pathname.startsWith(PREFIX + '/')) return null;
  const tail = url.pathname.slice(PREFIX.length);
  const match = /^\/([^/]+)(?:\/(step|verify))?$/.exec(tail);
  const id = tail === '' ? request.headers.get('idempotency-key') : match?.[1];
  if (tail !== '' && (!match || !id || !RECOVERY_UUID.test(id))) return reply({ error: 'not-found' }, 404);
  const action = tail === '' ? 'create' : match?.[2] ?? 'status';
  const allowed = action === 'status' ? 'GET' : 'POST';
  if (request.method !== allowed) return json({ error: 'method-not-allowed' }, 405, { ...HEADERS, allow: allowed });
  if (!id || !RECOVERY_UUID.test(id)) return reply({ error: 'invalid-idempotency-key' }, 400);
  if (!env.RECORDINGS) return reply({ error: 'snapshot-storage-unavailable' }, 503);

  let body: Record<string, unknown> = {};
  if (request.method === 'POST') {
    const origin = request.headers.get('origin');
    if (origin !== null && origin !== url.origin) return reply({ error: 'cross-origin-maintenance' }, 403);
    const raw = await readCappedBody(request, BODY_MAX);
    if (raw === null) return reply({ error: 'body-too-large' }, 413);
    try { const parsed: unknown = raw === '' ? {} : JSON.parse(raw); if (!record(parsed)) throw new Error(); body = parsed; }
    catch { return reply({ error: 'invalid-body' }, 400); }
    const keys = Object.keys(body);
    if (keys.length > (action === 'verify' ? 1 : 0) || keys.some(key => action !== 'verify' || key !== 'receipt')) return reply({ error: 'invalid-body' }, 400);
  }

  if (action === 'status') {
    const exports = await exportStatus(env, id);
    // An unknown/incomplete export cannot have a verified recovery copy.
    // Do not instantiate recovery objects just to observe an unknown UUID.
    if (!KINDS.every(kind => rootOf(exports[kind]) !== null)) return reply(pair(id, exports));
    const imports = await Promise.all(KINDS.map(kind => attempt(() => stub(env, kind, id).recoveryImportStatus(id))));
    return reply(pair(id, exports, { twin: imports[0], metrics: imports[1] }));
  }

  if (action === 'create' || action === 'step') {
    // Fixed order prevents concurrent A/B requests capturing Twin under A
    // and Metrics under B. A lost response retries the saved UUID.
    const twin = await attempt(() => stub(env, 'twin').recoverySnapshotStart(id));
    if (!twin.ok) return reply(pair(id, { twin, metrics: { ok: false, error: 'not-started' } }), 409);
    const metrics = await attempt(() => stub(env, 'metrics').recoverySnapshotStart(id));
    if (!metrics.ok) return reply(pair(id, { twin, metrics }), 409);
    if (action === 'create') return reply(pair(id, { twin, metrics }), 202);
    const progressed = await Promise.all(KINDS.map(kind => attempt(() => stub(env, kind).recoverySnapshotStep(id))));
    return reply(pair(id, { twin: progressed[0], metrics: progressed[1] }), progressed.every(result => result.ok) ? 200 : 503);
  }

  // A saved receipt is sufficient when the source objects are unavailable.
  // The expected roots are never taken from the R2 manifests being checked.
  let receipt: Receipt | null;
  let exports: Record<RecoveryKind, Outcome>;
  if (body.receipt !== undefined) {
    receipt = receiptOf(body.receipt, id);
    if (!receipt) return reply({ error: 'invalid-receipt' }, 400);
    exports = {
      twin: { ok: true, value: { manifestHash: receipt.roots.twin, profileVersion: receipt.profileVersion } },
      metrics: { ok: true, value: { manifestHash: receipt.roots.metrics, profileVersion: receipt.profileVersion } },
    };
  } else {
    exports = await exportStatus(env, id);
    const twin = rootOf(exports.twin), metrics = rootOf(exports.metrics);
    receipt = twin && metrics ? { version: 1, profileVersion: SNAPSHOT_PROFILE_VERSION, snapshotId: id, roots: { twin, metrics } } : null;
    if (!receipt) return reply({ ...pair(id, exports), error: 'snapshot-not-exported' }, 409);
  }
  const imports = await Promise.all(KINDS.map(kind => attempt(() => stub(env, kind, id).recoveryImportStep(id, receipt!.roots[kind]))));
  return reply(pair(id, exports, { twin: imports[0], metrics: imports[1] }), imports.every(result => result.ok) ? 200 : 503);
}
