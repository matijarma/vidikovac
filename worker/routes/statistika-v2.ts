import { STATISTIKA_V2, type PublicTransitReport, type PublicUsageReport, type TransitCatalogueEnvelope,
  type TransitReportEnvelope, type TransitReportQuery, type TransitReportRow } from '../../shared/statistika-v2';
import { publicTransitTodayProblems, STATISTIKA_V2_TODAY_PATH, type PublicTransitToday } from '../../shared/statistika-v2-today';
import type { BoardingScope } from '../../shared/transit-observations';
import type { Env } from '../env';
import { readTransitHistory, readTransitToday } from '../twin/history-reader';
import { json } from '../http';
import { logError } from '../log';
import { forwardToMetrics } from '../metrics';
import { cacheControl, edgeCached, openRateLimited } from '../open/http';
import { DATA_SECURITY_HEADERS, withSecurityHeaders } from '../security-headers';
import { publicUsageWindow, unavailablePublicUsage } from '../stats/engagement';
import { loadTransitCatalogue, transitCatalogueEnvelope } from '../stats/transit-catalogue';
import { emptyTransitReport, parseTransitQuery, TransitQueryError } from '../stats/transit-query';
import { buildTransitToday, parseTransitToday } from '../stats/transit-today';
import { transitDigest } from '../stats/transit-timetable';

export const STATISTIKA_V2_API = '/api/statistika/v2';
const CATALOGUE_API = STATISTIKA_V2_API + '/catalogue';
export const STATISTIKA_V2_USAGE_API = STATISTIKA_V2_API + '/usage';
export const TRANSIT_REPORT_TTL_SECONDS = 300;
/** Edge cache namespace of the report's shape: a deployment that adds report
 * fields never serves a body cached by the previous one. */
const REPORT_SHAPE = 'x3a';
const CORS = { 'access-control-allow-origin': '*', 'access-control-expose-headers': 'etag' };
type Catalogue = Awaited<ReturnType<typeof loadTransitCatalogue>>;

export interface StatistikaV2Deps {
  now?: () => Date;
  history?: (env: Env, query: TransitReportQuery) => Promise<TransitReportEnvelope>;
  today?: (env: Env, selection: BoardingScope, nowMs: number) => Promise<PublicTransitToday>;
  catalogue?: (env: Env) => Promise<Catalogue>;
  /** The usage report's answer; production forwards the canonical request to MetricsDO (forwardToMetrics). */
  usage?: (env: Env, request: Request) => Promise<Response>;
}

function unavailableCatalogue(nowMs: number): TransitCatalogueEnvelope {
  return { version: STATISTIKA_V2, status: 'unavailable', reasons: ['catalogue-unavailable'], generatedAtMs: nowMs,
    catalogueVersion: null, releaseId: null, platforms: [], routes: [], crossings: [] };
}

function namesFromCatalogue(rows: readonly TransitReportRow[], catalogue: Catalogue): TransitReportRow[] {
  const platforms = new Map(catalogue.platforms.map((p) => [p.id, p.name]));
  const crossings = new Map(catalogue.crossings.map((c) => [c.id, c]));
  return rows.map((r) => {
    if (r.kind === 'passenger-wait') return { ...r, name: platforms.get(r.platformId) ?? r.name };
    if (r.kind === 'stop-dwell') return { ...r, name: platforms.get(r.entityId) ?? r.name };
    const crossing = crossings.get(r.entityId);
    return { ...r, name: crossing?.name ?? r.name,
      approachName: crossing?.approaches.find((a) => a.id === r.approachId)?.name ?? null };
  });
}

async function reportResponse(body: PublicTransitReport | TransitCatalogueEnvelope | PublicUsageReport): Promise<Response> {
  if (body.status === 'unavailable') return json(body, 503, { ...CORS, 'retry-after': '60' });
  return cachedStatsResponse(body, TRANSIT_REPORT_TTL_SECONDS);
}

async function cachedStatsResponse(body: { generatedAtMs: number }, ttlSeconds: number): Promise<Response> {
  // generatedAtMs describes serialization time; a new serialization with the
  // same material data can revalidate the client's existing representation.
  const etag = 'W/"' + await transitDigest(new TextEncoder().encode(JSON.stringify({ ...body, generatedAtMs: 0 }))) + '"';
  return json(body, 200, { ...CORS, etag, 'cache-control': cacheControl(ttlSeconds) });
}

