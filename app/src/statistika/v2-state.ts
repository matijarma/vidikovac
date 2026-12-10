// What the page shows is what its address says. The address carries the view
// (prikaz=razdoblje|sada) and the report's own parameter names (days, day,
// band, mode, platform, route, direction, proxy, crossing), so a shared link
// shows its sender's view and the JSON behind it is one rename away. lagano
// and ugradeno pass through untouched. Platform, route and crossing identities
// are only ever taken from the catalogue: an address naming something the
// catalogue lacks is resolved to the nearest eligible choice, never echoed.
import {
  TRANSIT_DAY_CLASSES,
  TRANSIT_DEFAULT_DAYS,
  TRANSIT_REPORT_DAYS,
  TRANSIT_TIME_BANDS,
  type PlatformRouteDirection,
  type TransitCatalogueEnvelope,
  type TransitDayClass,
  type TransitPlatform,
  type TransitReportDays,
  type TransitRoute,
  type TransitTimeBand,
} from '../../../shared/statistika-v2';
import type { BoardingProxyKind, TransitDirection, TransitMode } from '../../../shared/transit-observations';

export type View = 'razdoblje' | 'sada';
export const VIEWS: readonly View[] = ['razdoblje', 'sada'];

/** The period controls' defaults besides the length (TRANSIT_DEFAULT_DAYS, ninety completed days): every day, the root-approved daytime band, tram. */
export const DEFAULT_DAY: TransitDayClass = 'all';
export const DEFAULT_BAND: TransitTimeBand = 'day';
export const DEFAULT_MODE: TransitMode = 'tram';

export interface Choice {
  platform: string;
  route: string;
  direction: TransitDirection;
  proxy: BoardingProxyKind;
}

/** The address, parsed: closed vocabularies checked, identities still unchecked strings. */
export interface PageState {
  view: View;
  mode: TransitMode;
  days: TransitReportDays;
  day: TransitDayClass;
  band: TransitTimeBand;
  platform: string | null;
  route: string | null;
  direction: TransitDirection | null;
  proxy: BoardingProxyKind | null;
  crossing: string | null;
}

/** Parameters that belong to the page's other features and are carried along as they are. */
const PASS_THROUGH = ['lagano', 'ugradeno', 'DEV'] as const;
/** Longest identity the address may carry; the catalogue decides whether it names anything. */
const MAX_ID = 200;

function pick<T extends string | number>(raw: string | null, allowed: readonly T[], fallback: T): T {
  if (raw === null) return fallback;
  const hit = allowed.find((v) => String(v) === raw);
  return hit ?? fallback;
}

function id(raw: string | null): string | null {
  if (raw === null) return null;
  const v = raw.trim();
  return v.length > 0 && v.length <= MAX_ID && !/[\u0000-\u001f]/.test(v) ? v : null;
}

export function parseState(search: string): PageState {
  const q = new URLSearchParams(search);
  const direction = q.get('direction');
  const proxy = q.get('proxy');
  return {
    view: pick(q.get('prikaz'), VIEWS, 'razdoblje'),
    mode: pick<TransitMode>(q.get('mode'), ['tram', 'bus'], DEFAULT_MODE),
    days: pick(q.get('days'), TRANSIT_REPORT_DAYS, TRANSIT_DEFAULT_DAYS),
    day: pick(q.get('day'), TRANSIT_DAY_CLASSES, DEFAULT_DAY),
    band: pick(q.get('band'), TRANSIT_TIME_BANDS, DEFAULT_BAND),
    platform: id(q.get('platform')),
    route: id(q.get('route')),
    direction: direction === '0' ? 0 : direction === '1' ? 1 : null,
    proxy: proxy === 'arrival' || proxy === 'terminal-departure' ? proxy : null,
    crossing: id(q.get('crossing')),
  };
}

/** The address for a state, keeping lightweight, embedded and DEV review flags. */
export function stateSearch(state: PageState, current: string): string {
  const from = new URLSearchParams(current);
  const q = new URLSearchParams();
  q.set('prikaz', state.view);
  if (state.platform !== null) q.set('platform', state.platform);
  if (state.route !== null) q.set('route', state.route);
  if (state.direction !== null) q.set('direction', String(state.direction));
  if (state.proxy !== null) q.set('proxy', state.proxy);
  q.set('days', String(state.days));
  q.set('day', state.day);
  q.set('band', state.band);
  q.set('mode', state.mode);
  if (state.crossing !== null) q.set('crossing', state.crossing);
  for (const key of PASS_THROUGH) {
    const v = from.get(key);
    if (v !== null) q.set(key, v);
  }
  return `?${q.toString()}`;
}

