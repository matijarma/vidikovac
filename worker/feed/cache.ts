// FeedDO's module cache (rework, December 2026). Every feed module is fetched
// and parsed inside FeedDO, on demand, with one refresh in flight per module.
// Three states, never blank: a module is live while its snapshot is younger
// than its ttl; stale while its last-good copy is younger than maxStale; down
// otherwise, with an empty item list and its attribution intact.
//
// - A current snapshot younger than its ttl is served from memory.
// - Otherwise one refresh starts (a second request joins it) and the request
//   waits up to REFRESH_WAIT_MS. If the refresh is still running then, the
//   last-good copy is served marked `stale: true` for STALE_TTL_SECONDS, and the
//   refresh finishes in the background.
// - Last-good copies live in memory and in FeedDO's SQLite table `snapshot`
//   (worker/do/feed-do.ts); a body over R2_BODY_BYTES goes to R2 and the table
//   keeps its key. The twin's module is never persisted: the twin holds its own
//   state, and its snapshot changes every ten seconds.

import type { FetchContext, ModuleId, ModuleSnapshot, ModuleSpec } from './schema';
import { MODULES, moduleSpec } from './registry';
import { DOGADANJA_AVAILABILITY_IDS } from './modules/dogadanja';
import { CETVRTI_DATASET } from './modules/ckan-geo';
import { expireStaleSources, recoverPartialSources } from './source-recovery';

/** How long a request waits for a refresh before it is answered from the last-good copy. */
export const REFRESH_WAIT_MS = 3000;
/** The edge lifetime of an answer that is not live: a dead source is not called per request. */
export const STALE_TTL_SECONDS = 60;
/** The longest a producer's own `validUntil` may hold a snapshot: the twin's
 *  next tick is at most 12 s away (clock.ts), so anything past a minute is a
 *  skewed clock. */
export const VALID_UNTIL_CAP_SECONDS = 60;
/** A last-good body larger than this goes to R2 (`feed/last-good/<id>.json`). */
export const R2_BODY_BYTES = 1_500_000;
/** A module's last-good copy is written at most this often (or once per ttl, if longer). The newest copy is
 *  always in memory; the table only has to outlive an eviction, so a minute-by-minute source costs six rows an hour. */
export const PERSIST_INTERVAL_SECONDS = 600;

export type FetchOutcome = 'ok' | 'partial' | 'stale' | 'error';

export function r2LastGoodKey(id: string): string {
  return `feed/last-good/${id}.json`;
}

/** Where last-good copies outlive the object's memory. */
export interface LastGoodStore {
  /** The epoch ms each persisted copy was fetched at, read once when the object starts. */
  persisted(): Map<string, number>;
  read(id: string): Promise<string | null>;
  write(id: string, fetchedAtMs: number, body: string): Promise<void>;
}

export interface FeedCacheOptions {
  store: LastGoodStore;
  /** The upstream context for one refresh; the twin's payload for its module. */
  context: (spec: ModuleSpec) => FetchContext;
  count: (id: ModuleId, outcome: FetchOutcome) => void;
  now?: () => Date;
  /** Keeps a refresh that outlives its request running (the object's waitUntil). */
  background?: (work: Promise<unknown>) => void;
  waitMs?: number;
}

export interface Served {
  snapshot: ModuleSnapshot;
  /** Seconds the answer may be kept at the edge (`x-kajima-ttl`). */
  ttl: number;
  /** The serialised snapshot, built once per snapshot. */
  body: string;
}

interface Current extends Served {
  freshUntilMs: number;
}

function sourceKeys(id: ModuleId): readonly string[] {
  return id === 'dogadanja' ? DOGADANJA_AVAILABILITY_IDS : id === 'ckan-geo' ? [CETVRTI_DATASET] : [];
}

