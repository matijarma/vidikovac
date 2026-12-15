/** Small, ordered public stop references. No map or network decoder on this path. */
export interface RouteStopIndex {
  version: 1;
  feedVersion: string;
  stops: Readonly<Record<string, string>>;
  routes: Readonly<Record<string, readonly string[]>>;
}

const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;

function isRouteStopIndex(value: unknown): value is RouteStopIndex {
  if (!record(value) || value.version !== 1 || !text(value.feedVersion) || !record(value.stops) || !record(value.routes)) return false;
  const stops = value.stops;
  return Object.entries(stops).every(([id, name]) => text(id) && text(name))
    && Object.entries(value.routes).every(([routeId, ids]) => text(routeId) && Array.isArray(ids) && ids.every((id) => text(id) && Object.hasOwn(stops, id)));
}

/** Load only on route-detail demand. A failed request can be made again. */
export async function loadRouteStops(fetcher: typeof fetch = fetch): Promise<RouteStopIndex | null> {
  try {
    const response = await fetcher('/data/zet-route-stops.json');
    if (!response.ok) return null;
    const value: unknown = await response.json();
    return isRouteStopIndex(value) ? value : null;
  } catch {
    return null;
  }
}
