// HTTP client for the routes the browser calls. Typed against the shared
// contracts; `fetchImpl` is injectable so tests never touch the network.
// Every route here is public and cached at the edge: no token, no session (rework 2026-12).
import type { ModuleId, ModuleSnapshot } from '../../worker/feed/schema';
import { CACHED_AT_HEADER, STALE_HEADER } from './sw/routes';

export class DataError extends Error {
  readonly status: number;
  constructor(status: number, message = `data request failed with ${status}`) {
    super(message);
    this.name = 'DataError';
    this.status = status;
  }
}

/** Bounds response-body reading too, without requiring AbortSignal.timeout. */
export async function requestJson<T>(
  url: string, init: RequestInit, fetchImpl: typeof fetch,
): Promise<{ response: Response; body: T }> {
  const controller = new AbortController();
  const timeout = globalThis.setTimeout(() => controller.abort(), 15_000);
  try {
    const response = await fetchImpl(url, { ...init, signal: controller.signal });
    if (!response.ok) throw new DataError(response.status);
    if (!(response.headers.get('content-type') ?? '').includes('application/json')) {
      throw new DataError(502, 'Expected JSON data.');
    }
    const body = await response.json() as T;
    return { response, body };
  } finally {
    globalThis.clearTimeout(timeout);
  }
}

/**
 * How a module's poll queues against the rest on a narrow link (the fetch priority hint, where the browser has
 * one): the vehicles first, since the departures and the sentence read them; the modules whose rows come below
 * the fold, or after the list's hold, last. The first open fires twelve of these together with the boards and
 * the stop table (round 3, phone F3).
 */
export function dataPriority(module: ModuleId): 'high' | 'low' | 'auto' {
  if (module === 'zet-rt') return 'high';
  return LATER_MODULES.has(module) ? 'low' : 'auto';
}
const LATER_MODULES: ReadonlySet<ModuleId> = new Set<ModuleId>(['dogadanja', 'glasnik', 'emsc', 'dhmz-forecast', 'dhmz-cap', 'ckan-geo', 'kultura-zg', 'programi', 'dhmz-hourly', 'hak', 'prekidi', 'dhmz-bio', 'dhmz-waves']);

/** Whether the service worker answered from its cache (sw/sw.ts): the network failed or ran out of time. */
function servedStale(response: Response): boolean {
  return response.headers.get(STALE_HEADER) === '1';
}

/** The worker's cached copy is the last live answer, not a live one: stale since it was stored (a down one stays down). */
function staleCopy(body: ModuleSnapshot, response: Response): ModuleSnapshot {
  if (body.status === 'down') return body;
  const since = body.staleSince ?? response.headers.get(CACHED_AT_HEADER) ?? body.fetchedAt;
  return { ...body, status: 'stale', staleSince: since };
}

/** One feed module's snapshot from the public data API (`GET /api/data/<id>`), with no credential of any kind. */
export async function fetchData(module: ModuleId, fetchImpl: typeof fetch = fetch): Promise<ModuleSnapshot> {
  // The priority hint is the browser's (lib.dom); the Worker's own RequestInit does not name it.
  const init: RequestInit & { priority?: ReturnType<typeof dataPriority> } = {
    cache: 'no-store',
    priority: dataPriority(module),
  };
  const { response, body } = await requestJson<ModuleSnapshot>(`/api/data/${module}`, init, fetchImpl);
  if (!response.ok) throw new DataError(response.status);
  return servedStale(response) ? staleCopy(body, response) : body;
}
