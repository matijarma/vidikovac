// The page's four reads (catalogue, period report, today so far, next
// departures), plus the two usage reports (v1 sessions, v2 page openings).
// Every read is bounded (a timeout on top of the caller's own abort), checks
// the wire version, and is cached only after it succeeded and only for its own
// lifetime: the catalogue and a historical report for five minutes, today's
// view for thirty seconds (it refreshes every minute), the next departures for
// five seconds. A failed or aborted read leaves nothing behind.
import {
  STATISTIKA_V2,
  PUBLIC_USAGE_DEFAULT_DAYS,
  type PublicArrivals,
  type PublicTransitReport,
  type PublicUsageReport,
  type TransitCatalogueEnvelope,
} from '../../../shared/statistika-v2';
import { STATISTIKA_V2_TODAY_PATH, publicTransitTodayProblems, type PublicTransitToday } from '../../../shared/statistika-v2-today';
import type { PublicStats } from '../../../shared/statistika';
import type { TransitMode } from '../../../shared/transit-observations';
import type { Choice, PageState } from './v2-state';

export const CATALOGUE_PATH = '/api/statistika/v2/catalogue';
export const REPORT_PATH = '/api/statistika/v2';
export const ARRIVALS_PATH = '/api/city/arrivals';
/** Today so far for one selection: provisional, never a waiting estimate. */
export const TODAY_PATH = STATISTIKA_V2_TODAY_PATH;
export const USAGE_PATH = '/api/statistika';
/** Page openings per cohort (anonymous engagement aggregates), completed days only. */
export const USAGE_V2_PATH = '/api/statistika/v2/usage';
/** The usage disclosure reads the v1 report's default window, and the same number of completed days of openings. */
export const USAGE_DAYS = PUBLIC_USAGE_DEFAULT_DAYS;

export const HISTORY_TTL_MS = 5 * 60_000;
export const ARRIVALS_TTL_MS = 5_000;
export const TODAY_TTL_MS = 30_000;
export const REQUEST_TIMEOUT_MS = 12_000;
const CACHE_LIMIT = 24;

export type LoadErrorKind = 'http' | 'rate-limited' | 'timeout' | 'network' | 'data' | 'version';

export class LoadError extends Error {
  override name = 'LoadError';
  constructor(readonly kind: LoadErrorKind, readonly status: number | null = null, options?: { cause?: unknown }) {
    super(`load ${kind}${status === null ? '' : ` ${status}`}`, options);
  }
}

/** True for the abort of a read the page itself superseded or stopped: never shown as an error. */
export function isSuperseded(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'AbortError';
}

/** AbortSignal.any where the engine has it, a small equivalent where it does not. */
function anySignal(signals: AbortSignal[]): AbortSignal {
  const native = (AbortSignal as unknown as { any?: (s: AbortSignal[]) => AbortSignal }).any;
  if (typeof native === 'function') return native.call(AbortSignal, signals);
  const c = new AbortController();
  for (const s of signals) {
    if (s.aborted) {
      c.abort(s.reason);
      break;
    }
    s.addEventListener('abort', () => c.abort(s.reason), { once: true });
  }
  return c.signal;
}

function timeoutSignal(ms: number): AbortSignal {
  const native = (AbortSignal as unknown as { timeout?: (ms: number) => AbortSignal }).timeout;
  if (typeof native === 'function') return native.call(AbortSignal, ms);
  const c = new AbortController();
  setTimeout(() => c.abort(new DOMException('timeout', 'TimeoutError')), ms);
  return c.signal;
}

export interface ReadOptions<T> {
  ttlMs: number;
  /** The wire version this page reads; any other is refused as a version error, never half-drawn. */
  version: number;
  signal: AbortSignal;
  validate: (value: unknown) => value is T;
  timeoutMs?: number;
}

export interface Loader {
  read<T>(url: string, options: ReadOptions<T>): Promise<T>;
  /** When the cached answer for url was fetched (epoch ms), or null when nothing valid is cached. */
  cachedAt(url: string, ttlMs: number): number | null;
  forget(url: string): void;
}

