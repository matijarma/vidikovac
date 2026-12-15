// Pure Sada answers. The caller owns the clock, source snapshots and location choice.
import { arrivalsAt, type ArrivalRow } from '../../../shared/city/arrivals';
import { closureEndKnown } from '../../../shared/city/closures';
import { locatedEvents } from '../../../shared/city/events';
import { distanceM, located, normalName } from '../../../shared/city/geo';
import { noticeCandidates, noticeLines, zetNoticeLink } from '../../../shared/city/notices';
import { positionsUnavailable } from '../../../shared/city/service-state';
import type { CityState, DepartureBoard } from '../../../shared/city/types';
import { weatherSnapshotAt } from '../../../shared/city/weather-freshness';
import { externalText, type ExternalTextKind } from '../../../shared/kiosk/external-text';
import type { FeedItem, ModuleId, ModuleSnapshot, Severity } from '../../../worker/feed/schema';
import { platformIds } from '../common/arrivals';
import { activeWarnings, closuresByDistance, sourceState, weatherNow, type SourceState } from '../common/local';
import { cityStrings } from '../common/strings';
import { publicItemKey, type FeedSnapshots, type ScreenStop } from '../core/contracts';
import type { I18n } from '../i18n/i18n';
import { dataText } from '../panels/panel';
import { PROGRAMME_MODULES, programmeItems } from './curated';
import { cancelledTrips, liveFixes, NEARBY_DESK_ROWS, NEARBY_PHONE_ROWS } from './feed';
import { usableOrigin, type LocationSnapshot, type ResolvedOrigin } from './location';
import type { NearbyRow } from './nearby';
import { resolveOriginPlace, type PlaceContext } from './place';

export type GeographicScope = { kind: 'city' } | { kind: 'nearby'; origin: ResolvedOrigin; radiusM: number };

export interface NowInput {
  scope: GeographicScope;
  snapshots: FeedSnapshots;
  city: CityState;
  /** Boards already in hand; unrelated platforms are ignored, all boards are ignored in city scope. */
  boards: readonly DepartureBoard[];
  now: number;
  locale: string;
  i18n: I18n;
  stops?: readonly ScreenStop[];
  opportunityLimit?: 8 | 12;
  venuePoint?: (item: FeedItem) => { lon: number; lat: number } | null;
  venueName?: (item: FeedItem) => string | null;
}

/** Compatible row/detail fields; warning/weather and event precision need the new renderer. */
export interface NowRow extends Omit<NearbyRow, 'kind'> {
  kind: 'warning' | 'weather' | 'notice' | 'closure' | 'event';
  module: ModuleId;
  /** Source health, not a claim that the row's fact was observed at fetch time. */
  state: SourceState;
  /** Day/range programme dates must not be rendered as an exact opening time. */
  precision?: 'time' | 'day' | 'range';
  /** The source window is in progress; its historical opening clock is not a start today. */
  ongoing?: boolean;
  /** Present only for a located opportunity and a usable origin. Never inferred from a camera. */
  distanceM?: number;
}

export interface NowBoarding {
  /** Exact origin and the separately resolved departuresStop, ready for departuresBlock's adapter. */
  place: PlaceContext;
  stop: ScreenStop;
  platformIds: readonly string[];
  boards: readonly DepartureBoard[];
  rows: ArrivalRow[];
  state: SourceState;
  livePositions: boolean;
}

export interface NowSelection {
  scope: GeographicScope;
  conditions: NowRow[];
  boarding: NowBoarding | null;
  opportunities: NowRow[];
  /** Missing ('loading'), failed ('down') and successful empty ('live') sources remain distinct. */
  sources: Partial<Record<ModuleId, SourceState>>;
}

const SOURCE_MODULES = ['dhmz-cap', 'dhmz-now', 'prometnice', 'zet-rt', ...PROGRAMME_MODULES] as const;
const MAX_CONDITIONS = 4;
const SEVERITY: Record<Severity, number> = { info: 0, minor: 1, moderate: 2, severe: 3, extreme: 4 };

/** Re-evaluate each tick; a remembered device choice is not itself an available origin. */
export function nowScope(location: LocationSnapshot, now: number, radiusM: number): GeographicScope {
  const origin = usableOrigin(location, now);
  return origin ? { kind: 'nearby', origin, radiusM } : { kind: 'city' };
}

export function selectNow(input: NowInput): NowSelection {
  const weather = weatherSnapshotAt(input.snapshots['dhmz-now'], input.now);
  const sources: NowSelection['sources'] = {};
  for (const module of SOURCE_MODULES) sources[module] = sourceState(module === 'dhmz-now' ? weather : input.snapshots[module]);
  return {
    scope: input.scope,
    conditions: conditionRows(input, weather).slice(0, MAX_CONDITIONS),
    boarding: boardingContext(input),
    opportunities: opportunityRows(input).slice(0, input.opportunityLimit === NEARBY_DESK_ROWS ? NEARBY_DESK_ROWS : NEARBY_PHONE_ROWS),
    sources,
  };
}