function finish(request: Request, response: Response): Response {
  const tag = response.headers.get('etag');
  const condition = request.headers.get('if-none-match');
  if (response.ok && tag !== null && condition !== null && condition.length <= 2_048
    && condition.split(',').some((value) => value.trim() === '*' || value.trim().replace(/^W\//, '') === tag.replace(/^W\//, ''))) {
    return new Response(null, { status: 304, headers: response.headers });
  }
  return request.method === 'HEAD' ? new Response(null, response) : response;
}

export async function handleStatistikaV2(request: Request, env: Env, ctx: ExecutionContext, url: URL,
  deps: StatistikaV2Deps = {}): Promise<Response | null> {
  if (url.pathname !== STATISTIKA_V2_API && url.pathname !== CATALOGUE_API && url.pathname !== STATISTIKA_V2_USAGE_API
    && url.pathname !== STATISTIKA_V2_TODAY_PATH) return null;
  const respond = (response: Response) => withSecurityHeaders(finish(request, response), DATA_SECURITY_HEADERS);
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return respond(json({ error: 'method-not-allowed' }, 405, { ...CORS, allow: 'GET, HEAD' }));
  }
  if (await openRateLimited(env, 'statistika', request)) {
    return respond(json({ error: 'rate-limited' }, 429, { ...CORS, 'retry-after': '60' }));
  }

  const now = (deps.now ?? (() => new Date()))();
  const loadCatalogue = deps.catalogue ?? loadTransitCatalogue;
  if (url.pathname === CATALOGUE_API) {
    if (url.search) return respond(json({ error: 'unknown-parameter' }, 400, CORS));
    const { response } = await edgeCached(ctx, new Request(url.origin + CATALOGUE_API), async () => {
      try { return await reportResponse(transitCatalogueEnvelope(await loadCatalogue(env), now.getTime())); }
      catch (error) {
        logError('statistika-v2-catalogue-failed', error);
        return reportResponse(unavailableCatalogue(now.getTime()));
      }
    });
    return respond(response);
  }
  if (url.pathname === STATISTIKA_V2_USAGE_API) return respond(await usageResponse(env, ctx, url, now, deps));
  if (url.pathname === STATISTIKA_V2_TODAY_PATH) return respond(await todayResponse(env, ctx, url, now.getTime(), deps));

  let parsed: ReturnType<typeof parseTransitQuery>;
  try { parsed = parseTransitQuery(url, now); }
  catch (error) {
    if (!(error instanceof TransitQueryError)) throw error;
    return respond(json({ error: error.message }, 400, CORS));
  }
  const key = new Request(`${url.origin}${STATISTIKA_V2_API}?${parsed.cacheParams}&shape=${REPORT_SHAPE}`);
  const { response } = await edgeCached(ctx, key, async () => {
    try {
      const history = await (deps.history ?? readTransitHistory)(env, parsed.query);
      if (history.version !== STATISTIKA_V2) throw new Error('transit history: version mismatch');
      if (history.status === 'unavailable' && history.reasons.includes('query-too-large')) {
        return json({ error: 'query-too-large', message: 'Odaberi kraće razdoblje, stajalište, liniju ili raskrižje.' }, 422, CORS);
      }
      let rows = history.rows;
      const reasons = [...history.reasons];
      if (rows.length) {
        try { rows = namesFromCatalogue(rows, await loadCatalogue(env)); }
        catch { reasons.push('catalogue-names-unavailable'); }
      }
      return await reportResponse({
        version: STATISTIKA_V2, status: history.status, reasons, generatedAtMs: now.getTime(),
        collected: history.collected, completeness: history.completeness, activeProvenance: history.activeProvenance, rows,
        requested: parsed.query, window: parsed.window, selection: parsed.selection,
      });
    } catch (error) {
      logError('statistika-v2-history-failed', error);
      return reportResponse(emptyTransitReport(parsed, now.getTime(), 'unavailable', 'history-unavailable'));
    }
  });
  return respond(response);
}

function catalogueHasSelection(catalogue: Catalogue, selection: BoardingScope): boolean {
  const { mode, routeId, direction, proxy, platformId } = selection;
  return catalogue.routes.some((r) => r.id === routeId && r.mode === mode)
    && (catalogue.platforms.find((p) => p.id === platformId)?.routeDirections.some((d) =>
      d.routeId === routeId && d.direction === direction && d.proxy === proxy && d.terminalRole !== 'inbound'
      && d.pickupAllowed !== false && d.revenue !== false) ?? false);
}

async function todayResponse(env: Env, ctx: ExecutionContext, url: URL, nowMs: number, deps: StatistikaV2Deps): Promise<Response> {
  let parsed: ReturnType<typeof parseTransitToday>;
  try { parsed = parseTransitToday(url); }
  catch (error) {
    if (!(error instanceof TransitQueryError)) throw error;
    return json({ error: error.message }, 400, CORS);
  }
  const { selection, cacheParams } = parsed;
  const key = new Request(`${url.origin}${STATISTIKA_V2_TODAY_PATH}?${cacheParams}&minute=${Math.floor(nowMs / 60_000)}`);
  const { response } = await edgeCached(ctx, key, async () => {
    let body: PublicTransitToday;
    try {
      const catalogue = await (deps.catalogue ?? loadTransitCatalogue)(env);
      body = catalogueHasSelection(catalogue, selection)
        ? await (deps.today ?? readTransitToday)(env, selection, nowMs)
        : buildTransitToday(selection, nowMs, 'selection-unknown');
    } catch (error) {
      logError('statistika-v2-today-read-failed', error);
      body = buildTransitToday(selection, nowMs, 'history-unavailable');
    }
    const problems = publicTransitTodayProblems(body);
    if (problems.length) {
      logError('statistika-v2-today-invalid', new Error(problems.join('; ')));
      return json({ error: 'invalid-today-response' }, 500, CORS);
    }
    if (body.status === 'unavailable' && body.reasons.includes('history-unavailable'))
      return json(body, 503, { ...CORS, 'retry-after': '60' });
    return cachedStatsResponse(body, 60);
  });
  return response;
}

async function usageResponse(env: Env, ctx: ExecutionContext, url: URL, now: Date, deps: StatistikaV2Deps): Promise<Response> {
  const window = publicUsageWindow(url, now);
  if (window === null) return json({ error: 'invalid-usage-query' }, 400, CORS);
  // The key rotates at Zagreb midnight with the window itself.
  const key = new Request(`${url.origin}${STATISTIKA_V2_USAGE_API}?through=${window.throughDay}&days=${window.days}`);
  const { response } = await edgeCached(ctx, key, async () => {
    try {
      // MetricsDO builds the report next to the rows (worker/stats/serve.ts), for its own today's window.
      return await (deps.usage ?? forwardToMetrics)(env, new Request(`${url.origin}${STATISTIKA_V2_USAGE_API}?days=${window.days}`));
    } catch (error) {
      logError('statistika-v2-usage-failed', error);
      return reportResponse(unavailablePublicUsage(window, now.getTime()));
    }
  });
  return response;
}
