// What MetricsDO.fetch serves: everything that reads the counter store over
// HTTP. The Worker's routes (worker/routes/{stats,statistika,statistika-v2,admin}.ts)
// do the gates (Cloudflare Access for /stats* and /api/admin/*, the per-IP
// rate limit and the edge cache for the public paths) and forward here; this
// module answers inside the object, next to the rows, with none of the gates.
//
//   GET  /stats                     the operator page (worker/stats/page.ts): MetricsDO.summary
//                                   (totals, per-day and per-hour sums, coverage), the twin's live
//                                   tables, and the "Stanje sustava" evidence, each read allowed
//                                   to fail on its own into "nije dostupno": the transit health
//                                   contract (the same body GET /api/admin/transit/health answers),
//                                   the maintenance runner's R2 heartbeat, one ZET departure
//                                   shard's validUntil, and MetricsDO.observationHours.
//   GET  /stats/data.json           MetricsDO.page, page after page, streamed (streamRawJson).
//   GET  /stats/export.csv          the same pages as CSV (streamRawCsv).
//   GET  /stats/forecasts.json      the twin's forecast accuracy for ?mode=tram|bus.
//   GET  /api/statistika            the system report (worker/stats/public.ts): no person in it.
//   GET  /api/statistika/v2/usage   public page openings per surface (worker/stats/engagement.ts).
//   POST /api/admin/metrics/import  the old site's public page openings (worker/stats/legacy-import.ts).
//
// Public answers carry `x-kajima-ttl` (seconds) for the router's edge cache
// beside their own Cache-Control; the router strips it before the browser.
import type { ForecastAccuracy, ForecastMode } from '../../shared/forecast-measurement';
import { statistikaWindow, type LiveTables } from '../../shared/statistika';
import type { Env } from '../env';
import { twinStub, type TwinTables } from '../do/twin-do';
import { json } from '../http';
import { logError } from '../log';
import { EDGE_TTL_HEADER } from '../metrics';
import type { EngagementMeter } from '../metrics-do';
import type { MetricsRowKey, MetricsRowPage, MetricsSummary, MetricsTotalRow, ObservationRecord } from '../metrics-rows';
import { cacheControl } from '../open/http';
import { zagrebHour, zagrebWindow } from '../open/time';
import { CITY_PREFIX, readManifest } from '../city/catalogue';
import { MODULE_IDS } from '../feed/registry';
import { transitHealthResponse } from '../routes/transit-health';
import { buildPublicUsage, publicUsageWindow, unavailablePublicUsage, type UsageCells } from './engagement';
import { exportHeaders, streamRawCsv, streamRawJson, type ExportWindow } from './export';
import { LegacyImportError, readLegacyExport, type LegacyEngagementRow } from './legacy-import';
import { observationSince } from './observation';
import { parseMaintenance, parseTransitHealth, type DeparturesRead, type MaintenanceRead } from './ops';
import { DEFAULT_DAYS, MAX_DAYS, renderStatsPage, type OpsView } from './page';
import { PUBLIC_SYSTEM_EVENTS, buildPublicStats } from './public';
import { transitDigest } from './transit-timetable';
import { publicUsageReportProblems, type PublicUsageReport } from '../../shared/statistika-v2';

export const STATS_PATHS = ['/stats', '/stats/data.json', '/stats/export.csv', '/stats/forecasts.json'] as const;
export const STATISTIKA_API = '/api/statistika';
export const STATISTIKA_USAGE_API = '/api/statistika/v2/usage';
export const METRICS_IMPORT_API = '/api/admin/metrics/import';
export const STATISTIKA_TTL_SECONDS = 300;

/** The parts of MetricsDO the answers read: the object itself in production, a fake in tests. */
export interface MetricsSource {
  summary(sinceDay: string, untilDay: string): Promise<MetricsSummary>;
  page(sinceDay: string, untilDay: string, after: MetricsRowKey | null, limit?: number): Promise<MetricsRowPage>;
  observationHours(sinceDay: string, untilDay: string): Promise<ObservationRecord>;
  totals(sinceDay: string, events: readonly string[], byDay: boolean): Promise<MetricsTotalRow[]>;
  usageCells(sinceDay: string): Promise<UsageCells>;
  engagementMeter(): Promise<EngagementMeter>;
  importLegacy(rows: readonly LegacyEngagementRow[]): Promise<unknown>;
}

