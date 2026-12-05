// GET /api/city/arrivals?platform=<GTFS stop id>[&route=<route id>][&direction=0|1]
//
// The next calls at one ZET platform as PublicArrivals (shared/statistika-v2.ts),
// decided by shared/city/arrival-evidence.ts from three inputs gathered here:
// the platform's calls in the pinned timetable (worker/city/arrival-board.ts),
// the twin's live fleet as the feed pipeline already caches it (module zet-rt),
// and the arrival qualification registry (worker/city/arrival-qualifications.ts).
// Every forecast computed is written to the log as one `arrival_shadow` line,
// whether or not it earned a countdown: the record the ETA gate pairs with
// observed passages. Edge-cached for five seconds per selection; a computed
// answer reads one platform's runs and one cached fleet snapshot, never a
// whole timetable or a fresh upstream request.
import type { ArrivalQualification, PublicArrivals, TransitCatalogueEnvelope } from '../../shared/statistika-v2';
import type { TransitDirection } from '../../shared/transit-observations';
import {
  arrivalCompatibilityKey,
  decideArrivals,
  shadowRecords,
  type ArrivalBoard,
  type LiveEvidence,
  type VehicleObservation,
} from '../../shared/city/arrival-evidence';
import type { Env } from '../env';
import { json } from '../http';
import { logError, logInfo } from '../log';
import { cacheControl, edgeCached } from '../open/http';
import { DATA_SECURITY_HEADERS, withSecurityHeaders } from '../security-headers';
import { loadTransitCatalogue } from '../stats/transit-catalogue';
import { feedSnapshot } from '../feed/feed-stub';
import type { ModuleSnapshot } from '../feed/schema';
import { loadStopSchedule, scheduledCalls, type StopScheduleResult } from '../city/arrival-board';
import { arrivalRegistry } from '../city/arrival-qualifications';
import { loadTransitRelease, type TransitReleaseState } from '../city/transit-release';

export const ARRIVALS_API = '/api/city/arrivals';
/** At most this old at the edge: a countdown's own expiry (validUntilMs) bounds the rest. */
export const ARRIVALS_TTL_SECONDS = 5;
/** Edge cache namespace of this answer's shape. */
const ARRIVALS_SHAPE = 'x3b';
const CORS = { 'access-control-allow-origin': '*' };
const ID = /^[A-Za-z0-9_.-]{1,64}$/;
const PARAMS = new Set(['platform', 'route', 'direction']);

type Catalogue = Pick<TransitCatalogueEnvelope, 'catalogueVersion' | 'platforms' | 'routes'>;

export interface ArrivalsDeps {
  now?: () => number;
  catalogue?: (env: Env) => Promise<Catalogue>;
  release?: (env: Env) => Promise<TransitReleaseState>;
  schedule?: (env: Env, platformId: string, release: TransitReleaseState, nowMs: number) => Promise<StopScheduleResult>;
  /** The twin's payload as the feed pipeline serves it; null when it cannot be read. */
  live?: (env: Env, ctx: ExecutionContext) => Promise<ModuleSnapshot | null>;
  registry?: readonly ArrivalQualification[];
  log?: (event: string, fields: Record<string, string | number>) => void;
}

interface Query { platform: string; route: string | null; direction: TransitDirection | null }

function parse(url: URL): Query | string {
  for (const key of url.searchParams.keys()) if (!PARAMS.has(key)) return 'unknown-parameter';
  const platform = url.searchParams.get('platform');
  const route = url.searchParams.get('route');
  const direction = url.searchParams.get('direction');
  if (platform === null || !ID.test(platform)) return 'invalid-platform';
  if (route !== null && !ID.test(route)) return 'invalid-route';
  if (direction !== null && direction !== '0' && direction !== '1') return 'invalid-direction';
  return { platform, route, direction: direction === null ? null : (Number(direction) as TransitDirection) };
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);
const instant = (v: unknown): number | null => {
  const ms = typeof v === 'string' ? Date.parse(v) : Number.NaN;
  return Number.isFinite(ms) ? ms : null;
};

/** The twin's payload as decision inputs: each vehicle's own report time, the frame time and the actual publication. */
export function liveEvidence(snapshot: Pick<ModuleSnapshot, 'status' | 'items' | 'sources' | 'sourceUpdatedAt'> | null): LiveEvidence | null {
  if (!snapshot || snapshot.status === 'down') return null;
  const zet = snapshot.sources?.zet;
  const vehicles: VehicleObservation[] = [];
  for (const item of snapshot.items) {
    if (!item.id.startsWith('vehicle:')) continue;
    const d = item.data ?? {};
    const tripId = str(d.tripId);
    const observedAtMs = instant(item.at);
    if (tripId === null || observedAtMs === null) continue;
    const eta = num(d.nextStopEtaSec);
    const sequence = num(d.nextStopSequence);
    vehicles.push({
      tripId,
      releaseId: str(d.releaseId),
      serviceDate: str(d.serviceDate),
      nextStopId: str(d.nextStopId),
      nextStopSequence: sequence !== null && Number.isSafeInteger(sequence) ? sequence : null,
      nextStopEtaMs: eta === null ? null : eta * 1000,
      delaySeconds: num(d.delaySeconds),
      observedAtMs,
    });
  }
  return {
    frameObservedAtMs: instant(zet?.sourceUpdatedAt ?? snapshot.sourceUpdatedAt),
    issuedAtMs: num(zet?.collector?.lastPublishedAtMs),
    vehicles,
    noServiceTrips: new Set(zet?.noServiceTrips ?? []),
  };
}

