// The Worker, a thin cached router (docs/rework-2026-12.md, "Architecture"). Per request it does:
//   1. an edge-cache lookup under a normalised key: the path plus the route's own allow-listed query parameters, in a
//      fixed order, under a synthetic origin, so neither the Host, nor the parameter order, nor any other parameter
//      (`?x=<random>`) makes a second copy or a second Durable Object call;
//   2. on a miss only, a per-IP RL_OPEN check (a hit never spends the budget);
//   3. one Durable Object call, or one R2 stream, that returns finished bytes. A public object is asked with a fresh
//      GET of exactly the keyed URL and none of the client's headers, so what is cached cannot depend on who asked;
//   4. a cache write. The edge lifetime is the route's own, or for `ttl: 'header'` the object's `x-kajima-ttl`
//      (seconds), written as `Cache-Control: public, max-age=<browser>, s-maxage=<ttl>`; a `no-store` or `private`
//      answer is never cached. One filter (sanitize) strips every `x-kajima-*` header and any Set-Cookie before a
//      response is stored and on every way out, and replaces an unexpected 5xx body with a generic one.
// `/api/admin/*` passes verifyAccess first (no Access JWT: the uniform 404, no object called) and is never cached.
// `/stats*`, the operator page until 22 December 2026, only redirects: one opening of it read 105,000 rows. The Worker parses no body: test/architecture/thin-worker.test.ts builds this module and fails if it
// reaches a parser, a feed module, the timetable or a report builder.
import type { TwinDO } from './do/twin-do';
import type { Env } from './env';
import { verifyAccess } from './access';
import { VERSION } from './config';
import { cityResponse } from './do/city-do';
import { keepCopy, lastCopy } from './last-copy';
import { CITY_DO_NAME, FEED_DO_NAME } from './do/names';
import { clientIp, json } from './http';
import { logError } from './log';
import { APP_SECURITY_HEADERS, STATS_SECURITY_HEADERS, sameOriginFramed, securityHeadersFor, withSecurityHeaders, withoutEdgeTransforms } from './security-headers';
import { TWIN_DO_NAME } from './twin/twin-name';
import { handleAuthorizedAdmin } from './routes/admin';
import { handleEngagement } from './routes/engagement';
import { handleMaps } from './routes/maps';
import { handleSnimka } from './routes/snimka';
import { ENGAGEMENT_EVENT_PATH, ENGAGEMENT_START_PATH } from '../shared/engagement';
import { SITE } from '../shared/site';
import { STATS_CROSSINGS, STATS_DAYS, STATS_APP, STATS_MODEL, STATS_PAGE } from './stats/publish-day';
import { STATS_NOW } from './stats/publish-now';

/** A handler that answers its own paths and returns null for the rest (the route modules' shape). */
export type RouteHandler = (request: Request, env: Env, ctx: ExecutionContext, url: URL) => Promise<Response | null>;

export interface Route {
  match: (url: URL) => boolean;
  /** The edge-cache key: the path plus this route's allow-listed query, canonical. A cached route's target is called
   *  with exactly this URL (under SITE.origin), so the key always describes what was computed. */
  key: (url: URL) => string;
  /** Edge lifetime in seconds; 'header' takes the target's `x-kajima-ttl`; 0 is never cached by the router. */
  ttl: 'header' | number;
  /** For a cached route `req` is only the client's address for a target's own rate limit: never forward it. */
  target: (env: Env, url: URL, req: Request, ctx: ExecutionContext) => Promise<Response>;
  /** The RL_OPEN bucket charged on an edge miss, before the target. Null: the target charges itself, or nothing does
   *  (an R2 stream of a known object). Defaults to 'open'. */
  limit?: string | null;
  /** Cloudflare Access (verifyAccess) before anything else; never cached. */
  access?: 'admin';
  /** What answers when the object cannot: 'copy' is the last good answer kept in R2 (worker/last-copy.ts); a function
   *  computes it without an object. */
  rescue?: 'copy' | ((env: Env, url: URL) => Promise<Response>);
}

