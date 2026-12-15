// HTTP client for the routes the browser calls. Typed against the shared
// contracts; `fetchImpl` is injectable so tests never touch the network.
// Every route here is public and cached at the edge: no token, no session (rework 2026-12).
import type { ModuleId, ModuleSnapshot } from '../../worker/feed/schema';
import { CACHED_AT_HEADER, STALE_HEADER } from './sw/routes';
import { parseCacheTime } from './sw/messages';

/** Optional transport controls; retry deadlines are separate from the snapshot. */
export interface DataRequestOptions {
  signal?: AbortSignal;
  onRetryAfter?(deadline: number): void;
}

export class DataError extends Error {
  readonly status: number;
  constructor(status: number, message = `data request failed with ${status}`) {
    super(message);
    this.name = 'DataError';
    this.status = status;
  }
}

export function retryAfterAt(value: string | null, now = Date.now()): number | null {
  const text = value?.trim();
  if (!text) return null;
  if (/^\d+$/.test(text)) {
    const deadline = now + Number(text) * 1000;
    return Number.isSafeInteger(deadline) ? deadline : null;
  }
  const at = Date.parse(text);
  return Number.isFinite(at) && new Date(at).toUTCString() === text ? Math.max(at, now) : null;
}

/** Bounds response-body reading too, without requiring AbortSignal.any/timeout. */
export async function requestJson<T>(
  url: string, init: RequestInit, fetchImpl: typeof fetch, onRetryAfter?: DataRequestOptions['onRetryAfter'],
): Promise<{ response: Response; body: T }> {
  const owner = init.signal;
  if (owner?.aborted) throw owner.reason;
  const controller = new AbortController();
  const timeout = globalThis.setTimeout(() => controller.abort(), 15_000);
  const abort = (): void => { globalThis.clearTimeout(timeout); controller.abort(owner?.reason); };
  owner?.addEventListener('abort', abort, { once: true });
  try {
    const response = await fetchImpl(url, { ...init, signal: controller.signal });
    if (controller.signal.aborted) throw controller.signal.reason;
    const deadline = onRetryAfter && retryAfterAt(response.headers.get('retry-after'));
    if (deadline != null) onRetryAfter?.(deadline);
    if (!response.ok) throw new DataError(response.status);
    if (!(response.headers.get('content-type') ?? '').includes('application/json')) {
      throw new DataError(502, 'Expected JSON data.');
    }
    const body = await response.json() as T;
    if (controller.signal.aborted) throw controller.signal.reason;
    return { response, body };
  } finally {
    owner?.removeEventListener('abort', abort);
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
const LATER_MODULES: ReadonlySet<ModuleId> = new Set<ModuleId>(['dogadanja', 'glasnik', 'emsc', 'dhmz-forecast', 'dhmz-cap', 'ckan-geo', 'kultura-zg', 'programi', 'dhmz-hourly', 'dhmz-bio', 'dhmz-waves']);

/** Whether the service worker answered from its cache (sw/sw.ts): the network failed or ran out of time. */
function servedStale(response: Response): boolean {
  return response.headers.get(STALE_HEADER) === '1';
}

/** A client-cache fallback is stale; backend 'down' and source/observation timestamps are unchanged. */
function staleCopy(body: ModuleSnapshot, response: Response): ModuleSnapshot {
  if (body.status === 'down') return body;
  const cachedAt = response.headers.get(CACHED_AT_HEADER);
  const since = body.staleSince ?? (parseCacheTime(cachedAt) !== null ? cachedAt! : body.fetchedAt);
  return { ...body, status: 'stale', staleSince: since };
}

/** One feed module's snapshot from the public data API (`GET /api/data/<id>`), with no credential of any kind. */
export async function fetchData(module: ModuleId, fetchImpl: typeof fetch = fetch, options: DataRequestOptions = {}): Promise<ModuleSnapshot> {
  // The priority hint is the browser's (lib.dom); the Worker's own RequestInit does not name it.
  const init: RequestInit & { priority?: ReturnType<typeof dataPriority> } = {
    cache: 'no-store',
    priority: dataPriority(module),
    signal: options.signal,
  };
  const { response, body } = await requestJson<ModuleSnapshot>(`/api/data/${module}`, init, fetchImpl, options.onRetryAfter);
  return servedStale(response) ? staleCopy(body, response) : body;
}