/** Hold row membership/order across movement, not evidence or old distance claims. */
export function presentNow(input: NowInput, previous: NowSelection | null, deferRelevance: boolean): { answer: NowSelection; pending: boolean } {
  const answer = selectNow(input);
  if (!deferRelevance || !previous || input.scope.kind === 'city' || previous.scope.kind === 'city'
    || previous.scope.origin.mode !== input.scope.origin.mode) return { answer, pending: false };
  const fresh = new Map(answer.opportunities.map(row => [row.id, row]));
  // Rebuild old subjects from today's actual programme before carrying them: an expired/failed/unsafe item never stays.
  const city = new Map(opportunityRows({ ...input, scope: { kind: 'city' } }).map(row => [row.id, row]));
  const opportunities = previous.opportunities.flatMap(row => {
    const current = fresh.get(row.id) ?? city.get(row.id);
    return current ? [current] : [];
  });
  const pending = opportunities.map(row => row.id).join('|') !== answer.opportunities.map(row => row.id).join('|');
  return { answer: pending ? { ...answer, opportunities } : answer, pending };
}

function boardingContext(input: NowInput): NowBoarding | null {
  if (input.scope.kind === 'city') return null;
  const place = resolveOriginPlace({ origin: input.scope.origin, stops: input.stops });
  const stop = place?.departuresStop;
  if (!place || !stop) return null;
  const ids = platformIds(stop, input.stops);
  const boards = input.boards.filter(board => board.operator === 'zet' && ids.includes(board.stopId));
  const livePositions = !positionsUnavailable(input.snapshots['zet-rt'], input.now);
  const answer = arrivalsAt(
    boards.map(board => board.status === 'down' ? { ...board, departures: [] } : board),
    livePositions ? liveFixes(input.snapshots['zet-rt'], input.now) : [], input.now,
    { stopIds: ids, rows: Number.MAX_SAFE_INTEGER, cancelled: cancelledTrips(input.snapshots['zet-rt']) },
  );
  return {
    place, stop, platformIds: ids, boards,
    rows: answer.rows.filter(row => safe('headsign', row.routeName) && safe('headsign', row.headsign || row.routeName)).slice(0, 3),
    state: answer.status === 'none' ? 'loading' : answer.status,
    livePositions,
  };
}

/** The programme's actual dates in Zagreb, not an arbitrary week-long quota or an invented centre. */
function opportunityRows(input: NowInput): NowRow[] {
  const items = programmeItems(input.snapshots)
    .filter(item => item.kind === 'event' && itemState(input, item) !== 'down'
      && localProgramme(item, input.city)
      && safe('title', item.title))
    .sort(byIdentity);
  const rows: NowRow[] = [];
  for (const event of locatedEvents(items, input.city.places, input.now, 'today')) {
    const item = event.item;
    const precision = dataText(item, 'precision');
    if (precision !== 'time' && precision !== 'day' && precision !== 'range') continue;
    const venue = event.venueIds.length === 1 ? input.city.places.find(place => place.id === event.venueIds[0]) : undefined;
    const point = venue && located(venue) ? { lon: venue.lon, lat: venue.lat } : itemPoint(item) ?? input.venuePoint?.(item) ?? null;
    const venueName = venue?.name || dataText(item, 'venue') || input.venueName?.(item) || '';
    if (venueName && !safe('name', venueName)) continue;
    const d = input.scope.kind === 'nearby' && point ? distanceM(input.scope.origin, point) : undefined;
    if (input.scope.kind === 'nearby' && (d === undefined || !(d <= input.scope.radiusM))) continue;
    rows.push({
      ...itemRow(input, item, 'event'), sub: venueName, precision, ongoing: event.ongoing,
      ...(d !== undefined ? { distanceM: d } : {}),
      ...(point ? { map: { id: venue?.id ?? `${item.module}:${item.id}`, geometry: { type: 'Point', coordinates: [point.lon, point.lat] } } } : {}),
    });
  }
  // A month-long exhibition is a useful dated listing, but cannot crowd out tonight's actual start times.
  return rows.sort((a, b) => Number(a.precision !== 'time' || a.ongoing) - Number(b.precision !== 'time' || b.ongoing)
    || (a.atMs ?? Infinity) - (b.atMs ?? Infinity) || a.id.localeCompare(b.id));
}