export function downSnapshot(spec: Pick<ModuleSpec, 'id' | 'tier' | 'attribution'>, now: Date): ModuleSnapshot {
  const keys = sourceKeys(spec.id);
  return {
    module: spec.id,
    tier: spec.tier,
    status: 'down',
    fetchedAt: now.toISOString(),
    attribution: spec.attribution,
    items: [],
    ...(keys.length ? {
      sources: Object.fromEntries(keys.map((key) => [key, { status: 'down' as const, itemCount: 0 }])),
      coverage: { shown: 0, limited: true },
    } : {}),
  };
}

/** Seconds a live snapshot stays current: until the producer's own `validUntil`
 *  when it names one (R-TE4), capped, else the module's ttl. */
function liveSeconds(spec: ModuleSpec, snapshot: ModuleSnapshot, nowMs: number): number {
  const until = snapshot.validUntil ? Date.parse(snapshot.validUntil) : Number.NaN;
  if (!Number.isFinite(until)) return spec.ttl;
  return Math.min(VALID_UNTIL_CAP_SECONDS, Math.max(1, Math.ceil((until - nowMs) / 1000)));
}

/** A last-good copy re-served as stale: its own sources no longer live, its coverage limited. */
function asStale(lastGood: ModuleSnapshot, nowMs: number, maxStale: number, flag: boolean): ModuleSnapshot {
  const fetchedAt = Date.parse(lastGood.fetchedAt);
  return expireStaleSources({
    ...lastGood,
    status: 'stale',
    staleSince: new Date(fetchedAt).toISOString(),
    ...(flag ? { stale: true } : {}),
    // A source from the old copy is no longer live merely because another
    // source happened to work during that old fetch. Keep previous downs.
    ...(lastGood.sources ? {
      sources: Object.fromEntries(Object.entries(lastGood.sources).map(([key, source]) => [
        key, { ...source, status: source.status === 'down' ? 'down' : 'stale' },
      ])),
    } : {}),
    ...(lastGood.coverage ? { coverage: { ...lastGood.coverage, limited: true } } : {}),
  }, nowMs, maxStale);
}

export class FeedCache {
  private readonly current = new Map<ModuleId, Current>();
  private readonly lastGood = new Map<ModuleId, ModuleSnapshot>();
  private readonly inflight = new Map<ModuleId, Promise<Current>>();
  private readonly persistedAt: Map<string, number>;
  private readonly now: () => Date;
  private readonly waitMs: number;

  constructor(private readonly options: FeedCacheOptions) {
    this.now = options.now ?? (() => new Date());
    this.waitMs = options.waitMs ?? REFRESH_WAIT_MS;
    this.persistedAt = options.store.persisted();
  }

  /** Modules with a refresh in flight. */
  get busy(): number {
    return this.inflight.size;
  }