export function createLoader(fetchImpl: typeof fetch = (...args) => globalThis.fetch(...args), now: () => number = Date.now): Loader {
  const cache = new Map<string, { at: number; value: unknown }>();

  function fresh(url: string, ttlMs: number): { at: number; value: unknown } | null {
    const hit = cache.get(url);
    if (!hit) return null;
    if (now() - hit.at >= ttlMs) {
      cache.delete(url);
      return null;
    }
    return hit;
  }

  return {
    async read<T>(url: string, { ttlMs, version, signal, validate, timeoutMs = REQUEST_TIMEOUT_MS }: ReadOptions<T>): Promise<T> {
      const hit = fresh(url, ttlMs);
      if (hit && validate(hit.value)) return hit.value;
      if (signal.aborted) throw new DOMException('superseded', 'AbortError');
      const timeout = timeoutSignal(timeoutMs);
      let response: Response;
      try {
        response = await fetchImpl(url, { headers: { accept: 'application/json' }, signal: anySignal([signal, timeout]) });
      } catch (error) {
        if (signal.aborted) throw new DOMException('superseded', 'AbortError');
        if (timeout.aborted) throw new LoadError('timeout', null, { cause: error });
        throw new LoadError('network', null, { cause: error });
      }
      if (response.status === 429) throw new LoadError('rate-limited', 429);
      if (!response.ok) throw new LoadError('http', response.status);
      let body: unknown;
      try {
        body = await response.json();
      } catch (error) {
        if (signal.aborted) throw new DOMException('superseded', 'AbortError');
        if (timeout.aborted) throw new LoadError('timeout', null, { cause: error });
        throw new LoadError('data', response.status, { cause: error });
      }
      if (!isObject(body) || body.version !== version) throw new LoadError('version', response.status);
      if (!validate(body)) throw new LoadError('data', response.status);
      cache.set(url, { at: now(), value: body });
      if (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value!);
      return body;
    },
    cachedAt(url: string, ttlMs: number): number | null {
      return fresh(url, ttlMs)?.at ?? null;
    },
    forget(url: string): void {
      cache.delete(url);
    },
  };
}

// ---- addresses ---------------------------------------------------------------

export function reportUrl(state: PageState, choice: Choice): string {
  const q = new URLSearchParams();
  q.set('days', String(state.days));
  q.set('day', state.day);
  q.set('band', state.band);
  q.set('platform', choice.platform);
  q.set('route', choice.route);
  q.set('direction', String(choice.direction));
  q.set('proxy', choice.proxy);
  q.set('mode', state.mode);
  if (state.crossing !== null) q.set('crossing', state.crossing);
  return `${REPORT_PATH}?${q.toString()}`;
}

export function arrivalsUrl(choice: Choice): string {
  const q = new URLSearchParams();
  q.set('platform', choice.platform);
  q.set('route', choice.route);
  q.set('direction', String(choice.direction));
  return `${ARRIVALS_PATH}?${q.toString()}`;
}

export function todayUrl(choice: Choice, mode: TransitMode): string {
  const q = new URLSearchParams();
  q.set('platform', choice.platform);
  q.set('route', choice.route);
  q.set('direction', String(choice.direction));
  q.set('proxy', choice.proxy);
  q.set('mode', mode);
  return `${TODAY_PATH}?${q.toString()}`;
}

export function usageUrl(): string {
  return `${USAGE_PATH}?dani=${USAGE_DAYS}`;
}

export function usageV2Url(): string {
  return `${USAGE_V2_PATH}?days=${USAGE_DAYS}`;
}

// ---- shape checks (enough to draw safely; the Worker owns the semantics) --------

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}
const isStatus = (v: unknown): boolean => v === 'ready' || v === 'collecting' || v === 'unavailable';
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const isStrings = (v: unknown): boolean => Array.isArray(v) && v.every((x) => typeof x === 'string');

