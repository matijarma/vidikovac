// /stats: the operator surface over MetricsDO. TWO GATES, both required, as in
// psdlat's stats.ts: Cloudflare Access in front of the route, and Area B's
// verifyAccess re-checking the injected JWT in full inside the Worker. Every
// failure mode (verifier says no, non-GET, unknown path, storage error) is the
// same `404 {"error":"not-found"}`, so an unauthenticated caller cannot learn
// that the route exists.
//
// What each path reads, none of it capped:
//   /stats              MetricsDO.summary: totals, per-day and per-hour sums, coverage.
//   /stats/data.json    MetricsDO.page, page after page, streamed (streamRawJson).
//   /stats/export.csv   the same pages as CSV (streamRawCsv).
//   /stats/grad.csv     MetricsDO.publicCells().city: the City fold over every
//                       row of the window, written as folded (cityCsvFromCells).
// A stream reads its first page before the response exists, so a store that
// cannot answer is still the 404; a failure after that cuts the stream off.
import type { ForecastAccuracy, ForecastMode } from '../../shared/forecast-measurement';
import type { Env } from '../env';
import type { TwinTables } from '../do/twin-do';
import { twinStub } from '../do/twin-do';
import { EXPORT_PAGE_ROWS, METRICS_DO_NAME, type MetricsDO } from '../metrics-do';
import type { MetricsRowKey, MetricsRowPage, MetricsSummary } from '../metrics-rows';
import { zagrebHour, zagrebWindow } from '../open/time';
import { verifyAccess } from '../pairing/access';
import { STATS_SECURITY_HEADERS, withSecurityHeaders } from '../security-headers';
import { cityCsvFromCells, exportHeaders, streamRawCsv, streamRawJson, type CityRow, type ExportWindow } from '../stats/export';
import { DEFAULT_DAYS, MAX_DAYS, renderStatsPage } from '../stats/page';

export const STATS_PATHS = ['/stats', '/stats/data.json', '/stats/export.csv', '/stats/grad.csv', '/stats/forecasts.json'] as const;
type StatsPath = (typeof STATS_PATHS)[number];

export interface StatsDeps {
  /** Test seam; production uses worker/pairing/access.ts. */
  verify?: (env: Env, request: Request) => Promise<boolean>;
  /** Test seam; production asks the MetricsDO singleton for summary(since, until). */
  loadSummary?: (env: Env, sinceDay: string, untilDay: string) => Promise<MetricsSummary>;
  /** Test seam; production asks the MetricsDO singleton for page(since, until, after). */
  loadPage?: (env: Env, sinceDay: string, untilDay: string, after: MetricsRowKey | null) => Promise<MetricsRowPage>;
  /** Test seam; production asks the MetricsDO singleton for publicCells(since).city:
   *  the City fold, already done where the rows live. */
  loadCityCells?: (env: Env, sinceDay: string) => Promise<CityRow[]>;
  /** Test seam; production asks the twin for its live dwell and junction
   *  tables (F11). A twin that cannot answer leaves the tables empty rather
   *  than failing the page: /stats is where an operator goes when something
   *  is wrong with the twin. */
  loadTwin?: (env: Env) => Promise<TwinTables | null>;
  loadForecastAccuracy?: (env: Env, mode: ForecastMode, sinceDay: string, untilDay: string) => Promise<ForecastAccuracy>;
  now?: () => Date;
}

const NO_STORE = { 'cache-control': 'no-store', 'x-robots-tag': 'noindex' } as const;

function notFound(): Response {
  return new Response(JSON.stringify({ error: 'not-found' }), {
    status: 404,
    headers: { 'content-type': 'application/json; charset=utf-8', ...NO_STORE },
  });
}

function clampDays(raw: string | null): number {
  const parsed = Number.parseInt(raw ?? '', 10);
  if (!Number.isFinite(parsed)) return DEFAULT_DAYS;
  return Math.min(MAX_DAYS, Math.max(1, parsed));
}

function describe(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : 'unknown-error';
}

async function defaultLoadTwin(env: Env): Promise<TwinTables | null> {
  try {
    return await twinStub(env).tables();
  } catch (error) {
    console.error(`[vidikovac] stats-twin-tables-failed ${describe(error)}`);
    return null;
  }
}

function metrics(env: Env): DurableObjectStub<MetricsDO> {
  const namespace = env.METRICS_DO as unknown as DurableObjectNamespace<MetricsDO>;
  return namespace.get(namespace.idFromName(METRICS_DO_NAME));
}

