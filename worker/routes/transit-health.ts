// GET /api/admin/transit/health (behind Access, worker/routes/admin.ts).
//
// Two readers, one document:
// - the soak monitor and /stats read `deployment` (are the front Worker and
//   every Durable Object on one deployed version, worker/twin/readiness.ts)
//   and `collector` (TwinDO's acquisition health). Both are exactly what this
//   route answered before Wave 2, and so is the status code: 200 when the
//   deployment is ready, 503 (retry-after 5) while it is not.
// - the transit maintenance runner reads the readiness contract
//   (docs/maintenance/transit-maintenance.md, "Readiness contract"): `schema`,
//   `ready`, `components` and `capabilities`, added beside them;
// - the /stats dashboard also reads `learning`: the Twin's learning epoch
//   (lane A's baseline identity) or null for legacy learning, replaced by
//   `learningError` when the Twin cannot say.
//
// Component versions are the same deployment ids `deployment` compares, so the
// runner sees a deploy still reaching the Durable Objects as versions that
// differ. Each component's `releaseId` is the transit release that runtime
// serves (worker/city/transit-release.ts): null with no release deployed
// (release 0) and for an unreadable one. MetricsDO consumes no transit data:
// its releaseId is the front Worker's, which equal versions make its own.
import { CITY_PREFIX, readManifest } from '../city/catalogue';
import { loadTransitRelease, releaseDepartureWindow, releaseSchedulePart, transitIdentityOf, type TransitIdentity, type TransitReleaseState } from '../city/transit-release';
import { catalogueStub } from '../do/catalogue-do';
import { twinStub, type LearningBaselineStatus } from '../do/twin-do';
import type { Env } from '../env';
import { json } from '../http';
import { MetricsDO } from '../metrics-do';
import { metricsStub } from '../metrics';
import { deploymentReadiness, type DeploymentReadiness } from '../twin/readiness';
import type { TwinTransitIdentity } from '../twin/transit-identity';
import { TRANSIT_RELEASE_SOURCE_ID } from '../../shared/transit-release';

/** The learning epoch for /stats (lane H): lane A's baseline identity, or null
 *  while the Twin still learns as it always has (legacy learning). */
export interface LearningBaseline { epoch: number; method: string; activatedAt: number; checkpointAtMs?: number }

/** TwinDO.learningBaseline() (lane A, worker/twin/learning-baseline.ts:
 *  `{status: 'legacy'}` or `{status: 'active', epoch, method, activatedAt, ...}`)
 *  as the health document carries it. Undefined when the answer is not one of
 *  those: unknown stays unknown, it is never reported as legacy learning. */
export function learningOf(value: unknown): LearningBaseline | null | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const v = value as Record<string, unknown>;
  if (v.status === 'legacy') return null;
  if (v.status !== 'active' || !Number.isSafeInteger(v.epoch) || (v.epoch as number) < 1 || typeof v.method !== 'string'
    || !Number.isSafeInteger(v.activatedAt)) return undefined;
  const out: LearningBaseline = { epoch: v.epoch as number, method: v.method, activatedAt: v.activatedAt as number };
  if (Number.isSafeInteger(v.checkpointAtMs)) out.checkpointAtMs = v.checkpointAtMs as number;
  return out;
}

/** The health document's `learning` field, or `learningError` when the Twin could not say. */
export function learningFields(result: PromiseSettledResult<unknown>): { learning: LearningBaseline | null } | { learningError: string } {
  const learning = result.status === 'fulfilled' ? learningOf(result.value) : undefined;
  if (learning !== undefined) return { learning };
  return { learningError: result.status === 'fulfilled' ? 'learning-baseline-invalid' : failed(result) ?? 'runtime-unavailable' };
}

export const READINESS_SCHEMA = 1 as const;
export const READINESS_COMPONENTS = ['front', 'twin', 'metrics', 'catalogue'] as const;
export const READINESS_CAPABILITIES = ['transit-release', 'catalogue', 'departures', 'twin', 'metrics'] as const;

export interface ReadinessComponent { version: string | null; releaseId: string | null; mode?: TransitReleaseState['mode']; error?: string }
export interface ReadinessCapability { ok: boolean; releaseId: string | null; reason?: string }
export interface ReadinessContract {
  schema: typeof READINESS_SCHEMA;
  ready: boolean;
  components: Record<(typeof READINESS_COMPONENTS)[number], ReadinessComponent>;
  capabilities: Record<(typeof READINESS_CAPABILITIES)[number], ReadinessCapability>;
}

