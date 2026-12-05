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
// Each component's `version` is the deployment id carried by the very
// observation its release identity comes from (TwinDO's and CatalogueDO's
// transitIdentity, MetricsDO's runtimeIdentity), so a deploy still reaching a
// Durable Object shows as versions that differ, and a runtime that did not
// answer has a null version. Each component's `releaseId` is the transit
// release that runtime serves (worker/city/transit-release.ts): null with no
// release deployed (release 0) and for an unreadable one. MetricsDO consumes
// no transit data: its releaseId is the front Worker's, which equal versions
// make its own.
//
// Unknown is not wrong. A check that could not observe what it checks (a
// transient R2, ASSETS or RPC failure) is `{ok: false, unknown: true}` and is
// named in the top-level `unknown` list; the runner keeps such an activation
// pending and never reverts on it. Only what was observed and found wrong (a
// shard missing or corrupt in the store, another release served, an
// unreadable manifest) is a plain `{ok: false}`.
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
export interface ReadinessCapability { ok: boolean; releaseId: string | null; reason?: string; unknown?: true }
export interface ReadinessContract {
  schema: typeof READINESS_SCHEMA;
  ready: boolean;
  /** The capabilities that could not be observed just now; empty when every check saw what it checks. */
  unknown: (typeof READINESS_CAPABILITIES)[number][];
  components: Record<(typeof READINESS_COMPONENTS)[number], ReadinessComponent>;
  capabilities: Record<(typeof READINESS_CAPABILITIES)[number], ReadinessCapability>;
}
/** A check's result: ok, proven wrong (`reason`), or not observable just now (`unknown`). */
export interface CheckResult { ok: boolean; reason?: string; unknown?: true }

/** What the route gathered: each runtime's answer, settled. */
export interface ReadinessInputs {
  deployment: DeploymentReadiness;
  front: TransitIdentity;
  twin: PromiseSettledResult<TwinTransitIdentity>;
  catalogue: PromiseSettledResult<TransitIdentity>;
  /** The served catalogue's ZET entry check. */
  catalogueEntry: CheckResult & { releaseId: string | null };
  /** The deployed release's departure shards. */
  departures: CheckResult;
}

function failed(result: PromiseSettledResult<unknown>): string | undefined {
  if (result.status === 'fulfilled') return undefined;
  const message = result.reason instanceof Error ? result.reason.message : String(result.reason);
  return /does not implement|not implemented|no such method|method.*not.*found/i.test(message) ? 'runtime-api-updating' : 'runtime-unavailable';
}

function component(result: PromiseSettledResult<TransitIdentity>): ReadinessComponent {
  if (result.status === 'rejected') return { version: null, releaseId: null, error: failed(result) ?? 'runtime-unavailable' };
  const identity = result.value;
  return { version: identity.deploymentId, releaseId: identity.releaseId, mode: identity.mode, ...(identity.error ? { error: identity.error } : {}) };
}

function capability(ok: boolean, releaseId: string | null, problem?: { reason?: string; unknown?: boolean }): ReadinessCapability {
  if (ok) return { ok: true, releaseId };
  return { ok: false, releaseId, ...(problem?.reason ? { reason: problem.reason } : {}), ...(problem?.unknown ? { unknown: true as const } : {}) };
}

/** The contract, from what the route gathered. Pure, for the tests. */
export function readinessContract(input: ReadinessInputs): ReadinessContract {
  const { deployment, front } = input;
  const twin = input.twin.status === 'fulfilled' ? input.twin.value : null;
  const catalogue = input.catalogue.status === 'fulfilled' ? input.catalogue.value : null;
  const releaseId = front.releaseId;
  const frontOk = front.mode !== 'invalid';
  const frontUnknown = front.transient === true;
  // A Durable Object agrees with the front when it serves the same mode and release.
  const agrees = (identity: TransitIdentity | null): boolean => identity !== null && identity.mode === front.mode && identity.releaseId === releaseId;
  // What a Durable Object's identity leaves unobservable: an RPC that failed, or its own transient asset read.
  const unobserved = (result: PromiseSettledResult<TransitIdentity>): boolean => result.status === 'rejected' || result.value.transient === true;
  const frontProblem = { reason: front.error ?? 'transit-release-invalid', unknown: frontUnknown };
  const catalogueProblem = !frontOk ? frontProblem
    : !input.catalogueEntry.ok ? input.catalogueEntry
    : { reason: catalogue?.error ?? failed(input.catalogue) ?? 'catalogue-other-release', unknown: unobserved(input.catalogue) };
  const twinProblem = !frontOk ? frontProblem
    : { reason: twin?.error ?? failed(input.twin) ?? 'twin-other-release', unknown: unobserved(input.twin) };
  const capabilities: ReadinessContract['capabilities'] = {
    'transit-release': capability(frontOk, releaseId, frontProblem),
    catalogue: capability(frontOk && input.catalogueEntry.ok && agrees(catalogue), input.catalogueEntry.releaseId, catalogueProblem),
    departures: capability(frontOk && input.departures.ok, releaseId, !frontOk ? frontProblem : input.departures),
    twin: capability(frontOk && agrees(twin) && twin!.consistent, twin?.releaseId ?? null, twinProblem),
    // MetricsDO on another version, or not answering, is unknown; on this version with the wrong capabilities, wrong.
    // Its release is the front's, so while the front's could not be read, so is MetricsDO's.
    metrics: frontUnknown ? capability(false, releaseId, frontProblem)
      : capability(deployment.metrics.state === 'ready', releaseId, { reason: deployment.metrics.reason ?? deployment.metrics.state,
        unknown: deployment.metrics.reason !== 'runtime-capability-mismatch' && deployment.metrics.reason !== 'runtime-identity-invalid' }),
  };
  // A front whose release could not be read just now has no observed identity: like a Durable Object that did
  // not answer, its version is null, and so is MetricsDO's, whose release is the front's.
  const components: ReadinessContract['components'] = {
    front: { version: frontUnknown ? null : deployment.expectedDeploymentId, releaseId, mode: front.mode, ...(front.error ? { error: front.error } : {}) },
    twin: component(input.twin),
    metrics: { version: frontUnknown ? null : deployment.metrics.deploymentId, releaseId },
    catalogue: component(input.catalogue),
  };
  const unknown = READINESS_CAPABILITIES.filter((name) => capabilities[name].unknown === true);
  // Ready needs one deployment everywhere, as the identities themselves report it, not only as `deployment` saw it.
  const versions = new Set(READINESS_COMPONENTS.map((name) => components[name].version));
  const oneVersion = versions.size === 1 && !versions.has(null);
  const ready = deployment.state === 'ready' && oneVersion && READINESS_CAPABILITIES.every((name) => capabilities[name].ok);
  return { schema: READINESS_SCHEMA, ready, unknown, components, capabilities };
}