/** Most programme sources are already local; the museum additionally publishes guest exhibitions nationwide. */
function localProgramme(item: FeedItem, cityState: CityState): boolean {
  const city = normalName(dataText(item, 'city'));
  if (city) return city === 'zagreb';
  if (dataText(item, 'source') !== 'etnografski') return true;
  // Positive location evidence, not a blacklist of other cities or an organiser-based venue guess.
  const venue = normalName(dataText(item, 'venue'));
  return /(?:^| )zagreb(?: |$)/.test(venue)
    || cityState.places.some(place => place.category === 'culture' && located(place) && normalName(place.name) === venue);
}

function conditionRows(input: NowInput, weather: ModuleSnapshot | undefined): NowRow[] {
  const warnings = activeWarnings(input.snapshots['dhmz-cap'], input.now)
    .filter(item => item.kind === 'warning' && safe('title', item.title))
    .sort((a, b) => SEVERITY[b.severity ?? 'info'] - SEVERITY[a.severity ?? 'info']
      || (instant(a.at) ?? 0) - (instant(b.at) ?? 0) || byIdentity(a, b))
    .map(item => itemRow(input, item, 'warning'));

  const programme = programmeItems(input.snapshots).filter(item => itemState(input, item) !== 'down');
  // City-wide network changes matter in both scopes. The named routes come from the notice itself,
  // never from an invented default board, and the shared notice policy still checks its publication window.
  const lines = new Set(programme.flatMap(item => noticeLines(`${item.title} ${item.summary ?? ''}`)));
  const notices = noticeCandidates(programme, input.now, lines)
    .filter(item => safe('title', item.title)).slice(0, 1)
    .map(item => ({ ...itemRow(input, item, 'notice'), href: zetNoticeLink(item.link) }));

  const near = input.scope.kind === 'nearby' ? { ...input.scope.origin, id: 'origin', name: '', routes: [] } : null;
  const closures = closuresByDistance(input.snapshots.prometnice, near, input.now)
    .filter(({ item, distanceM: d }) => safe('name', item.title)
      && (input.scope.kind === 'city' || (d !== null && d <= input.scope.radiusM)))
    .sort((a, b) => (a.distanceM ?? Infinity) - (b.distanceM ?? Infinity)
      || (instant(a.item.until) ?? Infinity) - (instant(b.item.until) ?? Infinity) || byIdentity(a.item, b.item))
    .slice(0, 2)
    .map(({ item }) => ({
      ...itemRow(input, item, 'closure'), atMs: instant(item.until), endKnown: closureEndKnown(item, input.now),
      sub: safeOptional('summary', item.summary) || input.i18n.t('city.nearby.closed'),
    }));

  const observation = weather?.items[0];
  const current = weatherNow(weather ? [weather] : [], cityStrings(input.locale), input.locale, input.now);
  const title = [current.temperature, current.condition].filter(Boolean).join(' · ');
  const conditions: NowRow[] = observation && current.state !== 'down' && title && safe('title', title) && safe('name', current.station)
    ? [{ ...itemRow(input, observation, 'weather'), title, sub: current.station, atMs: current.observedMs, state: current.state, layer: 'zrak-i-nebo' }]
    : [];
  return [...warnings, ...notices, ...closures, ...conditions];
}

function itemRow(input: NowInput, item: FeedItem, kind: NowRow['kind']): NowRow {
  const until = instant(item.until);
  return {
    id: `${kind}:${item.module}:${item.id}`, kind, atMs: instant(item.at), always: false, live: false,
    title: item.title, sub: safeOptional('summary', item.summary), module: item.module,
    source: dataText(item, 'source') || item.module, state: itemState(input, item),
    selection: { kind: 'item', module: item.module, id: publicItemKey(item.module, item.id) },
    ...(until !== null ? { untilMs: until } : {}),
  };
}

function itemState(input: NowInput, item: FeedItem): SourceState {
  const snapshot = input.snapshots[item.module];
  if (!snapshot || snapshot.status === 'down') return sourceState(snapshot);
  const source = snapshot.sources?.[dataText(item, 'source')];
  // A live subsource cannot make a held module current again.
  return source?.status === 'down' ? 'down' : snapshot.status === 'stale' ? 'stale' : source?.status ?? snapshot.status;
}

function byIdentity(a: FeedItem, b: FeedItem): number {
  return a.module.localeCompare(b.module) || a.id.localeCompare(b.id);
}

function safe(kind: ExternalTextKind, value: string): boolean {
  return externalText(kind, value, { surface: 'row' }).ok;
}

function safeOptional(kind: ExternalTextKind, value: string | undefined): string {
  return value && safe(kind, value) ? value : '';
}

function instant(value: string | undefined): number | null {
  const at = Date.parse(value ?? '');
  return Number.isFinite(at) ? at : null;
}

function itemPoint(item: FeedItem): { lon: number; lat: number } | null {
  if (item.geo?.type !== 'Point') return null;
  const [lon, lat] = item.geo.coordinates as number[];
  return Number.isFinite(lon) && Number.isFinite(lat) ? { lon: lon!, lat: lat! } : null;
}