export function isCatalogue(v: unknown): v is TransitCatalogueEnvelope {
  if (!isObject(v) || v.version !== STATISTIKA_V2 || !isStatus(v.status) || !isStrings(v.reasons)) return false;
  if (!Array.isArray(v.platforms) || !Array.isArray(v.routes) || !Array.isArray(v.crossings)) return false;
  return (
    v.platforms.every((p) => isObject(p) && typeof p.id === 'string' && typeof p.name === 'string' && Array.isArray(p.routeDirections) && p.routeDirections.every((rd) => isObject(rd) && typeof rd.routeId === 'string' && (rd.direction === 0 || rd.direction === 1) && (rd.proxy === 'arrival' || rd.proxy === 'terminal-departure') && typeof rd.headsign === 'string')) &&
    v.routes.every((r) => isObject(r) && typeof r.id === 'string' && typeof r.shortName === 'string' && (r.mode === 'tram' || r.mode === 'bus')) &&
    v.crossings.every((c) => isObject(c) && typeof c.id === 'string' && typeof c.name === 'string' && Array.isArray(c.approaches))
  );
}

/** A row's method ({ id, current }) and, for dwell and crossing rows, the Worker's place and the published statistic. */
function hasRowContract(r: Record<string, unknown>): boolean {
  const m = r.method;
  if (!isObject(m) || typeof m.id !== 'string' || typeof m.current !== 'boolean') return false;
  if (r.kind === 'passenger-wait') return true;
  const p = r.publication;
  return (r.rank === null || isNum(r.rank)) && isObject(p) && typeof p.statistic === 'string' && isStrings(p.reasons);
}

export function isReport(v: unknown): v is PublicTransitReport {
  if (!isObject(v) || v.version !== STATISTIKA_V2 || !isStatus(v.status) || !isStrings(v.reasons) || !isNum(v.generatedAtMs)) return false;
  const w = v.window;
  if (!isObject(w) || typeof w.fromDay !== 'string' || typeof w.throughDay !== 'string' || !isNum(w.days)) return false;
  if (!isObject(v.collected) || !isObject(v.completeness) || !Array.isArray(v.rows)) return false;
  return v.rows.every((r) => isObject(r) && typeof r.kind === 'string' && typeof r.routeId === 'string' && isObject(r.provenance) && isObject(r.collected) && isObject(r.completeness) && isStatus(r.status) && isStrings(r.reasons) && hasRowContract(r));
}

/** Today's view: the contract's own validator, field allowlist included (no id may reach the page). */
export function isToday(v: unknown): v is PublicTransitToday {
  return publicTransitTodayProblems(v).length === 0;
}

export function isArrivals(v: unknown): v is PublicArrivals {
  if (!isObject(v) || v.version !== STATISTIKA_V2 || !isNum(v.generatedAtMs) || !isStrings(v.reasons) || !Array.isArray(v.rows)) return false;
  if (v.status !== 'ready' && v.status !== 'timetable' && v.status !== 'unavailable') return false;
  return v.rows.every((r) => isObject(r) && isNum(r.atMs) && isNum(r.scheduledAtMs) && typeof r.routeName === 'string' && typeof r.headsign === 'string' && (r.source === 'operator' || r.source === 'model' || r.source === 'timetable'));
}

export function isUsageV2(v: unknown): v is PublicUsageReport {
  if (!isObject(v) || v.version !== STATISTIKA_V2 || (v.status !== 'ready' && v.status !== 'unavailable') || !isStrings(v.reasons)) return false;
  const w = v.window;
  if (!isObject(w) || typeof w.fromDay !== 'string' || typeof w.throughDay !== 'string' || !isNum(w.days) || !isObject(v.rules) || !Array.isArray(v.cohorts)) return false;
  const measure = (m: unknown): boolean => isObject(m) && (m.total === null || isNum(m.total)) && Array.isArray(m.daily);
  return v.cohorts.every((c) => isObject(c) && typeof c.cohort === 'string' && measure(c.qualified) && measure(c.interacted));
}

export function isUsage(v: unknown): v is PublicStats {
  if (!isObject(v) || v.version !== 1 || !isObject(v.rules) || !isObject(v.venue) || !isObject(v.evaluation) || !isObject(v.hitno)) return false;
  return isObject((v.venue as Record<string, unknown>).session_start) && isObject((v.evaluation as Record<string, unknown>).session_start);
}