export interface ServeDeps {
  source: MetricsSource;
  /** The twin's live dwell and junction tables (F11). A twin that cannot answer leaves them empty rather than failing
   *  the page: /stats is where an operator goes when something is wrong with the twin. */
  loadTwin?: (env: Env) => Promise<TwinTables | null>;
  /** The transit health contract's answer (worker/routes/transit-health.ts). Null: no answer. */
  loadHealth?: (env: Env) => Promise<{ status: number; body: unknown } | null>;
  /** MAPS transit/maintenance/status.json. */
  loadMaintenance?: (env: Env) => Promise<MaintenanceRead>;
  /** The smallest ZET departure shard the catalogue names. */
  loadDepartures?: (env: Env, nowMs: number) => Promise<DeparturesRead>;
  loadForecastAccuracy?: (env: Env, mode: ForecastMode, sinceDay: string, untilDay: string) => Promise<ForecastAccuracy>;
  /** The twin's public live tables for /api/statistika; null when it does not answer. */
  loadLive?: (env: Env) => Promise<LiveTables | null>;
  now?: () => Date;
}

const NO_STORE = { 'cache-control': 'no-store', 'x-robots-tag': 'noindex' } as const;
const CORS = { 'access-control-allow-origin': '*' } as const;
const USAGE_CORS = { 'access-control-allow-origin': '*', 'access-control-expose-headers': 'etag' } as const;

/** The R2 key the maintenance runner writes its heartbeat to (scripts/transit-maintenance.py STATUS_KEY). */
export const MAINTENANCE_STATUS_KEY = 'transit/maintenance/status.json';
/** Larger than any heartbeat the runner writes; anything bigger is not one. */
const MAINTENANCE_MAX_BYTES = 16_384;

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

/** The health contract's own answer, so /stats judges exactly what the maintenance runner and the soak monitor read;
 *  a 503 still has its body. */