const HOME_SECURITY_HEADERS = sameOriginFramed(APP_SECURITY_HEADERS);


export interface RouterDeps {
  /** Test seam: the cache to read and write; caches.default in production. */
  cache?: Cache;
  /** Test seam: the clock of the zet-rt lifetime and the HistoryDO month. */
  now?: () => number;
}

/** The edge copies live under this origin and version, never under the request's Host. Bump the version to drop every
 *  copy at once (a response shape change that must not be served from an older deployment's copies). */
const EDGE_ORIGIN = 'https://edge.kajima.internal';
const KEY_VERSION = 'k1';
export const TTL_HEADER = 'x-kajima-ttl';
export const IMMUTABLE_TTL = 31_536_000;
const IMMUTABLE = 'public, max-age=31536000, immutable';
/** A rescued answer is asked for again after this long, seconds. */
const RESCUE_TTL = 60;
/** /api/data/zet-rt: cached until the twin's validUntil, within these bounds (seconds). */
const ZET_RT_MAX_TTL = 60;
const ZET_RT_MIN_TTL = 2;
/** A query value longer than this is cut before it enters a key (and so before the target sees it). */
const MAX_PARAM_CHARS = 128;
/** R2 MAPS key of a city chunk (worker/city/catalogue.ts CITY_PREFIX + 'chunks/'); not imported, that module builds timetables. */
const CITY_CHUNKS = 'city/v1/chunks/';

const MODULE_PATH = /^\/api\/data\/([a-z0-9][a-z0-9-]{0,39})$/;
const CHUNK_PATH = /^\/api\/city\/chunks\/([a-f0-9]{64})(?:\.json)?$/;
const OPEN_PATH = /^\/open(?:\/|\/[a-z0-9][a-z0-9._-]{0,95})?$/;
const STATS_DAY_PATH = /^\/api\/statistika\/dan\/(\d{4}-\d{2}-\d{2})$/;
const SNIMKA_PATH = /^\/api\/snimka\/v[12]\//;

/** The path and the named parameters present, in this order, first value only, each cut to MAX_PARAM_CHARS. */
function keyOf(path: string, url: URL, params: readonly string[]): string {
  const query = new URLSearchParams();
  for (const name of params) {
    const value = url.searchParams.get(name);
    if (value !== null) query.set(name, value.slice(0, MAX_PARAM_CHARS));
  }
  const search = query.toString();
  return search ? `${path}?${search}` : path;
}

const pathOnly = (url: URL): string => url.pathname;
const is = (path: string) => (url: URL): boolean => url.pathname === path;

function singleton(namespace: DurableObjectNamespace | undefined, name: string, binding: string): DurableObjectStub {
  if (!namespace) throw new Error(`router: ${binding} unbound`);
  return namespace.get(namespace.idFromName(name));
}

/** A fresh GET of exactly the keyed URL: no client header, cookie or body reaches the object. */
function ask(stub: DurableObjectStub, url: URL): Promise<Response> {
  return stub.fetch(new Request(url.toString(), { method: 'GET' }));
}

const feed = (env: Env, url: URL) => ask(singleton(env.FEED_DO, FEED_DO_NAME, 'FEED_DO'), url);
const city = (env: Env, url: URL) => ask(singleton(env.CITY_DO, CITY_DO_NAME, 'CITY_DO'), url);

const cityHere = (env: Env, url: URL): Promise<Response> => cityResponse(new Request(url.toString()), env);

async function zetRt(env: Env, nowMs: number): Promise<Response> {
  const twin = singleton(env.TWIN_DO, TWIN_DO_NAME, 'TWIN_DO') as DurableObjectStub<TwinDO>;
  const { body, validUntilMs } = await twin.publishBytes();
  const ttl = Math.max(ZET_RT_MIN_TTL, Math.min(ZET_RT_MAX_TTL, Math.floor((validUntilMs - nowMs) / 1000)));
  return new Response(body, { headers: { 'content-type': 'application/json; charset=utf-8', [TTL_HEADER]: String(ttl) } });
}