/** What the route gathered: each runtime's answer, settled. */
export interface ReadinessInputs {
  deployment: DeploymentReadiness;
  front: TransitIdentity;
  twin: PromiseSettledResult<TwinTransitIdentity>;
  catalogue: PromiseSettledResult<TransitIdentity>;
  /** The served catalogue's ZET entry check, or a failure reason. */
  catalogueEntry: { ok: boolean; releaseId: string | null; reason?: string };
  /** The deployed release's departure shards, or a failure reason. */
  departures: { ok: boolean; reason?: string };
}

function failed(result: PromiseSettledResult<unknown>): string | undefined {
  if (result.status === 'fulfilled') return undefined;
  const message = result.reason instanceof Error ? result.reason.message : String(result.reason);
  return /does not implement|not implemented|no such method|method.*not.*found/i.test(message) ? 'runtime-api-updating' : 'runtime-unavailable';
}

function component(version: string | null, identity: TransitIdentity | null, error?: string): ReadinessComponent {
  if (!identity) return { version, releaseId: null, error: error ?? 'runtime-unavailable' };
  return { version, releaseId: identity.releaseId, mode: identity.mode, ...(identity.error ? { error: identity.error } : {}) };
}

/** The contract, from what the route gathered. Pure, for the tests. */
export function readinessContract(input: ReadinessInputs): ReadinessContract {
  const { deployment, front } = input;
  const twin = input.twin.status === 'fulfilled' ? input.twin.value : null;
  const catalogue = input.catalogue.status === 'fulfilled' ? input.catalogue.value : null;
  const releaseId = front.releaseId;
  const frontOk = front.mode !== 'invalid';
  // A Durable Object agrees with the front when it serves the same mode and release.
  const agrees = (identity: TransitIdentity | null): boolean => identity !== null && identity.mode === front.mode && identity.releaseId === releaseId;
  const capabilities: ReadinessContract['capabilities'] = {
    'transit-release': { ok: frontOk, releaseId, ...(frontOk ? {} : { reason: front.error ?? 'transit-release-invalid' }) },
    catalogue: { ok: frontOk && input.catalogueEntry.ok && agrees(catalogue), releaseId: input.catalogueEntry.releaseId,
      ...(input.catalogueEntry.reason ? { reason: input.catalogueEntry.reason } : !agrees(catalogue) ? { reason: catalogue?.error ?? failed(input.catalogue) ?? 'catalogue-other-release' } : {}) },
    departures: { ok: frontOk && input.departures.ok, releaseId, ...(input.departures.reason ? { reason: input.departures.reason } : {}) },
    twin: { ok: frontOk && agrees(twin) && twin!.consistent, releaseId: twin?.releaseId ?? null,
      ...(agrees(twin) && twin!.consistent ? {} : { reason: twin?.error ?? failed(input.twin) ?? 'twin-other-release' }) },
    metrics: { ok: deployment.metrics.state === 'ready', releaseId, ...(deployment.metrics.state === 'ready' ? {} : { reason: deployment.metrics.reason ?? deployment.metrics.state }) },
  };
  const components: ReadinessContract['components'] = {
    front: { version: deployment.expectedDeploymentId, releaseId, mode: front.mode, ...(front.error ? { error: front.error } : {}) },
    twin: component(deployment.twin.deploymentId, twin, failed(input.twin)),
    metrics: { version: deployment.metrics.deploymentId, releaseId },
    catalogue: component(deployment.catalogue?.deploymentId ?? null, catalogue, failed(input.catalogue)),
  };
  const ready = deployment.state === 'ready' && READINESS_CAPABILITIES.every((name) => capabilities[name].ok);
  return { schema: READINESS_SCHEMA, ready, components, capabilities };
}

/** The served catalogue's ZET entry: under a release, live and naming it;
 *  with no release, whatever the stored catalogue holds (release 0). */
export async function catalogueEntryCheck(env: Env, state: TransitReleaseState, nowMs: number): Promise<ReadinessInputs['catalogueEntry']> {
  let entry;
  try { entry = (await readManifest(env, state, nowMs)).sources.find((s) => s.id === TRANSIT_RELEASE_SOURCE_ID); }
  catch { return { ok: false, releaseId: null, reason: 'catalogue-unreadable' }; }
  const releaseId = entry?.releaseId ?? null;
  if (state.mode !== 'release') return { ok: state.mode === 'legacy', releaseId };
  if (!entry || entry.status !== 'live' || releaseId !== state.release.releaseId) return { ok: false, releaseId, reason: entry?.note ?? 'catalogue-entry-not-live' };
  return { ok: true, releaseId };
}

