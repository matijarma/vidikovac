// /stats: the operator surface over MetricsDO. TWO GATES, both required, as in
// psdlat's stats.ts: Cloudflare Access in front of the route, and Area B's
// verifyAccess re-checking the injected JWT in full inside the Worker. Every
// failure mode (verifier says no, non-GET, unknown path, storage error) is the
// same `404 {"error":"not-found"}`, so an unauthenticated caller cannot learn
// that the route exists.
//
// What each path reads, none of it capped:
//   /stats              MetricsDO.summary: totals, per-day and per-hour sums, coverage;
//                       and, for the "Stanje sustava" section (worker/stats/ops.ts),
//                       read-only and each allowed to fail on its own into "nije
//                       dostupno": GET /api/admin/transit/health answered in
//                       process by the admin route itself (same Access JWT, so
//                       the same body the maintenance runner and the soak
//                       monitor read), the maintenance runner's R2 heartbeat
//                       (MAPS transit/maintenance/status.json), one ZET
//                       departure shard's validUntil (what the boards serve),
//                       and MetricsDO.observationHours (observation gaps).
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
import { verifyAccess } from '../access';
import { STATS_SECURITY_HEADERS, withSecurityHeaders } from '../security-headers';
import { cityCsvFromCells, exportHeaders, streamRawCsv, streamRawJson, type CityRow, type ExportWindow } from '../stats/export';
import { DEFAULT_DAYS, MAX_DAYS, renderStatsPage, type OpsView } from '../stats/page';
import { parseMaintenance, parseTransitHealth, type DeparturesRead, type MaintenanceRead } from '../stats/ops';
import { observationSince } from '../stats/observation';
import type { ObservationRecord } from '../metrics-rows';
import { CITY_PREFIX, readManifest } from '../city/catalogue';
import { handleAuthorizedAdmin } from './admin';

export const STATS_PATHS = ['/stats', '/stats/data.json', '/stats/export.csv', '/stats/grad.csv', '/stats/forecasts.json'] as const;
type StatsPath = (typeof STATS_PATHS)[number];

export interface StatsDeps {
  /** Test seam; production uses worker/access.ts. */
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
  /** Test seam; production answers GET /api/admin/transit/health in process
   *  (handleAdmin, with this request's own Access headers). Null: no answer. */
  loadHealth?: (env: Env, request: Request, ctx: ExecutionContext) => Promise<{ status: number; body: unknown } | null>;
  /** Test seam; production reads MAPS transit/maintenance/status.json. */
  loadMaintenance?: (env: Env) => Promise<MaintenanceRead>;
  /** Test seam; production reads the smallest ZET departure shard the catalogue names. */
  loadDepartures?: (env: Env, nowMs: number) => Promise<DeparturesRead>;
  /** Test seam; production asks the MetricsDO singleton for observationHours(since, until). */
  loadObservation?: (env: Env, sinceDay: string, untilDay: string) => Promise<ObservationRecord>;
  loadForecastAccuracy?: (env: Env, mode: ForecastMode, sinceDay: string, untilDay: string) => Promise<ForecastAccuracy>;
  now?: () => Date;
}

/** The R2 key the maintenance runner writes its heartbeat to (scripts/transit-maintenance.py STATUS_KEY). */
export const MAINTENANCE_STATUS_KEY = 'transit/maintenance/status.json';
/** Larger than any heartbeat the runner writes; anything bigger is not one. */
const MAINTENANCE_MAX_BYTES = 16_384;
const HEALTH_PATH = '/api/admin/transit/health';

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

/** The health endpoint's own answer, so /stats judges exactly what the
 *  maintenance runner and the soak monitor read; a 503 still has its body.
 *  Only after this page's own Access check (handleStats verifies first). */
async function defaultLoadHealth(env: Env, request: Request, _ctx: ExecutionContext): Promise<{ status: number; body: unknown } | null> {
  const url = new URL(HEALTH_PATH, request.url);
  const response = await handleAuthorizedAdmin(new Request(url, { method: 'GET' }), env, url);
  return { status: response.status, body: await response.json().catch(() => null) };
}