async function rateLimited(env: Env, bucket: string, request: Request): Promise<boolean> {
  try {
    return !(await env.RL_OPEN.limit({ key: `${bucket}:${clientIp(request)}` })).success;
  } catch (error) {
    // A limiter that cannot answer admits: the public data must never go dark on a limiter hiccup.
    logError('router-ratelimit-failed', error);
    return false;
  }
}

const RATE_LIMITED = (): Response => json({ error: 'rate-limited' }, 429, { 'retry-after': '60' });
const NOT_FOUND = (): Response => json({ error: 'not-found' }, 404);

/** R2 MAPS, else the build's ASSETS; a hash in neither is charged to the budget before CityDO is asked. A known hash never spends the budget: a household of devices
 *  loads ~80 of them on a cold start. */
async function chunk(env: Env, url: URL, request: Request): Promise<Response> {
  const hash = CHUNK_PATH.exec(url.pathname)![1]!;
  const stored = await env.MAPS?.get(`${CITY_CHUNKS}${hash}.json`);
  if (stored) return new Response(stored.body, { headers: { 'content-type': 'application/json', 'cache-control': IMMUTABLE } });
  const asset = await env.ASSETS.fetch(new Request(`https://catalogue.internal/data/city/chunks/${hash}.json`));
  if (asset.ok) {
    const headers = new Headers(asset.headers);
    headers.set('cache-control', IMMUTABLE);
    return new Response(asset.body, { status: 200, headers });
  }
  await asset.body?.cancel();
  if (await rateLimited(env, 'city', request)) return RATE_LIMITED();
  return city(env, url);
}

/** One file of the statistics page, open to anyone's page or script. */
async function statsFile(env: Env, key: string): Promise<Response> {
  const file = await env.MAPS?.get(key);
  if (!file) return NOT_FOUND();
  return new Response(file.body, { headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'public, max-age=300', 'access-control-allow-origin': '*' } });
}

/** RouteHandler targets answer their own paths; null is the uniform 404. */
const handled = (handler: RouteHandler) =>
  async (env: Env, url: URL, req: Request, ctx: ExecutionContext): Promise<Response> => (await handler(req, env, ctx, url)) ?? NOT_FOUND();

function health(env: Env): Promise<Response> {
  return Promise.resolve(json({ ok: true, version: VERSION, deploymentId: env.CF_VERSION_METADATA?.id ?? null, time: new Date().toISOString() }));
}

