// Called only after the /api/admin Cloudflare Access JWT gate. No public
// route serves the private R2 snapshot bodies or accepts SQL/object names.
import type { Env } from '../env';
import { json } from '../http';
import { RECOVERY_UUID, ROOT_HASH, recoveryName, recoveryNamespace, sourceId, type RecoveryKind } from '../recovery/access';
import { SNAPSHOT_PROFILE_VERSION, isSnapshotProfileVersion } from '../recovery/store';
import { parseSnapshotReceipt, type SnapshotReceipt } from '../recovery/receipt';
import { maintenanceReadiness } from '../recovery/readiness';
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
type Receipt = SnapshotReceipt;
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
  if (!isSnapshotProfileVersion(result.value.profileVersion)) return null;
  const hash = result.value.manifestHash;
  return typeof hash === 'string' && ROOT_HASH.test(hash) ? hash : null;
}
function verified(result: Outcome, expectedRoot: string | null, profile: number | null): boolean {
  return expectedRoot !== null && result.ok && record(result.value) && result.value.phase === 'verified'
    && result.value.verified === true && result.value.manifestHash === expectedRoot && result.value.profileVersion === profile;
}
function receiptOf(value: unknown, id: string): Receipt | null {
  return parseSnapshotReceipt(value, id);
}
function profileOf(result: Outcome) {
  return result.ok && record(result.value) && isSnapshotProfileVersion(result.value.profileVersion) ? result.value.profileVersion : null;
}
function commonProfile(exports: Record<RecoveryKind, Outcome>) {
  const a = profileOf(exports.twin), b = profileOf(exports.metrics);
  return a !== null && a === b ? a : null;
}
function mixedProfiles(exports: Record<RecoveryKind, Outcome>): boolean {
  return KINDS.every(kind => exports[kind].ok && record((exports[kind] as { value: unknown }).value))
    && commonProfile(exports) === null;
}
function pair(id: string, exports: Record<RecoveryKind, Outcome>, imports?: Record<RecoveryKind, Outcome>) {
  const twin = rootOf(exports.twin), metrics = rootOf(exports.metrics);
  const profile = commonProfile(exports);
  const receipt: Receipt | null = twin && metrics && profile !== null ? { version: 1, profileVersion: profile, snapshotId: id, roots: { twin, metrics } } : null;
  return { snapshotId: id, exported: receipt !== null, verified: receipt !== null && imports !== undefined && verified(imports.twin, twin, profile) && verified(imports.metrics, metrics, profile),
    ...(mixedProfiles(exports) ? { error: 'snapshot-profile-mismatch' } : {}),
    exports, ...(imports ? { imports } : {}), ...(receipt ? { receipt } : {}) };
}
async function exportStatus(env: Env, id: string): Promise<Record<RecoveryKind, Outcome>> {
  const [twin, metrics] = await Promise.all(KINDS.map(kind => attempt(() => stub(env, kind).recoverySnapshotStatus(id))));
  return { twin, metrics };
}

export async function handleAuthorizedRecovery(request: Request, env: Env, url: URL, readiness: typeof maintenanceReadiness = maintenanceReadiness): Promise<Response | null> {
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
    if (mixedProfiles(exports)) return reply(pair(id, exports), 409);
    // An unknown/incomplete export cannot have a verified recovery copy.
    // Do not instantiate recovery objects just to observe an unknown UUID.
    if (!KINDS.every(kind => rootOf(exports[kind]) !== null)) return reply(pair(id, exports));
    const imports = await Promise.all(KINDS.map(kind => attempt(() => stub(env, kind, id).recoveryImportStatus(id))));
    return reply(pair(id, exports, { twin: imports[0], metrics: imports[1] }));
  }

  if (action === 'create' || action === 'step') {
    // A step may idempotently open a missing capture too, so it needs the
    // same gate: every object, the catalogue included, on this deployment --
    // the verdict of /api/admin/transit/health. Status/verify stay available.
    const deployment = await readiness(env, true);
    if (deployment.state !== 'ready') return reply({ error: 'snapshot-runtime-updating', deployment }, 503);
    // Fixed order prevents concurrent A/B requests capturing Twin under A
    // and Metrics under B. A lost response retries the saved UUID.
    const twin = await attempt(() => stub(env, 'twin').recoverySnapshotStart(id));
    if (!twin.ok) return reply(pair(id, { twin, metrics: { ok: false, error: 'not-started' } }), 409);
    // A Twin capture of an older profile (left unfinished by older code)
    // never gets a new Metrics capture opened beside it.
    const twinCurrent = profileOf(twin) === SNAPSHOT_PROFILE_VERSION;
    const metrics = await attempt(() => twinCurrent ? stub(env, 'metrics').recoverySnapshotStart(id) : stub(env, 'metrics').recoverySnapshotStatus(id));
    if (!metrics.ok && (twinCurrent || metrics.error !== 'not_found')) return reply(pair(id, { twin, metrics }), 409);
    if (commonProfile({ twin, metrics }) === null) {
      // An incompatible pair can never form a receipt, and is never
      // relabelled. Each step still finishes every unfinished source capture
      // in its own profile, so the pair ends and releases both capture locks
      // after a bounded number of steps; then a new UUID captures normally.
      const outcomes: Record<RecoveryKind, Outcome> = { twin, metrics };
      if (action === 'step') {
        await Promise.all(KINDS.map(async kind => {
          const current = outcomes[kind];
          if (current.ok && record(current.value) && current.value.phase === 'exporting') outcomes[kind] = await attempt(() => stub(env, kind).recoverySnapshotStep(id));
        }));
      }
      return reply({ ...pair(id, outcomes), error: 'snapshot-profile-mismatch' }, 409);
    }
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
    const profile = commonProfile(exports);
    if (mixedProfiles(exports)) return reply(pair(id, exports), 409);
    receipt = twin && metrics && profile !== null ? { version: 1, profileVersion: profile, snapshotId: id, roots: { twin, metrics } } : null;
    if (!receipt) return reply({ ...pair(id, exports), error: 'snapshot-not-exported' }, 409);
  }
  const imports = await Promise.all(KINDS.map(kind => attempt(() => stub(env, kind, id).recoveryImportStep(id, receipt!.roots[kind]))));
  return reply(pair(id, exports, { twin: imports[0], metrics: imports[1] }), imports.every(result => result.ok) ? 200 : 503);
}
