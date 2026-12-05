// CityDO (docs/rework-2026-12.md, "Architecture"): the city's manifest, departures, arrivals, the statistics
// catalogue and the readiness contract. One object; the router (worker/router.ts) asks it on an edge miss with a
// fresh GET of exactly the keyed URL, caches the answer for the route's own lifetime (manifest and departures 60 s,
// arrivals 5 s, catalogue 300 s) and is the only caller. The handler bodies are the former worker/routes/city.ts,
// the arrivals route (worker/city/arrivals.ts), the catalogue part of worker/routes/statistika-v2.ts and the
// transit health route (worker/routes/transit-health.ts), unchanged in what they compute.
//
// Before cutover only (decision OD6): a city chunk the router found in neither R2 MAPS nor ASSETS is pulled through
// from LEGACY_ORIGIN, accepted only when its bytes hash to its name, and stored in MAPS so it is pulled once.
import { DurableObject } from 'cloudflare:workers';
import { STATISTIKA_V2, type TransitCatalogueEnvelope } from '../../shared/statistika-v2';
import { SITE } from '../../shared/site';
import type { Env } from '../env';
import { json } from '../http';
import { logError } from '../log';
import { CITY_PREFIX, readManifest } from '../city/catalogue';
import { ARRIVALS_API, arrivalsResponse, type ArrivalsDeps } from '../city/arrivals';
import { departuresFrom, stopShard, type SchedulePart } from '../city/schedules';
import { loadTransitRelease, releaseSchedulePart } from '../city/transit-release';
import { cacheControl } from '../open/http';
import { TRANSIT_HEALTH_PATH } from '../routes/admin';
import { transitHealthResponse } from '../routes/transit-health';
import { loadTransitCatalogue, transitCatalogueEnvelope } from '../stats/transit-catalogue';
import { transitDigest } from '../stats/transit-timetable';
import { FRONT_DEPLOYMENT_HEADER } from './names';

const IMMUTABLE = 'public, max-age=31536000, immutable';
const CATALOGUE_API = '/api/statistika/v2/catalogue';
const CATALOGUE_TTL_SECONDS = 300;
const CATALOGUE_CORS = { 'access-control-allow-origin': '*', 'access-control-expose-headers': 'etag' };
const CHUNK = /^\/api\/city\/chunks\/([a-f0-9]{64})(?:\.json)?$/;
/** Larger than any city chunk the catalogue writes; a bigger legacy answer is not one. */
const LEGACY_CHUNK_MAX_BYTES = 8 * 1024 * 1024;

export interface CityDeps {
  now?: () => number;
  /** The outbound fetch of the LEGACY_ORIGIN pull-through. */
  fetch?: typeof fetch;
  arrivals?: ArrivalsDeps;
  catalogue?: (env: Env) => ReturnType<typeof loadTransitCatalogue>;
}

const notFound = (): Response => json({ error: 'not-found' }, 404);