/** Built per request so the clock seam reaches the two targets that read time. */
function routes(now: () => number): readonly Route[] {
  return [
    { match: is('/api/health'), key: pathOnly, ttl: 0, target: health },

    // Live vehicles, straight from the twin's memory.
    { match: is('/api/data/zet-rt'), key: pathOnly, ttl: 'header', limit: 'data', target: (env) => zetRt(env, now()) },
    // FeedDO: every other module, the radar crop, city live data and air, /open/.
    { match: (url) => MODULE_PATH.test(url.pathname), key: pathOnly, ttl: 'header', limit: 'data', target: feed, rescue: 'copy' },
    { match: is('/api/radar/zagreb.png'), key: pathOnly, ttl: 'header', limit: 'data', target: feed },
    { match: is('/api/city/live'), key: pathOnly, ttl: 'header', limit: 'city', target: feed, rescue: 'copy' },
    { match: is('/api/city/air'), key: (url) => keyOf(url.pathname, url, ['station']), ttl: 'header', limit: 'city', target: feed },
    { match: (url) => OPEN_PATH.test(url.pathname), key: pathOnly, ttl: 'header', limit: 'open', target: feed, rescue: 'copy' },

    // CityDO. Both read only R2 and the build's files, so the Worker can do it as well when the object is refused.
    { match: is('/api/city/manifest'), key: pathOnly, ttl: 60, limit: 'city', target: city, rescue: cityHere },
    { match: is('/api/city/departures'), key: (url) => keyOf(url.pathname, url, ['operator', 'stop']), ttl: 60, limit: 'city', target: city, rescue: cityHere },
    { match: is('/api/city/arrivals'), key: (url) => keyOf(url.pathname, url, ['platform', 'route', 'direction']), ttl: 5, limit: 'city', target: city },
    {
      match: (url) => CHUNK_PATH.test(url.pathname),
      key: (url) => `/api/city/chunks/${CHUNK_PATH.exec(url.pathname)![1]}.json`,
      ttl: IMMUTABLE_TTL, limit: null, target: chunk,
    },

    // The statistics page: a few files the nightly and hourly work left in R2. No object is asked, whoever comes.
    { match: is('/api/statistika'), key: pathOnly, ttl: 900, limit: 'statistika', target: (env) => statsFile(env, STATS_PAGE) },
    { match: is('/api/statistika/aplikacija'), key: pathOnly, ttl: 900, limit: 'statistika', target: (env) => statsFile(env, STATS_APP) },
    { match: is('/api/statistika/krizanja'), key: pathOnly, ttl: 900, limit: 'statistika', target: (env) => statsFile(env, STATS_CROSSINGS) },
    { match: is('/api/statistika/model'), key: pathOnly, ttl: 900, limit: 'statistika', target: (env) => statsFile(env, STATS_MODEL) },
    { match: is('/api/statistika/sada'), key: pathOnly, ttl: 300, limit: 'statistika', target: (env) => statsFile(env, STATS_NOW) },
    { match: (url) => STATS_DAY_PATH.test(url.pathname), key: pathOnly, ttl: 3600, limit: 'statistika',
      target: (env, url) => statsFile(env, `${STATS_DAYS}${STATS_DAY_PATH.exec(url.pathname)![1]}.json`) },

    // The old operator page: everything worth showing is on the public one. No object is asked.
    { match: (url) => url.pathname === '/stats' || url.pathname.startsWith('/stats/'), key: pathOnly, ttl: 0,
      target: async () => withSecurityHeaders(new Response(null, { status: 302, headers: { location: '/statistika/', 'cache-control': 'no-store' } }), STATS_SECURITY_HEADERS) },
    // Behind Access, never cached.
    { match: (url) => url.pathname === '/api/admin' || url.pathname.startsWith('/api/admin/'), key: pathOnly, ttl: 0, access: 'admin',
      target: (env, url, req) => handleAuthorizedAdmin(req, env, url, { now }) },

    // Page engagement: the token is signed here; a milestone goes to MetricsDO. Both POST, no-store.
    { match: (url) => url.pathname === ENGAGEMENT_START_PATH || url.pathname === ENGAGEMENT_EVENT_PATH, key: pathOnly, ttl: 0,
      target: handled(handleEngagement) },
    // R2 streams with their own cache and miss-only limit: map tiles (PMTiles range reads) and the strike replay.
    { match: (url) => url.pathname.startsWith('/maps/'), key: pathOnly, ttl: 0, target: handled(handleMaps) },
    { match: (url) => SNIMKA_PATH.test(url.pathname), key: pathOnly, ttl: 0, target: handled(handleSnimka) },
  ];
}

/** The routing table, in match order. */
export const ROUTES: readonly Route[] = routes(Date.now);

/** Paths that reach the Worker (wrangler.jsonc run_worker_first); one the table does not know is a JSON 404. */
function workerPath(path: string): boolean {
  return path.startsWith('/api/') || path === '/api' || path.startsWith('/maps/') || path === '/open' || path.startsWith('/open/')
    || path === '/stats' || path.startsWith('/stats/');
}

