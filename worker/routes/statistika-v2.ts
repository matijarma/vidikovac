import { STATISTIKA_V2, type TransitCatalogueEnvelope, type TransitReportEnvelope, type TransitReportQuery } from '../../shared/statistika-v2';
import { STATISTIKA_V2_TODAY_PATH, type PublicTransitToday } from '../../shared/statistika-v2-today';
import type { BoardingScope } from '../../shared/transit-observations';
import type { Env } from '../env';
import { historyStub } from '../do/history-do';
import { EDGE_TTL_HEADER, reportResponse, STATISTIKA_CORS, transitReportResponse, transitTodayResponse } from '../twin/history-reader';
import { json } from '../http';
import { logError } from '../log';
import { metricsStub } from '../metrics';
import { edgeCached, openRateLimited } from '../open/http';
import { DATA_SECURITY_HEADERS, withSecurityHeaders } from '../security-headers';
import { buildPublicUsage, publicUsageWindow, unavailablePublicUsage, type EngagementCells } from '../stats/engagement';
import { loadTransitCatalogue, transitCatalogueEnvelope } from '../stats/transit-catalogue';
import { emptyTransitReport, parseTransitQuery, TransitQueryError } from '../stats/transit-query';
import { buildTransitToday, parseTransitToday, transitTodayCivilWindow } from '../stats/transit-today';

export const STATISTIKA_V2_API = '/api/statistika/v2';
const CATALOGUE_API = STATISTIKA_V2_API + '/catalogue';
export const STATISTIKA_V2_USAGE_API = STATISTIKA_V2_API + '/usage';
export { TRANSIT_REPORT_TTL_SECONDS } from '../twin/history-reader';
/** Edge cache namespace of the report's shape: a deployment that adds report
 * fields never serves a body cached by the previous one. */
const REPORT_SHAPE = 'x3a';
const CORS = STATISTIKA_CORS;
type Catalogue = Awaited<ReturnType<typeof loadTransitCatalogue>>;

export interface StatistikaV2Deps {
  now?: () => Date;
  history?: (env: Env, query: TransitReportQuery) => Promise<TransitReportEnvelope>;
  today?: (env: Env, selection: BoardingScope, nowMs: number) => Promise<PublicTransitToday>;
  catalogue?: (env: Env) => Promise<Catalogue>;
  /** The engagement cells folded per cohort on or after sinceDay (MetricsDO.engagementCells). */
  usage?: (env: Env, sinceDay: string) => Promise<EngagementCells>;
}

function unavailableCatalogue(nowMs: number): TransitCatalogueEnvelope {
  return { version: STATISTIKA_V2, status: 'unavailable', reasons: ['catalogue-unavailable'], generatedAtMs: nowMs,
    catalogueVersion: null, releaseId: null, platforms: [], routes: [], crossings: [] };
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
  const respond = (response: Response) => {
    // The router contract's edge TTL header never reaches the browser.
    if (response.headers.has(EDGE_TTL_HEADER)) {
      response = new Response(response.body, response);
      response.headers.delete(EDGE_TTL_HEADER);
    }
    return withSecurityHeaders(finish(request, response), DATA_SECURITY_HEADERS);
  };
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
    // The month object builds the finished report (HistoryDO.fetch). Injected readers build it here.
    if (!injected(deps)) return historyFetch(env, url, now.getTime(),
      () => reportResponse(emptyTransitReport(parsed, now.getTime(), 'unavailable', 'history-unavailable')));
    return transitReportResponse(env, url, now, { history: deps.history, catalogue: deps.catalogue });
  });
  return respond(response);
}

/** Tests inject readers, a catalogue or a clock; production passes none and forwards to the month object. */
function injected(deps: StatistikaV2Deps): boolean {
  return Object.values(deps).some((value) => value !== undefined);
}

/** One call to the current Zagreb month's HistoryDO; a failed call answers like an unavailable history. */
async function historyFetch(env: Env, url: URL, nowMs: number, unavailable: () => Promise<Response> | Response): Promise<Response> {
  try {
    return await historyStub(env, transitTodayCivilWindow(nowMs).month).fetch(new Request(url.toString()));
  } catch (error) {
    logError('statistika-v2-history-fetch-failed', error);
    return unavailable();
  }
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
    if (!injected(deps)) return historyFetch(env, url, nowMs,
      () => json(buildTransitToday(selection, nowMs, 'history-unavailable'), 503, { ...CORS, 'retry-after': '60' }));
    return transitTodayResponse(env, url, nowMs, { today: deps.today, catalogue: deps.catalogue });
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
      const cells = await (deps.usage ?? ((e, since) => metricsStub(e).engagementCells(since)))(env, window.fromDay);
      return await reportResponse(buildPublicUsage(cells, window, now.getTime()));
    } catch (error) {
      logError('statistika-v2-usage-failed', error);
      return reportResponse(unavailablePublicUsage(window, now.getTime()));
    }
  });
  return response;
}