/** Under a release: inside its departure window, every shard stored at its
 *  declared size, and one shard read through the same check the departures
 *  route applies. Release 0's shards are the stored catalogue's business. */
export async function departuresCheck(env: Env, state: TransitReleaseState, nowMs: number): Promise<ReadinessInputs['departures']> {
  if (state.mode !== 'release') return state.mode === 'legacy' ? { ok: true } : { ok: false, reason: 'transit-release-invalid' };
  const { release } = state;
  const window = releaseDepartureWindow(release, nowMs);
  if (window !== 'current') return { ok: false, reason: `departures-${window}` };
  if (!env.MAPS) return { ok: false, reason: 'departures-store-unavailable' };
  const parts = release.zet.chunks.filter((c) => c.part !== undefined);
  try {
    const heads = await Promise.all(parts.map((c) => env.MAPS!.head(`${CITY_PREFIX}chunks/${c.hash}.json`)));
    if (heads.some((head, i) => head === null || head.size !== parts[i].bytes)) return { ok: false, reason: 'departures-shard-missing' };
    const probe = parts[0];
    const object = await env.MAPS.get(`${CITY_PREFIX}chunks/${probe.hash}.json`);
    const part = object ? await releaseSchedulePart(state, probe.hash, await object.text(), nowMs) : null;
    return part ? { ok: true } : { ok: false, reason: 'departures-shard-invalid' };
  } catch {
    return { ok: false, reason: 'departures-store-unavailable' };
  }
}

// The deployment verdict below repeats worker/recovery/readiness.ts maintenanceReadiness(env, true)
// (same three runtime identities, same deploymentReadiness call) because this route also needs the
// Twin's collector health from the same round trip. Kept duplicated on purpose while lane B's review
// fixes land in this file; fold both into one gatherer afterwards (W2F follow-up).
export async function transitHealthResponse(env: Env): Promise<Response> {
  const nowMs = Date.now();
  const [twin, metrics, catalogue, twinTransit, catalogueTransit, learning] = await Promise.allSettled([
    Promise.resolve().then(() => twinStub(env).health()),
    Promise.resolve().then(() => metricsStub(env).runtimeIdentity()),
    Promise.resolve().then(() => { const stub = catalogueStub(env); if (!stub) throw new Error('catalogue-binding-unavailable'); return stub.runtimeIdentity(); }),
    Promise.resolve().then(() => twinStub(env).transitIdentity()),
    Promise.resolve().then(() => { const stub = catalogueStub(env); if (!stub) throw new Error('catalogue-binding-unavailable'); return stub.transitIdentity(); }),
    // Lane A's typed RPC: a Twin still on older code answers "does not implement", reported as
    // learningError, never as legacy learning.
    Promise.resolve().then(async () => { const status: LearningBaselineStatus = await twinStub(env).learningBaseline(); return status; }),
  ]);
  const requiredPaging = typeof (MetricsDO.prototype as unknown as { page?: unknown }).page === 'function';
  const deployment = deploymentReadiness(env.CF_VERSION_METADATA?.id ?? null, twin, metrics, requiredPaging, catalogue);
  const state = await loadTransitRelease(env);
  const [catalogueEntry, departures] = await Promise.all([catalogueEntryCheck(env, state, nowMs), departuresCheck(env, state, nowMs)]);
  const contract = readinessContract({
    deployment, front: transitIdentityOf(env.CF_VERSION_METADATA?.id ?? null, state),
    twin: twinTransit as PromiseSettledResult<TwinTransitIdentity>, catalogue: catalogueTransit as PromiseSettledResult<TransitIdentity>, catalogueEntry, departures,
  });
  // `deployment` and `collector` first and unchanged; the contract's fields and the learning epoch beside them.
  return json({ deployment, collector: twin.status === 'fulfilled' ? twin.value : null, ...contract, ...learningFields(learning) }, deployment.state === 'ready' ? 200 : 503,
    { 'cache-control': 'no-store', 'x-robots-tag': 'noindex', ...(deployment.state === 'ready' ? {} : { 'retry-after': '5' }) });
}
