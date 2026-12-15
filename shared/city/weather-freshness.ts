import type { ModuleSnapshot } from '../../worker/feed/schema';

/** DHMZ's station observation, not the time we fetched or cached it. */
export const WEATHER_OBSERVATION_MAX_AGE_MS = 3 * 60 * 60 * 1000;

// On the wire the observation is an ISO instant with a zone, never a local or date-only string.
const INSTANT = /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

export function weatherObservationState(sourceUpdatedAt: string | undefined, now: number): 'fresh' | 'stale' | 'invalid' {
  if (typeof sourceUpdatedAt !== 'string' || !Number.isFinite(now)) return 'invalid';
  const day = sourceUpdatedAt.match(INSTANT)?.[1];
  if (!day) return 'invalid';
  const observed = Date.parse(sourceUpdatedAt);
  if (!Number.isFinite(observed) || observed > now) return 'invalid';
  // Date.parse can silently roll an impossible date, e.g. 30 February, into March.
  if (new Date(`${day}T00:00:00Z`).toISOString().slice(0, 10) !== day) return 'invalid';
  return now - observed < WEATHER_OBSERVATION_MAX_AGE_MS ? 'fresh' : 'stale';
}

export function weatherObservationAt(snapshot: Pick<ModuleSnapshot, 'items' | 'sourceUpdatedAt'>): string | undefined {
  return snapshot.items[0]?.at ?? snapshot.sourceUpdatedAt;
}

/** Reclassify a held current-weather value without fetching or mutating its source snapshot. */
export function weatherSnapshotAt(snapshot: ModuleSnapshot | undefined, now: number): ModuleSnapshot | undefined {
  if (!snapshot || snapshot.module !== 'dhmz-now' || snapshot.status === 'down') return snapshot;
  const at = weatherObservationAt(snapshot);
  const state = weatherObservationState(at, now);
  if (!snapshot.items.length || state === 'invalid') return { ...snapshot, status: 'down', items: [] };
  if (state === 'stale' && (snapshot.status !== 'stale' || snapshot.staleSince !== at)) {
    return { ...snapshot, status: 'stale', staleSince: at };
  }
  return snapshot;
}
