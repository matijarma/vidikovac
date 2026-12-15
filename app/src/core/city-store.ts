import { emptyCity, type CityState, type CatalogueManifest, type CatalogueChunk, type CityLive } from '../../../shared/city/types';
import { canonicalPlaces } from '../../../shared/city/events';
import { requestJson } from '../api';
import { isPageHidden, watchPageReturn, type PageLifecycle } from './page-return';

export interface CityStore {
  snapshot(): CityState;
  start(): Promise<void>;
  ensure(ids: readonly string[]): Promise<void>;
  refresh(): Promise<void>;
  subscribe(fn: () => void): () => void;
  pause(value?: boolean): void;
  destroy(): void;
}

export interface CityStoreOptions extends PageLifecycle {
  /** External owners apply visibility via pause and call refresh on return. The normal cadence and retries remain here. */
  lifecycle?: 'independent' | 'external';
}

const CHUNK_RETRY_BASE_MS = 15_000, CHUNK_RETRY_MAX_MS = 600_000;
const EARLY_RETRY_MS: readonly number[] = [5_000, 15_000, 30_000];
const MANIFEST_FRESH_MS = 300_000, MANIFEST_RETRY_MS = 60_000;
const LIVE_POLL_MS = 60_000, RETURN_ASK_AFTER_MS = 10_000;
// Browser timers take a signed 32-bit delay. A server deadline itself is never shortened.
const timerDelay = (at: number) => Math.min(2_147_483_647, Math.max(0, at - Date.now()));

type Timer = ReturnType<typeof setTimeout>;