async function defaultLoadSummary(env: Env, sinceDay: string, untilDay: string): Promise<MetricsSummary> {
  return await metrics(env).summary(sinceDay, untilDay);
}

async function defaultLoadPage(env: Env, sinceDay: string, untilDay: string, after: MetricsRowKey | null): Promise<MetricsRowPage> {
  return await metrics(env).page(sinceDay, untilDay, after, EXPORT_PAGE_ROWS);
}

async function defaultLoadCityCells(env: Env, sinceDay: string): Promise<CityRow[]> {
  return (await metrics(env).publicCells(sinceDay)).city;
}

function isStatsPath(path: string): path is StatsPath {
  return (STATS_PATHS as readonly string[]).includes(path);
}

function attachment(body: BodyInit, filename: string, extra: Record<string, string> = {}): Response {
  return new Response(body, {
    status: 200,
    headers: {
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition': `attachment; filename="${filename}"`,
      ...extra,
      ...NO_STORE,
    },
  });
}

function logStreamFailure(error: unknown): void {
  console.error(`[vidikovac] stats-export-stream-failed ${describe(error)}`);
}

async function handleStatsInner(
  request: Request,
  env: Env,
  _ctx: ExecutionContext,
  url: URL,
  deps: StatsDeps = {},
): Promise<Response | null> {
  if (url.pathname !== '/stats' && !url.pathname.startsWith('/stats/')) return null;

  const verify = deps.verify ?? verifyAccess;
  if (!(await verify(env, request))) return notFound();
  if (request.method !== 'GET') return notFound();
  if (!isStatsPath(url.pathname)) return notFound();

  const now = (deps.now ?? (() => new Date()))();
  const days = clampDays(url.searchParams.get('days'));
  // Calendar days back from today's Zagreb date, never days x 24 h (DST).
  const { since, today } = zagrebWindow(now, days);
  const hour = zagrebHour(now);

  try {
    switch (url.pathname) {
      case '/stats/grad.csv': {
        const cells = await (deps.loadCityCells ?? defaultLoadCityCells)(env, since);
        return attachment(cityCsvFromCells(cells), `vidikovac-grad-${since}-${today}.csv`);
      }
      case '/stats': {
        const [summary, twin] = await Promise.all([
          (deps.loadSummary ?? defaultLoadSummary)(env, since, today),
          (deps.loadTwin ?? defaultLoadTwin)(env),
        ]);
        return new Response(renderStatsPage({ days, since, today, hour, summary, twin }), {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8', 'content-language': 'hr', ...NO_STORE },
        });
      }
      case '/stats/forecasts.json': {
        const mode = url.searchParams.get('mode') ?? 'tram';
        if (mode !== 'tram' && mode !== 'bus') return notFound();
        const load = deps.loadForecastAccuracy ?? ((e, m, sinceDay, untilDay) => twinStub(e).forecastAccuracy(m, sinceDay, untilDay));
        const accuracy = await load(env, mode, since, today);
        return new Response(JSON.stringify(accuracy), {
          status: 200, headers: { 'content-type': 'application/json; charset=utf-8', ...NO_STORE },
        });
      }
      case '/stats/data.json':
      case '/stats/export.csv': {
        const loadPage = deps.loadPage ?? defaultLoadPage;
        const pager = (after: MetricsRowKey | null) => loadPage(env, since, today, after);
        const window: ExportWindow = { days, since, today, generatedAt: now.toISOString(), provisional: { day: today, hour } };
        if (url.pathname === '/stats/data.json') {
          const body = await streamRawJson(pager, window, { onError: logStreamFailure });
          return new Response(body, {
            status: 200,
            headers: { 'content-type': 'application/json; charset=utf-8', ...NO_STORE },
          });
        }
        const body = await streamRawCsv(pager, { onError: logStreamFailure });
        return attachment(body, `vidikovac-brojaci-${since}-${today}.csv`, exportHeaders(window));
      }
    }
  } catch (error) {
    console.error(`[vidikovac] stats-render-failed ${describe(error)}`);
  }
  return notFound();
}

/** Every response under /stats, the fail-closed 404 included, carries STATS_SECURITY_HEADERS. */
export async function handleStats(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  url: URL,
  deps: StatsDeps = {},
): Promise<Response | null> {
  const response = await handleStatsInner(request, env, ctx, url, deps);
  return response === null ? null : withSecurityHeaders(response, STATS_SECURITY_HEADERS);
}
