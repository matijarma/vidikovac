import type { Env } from '../env';
import { canonicalHistoryDay } from '../launch-state';
import { addCivilDays } from '../open/time';
import { STATISTIKA_V2, type PublicTransitReport, type PublicUsageReport, type TransitCatalogueEnvelope, type TransitReportEnvelope,
  type TransitReportQuery, type TransitReportRow } from '../../shared/statistika-v2';
import { publicTransitTodayProblems, type PublicTransitToday } from '../../shared/statistika-v2-today';
import type { BoardingScope } from '../../shared/transit-observations';
import type { HistoryCell } from '../../shared/motion/transit-history';
import { historyStub } from '../do/history-do';
import { json } from '../http';
import { logError } from '../log';
import { cacheControl } from '../open/http';
import { loadTransitCatalogue } from '../stats/transit-catalogue';
import { emptyTransitReport, parseTransitQuery, TransitQueryError } from '../stats/transit-query';
import { buildTransitToday, parseTransitToday, transitTodayCivilWindow } from '../stats/transit-today';
import { transitDigest } from '../stats/transit-timetable';
import { historyMonths, zagrebMidnight } from './history-batch';
import { HISTORY_TODAY_FLOOR_MONTH, type HistoryTodayQuery, type readHistoryToday } from './history-today';
import { buildTransitReport, type TransitNames } from './transit-report';
import { validateHistoryQuery } from './transit-history-store';

export const TRANSIT_REPORT_TTL_SECONDS = 300;
export const TRANSIT_TODAY_TTL_SECONDS = 60;
/** Seconds the router may keep a Durable Object response at the edge (docs/rework-2026-12-plan/W2.md, L7). */
export const EDGE_TTL_HEADER = 'x-kajima-ttl';
export const STATISTIKA_CORS = { 'access-control-allow-origin': '*', 'access-control-expose-headers': 'etag' };
type Catalogue = Awaited<ReturnType<typeof loadTransitCatalogue>>;

type MonthRead = { cells: HistoryCell[]; collected: { fromMs: number | null; toMs: number | null; persistedThroughMs: number | null } };
/** The month objects as seen from a reader; the month object serving a request reads itself directly. */
export interface HistoryMonths {
  read(month: string, query: TransitReportQuery): Promise<MonthRead>;
  today(month: string, query: HistoryTodayQuery): Promise<ReturnType<typeof readHistoryToday>>;
  todayThrough(month: string): Promise<number | null>;
  todayObservedSince(floorMonth: string, month: string): Promise<number | null>;
}
export function historyMonthsOf(env: Pick<Env, 'HISTORY_DO'>): HistoryMonths {
  return {
    read: (month, query) => historyStub(env, month).read(query) as Promise<MonthRead>,
    today: (month, query) => historyStub(env, month).today(query),
    todayThrough: (month) => historyStub(env, month).todayThrough(),
    todayObservedSince: (floorMonth, month) => historyStub(env, floorMonth).todayObservedSince(month),
  };
}

/** F's deps.history adapter. Fanout is at most four service-month objects for a 90-day selection. */
export async function readTransitHistory(
  env: Pick<Env, 'HISTORY_DO'>,
  query: TransitReportQuery,
  nowMs = Date.now(),
  names: TransitNames = { platform: (id) => id, crossing: (id) => id, approach: (id) => id },
  months: HistoryMonths = historyMonthsOf(env),
): Promise<TransitReportEnvelope> {
  validateHistoryQuery(query);
  const results = await Promise.all(historyMonths(query.fromMs, query.toMs).map((month) => months.read(month, query)));
  const min = (values: (number | null)[]) => {
    const n = values.filter((v): v is number => v !== null);
    return n.length ? Math.min(...n) : null;
  };
  const max = (values: (number | null)[]) => {
    const n = values.filter((v): v is number => v !== null);
    return n.length ? Math.max(...n) : null;
  };
  return buildTransitReport(
    results.flatMap((r) => r.cells),
    query,
    nowMs,
    {
      fromMs: min(results.map((r) => r.collected.fromMs)),
      toMs: max(results.map((r) => r.collected.toMs)),
      persistedThroughMs: max(results.map((r) => r.collected.persistedThroughMs)),
    },
    names,
  );
}

export async function readTransitToday(env: Pick<Env, 'HISTORY_DO'>, selection: BoardingScope, nowMs: number,
  months: HistoryMonths = historyMonthsOf(env)) {
  const { month, previousMonth, fromMs } = transitTodayCivilWindow(nowMs);
  // Monthly storage is partitioned by Zagreb date. The last source watermark
  // can still be in the preceding shard at the start of a new month.
  const previousThroughMs = previousMonth ? await months.todayThrough(previousMonth) : null;
  const day = await months.today(month, { selection, fromMs, nowMs, previousThroughMs });
  // Look up the start after the daily read so the first delivery cannot leave
  // observed passages in a response that still says observation has not begun.
  const observedSinceMs = month < HISTORY_TODAY_FLOOR_MONTH ? null : await months.todayObservedSince(HISTORY_TODAY_FLOOR_MONTH, month);
  return buildTransitToday(selection, nowMs, { ...day, observedSinceMs });
}

// ---- finished responses: the month object's fetch(), and the route when a test injects its readers ----

