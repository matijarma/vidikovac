// Named static sources belong to the lazy map renderer. The public API is
// re-exported by city-map for pure callers, but startup imports no renderer.
import { toLonLat } from '../../../shared/motion/geo';
import { mainShapes, type GraphNetwork, type Network } from '../../../shared/motion/network';
import { LOOP_PATH_DIRECTION } from '../../../shared/motion/schema';
import { vetExternal, vetExternalMap } from '../../../shared/kiosk/external-text-boundary';
import { ROUTE_TYPE_BUS, ROUTE_TYPE_TRAM } from '../motion/schematic';
import { vehicleKind } from './vehicle-mark';
import type { MapPoint, MapLine, MapOutline, PointProperties, PointFeatureCollection, LineFeatureCollection, LineStringFeatureCollection, NetworkFeatureCollection, StopFeatureCollection } from './city-map';
import type { ScreenStop } from '../core/contracts';
import { NOT_VENUES } from './city-layers';

const RESERVED_POINT_PROPS: ReadonlySet<string> = new Set(['id', 'title', 'routeId', 'place']);

/** One collator for the route order on every stop (round 4 kiosk lane, A1: `localeCompare` with options builds
 *  a collator per call, and over 2,000 stops that was a third of the style.load task on a phone). */
const ROUTE_ORDER = new Intl.Collator('hr', { numeric: true });
/** The named sources built once per artefact: city-map.ts asks for them when the style is up and again when
 *  the artefact lands, whichever comes first, and the census reads the stops back. Keyed by the network
 *  object, so a reloaded artefact is built afresh. */
const NETWORK_FEATURES = new WeakMap<Network, NetworkFeatureCollection>();
const STOP_FEATURES = new WeakMap<Network, StopFeatureCollection>();

export function outlineToGeoJson(outline: MapOutline | null): LineStringFeatureCollection {
  const rings: [number, number][][] = [];
  for (const polygon of outline?.polygons ?? []) {
    for (const ring of polygon) if (ring.length >= 4) rings.push(ring);
  }
  if (!outline || rings.length === 0) return { type: 'FeatureCollection', features: [] };
  return { type: 'FeatureCollection', features: [{ type: 'Feature', geometry: { type: 'MultiLineString', coordinates: rings }, properties: { id: outline.id } }] };
}

export function screenStopGeoJson(stop: ScreenStop | null): { type: 'FeatureCollection'; features: unknown[] } {
  if (!stop || !Number.isFinite(stop.lon) || !Number.isFinite(stop.lat)) return { type: 'FeatureCollection', features: [] };
  return { type: 'FeatureCollection', features: [{ type: 'Feature', geometry: { type: 'Point', coordinates: [stop.lon, stop.lat] }, properties: { id: stop.id, name: vetExternal('name', stop.name, 'row') ?? '' } }] };
}

export function pointsToGeoJson(points: readonly MapPoint[]): PointFeatureCollection {
  return {
    type: 'FeatureCollection',
    features: points
      .filter(p => p.at === undefined && Number.isFinite(p.lon) && Number.isFinite(p.lat))
      .flatMap(p => {
        const title = p.title === '' ? '' : vetExternalMap('name', p.title, false);
        if (title === null) return [];
        // A city venue is named or not drawn (city-layers.ts names every venue at every zoom): a disc
        // whose name is empty or was refused would be a programme count nobody can place.
        if (title.trim() === '' && p.place === 'city' && !NOT_VENUES.includes(String(p.props?.category ?? ''))) return [];
        const properties: PointProperties = p.routeId === undefined ? { id: p.id, title } : { id: p.id, title, routeId: p.routeId };
        if (p.place !== undefined) properties.place = p.place;
        for (const [key, value] of Object.entries(p.props ?? {})) {
          if (RESERVED_POINT_PROPS.has(key) || value === undefined) continue;
          properties[key] = typeof value === 'string' && ['name', 'address', 'badge', 'label'].includes(key)
            ? vetExternalMap(key === 'address' ? 'address' : 'name', value, false) ?? '' : value;
        }
        return [{ type: 'Feature' as const, geometry: { type: 'Point' as const, coordinates: [p.lon, p.lat] as [number, number] }, properties }];
      }),
  };
}