// ---- eligibility -----------------------------------------------------------

/**
 * A next-boarding option: a revenue run that may pick passengers up and is not
 * the inbound end of its trip. Unknown pickup/revenue (null) stays offered;
 * only what is KNOWN not to board is left out.
 */
export function boardable(rd: PlatformRouteDirection): boolean {
  return rd.pickupAllowed !== false && rd.revenue !== false && rd.terminalRole !== 'inbound';
}

function routeIndex(catalogue: TransitCatalogueEnvelope): Map<string, TransitRoute> {
  return new Map(catalogue.routes.map((r) => [r.id, r]));
}

/** The boardable route-directions of one platform for one mode, in catalogue order. */
export function platformOptions(platform: TransitPlatform, routes: Map<string, TransitRoute>, mode: TransitMode): PlatformRouteDirection[] {
  return platform.routeDirections.filter((rd) => boardable(rd) && routes.get(rd.routeId)?.mode === mode);
}

/**
 * The selection an address without one opens on: the first of the ten frozen
 * launch selections (docs/recovery-qualification-cohort.json, a test holds the
 * two equal), Trg bana J. Jelačića towards Borongaj on line 17. Taken only
 * when the catalogue offers exactly it; otherwise the catalogue's first
 * eligible choice stands, as for any address.
 */
export const LAUNCH_SELECTION: Readonly<{ platform: string; route: string; direction: TransitDirection }> = { platform: '106_1', route: '17', direction: 0 };

export interface ResolvedSelection {
  choice: Choice | null;
  /** True when the address named something the catalogue does not offer, and a nearer choice was taken. */
  adjusted: boolean;
  crossing: string | null;
}

/**
 * The address wins where the catalogue offers it; each level that does not is
 * replaced by the first eligible option at that level, in catalogue order:
 * platform, then route, then direction, then proxy.
 */
export function resolveSelection(state: PageState, catalogue: TransitCatalogueEnvelope): ResolvedSelection {
  if (state.platform === null && state.route === null && state.direction === null && state.mode === 'tram') {
    const launch = { ...state, ...LAUNCH_SELECTION };
    const offered = resolveAddress(launch, catalogue);
    const c = offered.choice;
    // Platform, route and direction came from here, not from the address: only a crossing or passage it named can be adjusted.
    if (c && c.platform === launch.platform && c.route === launch.route && c.direction === launch.direction) return offered;
  }
  return resolveAddress(state, catalogue);
}

function resolveAddress(state: PageState, catalogue: TransitCatalogueEnvelope): ResolvedSelection {
  const routes = routeIndex(catalogue);
  const usable = catalogue.platforms.filter((p) => platformOptions(p, routes, state.mode).length > 0);
  const crossing = state.crossing !== null && catalogue.crossings.some((c) => c.id === state.crossing) ? state.crossing : null;
  let adjusted = state.crossing !== null && crossing === null;
  if (usable.length === 0) return { choice: null, adjusted: adjusted || state.platform !== null, crossing };

  const platform = usable.find((p) => p.id === state.platform) ?? usable[0]!;
  if (state.platform !== null && platform.id !== state.platform) adjusted = true;
  const options = platformOptions(platform, routes, state.mode);

  const routeIds = unique(options.map((o) => o.routeId));
  const route = state.route !== null && routeIds.includes(state.route) ? state.route : routeIds[0]!;
  if (state.route !== null && route !== state.route) adjusted = true;

  const directions = unique(options.filter((o) => o.routeId === route).map((o) => o.direction));
  const direction = state.direction !== null && directions.includes(state.direction) ? state.direction : directions[0]!;
  if (state.direction !== null && direction !== state.direction) adjusted = true;

  const proxies = unique(options.filter((o) => o.routeId === route && o.direction === direction).map((o) => o.proxy));
  const proxy = state.proxy !== null && proxies.includes(state.proxy) ? state.proxy : proxies[0]!;
  if (state.proxy !== null && proxy !== state.proxy) adjusted = true;

  return { choice: { platform: platform.id, route, direction, proxy }, adjusted, crossing };
}