/** One store per surface. Static chunks are never polled with vehicle ticks. */
export function createCityStore(fetcher: typeof fetch = fetch, options: CityStoreOptions = {}): CityStore {
  const independent = options.lifecycle !== 'external';
  let state = emptyCity(), stopped = false, paused = false, started = false;
  let away = independent && isPageHidden(options.doc);
  let epoch = new AbortController();
  let unwatch: (() => void) | undefined;
  const active = () => !stopped && !paused && !away && (!independent || !isPageHidden(options.doc));
  const current = (generation: AbortController) => epoch === generation && active();
  const listeners = new Set<() => void>();
  const emit = () => { if (!stopped) listeners.forEach(fn => fn()); };
  const pending = new Map<string, Promise<void>>();
  const chunks = new Map<string, CatalogueChunk>();
  const wanted = new Set<string>(['culture', 'water']);
  const retryAt = new Map<string, number>(), failures = new Map<string, number>();
  const chunkTimers = new Map<string, Timer>();
  let pollTimer: ReturnType<typeof setInterval> | undefined;
  let liveTimer: Timer | undefined;
  let liveRetryAt: number | null = null, earlyRetries = 0;
  let refreshing = false, liveAskedAt = -Infinity;
  let manifestTime: number | null = null, manifestAskedAt: number | null = null;
  let manifestPending: Promise<void> | null = null;
  /** A Retry-After on either live or manifest stretches the next city poll, not the independent chunk backoffs. */
  let notBefore = 0;
  const noteRetryAfter = (deadline: number): void => { notBefore = Math.max(notBefore, deadline); };

  function updateFlags(): void {
    const loading = manifestPending !== null || pending.size > 0;
    const liveAwaited = refreshing || away;
    if (loading !== state.loading || liveAwaited !== Boolean(state.liveAwaited)) state = { ...state, loading, liveAwaited };
  }

  function suspend(): void {
    const previous = epoch;
    epoch = new AbortController();
    if (pollTimer !== undefined) { clearInterval(pollTimer); pollTimer = undefined; }
    clearTimeout(liveTimer); liveTimer = undefined;
    for (const timer of chunkTimers.values()) clearTimeout(timer);
    chunkTimers.clear();
    pending.clear();
    if (refreshing) liveAskedAt = -Infinity;
    refreshing = false;
    if (manifestPending) manifestAskedAt = null;
    manifestPending = null;
    previous.abort();
    updateFlags();
    emit();
  }

  const request = <T>(url: string, generation: AbortController, retry: (deadline: number) => void) =>
    requestJson<T>(url, { signal: generation.signal, priority: 'low' }, fetcher, deadline => {
      if (current(generation)) retry(deadline);
    });

  const sourceFor = (id: string) => state.manifest?.sources.find(source => source.id === id);
  function armChunk(id: string): void {
    if (!active() || chunkTimers.has(id) || pending.has(id) || state.loaded.includes(id) || !sourceFor(id)?.chunks.some(c => !c.part)) return;
    const at = retryAt.get(id) ?? Date.now();
    chunkTimers.set(id, setTimeout(() => {
      chunkTimers.delete(id);
      if (Date.now() < at) armChunk(id);
      else void ensure([id]);
    }, timerDelay(at)));
  }

  async function ensure(ids: readonly string[]): Promise<void> {
    if (stopped) return;
    ids.forEach(id => wanted.add(id));
    if (!active() || !state.manifest) return;
    const generation = epoch;
    await Promise.all([...new Set(ids)].map(async id => {
      if (!current(generation) || state.loaded.includes(id)) return;
      if (pending.has(id)) return pending.get(id);
      if ((retryAt.get(id) ?? 0) > Date.now()) { armChunk(id); return; }
      const parts = sourceFor(id)?.chunks.filter(c => !c.part);
      if (!parts?.length) return;
      clearTimeout(chunkTimers.get(id)); chunkTimers.delete(id);
      const run = (async () => {
        let hinted: number | undefined;
        try {
          const fetched: CatalogueChunk[] = [];
          for (const part of parts) {
            const { body: data } = await request<CatalogueChunk>(`/api/city/chunks/${part.hash}.json`, generation, deadline => {
              hinted = deadline;
              retryAt.set(id, deadline);
            });
            if (!current(generation)) return;
            if (data.schema !== 1 || data.source?.id !== id || !Array.isArray(data.data?.places)) throw new Error('city-invalid-chunk');
            fetched.push(data);
          }
          for (const [key, chunk] of chunks) if (chunk.source.id === id) chunks.delete(key);
          fetched.forEach((chunk, i) => chunks.set(`${id}:${i}`, chunk));
          failures.delete(id); retryAt.delete(id);
          const all = [...chunks.values()];
          state = { ...state, loaded: [...new Set([...state.loaded, id])], errors: state.errors.filter(e => e !== id),
            places: canonicalPlaces(all.flatMap(c => c.data.places)), streets: all.flatMap(c => c.data.streets),
            paths: all.flatMap(c => c.data.paths), settlements: all.flatMap(c => c.data.settlements) };
        } catch {
          if (!current(generation)) return;
          const attempt = (failures.get(id) ?? 0) + 1;
          failures.set(id, attempt);
          retryAt.set(id, hinted ?? Date.now() + Math.min(CHUNK_RETRY_MAX_MS, CHUNK_RETRY_BASE_MS * 2 ** (attempt - 1)));
          state = { ...state, errors: [...new Set([...state.errors, id])] };
        } finally {
          if (current(generation)) {
            pending.delete(id);
            if (retryAt.has(id)) armChunk(id);
            updateFlags(); emit();
          }
        }
      })();
      pending.set(id, run);
      updateFlags();
      return run;
    }));
  }

  function armLiveRetry(): void {
    clearTimeout(liveTimer); liveTimer = undefined;
    if (!started || !active() || liveRetryAt === null) return;
    const at = Math.max(liveRetryAt, notBefore);
    liveTimer = setTimeout(() => {
      liveTimer = undefined;
      if (!active()) return;
      if (Date.now() < at) armLiveRetry();
      else void refresh();
    }, timerDelay(at));
  }

  const manifestDue = () => manifestTime !== null ? Date.now() - manifestTime > MANIFEST_FRESH_MS
    : manifestAskedAt === null || Date.now() - manifestAskedAt >= MANIFEST_RETRY_MS;

  async function refresh(): Promise<void> {
    if (!active() || refreshing) return;
    if (Date.now() < notBefore) { liveRetryAt = Math.max(liveRetryAt ?? 0, notBefore); armLiveRetry(); return; }
    liveRetryAt = null;
    clearTimeout(liveTimer); liveTimer = undefined;
    const generation = epoch;
    refreshing = true;
    liveAskedAt = Date.now();
    updateFlags();
    let failed = false;
    try {
      const { body: live } = await request<CityLive>('/api/city/live', generation, noteRetryAfter);
      if (!current(generation)) return;
      if (live.schema !== 1 || !Array.isArray(live.bikes) || !Array.isArray(live.sources)) throw new Error('city-invalid-live');
      state = { ...state, live, liveAt: Date.now(), errors: state.errors.filter(e => e !== 'live') };
    } catch {
      if (!current(generation)) return;
      failed = true;
      state = { ...state, errors: [...new Set([...state.errors, 'live'])],
        live: state.live ? { ...state.live, sources: state.live.sources.map(s => ({ ...s, status: s.status === 'down' ? 'down' : 'stale' })) } : null };
    } finally {
      if (current(generation)) { refreshing = false; updateFlags(); emit(); }
    }
    if (!current(generation)) return;
    if (failed && earlyRetries < EARLY_RETRY_MS.length) {
      liveRetryAt = Date.now() + EARLY_RETRY_MS[earlyRetries++]!;
      armLiveRetry();
    } else if (!failed) earlyRetries = 0;
    if (manifestDue() && Date.now() >= notBefore) await manifest();
  }

  /** One manifest request at a time, separate from the lifetime of the chunks it discovers. */
  function manifest(): Promise<void> {
    if (manifestPending) return manifestPending;
    const generation = epoch;
    manifestAskedAt = Date.now();
    manifestPending = (async () => {
      try {
        const { body: next } = await request<CatalogueManifest>('/api/city/manifest', generation, noteRetryAfter);
        if (!current(generation)) return;
        if (next.schema !== 1 || !Array.isArray(next.sources)) throw new Error('city-invalid-manifest');
        const changed = state.loaded.filter(id => JSON.stringify(sourceFor(id)?.chunks) !== JSON.stringify(next.sources.find(s => s.id === id)?.chunks));
        state = { ...state, manifest: next, loaded: state.loaded.filter(id => !changed.includes(id)), errors: state.errors.filter(e => e !== 'manifest') };
        manifestTime = Date.now();
      } catch {
        if (!current(generation)) return;
        manifestTime = null;
        state = { ...state, errors: [...new Set([...state.errors, 'manifest'])] };
        return;
      } finally {
        if (current(generation)) { manifestPending = null; updateFlags(); emit(); }
      }
      if (current(generation)) await ensure([...wanted]);
    })();
    updateFlags();
    return manifestPending;
  }

  function arm(): void {
    if (!started || !active()) return;
    if (pollTimer === undefined) pollTimer = setInterval(() => { void refresh(); }, LIVE_POLL_MS);
    armLiveRetry();
    for (const id of wanted) armChunk(id);
  }

  const onReturn = (awayMs: number): void => {
    away = false;
    const ask = started && active() && (awayMs === Infinity || Date.now() - liveAskedAt >= RETURN_ASK_AFTER_MS);
    arm();
    if (ask) void refresh();
    else { updateFlags(); emit(); }
  };

  return {
    snapshot: () => state, ensure, refresh,
    async start() {
      if (started || stopped) return;
      started = true;
      if (independent) {
        away = isPageHidden(options.doc);
        unwatch = watchPageReturn({ hide: () => { away = true; suspend(); }, show: onReturn }, options);
      }
      updateFlags();
      if (!active()) return;
      arm();
      await Promise.all([manifest(), refresh()]);
    },
    subscribe(fn) { if (!stopped) listeners.add(fn); return () => listeners.delete(fn); },
    pause(value = true) {
      if (stopped || paused === value) return;
      paused = value;
      if (value) suspend();
      else { arm(); if (independent && started && active()) void refresh(); }
    },
    destroy() {
      if (stopped) return;
      stopped = true;
      unwatch?.();
      listeners.clear();
      suspend();
    },
  };
}