export function linesToGeoJson(lines: readonly MapLine[]): LineFeatureCollection {
  return {
    type: 'FeatureCollection',
    features: lines
      .filter(l => l.coordinates.length >= 2 && l.coordinates.every(([lon, lat]) => Number.isFinite(lon) && Number.isFinite(lat)))
      .flatMap(l => {
        const title = l.title === '' ? '' : vetExternalMap('name', l.title, false);
        return title === null ? [] : [{ type: 'Feature' as const, geometry: { type: 'LineString' as const, coordinates: l.coordinates }, properties: { id: l.id, title } }];
      }),
  };
}

/** Every shape index on some route's normal route (mainShapes). */
function mainShapeSet(net: Network): Set<number> {
  const set = new Set<number>();
  for (const id of net.routes.keys()) for (const idx of mainShapes(net, id)) set.add(idx);
  return set;
}

export function networkToGeoJson(net: Network): NetworkFeatureCollection {
  const known = NETWORK_FEATURES.get(net);
  if (known) return known;
  const main = mainShapeSet(net);
  const built: NetworkFeatureCollection = {
    type: 'FeatureCollection',
    features: net.shapes.map((shape, idx) => ({ shape, idx })).filter(({ shape }) => shape.pts.length >= 2).map(({ shape, idx }, i) => {
      const route = net.routes.get(shape.route);
      return {
        type: 'Feature' as const,
        geometry: { type: 'LineString' as const, coordinates: shape.pts.map(toLonLat) },
        properties: { shape: i, sid: idx, route: shape.route, short: vetExternal('headsign', route?.short ?? shape.route, 'row') ?? '', kind: vehicleKind(route?.type ?? -1), main: main.has(idx) },
      };
    }),
  };
  NETWORK_FEATURES.set(net, built);
  return built;
}

/** Interchange and label rank remain properties of the original platform
 * name. A rejected name cannot enter the source's text field. */
export function stopsToGeoJson(net: Network): StopFeatureCollection {
  const known = STOP_FEATURES.get(net);
  if (known) return known;
  const main = mainShapeSet(net);
  const rows = net.stops.map(stop => {
    const routes = [...new Set(stop.on.map(on => net.shapes[on.shape]?.route).filter((r): r is string => Boolean(r)))]
      .sort(ROUTE_ORDER.compare);
    const lines = routes.filter(r => stop.on.some(on => main.has(on.shape) && net.shapes[on.shape]?.route === r));
    const types = routes.map(r => net.routes.get(r)?.type);
    return { stop, routes, lines, tram: types.includes(ROUTE_TYPE_TRAM), bus: types.includes(ROUTE_TYPE_BUS) };
  });
  const labelled = new Map<string, { id: string; rank: number }>();
  // Geometry stays useful for the route styling, not for claiming a bus stop has tram service.
  const paths = (net as Partial<GraphNetwork>).paths;
  const servedTram = paths?.some(path => path.served !== undefined) ? new Set<string>() : null;
  if (servedTram && paths) for (const path of paths) {
    if (path.direction === LOOP_PATH_DIRECTION || net.routes.get(path.route)?.type !== ROUTE_TYPE_TRAM) continue;
    for (const { stop } of path.served ?? []) {
      const platform = net.stops[stop];
      if (platform) servedTram.add(platform.id);
    }
  }
  const interchange = new Map<string, { tram: boolean; terminal: boolean }>();
  for (const { stop, routes, tram } of rows) {
    const best = labelled.get(stop.name);
    if (!best || routes.length > best.rank || (routes.length === best.rank && stop.id < best.id)) labelled.set(stop.name, { id: stop.id, rank: routes.length });
    const seen = interchange.get(stop.name) ?? { tram: false, terminal: false };
    interchange.set(stop.name, { tram: seen.tram || (servedTram?.has(stop.id) ?? tram), terminal: seen.terminal || stop.terminal });
  }
  const built: StopFeatureCollection = {
    type: 'FeatureCollection',
    features: rows.map(({ stop, routes, lines, tram, bus }) => {
      const hub = interchange.get(stop.name)!;
      return {
        type: 'Feature' as const,
        geometry: { type: 'Point' as const, coordinates: toLonLat(stop.p) },
        properties: {
          id: stop.id, name: vetExternal('name', stop.name, 'row') ?? '', routes, lines, rank: routes.length, tram, bus,
          label: labelled.get(stop.name)?.id === stop.id, tramInterchange: hub.tram && hub.terminal,
        },
      };
    }),
  };
  STOP_FEATURES.set(net, built);
  return built;
}
