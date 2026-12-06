import type { Attribution } from '../feed/schema';
import type { ZetRoutes } from '../feed/modules/zet-routes';
import { OPEN_LICENCE } from '../feed/licence';

export const ZET_RT_URL = 'https://www.zet.hr/gtfs-rt-protobuf';
/** Below this the difference is noise, not information. */
export const ON_TIME_SECONDS = 30;

export function routeLabel(routeId: string, routes: ZetRoutes): string {
  const route = routes[routeId];
  if (!route) return `Linija ${routeId}`;
  const short = route.shortName || routeId;
  return route.longName ? `${short} ${route.longName}` : `Linija ${short}`;
}

/** The number a rider reads on the front of the tram; the route id when GTFS has no short name. */
export function routeShortName(routeId: string, routes: ZetRoutes): string {
  return routes[routeId]?.shortName || routeId;
}

/** GTFS route_type (0 tram, 3 bus) from the static GTFS, or undefined when
 *  the route is unknown there -- never a guessed type. It rides on every pin
 *  so consumers can tell trams and buses apart before the network loads. */
export function routeType(routeId: string, routes: ZetRoutes): number | undefined {
  const raw = routes[routeId]?.type;
  const parsed = raw === undefined ? NaN : Number(raw);
  return Number.isFinite(parsed) ? parsed : undefined;
}

export function delayWords(seconds: number): string {
  if (!Number.isFinite(seconds) || Math.abs(seconds) < ON_TIME_SECONDS) return 'na vrijeme';
  const minutes = Math.max(1, Math.round(Math.abs(seconds) / 60));
  return seconds > 0 ? `kasni ${minutes} min` : `rani ${minutes} min`;
}


export const ZET_RT_ATTRIBUTION: Attribution = {
  text: 'Public dataset by ZET provided under Open license, dataset source http://www.zet.hr/odredbe/datoteke-u-gtfs-formatu/669',
  url: 'http://www.zet.hr/odredbe/datoteke-u-gtfs-formatu/669',
  licence: OPEN_LICENCE,
};