/** Browser max-age: the target's own, never longer than the edge's, else 0. */
function browserMaxAge(cacheControl: string, ttl: number): number {
  if (/\b(?:no-store|no-cache|private)\b/i.test(cacheControl)) return 0;
  const own = /(?:^|[,\s])max-age=(\d+)/i.exec(cacheControl);
  return own ? Math.min(ttl, Number(own[1])) : 0;
}

/** A 5xx a target meant to send: 502, 503 or 504 with a typed JSON body (an unavailable report, the readiness
 *  contract while a deploy settles). Any other 5xx is unexpected and its body never leaves the Worker. */
function deliberateError(response: Response): boolean {
  const type = (response.headers.get('content-type') ?? '').split(';', 1)[0]!.trim().toLowerCase();
  return (response.status === 502 || response.status === 503 || response.status === 504)
    && (type === 'application/json' || type.endsWith('+json'));
}

/** The one filter every Worker response passes, before any cache write and on every way out (errors, 304s, the
 *  Access-gated and zero-TTL routes, ASSETS): no `x-kajima-*` header and no Set-Cookie reaches a browser or the
 *  cache, and an unexpected 5xx becomes the generic `{"error":"unavailable"}`. Idempotent. */
export function sanitize(response: Response): Response {
  if (response.status >= 500 && !deliberateError(response)) {
    response.body?.cancel().catch(() => undefined);
    return json({ error: 'unavailable' }, 503, { 'retry-after': '60' });
  }
  const names = [...response.headers.keys()].filter((name) => name === 'set-cookie' || name.startsWith('x-kajima-'));
  if (names.length === 0) return response;
  const headers = new Headers(response.headers);
  for (const name of names) headers.delete(name);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

/** The target's answer as the browser and the cache may see it: sanitized, the edge lifetime in. `no-store` and
 *  `private` win over any lifetime, the route's own or the object's `x-kajima-ttl`. */
function prepare(route: Route, answer: Response): { response: Response; cacheable: boolean } {
  const declared = answer.headers.get(TTL_HEADER);
  const clean = sanitize(answer);
  const headers = new Headers(clean.headers);
  const own = headers.get('cache-control') ?? '';
  const ttl = /\b(?:no-store|private)\b/i.test(own) ? 0
    : route.ttl === 'header' ? (declared !== null && /^\d{1,8}$/.test(declared) ? Number(declared) : 0)
    : route.ttl;
  const cacheable = ttl > 0 && (clean.status === 200 || clean.status === 204);
  // What the edge does not keep, the browser does not keep either.
  headers.set('cache-control', !cacheable ? 'no-store'
    : ttl >= IMMUTABLE_TTL ? IMMUTABLE : `public, max-age=${browserMaxAge(own, ttl)}, s-maxage=${ttl}`);
  return { response: new Response(clean.body, { status: clean.status, statusText: clean.statusText, headers }), cacheable };
}

/** A matching If-None-Match is a 304; HEAD gets the headers only. */
function toClient(request: Request, response: Response): Response {
  const tag = response.headers.get('etag');
  const condition = request.headers.get('if-none-match');
  if (response.status === 200 && tag !== null && condition !== null && condition.length <= 2_048
    && condition.split(',').some((v) => v.trim() === '*' || v.trim().replace(/^W\//, '') === tag.replace(/^W\//, ''))) {
    return new Response(null, { status: 304, headers: response.headers });
  }
  return request.method === 'HEAD' ? new Response(null, response) : response;
}

async function cached(route: Route, request: Request, env: Env, ctx: ExecutionContext, url: URL, cache: Cache, now: () => number): Promise<Response> {
  if (request.method !== 'GET' && request.method !== 'HEAD') return json({ error: 'method-not-allowed' }, 405, { allow: 'GET, HEAD' });
  const key = route.key(url);
  const cacheKey = new Request(`${EDGE_ORIGIN}/${KEY_VERSION}${key}`);
  const hit = await cache.match(cacheKey).catch(() => undefined);
  if (hit) return toClient(request, hit);
  if (route.limit !== null && (await rateLimited(env, route.limit ?? 'open', request))) return RATE_LIMITED();
  const asked = new URL(key, SITE.origin), clock = now();
  let answer: Response | null = null;
  try {
    answer = await route.target(env, asked, request, ctx);
  } catch (error) {
    logError('router-target-failed', error, { route: url.pathname });
  }
  if ((answer === null || answer.status >= 500) && route.rescue) {
    const rescued = route.rescue === 'copy' ? await lastCopy(env, key, clock) : await route.rescue(env, asked).catch(() => null);
    if (rescued?.ok) {
      await answer?.body?.cancel();
      const { response } = prepare({ ...route, ttl: RESCUE_TTL }, rescued);
      ctx.waitUntil(cache.put(cacheKey, response.clone()).catch((error) => logError('router-cache-put-failed', error)));
      return toClient(request, response);
    }
  }
  if (answer === null) return json({ error: 'unavailable' }, 503, { 'retry-after': '60' });
  const { response, cacheable } = prepare(route, answer);
  if (cacheable && route.rescue === 'copy') ctx.waitUntil(keepCopy(env, cache, new Request(`${EDGE_ORIGIN}/kept${key}`), key, response.clone(), clock));
  if (cacheable) ctx.waitUntil(cache.put(cacheKey, response.clone()).catch((error) => logError('router-cache-put-failed', error)));
  return toClient(request, response);
}

/** Behind Access: verified first, never cached; every refusal and every failure is the same 404. */
async function gated(route: Route, request: Request, env: Env, ctx: ExecutionContext, url: URL): Promise<Response> {
  let verified = false;
  try {
    verified = await verifyAccess(env, request);
  } catch {
    verified = false;
  }
  if (!verified) return NOT_FOUND();
  let answer: Response;
  try {
    answer = await route.target(env, url, request, ctx);
  } catch (error) {
    logError('router-gated-failed', error, { route: 'admin' });
    return NOT_FOUND();
  }
  const clean = sanitize(answer);
  const headers = new Headers(clean.headers);
  headers.set('cache-control', 'no-store');
  return new Response(clean.body, { status: clean.status, statusText: clean.statusText, headers });
}

export async function handleFetch(request: Request, env: Env, ctx: ExecutionContext, deps: RouterDeps = {}): Promise<Response> {
  return sanitize(await dispatch(request, env, ctx, deps));
}

async function dispatch(request: Request, env: Env, ctx: ExecutionContext, deps: RouterDeps): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname === '/' && (request.method === 'GET' || request.method === 'HEAD')) {
    const asset = await env.ASSETS.fetch(request);
    // The exact root's asset rule can coalesce with the global DENY rule and block /dev/.
    // Replace (not append) its framing policy, keeping asset validation and cache semantics.
    const home = asset.ok || asset.status === 304 ? withSecurityHeaders(asset, HOME_SECURITY_HEADERS) : asset;
    return withoutEdgeTransforms(home);
  }
  const table = deps.now ? routes(deps.now) : ROUTES;
  const route = table.find((r) => r.match(url));
  if (!route) {
    if (workerPath(url.pathname)) return NOT_FOUND();
    return withoutEdgeTransforms(await env.ASSETS.fetch(request));
  }
  if (route.access) return gated(route, request, env, ctx, url);
  if (route.ttl === 0) {
    try {
      return withoutEdgeTransforms(await route.target(env, url, request, ctx));
    } catch (error) {
      logError('router-target-failed', error, { route: url.pathname.slice(0, 64) });
      return json({ error: 'unavailable' }, 503, { 'retry-after': '60' });
    }
  }
  const cache = deps.cache ?? caches.default;
  const response = sanitize(await cached(route, request, env, ctx, url, cache, deps.now ?? Date.now));
  return withoutEdgeTransforms(withSecurityHeaders(response, securityHeadersFor(response)));
}