  async get(id: ModuleId): Promise<Served> {
    const nowMs = this.now().getTime();
    const current = this.current.get(id);
    if (current && nowMs < current.freshUntilMs) {
      return { ...current, ttl: Math.max(1, Math.ceil((current.freshUntilMs - nowMs) / 1000)) };
    }
    const refresh = this.refresh(id);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const waited = await Promise.race([
      refresh,
      new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), this.waitMs); }),
    ]);
    clearTimeout(timer);
    if (waited) return waited;
    const spec = moduleSpec(id);
    const lastGood = await this.readLastGood(id);
    const fetchedAt = lastGood ? Date.parse(lastGood.fetchedAt) : Number.NaN;
    if (!lastGood || !Number.isFinite(fetchedAt) || nowMs - fetchedAt > spec.maxStale * 1000) {
      // Nothing usable to fall back on: the upstream timeout bounds the wait.
      return refresh;
    }
    this.options.background?.(refresh.catch(() => undefined));
    const snapshot = asStale(lastGood, this.now().getTime(), spec.maxStale, true);
    return { snapshot, ttl: STALE_TTL_SECONDS, body: JSON.stringify(snapshot) };
  }

  /** Several modules at once, in the order asked; one failing never takes the others down. */
  async getMany(ids: readonly ModuleId[]): Promise<ModuleSnapshot[]> {
    const settled = await Promise.allSettled(ids.map((id) => this.get(id)));
    return settled.map((result, index) => {
      if (result.status === 'fulfilled') return result.value.snapshot;
      const spec = MODULES[ids[index]];
      if (!spec) throw result.reason;
      return downSnapshot(spec, this.now());
    });
  }

  private refresh(id: ModuleId): Promise<Current> {
    const running = this.inflight.get(id);
    if (running) return running;
    const task = this.load(moduleSpec(id)).finally(() => this.inflight.delete(id));
    this.inflight.set(id, task);
    return task;
  }

  private remember(id: ModuleId, snapshot: ModuleSnapshot, seconds: number, nowMs: number): Current {
    const entry: Current = { snapshot, ttl: seconds, body: JSON.stringify(snapshot), freshUntilMs: nowMs + seconds * 1000 };
    this.current.set(id, entry);
    return entry;
  }

  private async load(spec: ModuleSpec): Promise<Current> {
    const now = this.now();
    const nowMs = now.getTime();
    try {
      const fresh = await spec.fetcher(this.options.context(spec));
      // A composite module is stale when one of its sources is; the twin's module
      // is not (R-TE5): its status is the twin's, its source's silence its own.
      const partial = spec.degradeOnSources !== false && Object.values(fresh.sources ?? {}).some((source) => source.status !== 'live');
      let snapshot: ModuleSnapshot = { ...fresh, status: partial ? 'stale' : 'live', ...(partial ? { staleSince: now.toISOString() } : {}) };
      if (partial) snapshot = recoverPartialSources(snapshot, await this.readLastGood(spec.id), nowMs, spec.maxStale);
      const entry = this.remember(spec.id, snapshot, partial ? Math.min(STALE_TTL_SECONDS, spec.ttl) : liveSeconds(spec, snapshot, nowMs), nowMs);
      this.lastGood.set(spec.id, snapshot);
      await this.persist(spec, snapshot, entry.body, nowMs);
      this.options.count(spec.id, partial ? 'partial' : 'ok');
      return entry;
    } catch {
      const lastGood = await this.readLastGood(spec.id);
      const fetchedAt = lastGood ? Date.parse(lastGood.fetchedAt) : Number.NaN;
      // maxStale is measured from the last good fetch, not from the first failure:
      // data nobody could refresh for an hour is useless even if it failed a second ago.
      if (lastGood && Number.isFinite(fetchedAt) && nowMs - fetchedAt <= spec.maxStale * 1000) {
        this.options.count(spec.id, 'stale');
        return this.remember(spec.id, asStale(lastGood, nowMs, spec.maxStale, false), STALE_TTL_SECONDS, nowMs);
      }
      this.options.count(spec.id, 'error');
      return this.remember(spec.id, downSnapshot(spec, now), STALE_TTL_SECONDS, nowMs);
    }
  }

  private async persist(spec: ModuleSpec, snapshot: ModuleSnapshot, body: string, nowMs: number): Promise<void> {
    if (spec.twin) return;
    const previous = this.persistedAt.get(spec.id);
    if (previous !== undefined && nowMs - previous < Math.max(spec.ttl, PERSIST_INTERVAL_SECONDS) * 1000) return;
    const fetchedAtMs = Date.parse(snapshot.fetchedAt);
    try {
      await this.options.store.write(spec.id, Number.isFinite(fetchedAtMs) ? fetchedAtMs : nowMs, body);
      this.persistedAt.set(spec.id, nowMs);
    } catch {
      // A failed write (a day's write limit, R2 down) leaves the copy in memory; the next refresh tries again.
    }
  }

  private async readLastGood(id: ModuleId): Promise<ModuleSnapshot | null> {
    const remembered = this.lastGood.get(id);
    if (remembered) return remembered;
    if (MODULES[id]?.twin || !this.persistedAt.has(id)) return null;
    try {
      const body = await this.options.store.read(id);
      if (!body) return null;
      const snapshot = JSON.parse(body) as ModuleSnapshot;
      this.lastGood.set(id, snapshot);
      return snapshot;
    } catch {
      return null;
    }
  }
}