export interface HistoryResponseDeps {
  history?: (env: Env, query: TransitReportQuery) => Promise<TransitReportEnvelope>;
  today?: (env: Env, selection: BoardingScope, nowMs: number) => Promise<PublicTransitToday>;
  catalogue?: (env: Env) => Promise<Catalogue>;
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

export async function cachedStatsResponse(body: { generatedAtMs: number }, ttlSeconds: number): Promise<Response> {
  // generatedAtMs describes serialization time; a new serialization with the
  // same material data can revalidate the client's existing representation.
  const etag = 'W/"' + await transitDigest(new TextEncoder().encode(JSON.stringify({ ...body, generatedAtMs: 0 }))) + '"';
  return json(body, 200, { ...STATISTIKA_CORS, etag, 'cache-control': cacheControl(ttlSeconds), [EDGE_TTL_HEADER]: String(ttlSeconds) });
}

export async function reportResponse(body: PublicTransitReport | TransitCatalogueEnvelope | PublicUsageReport): Promise<Response> {
  if (body.status === 'unavailable') return json(body, 503, { ...STATISTIKA_CORS, 'retry-after': '60' });
  return cachedStatsResponse(body, TRANSIT_REPORT_TTL_SECONDS);
}

/** GET /api/statistika/v2: the public transit report. */
export async function transitReportResponse(env: Env, url: URL, now: Date, deps: HistoryResponseDeps & { months?: HistoryMonths } = {}): Promise<Response> {
  let parsed: ReturnType<typeof parseTransitQuery>;
  try { parsed = parseTransitQuery(url, now); }
  catch (error) {
    if (!(error instanceof TransitQueryError)) throw error;
    return json({ error: error.message }, 400, STATISTIKA_CORS);
  }
  try {
    const history = await (deps.history ?? ((e, q) => readTransitHistory(e, q, now.getTime(), undefined, deps.months)))(env, parsed.query);
    if (history.version !== STATISTIKA_V2) throw new Error('transit history: version mismatch');
    if (history.status === 'unavailable' && history.reasons.includes('query-too-large')) {
      return json({ error: 'query-too-large', message: 'Odaberi kraće razdoblje, stajalište, liniju ili raskrižje.' }, 422, STATISTIKA_CORS);
    }
    let rows = history.rows;
    const reasons = [...history.reasons];
    if (rows.length) {
      try { rows = namesFromCatalogue(rows, await (deps.catalogue ?? loadTransitCatalogue)(env)); }
      catch { reasons.push('catalogue-names-unavailable'); }
    }
    const boundary = canonicalHistoryDay(env);
    const partialCollectionDays: string[] = [];
    if (boundary !== null && boundary >= parsed.window.fromDay && boundary <= parsed.window.throughDay) {
      const from = zagrebMidnight(boundary), to = zagrebMidnight(addCivilDays(boundary, 1));
      if (parsed.window.windows.some(window => window.fromMs < to && window.toMs > from)) partialCollectionDays.push(boundary);
    }
    return await reportResponse({
      ...(partialCollectionDays.length ? { partialCollectionDays } : {}),
      version: STATISTIKA_V2, status: history.status, reasons, generatedAtMs: now.getTime(),
      collected: history.collected, completeness: history.completeness, activeProvenance: history.activeProvenance, rows,
      requested: parsed.query, window: parsed.window, selection: parsed.selection,
    });
  } catch (error) {
    logError('statistika-v2-history-failed', error);
    return reportResponse(emptyTransitReport(parsed, now.getTime(), 'unavailable', 'history-unavailable'));
  }
}

function catalogueHasSelection(catalogue: Catalogue, selection: BoardingScope): boolean {
  const { mode, routeId, direction, proxy, platformId } = selection;
  return catalogue.routes.some((r) => r.id === routeId && r.mode === mode)
    && (catalogue.platforms.find((p) => p.id === platformId)?.routeDirections.some((d) =>
      d.routeId === routeId && d.direction === direction && d.proxy === proxy && d.terminalRole !== 'inbound'
      && d.pickupAllowed !== false && d.revenue !== false) ?? false);
}

/** GET /api/statistika/v2/today: one boarding scope's day so far, as delivered (up to 15 minutes behind). */
export async function transitTodayResponse(env: Env, url: URL, nowMs: number, deps: HistoryResponseDeps & { months?: HistoryMonths } = {}): Promise<Response> {
  let parsed: ReturnType<typeof parseTransitToday>;
  try { parsed = parseTransitToday(url); }
  catch (error) {
    if (!(error instanceof TransitQueryError)) throw error;
    return json({ error: error.message }, 400, STATISTIKA_CORS);
  }
  const { selection } = parsed;
  let body: PublicTransitToday;
  try {
    const catalogue = await (deps.catalogue ?? loadTransitCatalogue)(env);
    body = catalogueHasSelection(catalogue, selection)
      ? await (deps.today ?? ((e, s, at) => readTransitToday(e, s, at, deps.months)))(env, selection, nowMs)
      : buildTransitToday(selection, nowMs, 'selection-unknown');
  } catch (error) {
    logError('statistika-v2-today-read-failed', error);
    body = buildTransitToday(selection, nowMs, 'history-unavailable');
  }
  // Imported history keeps its original observation start. The new collection boundary is separate,
  // otherwise the page would compare a partial launch day against a timetable counted from midnight.
  if (body.serviceDate === canonicalHistoryDay(env)) body = { ...body, partialCollection: true };
  const problems = publicTransitTodayProblems(body);
  if (problems.length) {
    logError('statistika-v2-today-invalid', new Error(problems.join('; ')));
    return json({ error: 'invalid-today-response' }, 500, STATISTIKA_CORS);
  }
  if (body.status === 'unavailable' && body.reasons.includes('history-unavailable'))
    return json(body, 503, { ...STATISTIKA_CORS, 'retry-after': '60' });
  return cachedStatsResponse(body, TRANSIT_TODAY_TTL_SECONDS);
}
