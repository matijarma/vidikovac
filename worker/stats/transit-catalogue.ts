import { CROSSINGS_VERSION } from '../../shared/motion/crossings';
import { STATISTIKA_V2, type PlatformRouteDirection, type TransitCatalogueEnvelope, type TransitCrossing,
  type TransitPlatform, type TransitRoute } from '../../shared/statistika-v2';
import type { Env } from '../env';
import { loadTimetableCatalogue, timetableMode, transitDigest } from './transit-timetable';

type CatalogueData = Pick<TransitCatalogueEnvelope, 'catalogueVersion' | 'releaseId' | 'platforms' | 'routes' | 'crossings'>;
const validLabel = (x: unknown): x is string => typeof x === 'string' && x.length > 0 && x.length <= 256;
const coordinates = (lat: number, lon: number) => Number.isFinite(lat) && Number.isFinite(lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180;
function badCatalogue(): never { throw new Error('transit-catalogue-invalid'); }

export async function buildTransitCatalogue({ network, trips, crossings, releaseId }: Awaited<ReturnType<typeof loadTimetableCatalogue>>): Promise<CatalogueData> {
  if (network.version !== 3 || trips.version !== 1 || crossings.version !== CROSSINGS_VERSION
    || !validLabel(network.feedVersion) || !validLabel(network.graphHash)
    || trips.feedVersion !== network.feedVersion || crossings.graphHash !== network.graphHash
    || network.routes.id.length > 2_000 || network.stops.id.length > 8_000
    || trips.patterns.route.length > 4_000 || crossings.crossings.length > 1_000) badCatalogue();
  const routes = new Map<string, TransitRoute>();
  for (let i = 0; i < network.routes.id.length; i++) {
    const id = network.routes.id[i], shortName = network.routes.short[i], mode = timetableMode(network.routes.type[i]);
    if (mode === null) continue;
    if (!validLabel(id) || !validLabel(shortName) || routes.has(id)) badCatalogue();
    routes.set(id, { id, name: shortName, shortName, mode });
  }
  let x = 0, y = 0;
  const points = network.stops.p.map(([dx, dy]) => [x += dx, y += dy] as const);
  const stopIndex = new Map(network.stops.id.map((id, i) => [id, i]));
  const directions = new Map<string, Map<string, PlatformRouteDirection>>();
  let stopOccurrences = 0;
  const patterns = trips.patterns;
  for (let i = 0; i < patterns.route.length; i++) {
    const routeId = patterns.route[i], direction = patterns.direction[i];
    if (!routes.has(routeId) || (direction !== 0 && direction !== 1)) continue;
    const headsign = trips.headsigns[patterns.headsign[i]];
    const stops = patterns.stops[i];
    if (!Array.isArray(stops) || typeof headsign !== 'string' || headsign.length > 256
      || (stopOccurrences += stops.length) > 60_000) badCatalogue();
    for (let j = 0; j < stops.length; j++) {
      const id = stops[j];
      if (!stopIndex.has(id)) continue;
      const terminalRole = j === stops.length - 1 ? 'inbound' : j === 0 ? 'outbound' : 'none';
      const proxy = terminalRole === 'outbound' ? 'terminal-departure' : 'arrival';
      const supplied = patterns.pickup?.[i]?.[j];
      const pickupAllowed = terminalRole === 'inbound' ? false : typeof supplied === 'boolean' ? supplied : null;
      const key = JSON.stringify([routeId, direction, headsign, terminalRole]);
      let byKey = directions.get(id);
      if (!byKey) directions.set(id, byKey = new Map());
      const prior = byKey.get(key)?.pickupAllowed;
      const pickup = prior === true || pickupAllowed === true ? true : prior === null || pickupAllowed === null ? null : pickupAllowed;
      byKey.set(key, { routeId, direction, headsign, terminalRole, proxy, pickupAllowed: pickup, revenue: null });
    }
  }
  const platforms: TransitPlatform[] = [];
  for (const [id, byKey] of directions) {
    const i = stopIndex.get(id)!;
    const name = network.stops.name[i];
    const [x, y] = points[i];
    const lon = network.origin[0] + x * network.scale, lat = network.origin[1] + y * network.scale;
    if (!validLabel(id) || !validLabel(name) || !coordinates(lat, lon)) badCatalogue();
    platforms.push({ id, name, platformName: null, lat, lon, routeDirections: [...byKey.values()] });
  }
  const ids = new Set<string>();
  const publicCrossings: TransitCrossing[] = crossings.crossings.map((c) => {
    if (!validLabel(c.id) || !validLabel(c.name) || ids.has(c.id) || !coordinates(c.at[1], c.at[0]) || c.approaches.length > 32) badCatalogue();
    ids.add(c.id);
    const approachIds = new Set<string>();
    const approaches = c.approaches.map((a) => {
      if (!validLabel(a.id) || !validLabel(a.label) || approachIds.has(a.id)) badCatalogue();
      approachIds.add(a.id);
      return { id: a.id, name: a.label };
    });
    return { id: c.id, name: c.name, lat: c.at[1], lon: c.at[0], approaches };
  });
  const content = { platforms, routes: [...routes.values()], crossings: publicCrossings };
  const catalogueVersion = await transitDigest(new TextEncoder().encode(JSON.stringify(content)));
  return { ...content, catalogueVersion, releaseId };
}

// ASSETS is immutable for this deployment. Retain only the projected data;
// failed loads may retry, and concurrent cache misses share the same parse.
const catalogues = new WeakMap<Fetcher, Promise<CatalogueData>>();
export function loadTransitCatalogue(env: Pick<Env, 'ASSETS'>): Promise<CatalogueData> {
  let result = catalogues.get(env.ASSETS);
  if (!result) {
    result = loadTimetableCatalogue(env).then(buildTransitCatalogue).catch((error: unknown) => {
      catalogues.delete(env.ASSETS);
      throw error;
    });
    catalogues.set(env.ASSETS, result);
  }
  return result;
}
export function transitCatalogueEnvelope(data: CatalogueData, nowMs: number): TransitCatalogueEnvelope {
  return { version: STATISTIKA_V2, status: 'ready', reasons: data.releaseId === null ? ['unpinned-timetable'] : [],
    generatedAtMs: nowMs, ...data };
}
