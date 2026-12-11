// worker/routes/admin.ts
// Screen provisioning behind Cloudflare Access. The secret is generated here
// and shown once in the response; BeaconDO stores it as-is and uses it
// directly as the kiosk challenge's HMAC key (rulings.md R-32 — no hashing of
// the secret before use, so both sides key the HMAC identically). Every
// unauthorised request — and every unexpected error — is the same 404.
import { beaconStub, BEACON_ID_SHAPE } from '../do/beacon-do';
import { indexStub } from '../do/index-do';
import { twinStub } from '../do/twin-do';
import type { Env } from '../env';
import { json } from '../http';
import type { RouteHandler } from '../index';
import { logError, logInfo } from '../log';
import { verifyAccess } from '../pairing/access';
import { SCREEN_AREAS, isVenueType, type AreaSlug } from '../pairing/areas';
import type { CreateBeaconRequest } from '../protocol';
import { readCappedBody } from './pairing';
import { parseFrame } from '../pairing/place';
import { provisionScreen } from '../pairing/provision';
import { handleAuthorizedRecovery } from './recovery';
import { handleAuthorizedBaseline } from './learning-baseline';
import { transitHealthResponse } from './transit-health';
import { handleAuthorizedTransitRaw } from './transit-raw';
import { handleAuthorizedHistoryMaintenance } from './history-maintenance';

/** The kiosk URL is minted for production; e2e rebases the fragment onto its own origin. */
export const PROVISION_ORIGIN = 'https://zagreb.aningfilm.hr';
export const ADMIN_BODY_MAX_BYTES = 512;
export const OPERATOR_LABEL_MAX = 80;
/** The shape BeaconDO.create enforces; checked here so a typo is a 400, not a thrown RPC. */
const STOP_ID_SHAPE = /^[0-9A-Za-z_-]{1,32}$/;

/** Accepts a slug, the written name in any case, and either dash. */
export function areaSlugOf(value: unknown): AreaSlug | null {
  if (typeof value !== 'string') return null;
  const key = value
    .toLowerCase()
    .replace(/đ/g, 'd')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return SCREEN_AREAS.find((area) => area.slug === key)?.slug ?? null;
}

function notFound(): Response {
  // Byte-identical to the dispatcher's answer, on purpose.
  return json({ error: 'not-found' }, 404);
}

function badRequest(field: string): Response {
  return json({ error: 'bad-request', field }, 400);
}

async function createBeacon(request: Request, env: Env): Promise<Response> {
  const raw = await readCappedBody(request, ADMIN_BODY_MAX_BYTES);
  if (raw === null) return badRequest('body');
  let body: Partial<CreateBeaconRequest>;
  try {
    body = JSON.parse(raw) as Partial<CreateBeaconRequest>;
  } catch {
    return badRequest('body');
  }
  const venueType = body.venueType;
  if (!isVenueType(venueType)) return badRequest('venueType');
  const area = areaSlugOf(body.area);
  if (area === null) return badRequest('area');
  const operatorLabel = typeof body.operatorLabel === 'string' ? body.operatorLabel.trim() : '';
  if (operatorLabel.length === 0 || operatorLabel.length > OPERATOR_LABEL_MAX) return badRequest('operatorLabel');
  const stopId = body.stopId === undefined || body.stopId === '' ? null : String(body.stopId);
  if (stopId !== null && !STOP_ID_SHAPE.test(stopId)) return badRequest('stopId');
  // The Kadar, when the caller names one (the e2e's whole-city wall asks for 'city'); omitted, the default.
  const frame = body.frame === undefined ? undefined : parseFrame(body.frame);
  if (frame === null) return badRequest('frame');

  const response = await provisionScreen(env, { venueType, area, operatorLabel, stopId, kind: 'venue', ...(frame === undefined ? {} : { frame }) }, PROVISION_ORIGIN);
  logInfo('beacon-created', { beaconId: response.beaconId, venueType, area });
  return json(response, 201, { 'cache-control': 'no-store' });
}

async function revokeBeacon(env: Env, beaconId: string): Promise<Response> {
  if (!BEACON_ID_SHAPE.test(beaconId)) return notFound();
  const stub = beaconStub(env, beaconId);
  if (!(await stub.status()).exists) return notFound();
  await stub.revoke();
  await indexStub(env).markBeaconRevoked(beaconId, Date.now());
  logInfo('beacon-revoked', { beaconId });
  return json({ beaconId, revoked: true }, 200);
}

async function listBeacons(env: Env): Promise<Response> {
  return json({ beacons: await indexStub(env).listBeacons() }, 200);
}

const REVOKE_PATH = /^\/api\/admin\/beacons\/([^/]+)\/revoke$/;

export const handleAdmin: RouteHandler = async (request, env, _ctx, url) => {
  if (url.pathname !== '/api/admin' && !url.pathname.startsWith('/api/admin/')) return null;
  try {
    // A dedicated relay credential cannot enter the owner-only admin dispatcher.
    // The exact GET branch returns directly; the existing owner audience stays unchanged.
    if (request.method === 'GET' && url.pathname === '/api/admin/transit/raw/latest' && env.CF_ACCESS_RELAY_AUD
      && await verifyAccess({ ...env, CF_ACCESS_AUD: env.CF_ACCESS_RELAY_AUD }, request)) {
      return await handleAuthorizedTransitRaw(request, env, url);
    }
    // The owner gate still precedes every other path and all administrative mutations.
    if (!(await verifyAccess(env, request))) return notFound();
    if (url.pathname === '/api/admin/transit/cutover-pause') {
      if (request.method !== 'POST') return json({ error: 'method-not-allowed' }, 405, { allow: 'POST', 'cache-control': 'no-store' });
      return json(await twinStub(env).pauseCollectionForCutover(), 200, { 'cache-control': 'no-store' });
    }
    const history = await handleAuthorizedHistoryMaintenance(request, env, url);
    if (history !== null) return history;
    const raw = await handleAuthorizedTransitRaw(request, env, url);
    if (raw !== null) return raw;
    const recovery = await handleAuthorizedRecovery(request, env, url);
    if (recovery !== null) return recovery;
    const baseline = await handleAuthorizedBaseline(request, env, url);
    if (baseline !== null) return baseline;
    if (url.pathname === '/api/admin/transit/health') {
      if (request.method !== 'GET') return json({ error: 'method-not-allowed' }, 405, { allow: 'GET', 'cache-control': 'no-store' });
      // deployment + collector, as before, and the transit readiness contract beside them.
      return await transitHealthResponse(env);
    }
    if (url.pathname === '/api/admin/beacons') {
      if (request.method === 'POST') return await createBeacon(request, env);
      if (request.method === 'GET') return await listBeacons(env);
      return json({ error: 'method-not-allowed' }, 405, { allow: 'GET, POST' });
    }
    const revoke = REVOKE_PATH.exec(url.pathname);
    if (revoke !== null) {
      if (request.method !== 'POST') return json({ error: 'method-not-allowed' }, 405, { allow: 'POST' });
      return await revokeBeacon(env, revoke[1]!);
    }
    return notFound();
  } catch (error) {
    logError('admin-route-failed', error, { path: url.pathname });
    return notFound();
  }
};