function respond(request: Request, response: Response): Response {
  const secured = withSecurityHeaders(response, DATA_SECURITY_HEADERS);
  return request.method === 'HEAD' ? new Response(null, secured) : secured;
}

export async function handleArrivals(request: Request, env: Env, ctx: ExecutionContext, url: URL, deps: ArrivalsDeps = {}): Promise<Response> {
  if (request.method !== 'GET' && request.method !== 'HEAD') return respond(request, json({ error: 'method-not-allowed' }, 405, { ...CORS, allow: 'GET, HEAD' }));
  const query = parse(url);
  if (typeof query === 'string') return respond(request, json({ error: query }, 400, CORS));
  const key = new Request(`${url.origin}${ARRIVALS_API}?platform=${encodeURIComponent(query.platform)}&route=${encodeURIComponent(query.route ?? '')}`
    + `&direction=${query.direction ?? ''}&shape=${ARRIVALS_SHAPE}`);
  const { response } = await edgeCached(ctx, key, () => produce(env, ctx, query, deps));
  return respond(request, response);
}

async function produce(env: Env, ctx: ExecutionContext, query: Query, deps: ArrivalsDeps): Promise<Response> {
  const nowMs = (deps.now ?? Date.now)();
  const log = deps.log ?? logInfo;
  const ok = (body: PublicArrivals) => json(body, 200, { ...CORS, 'cache-control': cacheControl(ARRIVALS_TTL_SECONDS) });
  const unavailable = (catalogueVersion: string | null, releaseId: string | null): PublicArrivals => ({
    version: 2, generatedAtMs: nowMs, platformId: query.platform, status: 'unavailable', reasons: ['arrivals-unavailable'], catalogueVersion, releaseId, rows: [],
  });

  let catalogue: Catalogue;
  try { catalogue = await (deps.catalogue ?? loadTransitCatalogue)(env); }
  catch (error) {
    logError('arrivals-catalogue-failed', error);
    return ok(unavailable(null, null));
  }
  const platform = catalogue.platforms.find((p) => p.id === query.platform);
  if (!platform) return json({ error: 'unknown-platform' }, 404, CORS);
  if (query.route !== null && !platform.routeDirections.some((rd) => rd.routeId === query.route)) return json({ error: 'unknown-route' }, 400, CORS);

  let release: TransitReleaseState;
  let board: ArrivalBoard;
  try {
    release = await (deps.release ?? loadTransitRelease)(env);
    const schedule = await (deps.schedule ?? loadStopSchedule)(env, query.platform, release, nowMs);
    board = schedule.kind === 'ok'
      ? { kind: 'ok', calls: scheduledCalls(schedule.schedule, { routeDirections: platform.routeDirections, routes: new Map(catalogue.routes.map((r) => [r.id, r])) }, nowMs) }
      : schedule;
  } catch (error) {
    logError('arrivals-timetable-failed', error, { platform: query.platform });
    return ok(unavailable(catalogue.catalogueVersion, null));
  }
  const pinned = release.mode === 'release' ? { releaseId: release.release.releaseId, compatibilityKey: arrivalCompatibilityKey(release.release.graphHash) } : null;

  let live: LiveEvidence | null = null;
  if (board.kind === 'ok') {
    try { live = liveEvidence(await (deps.live ?? ((e) => feedSnapshot(e, 'zet-rt')))(env, ctx)); }
    catch (error) { logError('arrivals-live-failed', error); }
  }
  const registry = arrivalRegistry(deps.registry);
  if (registry.problems.length > 0) logError('arrivals-registry-invalid', new Error(registry.problems.slice(0, 3).join('; ')));
  const inputs = { nowMs, platformId: query.platform, routeId: query.route, direction: query.direction, release: pinned,
    catalogueVersion: catalogue.catalogueVersion, board, live, registry: registry.entries };
  const decision = decideArrivals(inputs);
  const records = shadowRecords(decision, inputs);
  if (records.length > 0) log('arrival_shadow', { platform: query.platform, n: records.length, predictions: JSON.stringify(records) });
  return ok(decision.public);
}