async function defaultLoadHealth(env: Env): Promise<{ status: number; body: unknown } | null> {
  const response = await transitHealthResponse(env);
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

async function defaultLoadLive(env: Env): Promise<LiveTables | null> {
  try {
    return await twinStub(env).publicLive();
  } catch (error) {
    logError('statistika-live-failed', error);
    return null;
  }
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

async function loadOps(env: Env, deps: ServeDeps, nowMs: number, since: string, today: string): Promise<OpsView> {
  const obsSince = observationSince(since, today);
  const [health, maintenance, departures, observation] = await Promise.all([
    settle('health', () => (deps.loadHealth ?? defaultLoadHealth)(env), null),
    settle<MaintenanceRead>('maintenance', () => (deps.loadMaintenance ?? defaultLoadMaintenance)(env), 'unreadable'),
    settle<DeparturesRead | null>('departures', () => (deps.loadDepartures ?? defaultLoadDepartures)(env, nowMs), null),
    settle<ObservationRecord | null>('observation', () => deps.source.observationHours(obsSince, today), null),
  ]);
  return { nowMs, health: parseTransitHealth(health), maintenance, departures, observation, observationSince: obsSince };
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

/** /stats and its exports. Every failure is the same 404 the gate answers, so a caller learns nothing. */
async function stats(request: Request, env: Env, url: URL, deps: ServeDeps): Promise<Response> {
  if (request.method !== 'GET') return notFound();
  if (!(STATS_PATHS as readonly string[]).includes(url.pathname)) return notFound();
  const now = (deps.now ?? (() => new Date()))();
  const days = clampDays(url.searchParams.get('days'));
  // Calendar days back from today's Zagreb date, never days x 24 h (DST).
  const { since, today } = zagrebWindow(now, days);
  const hour = zagrebHour(now);
  try {
    switch (url.pathname) {
      case '/stats': {
        const [summary, twin, ops, meter] = await Promise.all([
          deps.source.summary(since, today),
          (deps.loadTwin ?? defaultLoadTwin)(env),
          loadOps(env, deps, now.getTime(), since, today),
          settle<EngagementMeter | null>('engagement-meter', () => deps.source.engagementMeter(), null),
        ]);
        return new Response(renderStatsPage({ days, since, today, hour, summary, twin, ops, engagementMeter: meter }), {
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
        const pager = (after: MetricsRowKey | null) => deps.source.page(since, today, after);
        const window: ExportWindow = { days, since, today, generatedAt: now.toISOString(), provisional: { day: today, hour } };
        if (url.pathname === '/stats/data.json') {
          const body = await streamRawJson(pager, window, { onError: logStreamFailure });
          return new Response(body, { status: 200, headers: { 'content-type': 'application/json; charset=utf-8', ...NO_STORE } });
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

/** GET /api/statistika: the system counters and the tram model, for the window `dani`. */
async function systemReport(request: Request, env: Env, url: URL, deps: ServeDeps): Promise<Response> {
  if (request.method !== 'GET' && request.method !== 'HEAD') return json({ error: 'method-not-allowed' }, 405, { allow: 'GET, HEAD', ...CORS });
  const days = statistikaWindow(url.searchParams.get('dani'));
  const now = (deps.now ?? (() => new Date()))();
  const { since, today } = zagrebWindow(now, days);
  try {
    const [totals, tickDaily, live, forecasts] = await Promise.all([
      deps.source.totals(since, PUBLIC_SYSTEM_EVENTS, false),
      deps.source.totals(since, ['twin_tick'], true),
      (deps.loadLive ?? defaultLoadLive)(env),
      settle<ForecastAccuracy | null>(
        'tram-forecasts',
        () => (deps.loadForecastAccuracy ?? ((e, m, s, u) => twinStub(e).forecastAccuracy(m, s, u)))(env, 'tram', since, today),
        null,
      ),
    ]);
    const body = buildPublicStats({ days, since, today, now, systemTotals: totals, tickDaily, live, modules: ['zet-rt', ...MODULE_IDS] });
    body.system.tramForecastAccuracy = forecasts?.mode === 'tram' ? { ...forecasts, mode: 'tram' } : null;
    return json(body, 200, { 'cache-control': cacheControl(STATISTIKA_TTL_SECONDS), [EDGE_TTL_HEADER]: String(STATISTIKA_TTL_SECONDS), ...CORS });
  } catch (error) {
    logError('statistika-failed', error);
    return json({ error: 'unavailable' }, 503, { 'retry-after': '60', ...CORS });
  }
}

/** A usage report as JSON: an ETag over everything but the serialisation time, the edge TTL; 503 when unavailable. */
async function usageJson(body: PublicUsageReport): Promise<Response> {
  if (body.status === 'unavailable') return json(body, 503, { ...USAGE_CORS, 'retry-after': '60' });
  const etag = 'W/"' + (await transitDigest(new TextEncoder().encode(JSON.stringify({ ...body, generatedAtMs: 0 })))) + '"';
  return json(body, 200, {
    ...USAGE_CORS, etag, 'cache-control': cacheControl(STATISTIKA_TTL_SECONDS), [EDGE_TTL_HEADER]: String(STATISTIKA_TTL_SECONDS),
  });
}

/** GET /api/statistika/v2/usage?days=7|30|90: completed Zagreb days of public page openings per surface. */
async function usageReport(request: Request, url: URL, deps: ServeDeps): Promise<Response> {
  if (request.method !== 'GET' && request.method !== 'HEAD') return json({ error: 'method-not-allowed' }, 405, { allow: 'GET, HEAD', ...USAGE_CORS });
  const now = (deps.now ?? (() => new Date()))();
  const window = publicUsageWindow(url, now);
  if (window === null) return json({ error: 'invalid-usage-query' }, 400, USAGE_CORS);
  let body: PublicUsageReport;
  try {
    body = buildPublicUsage(await deps.source.usageCells(window.fromDay), window, now.getTime());
  } catch (error) {
    logError('statistika-v2-usage-failed', error);
    body = unavailablePublicUsage(window, now.getTime());
  }
  const problems = publicUsageReportProblems(body);
  if (problems.length) {
    logError('statistika-v2-usage-invalid', new Error(problems.join('; ')));
    body = unavailablePublicUsage(window, now.getTime());
  }
  return usageJson(body);
}

/** POST /api/admin/metrics/import: the body is an old /stats/data.json, streamed. */
async function legacyImport(request: Request, deps: ServeDeps): Promise<Response> {
  if (request.method !== 'POST') return json({ error: 'method-not-allowed' }, 405, { allow: 'POST', ...NO_STORE });
  let rows: LegacyEngagementRow[];
  let skipped: number;
  try {
    ({ rows, skipped } = await readLegacyExport(request.body));
  } catch (error) {
    if (error instanceof LegacyImportError) return json({ error: error.message }, 400, NO_STORE);
    throw error;
  }
  const result = await deps.source.importLegacy(rows);
  return json({ ...(result as object), skipped }, 200, NO_STORE);
}

/** MetricsDO.fetch's answer for one forwarded request; unknown paths are the same 404 as /stats's. */
export async function serveMetrics(request: Request, env: Env, deps: ServeDeps): Promise<Response> {
  const url = new URL(request.url);
  try {
    if (url.pathname === '/stats' || url.pathname.startsWith('/stats/')) return await stats(request, env, url, deps);
    if (url.pathname === STATISTIKA_API) return await systemReport(request, env, url, deps);
    if (url.pathname === STATISTIKA_USAGE_API) return await usageReport(request, url, deps);
    if (url.pathname === METRICS_IMPORT_API) return await legacyImport(request, deps);
  } catch (error) {
    logError('metrics-fetch-failed', error, { path: url.pathname });
    return json({ error: 'unavailable' }, 503, { 'retry-after': '60', ...NO_STORE });
  }
  return notFound();
}