/** A content-hashed chunk from R2 MAPS, else from the build's ASSETS; null when neither has it. */
async function storedChunk(env: Env, hash: string): Promise<Response | null> {
  const stored = await env.MAPS?.get(`${CITY_PREFIX}chunks/${hash}.json`);
  if (stored) return new Response(stored.body, { headers: { 'content-type': 'application/json', 'cache-control': IMMUTABLE } });
  const response = await env.ASSETS.fetch(new Request(`https://catalogue.internal/data/city/chunks/${hash}.json`));
  if (!response.ok) return null;
  const headers = new Headers(response.headers);
  headers.set('cache-control', IMMUTABLE);
  return new Response(response.body, { status: 200, headers });
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** OD6, removed at cutover: the old deployment's copy of a chunk this one does not have, verified by its hash. */
async function legacyChunk(env: Env, hash: string, deps: CityDeps): Promise<Response> {
  const local = await storedChunk(env, hash);
  if (local) return local;
  const origin = env.LEGACY_ORIGIN;
  if (!origin || !/^https:\/\/[a-z0-9.-]+$/.test(origin)) return notFound();
  let bytes: Uint8Array;
  try {
    const upstream = await (deps.fetch ?? fetch)(`${origin}/api/city/chunks/${hash}.json`, {
      headers: { accept: 'application/json', 'user-agent': SITE.userAgent }, redirect: 'error',
    });
    if (!upstream.ok || Number(upstream.headers.get('content-length') ?? 0) > LEGACY_CHUNK_MAX_BYTES) {
      await upstream.body?.cancel();
      return notFound();
    }
    bytes = new Uint8Array(await upstream.arrayBuffer());
  } catch (error) {
    logError('city-legacy-chunk-failed', error);
    return json({ error: 'unavailable' }, 503, { 'retry-after': '60' });
  }
  if (bytes.byteLength > LEGACY_CHUNK_MAX_BYTES || (await sha256Hex(bytes)) !== hash) {
    logError('city-legacy-chunk-mismatch', new Error('legacy chunk does not hash to its name'));
    return notFound();
  }
  if (env.MAPS) {
    try {
      await env.MAPS.put(`${CITY_PREFIX}chunks/${hash}.json`, bytes, { httpMetadata: { contentType: 'application/json' } });
    } catch (error) {
      logError('city-legacy-chunk-store-failed', error);
    }
  }
  return new Response(bytes, { headers: { 'content-type': 'application/json', 'cache-control': IMMUTABLE } });
}

async function departures(env: Env, url: URL, nowMs: number): Promise<Response> {
  const operator = url.searchParams.get('operator'), stopId = url.searchParams.get('stop') ?? '';
  if ((operator !== 'hz' && operator !== 'zet') || !/^[a-zA-Z0-9_-]{1,64}$/.test(stopId)) return json({ error: 'invalid-stop' }, 400);
  const release = await loadTransitRelease(env);
  const manifest = await readManifest(env, release, nowMs);
  const source = manifest.sources.find((s) => s.id === `${operator}-schedule`);
  const hash = source?.chunks.find((c) => c.part === stopShard(stopId))?.hash;
  const response = hash ? await storedChunk(env, hash) : null;
  const body = response ? await response.text() : null;
  // Under a deployed release a ZET shard is read only if it is byte for byte
  // the one the release names, inside its departure window
  // (worker/city/transit-release.ts); a malformed or expired release has no
  // ZET chunks at all, so the board is down, never another timetable. With
  // no release deployed the stored entry (release 0) is read as before.
  const releaseOwned = operator === 'zet' && release.mode !== 'legacy';
  let part: SchedulePart | null = null;
  if (body !== null && hash) {
    if (releaseOwned) part = await releaseSchedulePart(release, hash, body, nowMs);
    else try { part = JSON.parse(body) as SchedulePart; } catch { part = null; }
  }
  const board = departuresFrom(part, operator, stopId, nowMs);
  if (releaseOwned && release.mode === 'release') board.releaseId = release.release.releaseId;
  if (source?.status === 'stale' && board.status === 'live') board.status = 'stale';
  return json(board, 200, { 'cache-control': 'public, max-age=30' });
}

function unavailableCatalogue(nowMs: number): TransitCatalogueEnvelope {
  return { version: STATISTIKA_V2, status: 'unavailable', reasons: ['catalogue-unavailable'], generatedAtMs: nowMs,
    catalogueVersion: null, releaseId: null, platforms: [], routes: [], crossings: [] };
}

/** GET /api/statistika/v2/catalogue, as worker/routes/statistika-v2.ts answered it: an ETag over everything but the
 *  serialisation time, 503 while the catalogue cannot be read. */
async function catalogue(env: Env, nowMs: number, deps: CityDeps): Promise<Response> {
  let body: TransitCatalogueEnvelope;
  try {
    body = transitCatalogueEnvelope(await (deps.catalogue ?? loadTransitCatalogue)(env), nowMs);
  } catch (error) {
    logError('statistika-v2-catalogue-failed', error);
    body = unavailableCatalogue(nowMs);
  }
  if (body.status === 'unavailable') return json(body, 503, { ...CATALOGUE_CORS, 'retry-after': '60' });
  const etag = 'W/"' + await transitDigest(new TextEncoder().encode(JSON.stringify({ ...body, generatedAtMs: 0 }))) + '"';
  return json(body, 200, { ...CATALOGUE_CORS, etag, 'cache-control': cacheControl(CATALOGUE_TTL_SECONDS) });
}

/** Every path CityDO answers. Exported for tests; the class below is its only production caller. */
export async function cityResponse(request: Request, env: Env, deps: CityDeps = {}): Promise<Response> {
  const url = new URL(request.url);
  const nowMs = (deps.now ?? Date.now)();
  if (url.pathname === TRANSIT_HEALTH_PATH) {
    if (request.method !== 'GET') return json({ error: 'method-not-allowed' }, 405, { allow: 'GET', 'cache-control': 'no-store' });
    const front = request.headers.get(FRONT_DEPLOYMENT_HEADER);
    return transitHealthResponse(env, front ? front : null);
  }
  if (url.pathname === ARRIVALS_API) return arrivalsResponse(request, env, deps.arrivals);
  if (request.method !== 'GET' && request.method !== 'HEAD') return json({ error: 'method-not-allowed' }, 405, { allow: 'GET, HEAD' });
  let response: Response;
  if (url.pathname === '/api/city/manifest') response = json(await readManifest(env), 200, { 'cache-control': 'public, max-age=60' });
  else if (url.pathname === '/api/city/departures') response = await departures(env, url, nowMs);
  else if (url.pathname === CATALOGUE_API) response = await catalogue(env, nowMs, deps);
  else {
    const chunk = CHUNK.exec(url.pathname);
    response = chunk ? await legacyChunk(env, chunk[1]!, deps) : notFound();
  }
  return request.method === 'HEAD' ? new Response(null, response) : response;
}

export class CityDO extends DurableObject<Env> {
  async fetch(request: Request): Promise<Response> {
    try {
      return await cityResponse(request, this.env);
    } catch (error) {
      logError('city-do-failed', error);
      return json({ error: 'unavailable' }, 503, { 'retry-after': '60' });
    }
  }
}
