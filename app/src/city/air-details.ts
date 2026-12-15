/** Pollutant readings are separate evidence from the station's index. The current API need not timestamp them. */
export interface PollutantReading {
  name: string;
  value: number | null;
  index: number | null;
  observedAt?: string;
}

export interface AirDetails {
  pollutants: readonly PollutantReading[];
  observedAt?: string;
}

type ObservationId = string | null;
export type AirDetailsEntry = { observationId: ObservationId } & (
  | { status: 'loading' | 'unavailable'; fetchedAt: null }
  | { status: 'ready'; fetchedAt: number; data: AirDetails }
);

interface StationEntry {
  result: AirDetailsEntry;
  failedAt?: number;
  pending?: { controller: AbortController; timer: ReturnType<typeof setTimeout> };
  listeners: Set<() => void>;
}

const SUCCESS_TTL_MS = 300_000;
const FAILURE_RETRY_MS = 30_000;
const REQUEST_TIMEOUT_MS = 12_000;
const MAX_STATIONS = 16;

const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const numberOrNull = (value: unknown): value is number | null => value === null || (typeof value === 'number' && Number.isFinite(value));
const optionalTime = (value: unknown): value is string | undefined => value === undefined || (typeof value === 'string' && Number.isFinite(Date.parse(value)));

function decodeAirDetails(body: unknown): AirDetails | null {
  if (!record(body) || !Array.isArray(body.pollutants) || !optionalTime(body.observedAt)) return null;
  const pollutants: PollutantReading[] = [];
  for (const row of body.pollutants as unknown[]) {
    if (!record(row) || typeof row.name !== 'string' || !row.name.trim() || !numberOrNull(row.value) || !numberOrNull(row.index) || !optionalTime(row.observedAt)) return null;
    pollutants.push({ name: row.name, value: row.value, index: row.index, ...(row.observedAt ? { observedAt: row.observedAt } : {}) });
  }
  return { pollutants, ...(body.observedAt ? { observedAt: body.observedAt } : {}) };
}

/** On-demand, per workspace. A later ensure checks the TTL/backoff; no background polling. */
export function createAirDetailsCache({ fetcher = (...args) => fetch(...args), now = Date.now }: { fetcher?: typeof fetch; now?: () => number } = {}) {
  const stations = new Map<string, StationEntry>();
  let destroyed = false;

  function drop(station: string) {
    const entry = stations.get(station);
    stations.delete(station);
    if (!entry?.pending) return;
    clearTimeout(entry.pending.timer);
    entry.pending.controller.abort();
  }

  function load(station: string, entry: StationEntry): void {
    const { observationId } = entry.result;
    entry.result = { observationId, status: 'loading', fetchedAt: null };
    const controller = new AbortController();
    function settle(data: AirDetails | null) {
      if (stations.get(station) !== entry || entry.pending?.controller !== controller) return;
      clearTimeout(entry.pending.timer);
      entry.pending = undefined;
      entry.failedAt = data ? undefined : now();
      entry.result = data
        ? { observationId, status: 'ready', fetchedAt: now(), data }
        : { observationId, status: 'unavailable', fetchedAt: null };
      for (const listener of entry.listeners) { try { listener(); } catch { /* A view cannot change a stored answer. */ } }
    }
    const timer = setTimeout(() => { controller.abort(); settle(null); }, REQUEST_TIMEOUT_MS);
    entry.pending = { controller, timer };
    void (async () => {
      let data: AirDetails | null = null;
      try {
        const response = await fetcher(`/api/city/air?station=${encodeURIComponent(station)}`, { signal: controller.signal, cache: 'no-store' });
        if (response.ok) data = decodeAirDetails(await response.json());
      } catch { /* Unreachable, refused or malformed all leave no usable data. */ }
      settle(data);
    })();
  }

  return {
    get(station: string, observationId: ObservationId): AirDetailsEntry | undefined {
      const result = stations.get(station)?.result;
      return result?.observationId === observationId ? result : undefined;
    },
    ensure(station: string, observationId: ObservationId, onChange?: () => void): void {
      if (destroyed) return;
      let entry = stations.get(station);
      if (entry?.result.observationId !== observationId) {
        drop(station);
        entry = { result: { observationId, status: 'loading', fetchedAt: null }, listeners: new Set() };
      }
      if (onChange) entry.listeners.add(onChange);
      stations.delete(station);
      stations.set(station, entry);
      if (stations.size > MAX_STATIONS) drop(stations.keys().next().value!);
      if (entry.pending) return;
      if (entry.result.status === 'ready' && now() - entry.result.fetchedAt < SUCCESS_TTL_MS) return;
      if (entry.failedAt !== undefined && now() - entry.failedAt < FAILURE_RETRY_MS) return;
      load(station, entry);
    },
    retry(station: string, observationId: ObservationId): void {
      const entry = stations.get(station);
      if (entry?.result.observationId === observationId && entry.result.status === 'unavailable') load(station, entry);
    },
    destroy(): void {
      destroyed = true;
      for (const station of stations.keys()) drop(station);
    },
  };
}
