import type { ModuleId, ModuleSnapshot } from '../../../worker/feed/schema';
import type { FeedErrors, FeedSnapshots } from './contracts';

export interface FeedStoreState {
  snapshots: FeedSnapshots;
  errors: FeedErrors;
  loading: ReadonlySet<ModuleId>;
  paused: boolean;
}

export interface FeedRequestOptions {
  signal: AbortSignal;
  onRetryAfter(deadline: number): void;
}

export interface FeedStoreDeps {
  /** The public data API (api.ts fetchData): no token, no session. */
  fetchData: (id: ModuleId, options: FeedRequestOptions) => Promise<ModuleSnapshot>;
  now?: () => number;
}

export interface FeedStore {
  snapshot(): FeedStoreState;
  subscribe(listener: (state: FeedStoreState) => void): () => void;
  setModules(ids: readonly ModuleId[]): void;
  /** True when at least one request was started; false when paused, coalesced or deferred. */
  refresh(ids?: readonly ModuleId[]): Promise<boolean>;
  ingest(snapshots: readonly ModuleSnapshot[]): void;
  pause(value: boolean): void;
  destroy(): void;
}

/** Request failures never masquerade as valid empty or erase the last good data. */
export function createFeedStore(deps: FeedStoreDeps): FeedStore {
  const now = deps.now ?? Date.now;
  let state: FeedStoreState = { snapshots: {}, errors: {}, loading: new Set(), paused: false };
  let modules: readonly ModuleId[] = [];
  let disposed = false;
  let epoch = new AbortController();
  const pending = new Set<ModuleId>();
  const retryAt = new Map<ModuleId, number>();
  const invalidate = () => {
    const previous = epoch;
    epoch = new AbortController();
    pending.clear();
    previous.abort();
  };
  const listeners = new Set<(state: FeedStoreState) => void>();
  const emit = () => { if (!disposed) for (const listener of listeners) listener(state); };
  return {
    snapshot: () => state,
    subscribe(listener) { listeners.add(listener); listener(state); return () => { listeners.delete(listener); }; },
    setModules(ids) { modules = [...new Set(ids)]; },
    async refresh(ids = modules) {
      if (disposed || state.paused) return false;
      const generation = epoch;
      const at = now();
      const current = () => !disposed && epoch === generation && !state.paused;
      const wanted = [...new Set(ids)].filter((id) => !pending.has(id) && at >= (retryAt.get(id) ?? -Infinity));
      if (!wanted.length) return false;
      wanted.forEach((id) => pending.add(id));
      state = { ...state, loading: new Set(pending) };
      emit();
      await Promise.all(wanted.map(async (id) => {
        if (!current()) return;
        try {
          const snapshot = await deps.fetchData(id, {
            signal: generation.signal,
            onRetryAfter(deadline) {
              if (current() && Number.isFinite(deadline)) retryAt.set(id, deadline);
            },
          });
          if (!current()) return;
          if (snapshot.module !== id || !Array.isArray(snapshot.items)) throw new Error('invalid-snapshot');
          const errors = { ...state.errors };
          delete errors[id];
          state = { ...state, snapshots: { ...state.snapshots, [id]: snapshot }, errors };
        } catch (error) {
          if (!current()) return;
          const previous = state.snapshots[id];
          const snapshots = { ...state.snapshots };
          if (previous) snapshots[id] = {
            ...previous,
            status: previous.status === 'down' ? 'down' : 'stale',
            staleSince: previous.staleSince ?? new Date(now()).toISOString(),
            ...(previous.sources ? {
              sources: Object.fromEntries(Object.entries(previous.sources).map(([key, source]) => [
                key, { ...source, status: source.status === 'down' ? 'down' as const : 'stale' as const },
              ])),
            } : {}),
            ...(previous.coverage ? { coverage: { ...previous.coverage, limited: true } } : {}),
          };
          state = { ...state, snapshots, errors: { ...state.errors, [id]: error instanceof Error ? error.message : 'request-failed' } };
        } finally {
          if (current()) {
            pending.delete(id);
            state = { ...state, loading: new Set(pending) };
            emit();
          }
        }
      }));
      return true;
    },
    ingest(values) {
      if (disposed || state.paused) return;
      const snapshots = { ...state.snapshots };
      const errors = { ...state.errors };
      for (const value of values) { snapshots[value.module] = value; delete errors[value.module]; }
      state = { ...state, snapshots, errors };
      emit();
    },
    pause(value) {
      if (disposed || state.paused === value) return;
      state = { ...state, paused: value, loading: new Set() };
      invalidate();
      emit();
    },
    destroy() {
      if (disposed) return;
      disposed = true;
      listeners.clear();
      state = { ...state, loading: new Set() };
      invalidate();
    },
  };
}
