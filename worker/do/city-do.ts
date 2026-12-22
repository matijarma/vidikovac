// CityDO (docs/rework-2026-12.md, "Architecture"): the city's manifest, departures, arrivals and the readiness contract.
// One object; the router (worker/router.ts) asks it on an edge miss with a fresh GET of exactly the keyed URL, caches the
// answer for the route's own lifetime (manifest and departures 60 s, arrivals 5 s) and is the only caller.
import { DurableObject } from 'cloudflare:workers';
import type { Env } from '../env';
import { json } from '../http';
import { logError } from '../log';
import { CITY_PREFIX, readManifest } from '../city/catalogue';
import { ARRIVALS_API, arrivalsResponse, type ArrivalsDeps } from '../city/arrivals';
import { departuresFrom, stopShard, type SchedulePart } from '../city/schedules';
import { loadTransitRelease, releaseSchedulePart } from '../city/transit-release';
import { TRANSIT_HEALTH_PATH } from '../routes/admin';
import { transitHealthResponse } from '../routes/transit-health';
import { FRONT_DEPLOYMENT_HEADER } from './names';

const IMMUTABLE = 'public, max-age=31536000, immutable';
const CHUNK = /^\/api\/city\/chunks\/([a-f0-9]{64})(?:\.json)?$/;

export interface CityDeps {
  now?: () => number;
  arrivals?: ArrivalsDeps;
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
  else {
    const chunk = CHUNK.exec(url.pathname);
    response = (chunk ? await storedChunk(env, chunk[1]!) : null) ?? notFound();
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