function unique<T>(values: readonly T[]): T[] {
  const out: T[] = [];
  for (const v of values) if (!out.includes(v)) out.push(v);
  return out;
}

// ---- what the selects offer ------------------------------------------------

export interface Option<V extends string = string> {
  value: V;
  label: string;
}

/** Modes present among the catalogue's routes, tram first. */
export function modeOptions(catalogue: TransitCatalogueEnvelope): TransitMode[] {
  const present = new Set(catalogue.routes.map((r) => r.mode));
  return (['tram', 'bus'] as const).filter((m) => present.has(m));
}

/**
 * Physical platforms with at least one boarding option, as "Name (platform) · smjer A, B"
 * so two platforms of one stop never share a label. Sorted by name for reading
 * (a local copy; the catalogue's own order still decides the default choice).
 */
export function platformChoices(catalogue: TransitCatalogueEnvelope, mode: TransitMode): Option[] {
  const routes = routeIndex(catalogue);
  const out: (Option & { sortKey: string })[] = [];
  for (const p of catalogue.platforms) {
    const options = platformOptions(p, routes, mode);
    if (options.length === 0) continue;
    const heads = unique(options.map((o) => o.headsign).filter((h) => h.length > 0));
    const base = p.platformName ? `${p.name} (${p.platformName})` : p.name;
    out.push({ value: p.id, label: heads.length > 0 ? `${base} · smjer ${heads.join(', ')}` : base, sortKey: base });
  }
  const collator = new Intl.Collator('hr', { sensitivity: 'base', numeric: true });
  out.sort((a, b) => collator.compare(a.sortKey, b.sortKey) || collator.compare(a.label, b.label));
  return out.map(({ value, label }) => ({ value, label }));
}

export function routeChoices(catalogue: TransitCatalogueEnvelope, platformId: string, mode: TransitMode): Option[] {
  const routes = routeIndex(catalogue);
  const platform = catalogue.platforms.find((p) => p.id === platformId);
  if (!platform) return [];
  const ids = unique(platformOptions(platform, routes, mode).map((o) => o.routeId));
  return ids.map((rid) => {
    const r = routes.get(rid)!;
    return { value: rid, label: r.name && r.name !== r.shortName ? `${r.shortName} · ${r.name}` : r.shortName };
  });
}

export function directionChoices(catalogue: TransitCatalogueEnvelope, platformId: string, routeId: string, mode: TransitMode): Option<'0' | '1'>[] {
  const routes = routeIndex(catalogue);
  const platform = catalogue.platforms.find((p) => p.id === platformId);
  if (!platform) return [];
  const out: Option<'0' | '1'>[] = [];
  for (const o of platformOptions(platform, routes, mode)) {
    if (o.routeId !== routeId) continue;
    const value = String(o.direction) as '0' | '1';
    if (out.some((x) => x.value === value)) continue;
    out.push({ value, label: o.headsign ? `smjer ${o.headsign}` : `smjer ${value === '0' ? 'A' : 'B'}` });
  }
  return out;
}

/** Both passage proxies, only where the same platform, route and direction is offered with both. */
export function proxyChoices(catalogue: TransitCatalogueEnvelope, choice: Choice, mode: TransitMode): BoardingProxyKind[] {
  const routes = routeIndex(catalogue);
  const platform = catalogue.platforms.find((p) => p.id === choice.platform);
  if (!platform) return [];
  return unique(platformOptions(platform, routes, mode).filter((o) => o.routeId === choice.route && o.direction === choice.direction).map((o) => o.proxy));
}

export interface ChoiceNames {
  platform: string;
  route: string;
  headsign: string;
  terminalRole: PlatformRouteDirection['terminalRole'] | null;
}

/** The catalogue's own names for a resolved choice. */
export function choiceNames(catalogue: TransitCatalogueEnvelope, choice: Choice): ChoiceNames {
  const platform = catalogue.platforms.find((p) => p.id === choice.platform);
  const route = catalogue.routes.find((r) => r.id === choice.route);
  const rd = platform?.routeDirections.find((o) => o.routeId === choice.route && o.direction === choice.direction && o.proxy === choice.proxy);
  return {
    platform: platform ? (platform.platformName ? `${platform.name} (${platform.platformName})` : platform.name) : choice.platform,
    route: route?.shortName ?? choice.route,
    headsign: rd?.headsign ?? '',
    terminalRole: rd?.terminalRole ?? null,
  };
}
