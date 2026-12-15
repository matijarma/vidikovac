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

import { WEATHER_OBSERVATION_MAX_AGE_MS, weatherObservationAt, weatherObservationState } from '../../shared/city/weather-freshness';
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

function lastGoodExpiry(spec: ModuleSpec, snapshot: ModuleSnapshot | null, nowMs: number): number | undefined {
  if (!snapshot) return undefined;
  const fetchedAt = Date.parse(snapshot.fetchedAt);
  if (!Number.isFinite(fetchedAt)) return undefined;
  const until = fetchedAt + spec.maxStale * 1000;
  if (spec.id === 'dhmz-now') {
    // Also guard pre-gate rows loaded after a restart: evidence already old or
    // invalid when downloaded was never good, no matter how recent the fetch.
    if (nowMs >= until || fetchedAt > nowMs || !Array.isArray(snapshot.items) || snapshot.items.length === 0
      || weatherObservationState(weatherObservationAt(snapshot), fetchedAt) !== 'fresh') return undefined;
  } else if (nowMs > until) return undefined;
  return until;
}

/** Floor weather TTLs so a sub-second remainder cannot cross an evidence deadline. */
function weatherTtl(until: number, nowMs: number): number {
  return Math.max(0, Math.floor((until - nowMs) / 1000));
}

function cacheHit(id: ModuleId, entry: Current, nowMs: number): boolean {
  return nowMs < entry.freshUntilMs && (id !== 'dhmz-now' || entry.snapshot.status === 'down'
    || Date.parse(weatherObservationAt(entry.snapshot) ?? '') <= nowMs);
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
    if (current && cacheHit(id, current, nowMs)) {
      const ttl = id === 'dhmz-now' ? weatherTtl(current.freshUntilMs, nowMs)
        : Math.max(1, Math.ceil((current.freshUntilMs - nowMs) / 1000));
      return { ...current, ttl };
    }
    const refresh = this.refresh(id);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const waited = await Promise.race([
      refresh,
      new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), this.waitMs); }),
    ]);
    clearTimeout(timer);
    if (waited) return this.serveRefreshed(id, waited);
    const spec = moduleSpec(id);
    const lastGood = await this.readLastGood(id);
    const fallbackNow = this.now().getTime();
    const expiry = lastGoodExpiry(spec, lastGood, id === 'dhmz-now' ? fallbackNow : nowMs);
    if (!lastGood || expiry === undefined) {
      // Nothing usable to fall back on: the upstream timeout bounds the wait.
      return this.serveRefreshed(id, await refresh);
    }
    this.options.background?.(refresh.catch(() => undefined));
    const snapshot = asStale(lastGood, fallbackNow, spec.maxStale, true);
    const ttl = id === 'dhmz-now' ? Math.min(STALE_TTL_SECONDS, weatherTtl(expiry, fallbackNow)) : STALE_TTL_SECONDS;
    return { snapshot, ttl, body: JSON.stringify(snapshot) };
  }

  private serveRefreshed(id: ModuleId, result: Current): Served | Promise<Served> {
    if (id !== 'dhmz-now') return result;
    const nowMs = this.now().getTime();
    // Persistence or a joined refresh can finish right as the observation expires.
    if (!cacheHit(id, result, nowMs)) return this.get(id);
    return { ...result, ttl: weatherTtl(result.freshUntilMs, nowMs) };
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

  private remember(id: ModuleId, snapshot: ModuleSnapshot, seconds: number, nowMs: number, deadline = Infinity): Current {
    const freshUntilMs = Math.min(nowMs + seconds * 1000, deadline);
    const entry: Current = { snapshot, ttl: seconds, body: JSON.stringify(snapshot), freshUntilMs };
    this.current.set(id, entry);
    return entry;
  }

  private async load(spec: ModuleSpec): Promise<Current> {
    const started = this.now();
    const weather = spec.id === 'dhmz-now';
    try {
      const fresh = await spec.fetcher(this.options.context(spec));
      const now = weather ? this.now() : started;
      const nowMs = now.getTime();
      let deadline = Infinity;
      if (weather) {
        const at = weatherObservationAt(fresh);
        if (!at || fresh.items.length === 0 || weatherObservationState(at, nowMs) !== 'fresh') {
          throw new Error('dhmz-now-observation-unavailable');
        }
        deadline = Date.parse(at) + WEATHER_OBSERVATION_MAX_AGE_MS;
      }
      // A composite module is stale when one of its sources is; the twin's module
      // is not (R-TE5): its status is the twin's, its source's silence its own.
      const partial = spec.degradeOnSources !== false && Object.values(fresh.sources ?? {}).some((source) => source.status !== 'live');
      let snapshot: ModuleSnapshot = { ...fresh, status: partial ? 'stale' : 'live', ...(partial ? { staleSince: now.toISOString() } : {}) };
      if (partial) snapshot = recoverPartialSources(snapshot, await this.readLastGood(spec.id), nowMs, spec.maxStale);
      const seconds = partial ? Math.min(STALE_TTL_SECONDS, spec.ttl) : liveSeconds(spec, snapshot, nowMs);
      const entry = this.remember(spec.id, snapshot, seconds, nowMs, deadline);
      this.lastGood.set(spec.id, snapshot);
      await this.persist(spec, snapshot, entry.body, nowMs);
      this.options.count(spec.id, partial ? 'partial' : 'ok');
      return entry;
    } catch {
      const lastGood = await this.readLastGood(spec.id);
      const now = weather ? this.now() : started;
      const nowMs = now.getTime();
      const expiry = lastGoodExpiry(spec, lastGood, nowMs);
      // maxStale is measured from the last good fetch, not from the first failure.
      if (lastGood && expiry !== undefined) {
        this.options.count(spec.id, 'stale');
        return this.remember(spec.id, asStale(lastGood, nowMs, spec.maxStale, false), STALE_TTL_SECONDS, nowMs, weather ? expiry : Infinity);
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
