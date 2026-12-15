// The optional personal place and its separately derived boarding platform.
// The old saved/default precedence is isolated in resolvePlace while callers migrate.
import { DEFAULT_PLACE_STOP_ID, derivePlace } from '../../../shared/city/place';
import type { ScreenStop } from '../core/contracts';
import type { SavedStore } from '../core/saved-store';
import { rankStops, routeType, stopById } from '../common/stops';
import { defaultLocation, type LocationContext, type ResolvedOrigin } from './location';

export interface ResolveOriginPlaceInput {
  origin: ResolvedOrigin | null;
  stops?: readonly ScreenStop[] | null;
}

export { BUS_NEAR_M, TRAM_NEAR_M } from '../../../shared/city/place';

/** The farthest platform the phone boards when the place is not itself a stop. */
export const DEPARTURES_STOP_M = 800;
/** The place without a saved stop or a reference [O-65]: the stop's own name. */
export const DEFAULT_PLACE_NAME = 'Trg bana J. Jelačića';
/** Where an unnamed reference point sits when no street is known for it. */
const CITY_NAME = 'Zagreb';
/** Trg bana J. Jelačića's point (DEFAULT_PLACE_STOP_ID, city/location.ts), used until the catalogue is in hand. */
const DEFAULT_POINT = defaultLocation();

export type PlaceKind = ResolvedOrigin['mode'] | 'saved' | 'nearest' | 'address' | 'city';

export interface PlaceContext {
  /** A known label or stop name. Unlabelled origins leave naming to the caller. */
  name: string;
  lon: number;
  lat: number;
  kind: PlaceKind;
  /** The explicitly selected stop, if the catalogue knows it (legacy resolver excepted). */
  stop: ScreenStop | null;
  /** The platform the departures block boards; null when none is within DEPARTURES_STOP_M or the catalogue is not in hand. */
  departuresStop: ScreenStop | null;
}

/** @deprecated Temporary compatibility for callers not yet using optional origins. */
export interface ResolvePlaceInput {
  saved?: Pick<SavedStore, 'list'>;
  stops?: readonly ScreenStop[];
  location?: LocationContext;
}

const isTram = (routeId: string): boolean => routeType(routeId) === 0;

/** The nearest platform to a point within DEPARTURES_STOP_M, whatever its mode. */
function departuresNear(point: { lon: number; lat: number }, stops: readonly ScreenStop[] | null | undefined): ScreenStop | null {
  if (!stops?.length) return null;
  const [nearest] = rankStops(stops, { near: point, limit: 1 });
  // The catalogue's own row, not the ranked copy with its distance field.
  return nearest && nearest.distanceM !== null && nearest.distanceM <= DEPARTURES_STOP_M ? stopById(stops, nearest.id) : null;
}

/** Resolve an already validated origin without changing its coordinates or inventing a fallback. */
export function resolveOriginPlace({ origin, stops }: ResolveOriginPlaceInput): PlaceContext | null {
  if (!origin) return null;
  const stop = origin.mode === 'fixed' && origin.stopId && stops ? stopById(stops, origin.stopId) : null;
  return {
    name: origin.label?.trim() || stop?.name || '',
    lon: origin.lon, lat: origin.lat, kind: origin.mode, stop,
    departuresStop: (stop && departuresNear(origin, [stop])) ?? departuresNear(origin, stops),
  };
}

const fromStop = (kind: PlaceKind, stop: ScreenStop): PlaceContext =>
  ({ name: stop.name, lon: stop.lon, lat: stop.lat, kind, stop, departuresStop: stop });

/** @deprecated Temporary compatibility for callers not yet using optional origins. */
export function resolvePlace(input: ResolvePlaceInput): PlaceContext {
  const { saved, stops, location } = input;
  // 1. The first saved stop the catalogue resolves (a saved id is a platform id).
  if (stops && saved) {
    for (const ref of saved.list()) {
      if (ref.kind !== 'stop') continue;
      const stop = stopById(stops, ref.id);
      if (stop) return fromStop('saved', stop);
    }
  }
  // 2. Near the reference the person gave: tram if near, else bus, else the point itself.
  if (location && location.kind !== 'city') {
    if (stops?.length) {
      const place = derivePlace({ lon: location.lon, lat: location.lat, name: location.name }, stops, isTram);
      const stop = place.stopId ? stopById(stops, place.stopId) : null;
      if (stop) return fromStop('nearest', stop);
    }
    return {
      name: location.name.trim() || CITY_NAME, lon: location.lon, lat: location.lat, kind: 'address',
      stop: null, departuresStop: departuresNear(location, stops),
    };
  }
  // 3. Trg bana J. Jelačića [O-65]: the list and the departures always have a place.
  const trg = stops ? stopById(stops, DEFAULT_PLACE_STOP_ID) : null;
  return {
    name: DEFAULT_PLACE_NAME, lon: trg?.lon ?? DEFAULT_POINT.lon, lat: trg?.lat ?? DEFAULT_POINT.lat, kind: 'city',
    stop: null, departuresStop: trg ?? departuresNear(DEFAULT_POINT, stops),
  };
}