async function defaultLoadMaintenance(env: Env): Promise<MaintenanceRead> {
  if (!env.MAPS) return 'unreadable';
  const object = await env.MAPS.get(MAINTENANCE_STATUS_KEY);
  if (object === null) return 'absent';
  if (object.size > MAINTENANCE_MAX_BYTES) return 'malformed';
  const raw = await object.text();
  try {
    return parseMaintenance(JSON.parse(raw));
  } catch {
    return 'malformed';
  }
}

/** One chunk of the city catalogue, as worker/routes/city.ts serves it: R2 first, then the deployed bootstrap copy. */
async function readChunk(env: Env, hash: string): Promise<string | null> {
  const stored = await env.MAPS?.get(`${CITY_PREFIX}chunks/${hash}.json`);
  if (stored) return await stored.text();
  const response = await env.ASSETS.fetch(new Request(`https://catalogue.internal/data/city/chunks/${hash}.json`));
  return response.ok ? await response.text() : null;
}

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const text = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 && v.length <= 64 ? v : null);

/** Every ZET shard states the same validUntil (worker/city/schedules.ts), so the smallest one answers for all. */
async function defaultLoadDepartures(env: Env, nowMs: number): Promise<DeparturesRead> {
  const manifest = await readManifest(env);
  const source = manifest.sources.find((s) => s.id === 'zet-schedule');
  if (!source) return { kind: 'no-source', readAtMs: nowMs };
  const shards = source.chunks.filter((c) => typeof c.part === 'string');
  if (shards.length === 0) return { kind: 'no-shards', readAtMs: nowMs };
  const smallest = shards.reduce((a, b) => (b.bytes < a.bytes ? b : a));
  const body = await readChunk(env, smallest.hash);
  if (body === null) return { kind: 'unreadable', readAtMs: nowMs };
  const part = JSON.parse(body) as { generatedAt?: unknown; days?: unknown; validUntil?: unknown };
  const days = Array.isArray(part.days) ? part.days.filter((d): d is string => typeof d === 'string' && DAY_RE.test(d)) : [];
  return {
    kind: 'read',
    readAtMs: nowMs,
    sourceStatus: source.status,
    fetchedAt: text(source.fetchedAt),
    generatedAt: text(part.generatedAt),
    firstDay: days[0] ?? null,
    lastDay: days[days.length - 1] ?? null,
    validUntil: text(part.validUntil),
  };
}

async function defaultLoadObservation(env: Env, sinceDay: string, untilDay: string): Promise<ObservationRecord> {
  return await metrics(env).observationHours(sinceDay, untilDay);
}

/** Runs one evidence read; a failure is logged and becomes the given fallback, never a failed page. */
async function settle<T>(what: string, read: () => Promise<T>, fallback: T): Promise<T> {
  try {
    return await read();
  } catch (error) {
    console.error(`[vidikovac] stats-${what}-failed ${describe(error)}`);
    return fallback;
  }
}

async function loadOps(request: Request, env: Env, ctx: ExecutionContext, deps: StatsDeps, nowMs: number, since: string, today: string): Promise<OpsView> {
  const obsSince = observationSince(since, today);
  const [health, maintenance, departures, observation] = await Promise.all([
    settle('health', () => (deps.loadHealth ?? defaultLoadHealth)(env, request, ctx), null),
    settle<MaintenanceRead>('maintenance', () => (deps.loadMaintenance ?? defaultLoadMaintenance)(env), 'unreadable'),
    settle<DeparturesRead | null>('departures', () => (deps.loadDepartures ?? defaultLoadDepartures)(env, nowMs), null),
    settle<ObservationRecord | null>('observation', () => (deps.loadObservation ?? defaultLoadObservation)(env, obsSince, today), null),
  ]);
  return { nowMs, health: parseTransitHealth(health), maintenance, departures, observation, observationSince: obsSince };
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
  ctx: ExecutionContext,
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
        const [summary, twin, ops] = await Promise.all([
          (deps.loadSummary ?? defaultLoadSummary)(env, since, today),
          (deps.loadTwin ?? defaultLoadTwin)(env),
          loadOps(request, env, ctx, deps, now.getTime(), since, today),
        ]);
        return new Response(renderStatsPage({ days, since, today, hour, summary, twin, ops }), {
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