/** The served catalogue's ZET entry: under a release, live and naming it;
 *  with no release, whatever the stored catalogue holds (release 0). */
export async function catalogueEntryCheck(env: Env, state: TransitReleaseState, nowMs: number): Promise<ReadinessInputs['catalogueEntry']> {
  let entry;
  try { entry = (await readManifest(env, state, nowMs)).sources.find((s) => s.id === TRANSIT_RELEASE_SOURCE_ID); }
  catch { return { ok: false, releaseId: null, reason: 'catalogue-store-unavailable', unknown: true }; }
  const releaseId = entry?.releaseId ?? null;
  if (state.mode !== 'release') return { ok: state.mode === 'legacy', releaseId };
  if (!entry || entry.status !== 'live' || releaseId !== state.release.releaseId) return { ok: false, releaseId, reason: entry?.note ?? 'catalogue-entry-not-live' };
  return { ok: true, releaseId };
}

/** Under a release: inside its departure window, every shard stored at its
 *  declared size, and one shard read through the same check the departures
 *  route applies. Release 0's shards are the stored catalogue's business. */
export async function departuresCheck(env: Env, state: TransitReleaseState, nowMs: number): Promise<ReadinessInputs['departures']> {
  if (state.mode !== 'release') return state.mode === 'legacy' ? { ok: true } : { ok: false, reason: 'transit-release-invalid', ...(state.transient ? { unknown: true as const } : {}) };
  const { release } = state;
  const window = releaseDepartureWindow(release, nowMs);
  if (window !== 'current') return { ok: false, reason: `departures-${window}` };
  if (!env.MAPS) return { ok: false, reason: 'departures-store-unbound' };
  // Distinct objects once, whatever the number of partitions that share one content address.
  const objects = [...new Map(release.zet.chunks.filter((c) => c.part !== undefined).map((c) => [c.hash, c])).values()];
  // A store that does not answer says nothing about the shards: unknown. One that answers without the object, or
  // with other bytes than the release names, has proven the release's shards are not there: not ready.
  let heads: (R2Object | null)[];
  try { heads = await Promise.all(objects.map((c) => env.MAPS!.head(`${CITY_PREFIX}chunks/${c.hash}.json`))); }
  catch { return { ok: false, reason: 'departures-store-unavailable', unknown: true }; }
  if (heads.some((head, i) => head === null || head.size !== objects[i].bytes)) return { ok: false, reason: 'departures-shard-missing' };
  const probe = objects[0];
  let body: string | null;
  try {
    const object = await env.MAPS.get(`${CITY_PREFIX}chunks/${probe.hash}.json`);
    body = object ? await object.text() : null;
  } catch { return { ok: false, reason: 'departures-store-unavailable', unknown: true }; }
  if (body === null) return { ok: false, reason: 'departures-shard-missing' };
  return await releaseSchedulePart(state, probe.hash, body, nowMs) ? { ok: true } : { ok: false, reason: 'departures-shard-invalid' };
}

// The deployment verdict below repeats worker/recovery/readiness.ts maintenanceReadiness(env, true)
// (same three runtime identities, same deploymentReadiness call) because this route also needs the
// Twin's collector health from the same round trip. Kept duplicated on purpose while lane B's review
// fixes land in this file; fold both into one gatherer afterwards (W2F follow-up).
// It runs in CityDO since the rework (worker/do/city-do.ts); `front` is then the front Worker's deployment id, which
// the router's admin target passes along, so a lagging CityDO is judged like every other runtime.
export async function transitHealthResponse(env: Env, front: string | null = env.CF_VERSION_METADATA?.id ?? null): Promise<Response> {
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
  const deployment = deploymentReadiness(front, twin, metrics, requiredPaging, catalogue);
  const state = await loadTransitRelease(env);
  const [catalogueEntry, departures] = await Promise.all([catalogueEntryCheck(env, state, nowMs), departuresCheck(env, state, nowMs)]);
  const contract = readinessContract({
    deployment, front: transitIdentityOf(front, state),
    twin: twinTransit as PromiseSettledResult<TwinTransitIdentity>, catalogue: catalogueTransit as PromiseSettledResult<TransitIdentity>, catalogueEntry, departures,
  });
  // `deployment` and `collector` first and unchanged; the contract's fields and the learning epoch beside them.
  return json({ deployment, collector: twin.status === 'fulfilled' ? twin.value : null, ...contract, ...learningFields(learning) }, deployment.state === 'ready' ? 200 : 503,
    { 'cache-control': 'no-store', 'x-robots-tag': 'noindex', ...(deployment.state === 'ready' ? {} : { 'retry-after': '5' }) });
}
