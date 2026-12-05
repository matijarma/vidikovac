// The "U blizini" selection layer (app/src/city/nearby.ts, seam S5, WP1 step 2):
// what the wall and the phone list around a place, in time order, within the
// bounds of the brief §12. Eight scenes on fake clocks (the evening peak, late
// evening, the last trams, after the last tram, the quiet hour, the morning
// peak, midday and a ZET outage), then each builder and bound on its own.
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LiveVehicleRef } from '../../shared/city/arrivals';
import { distanceM } from '../../shared/city/geo';
import type { ScreenPlace } from '../../shared/city/place';
import { decodeOsmHours, openPlacesNear, type OpenPlace, type OsmHoursFile } from '../../shared/city/osm-hours';
import { isPublicHoliday } from '../../shared/city/holidays';
import { emptyCity, type CityState, type DepartureBoard, type Place, type Settlement, type StreetStory } from '../../shared/city/types';
import type { FeedItem, ModuleId, ModuleSnapshot } from '../../worker/feed/schema';
import { fetchKulturpunkt } from '../../worker/feed/modules/dogadanja/kulturpunkt';
import {
  ALWAYS_ALTERNATE_MS,
  MAX_DEPARTURES,
  firstSentence,
  nearbyHead,
  nearbyPill,
  openingTimes,
  openingSpans,
  noticeShortTitle,
  RAIL_MAX_DEFAULT,
  placeStory,
  rowBudget,
  selectNearby,
  nextDepartures,
  shorterLabel,
  type NearbyInput,
  type NearbyKind,
  type NearbyRow,
  HELD_DEPARTURE_GRACE_MS, DISPLACE_MINUTES, MINUTE_MARGIN_MS, HELD_AT_STOP_MS, DEPARTED_HOLD_MS, HELD_LIVE_GRACE_MS, DUE_NOW_SLACK_MS,
} from '../../app/src/city/nearby';
import type { FeedSnapshots, ScreenStop } from '../../app/src/core/contracts';
import type { LastRunRoutes, LastRunSnapshot } from '../../app/src/core/lastrun';
import { zagrebDayKey, zagrebHour, zagrebTime } from '../../app/src/format';
import { createDefaultI18n } from '../../app/src/i18n/create-default-i18n';
import { sunTimes } from '../../app/src/ui/solar';
import { nearbyRowMarkup } from '../../app/src/city/nearby-markup';
import { onLaterDay, rowMarkup, timeLabel } from '../../app/src/common/timeline';
import { ZET_RSS_NOVOSTI_URL, ZET_RSS_PROMET_URL, fetchZetRss } from '../../worker/feed/modules/dogadanja/zet-rss';
import { DISCL } from '../../e2e/inventory';
import { NOVOSTI_NOTICE, noticeDayOver, noticeLines, zetNoticeLink } from '../../shared/city/notices';
import { readFeed000396 } from '../fixtures/feed-000396/fixtures';

const hr = createDefaultI18n('hr');
const en = createDefaultI18n('en');
const at = (iso: string): number => Date.parse(iso);
const MIN = 60_000;

// --- the fixture: Trg bana J. Jelačića on Tuesday 22 and Wednesday 23 September 2026 ---

const PLACE: ScreenPlace = { kind: 'tram', name: 'Trg bana J. Jelačića', lon: 15.97726, lat: 45.81286, stopId: '106_1' };
const STOPS: ScreenStop[] = [
  { id: '106_1', name: 'Trg bana J. Jelačića', lon: 15.97726, lat: 45.81286, routes: ['1', '6', '11', '12', '13', '14', '17', '31', '34'] },
  { id: '118_1', name: 'Frankopanska', lon: 15.97, lat: 45.8117, routes: ['1', '6', '11'] },
];

const attribution = { text: 'Izvor: test', url: 'https://example.test/', licence: 'test' };
function snap(module: ModuleId, items: FeedItem[], status: ModuleSnapshot['status'] = 'live'): ModuleSnapshot {
  return { module, tier: 'open', status, fetchedAt: '2026-09-22T05:00:00Z', attribution, items };
}
function item(module: ModuleId, id: string, kind: FeedItem['kind'], title: string, extra: Partial<FeedItem> = {}): FeedItem {
  return { id, module, kind, tier: 'open', title, ...extra };
}

const CLOSURES = [
  item('prometnice', 'c-ilica', 'closure', 'Ilica', { geo: { type: 'LineString', coordinates: [[15.9705, 45.813], [15.972, 45.8131]] }, until: '2026-09-22T16:00:00Z' }), // do 18:00 Tue
  item('prometnice', 'c-vlaska', 'closure', 'Vlaška', { geo: { type: 'Point', coordinates: [15.987, 45.814] }, until: '2026-09-25T20:00:00Z' }), // do 25. 9.
  item('prometnice', 'c-branimirova', 'closure', 'Branimirova', { geo: { type: 'Point', coordinates: [15.98, 45.802] }, until: '2026-10-30T20:00:00Z' }), // third nearest
  item('prometnice', 'c-palmoticeva', 'closure', 'Palmotićeva', { geo: { type: 'Point', coordinates: [15.982, 45.81] } }), // no published end
  item('prometnice', 'c-dubrava', 'closure', 'Dubrava', { geo: { type: 'Point', coordinates: [16.07, 45.83] }, until: '2026-12-01T12:00:00Z' }), // 7 km out
];
const EVENTS = [
  item('dogadanja', 'ev-intersonus', 'event', 'Intersonus', { at: '2026-09-22T17:30:00Z', dateBasis: 'event', data: { source: 'kulturpunkt', venue: 'Kino Europa', precision: 'time' } }),
  item('dogadanja', 'ev-jazz', 'event', 'Jazz večer', { at: '2026-09-23T17:00:00Z', dateBasis: 'event', data: { source: 'kulturpunkt', venue: 'Kino Europa', precision: 'time' } }),
  item('dogadanja', 'ev-mocvara', 'event', 'Koncert u Močvari', { at: '2026-09-22T19:00:00Z', dateBasis: 'event', data: { source: 'kulturpunkt', venue: 'Močvara', precision: 'time' } }),
  item('dogadanja', 'ev-allday', 'event', 'Izložba', { at: '2026-09-22T22:00:00Z', dateBasis: 'event', data: { source: 'kulturpunkt', venue: 'Kino Europa', precision: 'day' } }),
];

const place = (id: string, category: Place['category'], name: string, lon: number, lat: number, extra: Partial<Place> = {}): Place =>
  ({ id, category, name, lon, lat, sourceId: category === 'heritage' ? 'heritage' : category, sourceRecord: id, ...extra });
const square = (lon: number, lat: number): [number, number][][][] => [[[[lon - 0.0003, lat - 0.0002], [lon + 0.0003, lat - 0.0002], [lon + 0.0003, lat + 0.0002], [lon - 0.0003, lat + 0.0002], [lon - 0.0003, lat - 0.0002]]]];
const PLACES: Place[] = [
  place('culture-europa', 'culture', 'Kino Europa', 15.9712, 45.8108, { hours: 'Blagajna: 1h prije početka projekcije' }),
  place('culture-mocvara', 'culture', 'Močvara', 15.97, 45.788),
  place('culture-moderna', 'culture', 'Moderna galerija', 15.979, 45.808, { hours: 'uto-pet 11h-19h, sub i ned 11h-14h, pon zatvoreno', address: 'Andrije Hebranga 1' }),
  place('culture-centar', 'culture', 'Centar za kulturu Trnje', 15.99, 45.815, { hours: 'pon-pet 08h-20h, sub 08h-14h' }),
  place('culture-far', 'culture', 'Centar za kulturu Sesvete', 16.11, 45.83, { hours: 'pon-pet 08h-20h' }),
  place('market-dolac', 'market', 'Tržnica Dolac', 15.9768, 45.8145, { hours: 'http://www.trznice-zg.hr/default.aspx?id=300' }),
  place('heritage-stedionica', 'heritage', 'Zgrada nekadašnje Gradske štedionice, Trg bana Jelačića 9 i 10', 15.9765, 45.813, { address: 'Trg bana Jelačića 9 i 10', subtype: 'nepokretno kulturno dobro - pojedinacno', polygons: square(15.9765, 45.813) }),
  place('heritage-far', 'heritage', 'Dvorac Brezovica', 15.9, 45.73, { polygons: square(15.9, 45.73) }),
];
const SETTLEMENTS: Settlement[] = [{ id: '72150', name: 'Zagreb', polygons: [[[[15.9, 45.76], [16.05, 45.76], [16.05, 45.85], [15.9, 45.85], [15.9, 45.76]]]] }];
const STREETS: StreetStory[] = [
  { id: '721503305', name: 'Trg bana Josipa Jelačića', settlement: 'Zagreb', settlementId: '72150', description: 'hrvatski ban, 1848-1859; 1801-1859' },
  { id: '721500001', name: 'Ilica', settlement: 'Zagreb', settlementId: '72150', description: 'prema staroj riječi za ulicu' },
];
const CITY: CityState = { ...emptyCity(), places: PLACES, streets: STREETS, settlements: SETTLEMENTS };

// The stop file of 106_1 as the script cuts it: the last and the first departure per line and service date.
const DAYS = ['2026-09-21', '2026-09-22', '2026-09-23', '2026-09-24'];
const perDay = (time: string): Record<string, string> => Object.fromEntries(DAYS.map((d) => [d, time]));
const LAST: LastRunRoutes = {
  '1': perDay('23:31'), '6': perDay('24:27'), '11': perDay('24:09'), '12': perDay('23:45'), '13': perDay('24:30'),
  '14': perDay('24:31'), '17': perDay('24:01'), '31': perDay('28:48'), '34': perDay('27:41'),
};
const FIRST: LastRunRoutes = {
  '1': perDay('04:33'), '6': perDay('04:57'), '11': perDay('04:51'), '12': perDay('04:13'), '13': perDay('05:27'),
  '14': perDay('05:11'), '17': perDay('04:24'), '31': perDay('24:23'), '34': perDay('23:24'),
};
const LASTRUN: LastRunSnapshot = { status: 'live', fetchedAt: '2026-09-22T05:00:00Z', sourceUpdatedAt: '2026-09-22T03:00:00Z', validUntil: '2026-10-13T02:48:00Z', routes: LAST, first: FIRST };

const HEADSIGN: Record<string, string> = { '1': 'Zapadni kolodvor', '6': 'Črnomerec', '11': 'Dubec', '12': 'Dubrava', '13': 'Žitnjak', '14': 'Zapruđe', '17': 'Prečko', '31': 'Savski most', '32': 'Borongaj', '34': 'Dubec' };
/** A live board for 106_1 with departures `minutes` ahead of `now` (trip id t<route>). */
function board(now: number, rows: readonly [route: string, minutes: number][]): DepartureBoard {
  return {
    operator: 'zet', stopId: '106_1', stopName: 'Trg bana J. Jelačića', status: 'live', generatedAt: new Date(now - MIN).toISOString(),
    departures: rows.map(([route, minutes]) => ({ operator: 'zet', tripId: `t${route}`, routeId: route, routeName: route, headsign: HEADSIGN[route]!, at: new Date(now + minutes * MIN).toISOString() })),
  };
}
const DAY_BOARD: readonly [string, number][] = [['6', 3], ['13', 7], ['14', 12], ['1', 18], ['17', 24]];
/** Line 6 is tracked a minute late (za 4 min), 13 on time (za 7 min), 14 tracked but past the ten-minute horizon. */
const DAY_FIXES: LiveVehicleRef[] = [
  { id: 'v6', tripId: 't6', routeId: '6', delaySeconds: 60 },
  { id: 'v13', tripId: 't13', routeId: '13', delaySeconds: 0 },
  { id: 'v14', tripId: 't14', routeId: '14', delaySeconds: 0 },
];

function snapshots(zet: ModuleSnapshot['status'] = 'live', prometnice: ModuleSnapshot['status'] = 'live'): FeedSnapshots {
  return { 'zet-rt': snap('zet-rt', [], zet), prometnice: snap('prometnice', CLOSURES, prometnice), dogadanja: snap('dogadanja', EVENTS) };
}

function input(now: number, extra: Partial<NearbyInput> = {}): NearbyInput {
  return {
    place: PLACE, radiusM: 2000, now, boards: [board(now, DAY_BOARD)], fixes: DAY_FIXES, snapshots: snapshots(),
    city: CITY, lastRun: LASTRUN, locale: 'hr', i18n: hr, stops: STOPS, ...extra,
  };
}

const kinds = (rows: readonly NearbyRow[]): NearbyKind[] => rows.map((r) => r.kind);
const ids = (rows: readonly NearbyRow[]): string[] => rows.map((r) => r.id);
const one = (rows: readonly NearbyRow[], kind: NearbyKind): NearbyRow => {
  const found = rows.filter((r) => r.kind === kind);
  expect(found, kind).toHaveLength(1);
  return found[0]!;
};

const SUN_22 = sunTimes(new Date('2026-09-22T10:00:00Z'), PLACE.lat, PLACE.lon);
const SUN_23 = sunTimes(new Date('2026-09-23T10:00:00Z'), PLACE.lat, PLACE.lon);

/** The "uvijek" row a scene expects on its 20-minute turn: the square's story on even turns, the building on odd. */
const alwaysFor = (now: number): string => (Math.floor(now / ALWAYS_ALTERNATE_MS) % 2 === 0 ? 'always:story:721503305' : 'always:heritage:heritage-stedionica');

const FORBIDDEN = /registra|nije provjera|Obuhvat|Dohvaćeno|zastarjelo|nepotvrđeno|uživo|vozni red|Procjena|nedostupn|…/i;

/** Bounds that hold in every scene (§12). */
function checkBounds(rows: readonly NearbyRow[]): void {
  const deps = rows.filter((r) => r.kind === 'departure');
  expect(deps.length).toBeLessThanOrEqual(MAX_DEPARTURES);
  expect(kinds(rows).slice(0, deps.length).every((k) => k === 'departure')).toBe(true); // departures first
  for (const k of ['solar', 'last', 'first'] as const) expect(rows.filter((r) => r.kind === k).length, k).toBeLessThanOrEqual(1);
  const timeless = rows.filter((r) => r.always);
  expect(timeless.length).toBeLessThanOrEqual(1);
  if (timeless.length) expect(rows.at(-1)).toBe(timeless[0]); // the uvijek row closes the list
  const timed = rows.filter((r) => r.kind !== 'departure' && !r.always).map((r) => r.atMs!);
  expect(timed).toEqual([...timed].sort((a, b) => a - b)); // time order
  for (const r of rows) {
    expect(r.always ? r.atMs : typeof r.atMs, r.id).toBe(r.always ? null : 'number');
    expect(`${r.title} ${r.sub}`, r.id).not.toMatch(FORBIDDEN);
    expect(r.title.trim(), r.id).not.toBe('');
    if (r.kind !== 'departure') expect(r.live, r.id).toBe(false);
    // A short label is a whole label, shorter than the one it stands in for (the wall prints it only when that runs long).
    for (const [full, short] of [[r.title, r.titleShort], [r.sub, r.subShort]] as const) {
      if (short === undefined) continue;
      expect(short.trim(), r.id).not.toBe('');
      expect(short.length, r.id).toBeLessThan(full.length);
      expect(short, r.id).not.toMatch(FORBIDDEN);
    }
  }
  expect(new Set(ids(rows)).size).toBe(rows.length);
}

describe('eight scenes on fake clocks', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  /** Runs a scene with the system clock set to it, and proves the answer reads `now` only. */
  function scene(now: number, extra: Partial<NearbyInput> = {}): NearbyRow[] {
    vi.setSystemTime(now);
    const rows = selectNearby(input(now, extra));
    vi.setSystemTime(now + 36 * 3_600_000);
    expect(selectNearby(input(now, extra))).toEqual(rows);
    checkBounds(rows);
    return rows;
  }

  it('peak1745: three departures (two blue, one grey), the closure ending tonight, sunset, events with the tram to the venue, one uvijek row', () => {
    const now = at('2026-09-22T15:45:00Z'); // Tue 17:45
    const rows = scene(now);
    expect(ids(rows)).toEqual([
      'dep:t6', 'dep:t13', 'dep:t14',
      'closure:c-ilica', 'solar:sunset:2026-09-22', 'event:ev-intersonus', 'event:ev-jazz', 'closure:c-vlaska',
      alwaysFor(now),
    ]);
    expect(rows.slice(0, 3).map((r) => r.live)).toEqual([true, true, false]);
    expect(rows[0]).toMatchObject({ title: 'Črnomerec', source: 'zet-rt', atMs: now + 4 * MIN, arrival: { routeId: '6', minutes: 4 } });
    expect(rows[2]).toMatchObject({ title: 'Zapruđe', source: 'zet-gtfs' }); // tracked, but past the countdown horizon: a clock time
    expect(rows.find((r) => r.id === 'closure:c-ilica')!.atMs).toBe(at('2026-09-22T16:00:00Z'));
    expect(one(rows, 'solar')).toMatchObject({ title: 'Zalazak sunca', atMs: SUN_22.sunset.getTime() });
    expect(rows.find((r) => r.id === 'event:ev-intersonus')).toMatchObject({ title: 'Intersonus', sub: 'Kino Europa · tramvaj 1', atMs: at('2026-09-22T17:30:00Z') });
  });

  it('late2130: the last trams as one row from four hours ahead, sunrise tomorrow, tomorrow’s openings once the evening has emptied', () => {
    const now = at('2026-09-22T19:30:00Z'); // Tue 21:30
    const rows = scene(now);
    expect(ids(rows)).toEqual([
      'dep:t6', 'dep:t13', 'dep:t14',
      'last:2026-09-22', 'solar:sunrise:2026-09-23',
      'open:culture-centar:2026-09-23', 'open:culture-moderna:2026-09-23',
      'event:ev-jazz', 'closure:c-vlaska', 'closure:c-branimirova', // Ilica has reopened: the next nearest closure takes its place
      alwaysFor(now),
    ]);
    const last = one(rows, 'last');
    expect(last).toMatchObject({ title: 'Zadnji tramvaji', atMs: at('2026-09-22T21:31:00Z'), sub: '1 23:31 · 12 23:45 · 17 00:01 · 11 00:09 · 6 00:27 · 13 00:30 · 14 00:31' });
    expect(last.services!.map((s) => s.routeName)).toEqual(['1', '12', '17', '11', '6', '13', '14']); // no night line
    expect(one(rows, 'solar')).toMatchObject({ title: 'Izlazak sunca', atMs: SUN_23.sunrise.getTime() });
    expect(rows.find((r) => r.kind === 'opening')).toMatchObject({ title: 'Centar za kulturu Trnje', sub: 'Kultura', atMs: at('2026-09-23T06:00:00Z') });
    expect(rows.filter((r) => r.kind === 'first')).toEqual([]); // before 22:00
  });

  it('lastTrams2240: the last trams, the first tram of tomorrow from 22:00, and the pharmacy takes the uvijek row', () => {
    const now = at('2026-09-22T20:40:00Z'); // Tue 22:40
    const rows = scene(now);
    expect(kinds(rows)).toEqual(['departure', 'departure', 'departure', 'last', 'first', 'solar', 'opening', 'opening', 'event', 'closure', 'closure', 'pharmacy']);
    const first = one(rows, 'first');
    expect(first).toMatchObject({ id: 'first:2026-09-23', title: 'Prvi tramvaj', atMs: at('2026-09-23T02:13:00Z') });
    expect(first.sub.startsWith('12 04:13 · 17 04:24 · 1 04:33')).toBe(true);
    expect(first.services!.some((s) => s.routeId === '31' || s.routeId === '34')).toBe(false); // night lines are not the morning's first tram
    expect(one(rows, 'pharmacy')).toMatchObject({ id: 'always:pharmacy', title: '24/7', sub: 'Trg bana J. Jelačića 3', always: true, atMs: null });
  });

  it('afterLast0045: the last-trams row has gone with the last tram, night trams leave by the timetable, the first tram waits', () => {
    const now = at('2026-09-22T22:45:00Z'); // Wed 00:45
    const rows = scene(now, { boards: [board(at('2026-09-22T22:45:00Z'), [['31', 20], ['34', 38]])], fixes: [] });
    expect(kinds(rows)).toEqual(['departure', 'departure', 'first', 'solar', 'opening', 'opening', 'event', 'closure', 'closure', 'pharmacy']);
    expect(rows.slice(0, 2).map((r) => [r.title, r.live])).toEqual([['Savski most', false], ['Dubec', false]]);
    expect(one(rows, 'first')).toMatchObject({ id: 'first:2026-09-23', atMs: at('2026-09-23T02:13:00Z') }); // the same row it was before midnight
    expect(one(rows, 'solar').id).toBe('solar:sunrise:2026-09-23');
  });

  it('night0430: the next line to start remains beside sunrise, the morning’s openings and the pharmacy', () => {
    const now = at('2026-09-23T02:30:00Z'); // Wed 04:30
    const rows = scene(now, { boards: [board(now, [['1', 3], ['31', 15], ['11', 21], ['6', 27]])], fixes: [] });
    expect(kinds(rows)).toEqual(['departure', 'departure', 'departure', 'first', 'solar', 'opening', 'opening', 'event', 'closure', 'closure', 'pharmacy']);
    expect(one(rows, 'first').services![0]).toMatchObject({ routeId: '1', atMs: at('2026-09-23T02:33:00Z') });
    expect(rows.slice(0, 3).map((r) => r.title)).toEqual(['Zapadni kolodvor', 'Savski most', 'Dubec']);
    expect(rows.filter((r) => r.kind === 'opening').map((r) => zagrebTime(r.atMs))).toEqual(['08:00', '11:00']);
  });

  it('morning0745: departures, the closure ending today, sunset, tonight’s event; no night rows', () => {
    const now = at('2026-09-22T05:45:00Z'); // Tue 07:45
    const rows = scene(now);
    expect(ids(rows)).toEqual([
      'dep:t6', 'dep:t13', 'dep:t14',
      'closure:c-ilica', 'solar:sunset:2026-09-22', 'event:ev-intersonus', 'event:ev-jazz', 'closure:c-vlaska',
      alwaysFor(now),
    ]);
  });

  it('midday1230: the same shape at midday, and the uvijek row alternates on the 20-minute boundary', () => {
    const now = at('2026-09-22T10:30:00Z'); // Tue 12:30
    const rows = scene(now);
    expect(kinds(rows)).toEqual(['departure', 'departure', 'departure', 'closure', 'solar', 'event', 'event', 'closure', 'always']);
    const boundary = Math.ceil(now / ALWAYS_ALTERNATE_MS) * ALWAYS_ALTERNATE_MS;
    const before = selectNearby(input(boundary - 1)).at(-1)!;
    const after = selectNearby(input(boundary)).at(-1)!;
    expect(new Set([before.id, after.id])).toEqual(new Set(['always:story:721503305', 'always:heritage:heritage-stedionica']));
    const story = [before, after].find((r) => r.id.startsWith('always:story'))!;
    const heritage = [before, after].find((r) => r.id.startsWith('always:heritage'))!;
    expect(story).toMatchObject({ title: 'Trg bana Josipa Jelačića', sub: 'hrvatski ban, 1848-1859; 1801-1859', always: true, selection: { kind: 'street', id: '721503305' } });
    expect(heritage).toMatchObject({ title: 'Zgrada nekadašnje Gradske štedionice', sub: 'Trg bana Jelačića 9 i 10', map: { geometry: { type: 'MultiPolygon' } } });
  });

  it('outage0800: ZET sends no positions, so every departure is a grey timetable time though vehicles are still held', () => {
    const now = at('2026-09-22T06:00:00Z'); // Tue 08:00
    const rows = scene(now, { snapshots: snapshots('down') });
    const deps = rows.filter((r) => r.kind === 'departure');
    expect(deps).toHaveLength(3);
    expect(deps.every((r) => !r.live && r.source === 'zet-gtfs')).toBe(true);
    expect(deps.map((r) => r.atMs)).toEqual([now + 3 * MIN, now + 7 * MIN, now + 12 * MIN]); // the timetable, no reported delay
    expect(kinds(rows).slice(3)).toEqual(['closure', 'solar', 'event', 'event', 'closure', 'always']); // the rest of the list stands
  });
});

describe('departures', () => {
  const now = at('2026-09-22T10:30:00Z');
  it('never more than three, blue only for a tracked vehicle inside the countdown horizon', () => {
    const rows = selectNearby(input(now, { fixes: [...DAY_FIXES, { id: 'v1', tripId: 't1', routeId: '1', delaySeconds: 0 }] }));
    expect(rows.filter((r) => r.kind === 'departure')).toHaveLength(3);
    expect(rows.filter((r) => r.live).map((r) => r.id)).toEqual(['dep:t6', 'dep:t13']);
  });
  it('shows a tracked departure past the countdown horizon as its timetable time, ordered and cut by it', () => {
    const peak = at('2026-09-22T15:45:00Z'); // Tue 17:45
    // Line 17 is due 17:57 but tracked ten minutes late (ETA 18:07, past the horizon); line 14 at 18:00 carries no vehicle.
    const boards = [board(peak, [['6', 3], ['13', 7], ['17', 12], ['14', 15], ['1', 18]])];
    const fixes: LiveVehicleRef[] = [
      { id: 'v6', tripId: 't6', routeId: '6', delaySeconds: 60 },
      { id: 'v13', tripId: 't13', routeId: '13', delaySeconds: 0 },
      { id: 'v17', tripId: 't17', routeId: '17', delaySeconds: 600 },
    ];
    const deps = selectNearby(input(peak, { boards, fixes })).filter((r) => r.kind === 'departure');
    expect(ids(deps)).toEqual(['dep:t6', 'dep:t13', 'dep:t17']); // by 17:57, not by 18:07 (which would have let 14 in)
    const late = deps[2]!;
    expect(late).toMatchObject({ atMs: at('2026-09-22T15:57:00Z'), live: false, source: 'zet-gtfs' });
    expect(zagrebTime(late.atMs)).toBe('17:57');
    expect(late.arrival).toMatchObject({ tripId: 't17', atMs: at('2026-09-22T15:57:00Z'), live: false, minutes: null });
    expect(late.arrival).not.toHaveProperty('vehicleId');
    expect(deps[0]).toMatchObject({ live: true, atMs: peak + 4 * MIN, arrival: { live: true, minutes: 4, vehicleId: 'v6' } });
  });
  it('drops a late tram whose timetable time has passed rather than listing a time already gone', () => {
    const peak = at('2026-09-22T15:45:00Z');
    // Due 17:40, tracked twenty minutes late: blue would be za 15 min (past the horizon), grey would be 17:40, already gone.
    const boards = [board(peak, [['17', -5], ['6', 3], ['13', 7], ['14', 12]])];
    const fixes: LiveVehicleRef[] = [{ id: 'v17', tripId: 't17', routeId: '17', delaySeconds: 1200 }];
    expect(ids(selectNearby(input(peak, { boards, fixes })).filter((r) => r.kind === 'departure'))).toEqual(['dep:t6', 'dep:t13', 'dep:t14']);
  });
  it('invents no row: no boards, no departures; a board with nothing ahead, none either', () => {
    expect(selectNearby(input(now, { boards: [] })).some((r) => r.kind === 'departure')).toBe(false);
    expect(selectNearby(input(now, { boards: [board(now, [['6', -5]])] })).some((r) => r.kind === 'departure')).toBe(false);
  });
  it('keeps each departure’s id across ticks, so its row keeps its node', () => {
    const a = selectNearby(input(now));
    const b = selectNearby({ ...input(now), now: now + MIN });
    expect(ids(b).filter((id) => id.startsWith('dep:'))).toEqual(ids(a).filter((id) => id.startsWith('dep:')));
  });
});

describe('the night feed: few departures, estimates that jitter, one leaving every few minutes (D2 live block, 00:03 to 00:15)', () => {
  const night = at('2026-09-23T22:11:00Z'); // 00:11 Zagreb
  const held = (rows: readonly NearbyRow[]): NearbyRow[] => rows.filter((r) => r.kind === 'departure');
  const deps = (rows: readonly NearbyRow[]): string[] => held(rows).map((r) => r.id);
  /** Lines 11 and 6 both due now, 13 in four minutes, 14 in nine; the two tracked estimates jitter by seconds around each other. */
  const nightBoards = (now: number): DepartureBoard[] => [board(now, [['11', 0], ['6', 0], ['13', 4], ['14', 9]])];
  const jitter = (s11: number, s6: number): LiveVehicleRef[] => [
    { id: 'v11', tripId: 't11', routeId: '11', delaySeconds: s11 },
    { id: 'v6', tripId: 't6', routeId: '6', delaySeconds: s6 },
  ];

  it('keeps the shown order while two trams read the same minute, however their estimates jitter, and breaks a dead heat the same way every poll', () => {
    let shown: NearbyRow[] = [];
    const orders = new Set<string>();
    for (let poll = 0; poll < 24; poll++) {
      const now = night + poll * 10_000;
      const [s11, s6] = poll % 2 ? [8, -6] : [-7, 9];
      const rows = selectNearby(input(now, { boards: nightBoards(now), fixes: jitter(s11, s6), heldDepartures: shown }));
      checkBounds(rows);
      shown = held(rows);
      orders.add(deps(rows).join(','));
    }
    expect([...orders]).toEqual(['dep:t11,dep:t6,dep:t13']);
    // A dead heat with nothing held yet: the same answer on every poll (line, then trip), never the boards' order.
    const tie = (order: readonly [string, number][]) => deps(selectNearby(input(night, { boards: [board(night, order)], fixes: [] })));
    expect(tie([['6', 2], ['11', 2], ['13', 4]])).toEqual(tie([['11', 2], ['6', 2], ['13', 4]]));
  });

  it('lets a tram a whole displayed minute earlier take its place, keeps a tram until it departs, and never shows an empty list while one is due', () => {
    // Shown: 11 (za 3 min), 6 (za 5 min), 13 (za 8 min).
    const first = selectNearby(input(night, { boards: [board(night, [['11', 3], ['6', 5], ['13', 8], ['14', 12]])], fixes: [] }));
    expect(deps(first)).toEqual(['dep:t11', 'dep:t6', 'dep:t13']);
    const shown = held(first);
    // 14's estimate now says za 2 min: a minute earlier than the shown 11, so it leads; the held order survives behind it.
    const earlier = selectNearby(input(night, {
      boards: [board(night, [['11', 3], ['6', 5], ['13', 8], ['14', 12]])],
      fixes: [{ id: 'v14', tripId: 't14', routeId: '14', delaySeconds: -600 }], heldDepartures: shown,
    }));
    expect(deps(earlier)).toEqual(['dep:t14', 'dep:t11', 'dep:t6']);
    // A tram within the same displayed minute as the shown third row does not push it out.
    const sameMinute = selectNearby(input(night, {
      boards: [board(night, [['11', 3], ['6', 5], ['13', 8], ['14', 8]])], fixes: [], heldDepartures: shown,
    }));
    expect(deps(sameMinute)).toEqual(['dep:t11', 'dep:t6', 'dep:t13']);
    // The 11 departs (a minute past its time): the list never empties while 6, 13 and 14 are due.
    const later = selectNearby(input(night + 5 * MIN, {
      boards: [board(night, [['11', 3], ['6', 5], ['13', 8], ['14', 12]])], fixes: [], heldDepartures: shown,
    }));
    expect(deps(later)).toEqual(['dep:t6', 'dep:t13', 'dep:t14']);
  });

  it('gives the last-trams and first-tram rows a one-line twin: the next two lines, so the wall never wraps a promise over three lines', () => {
    const rows = selectNearby(input(at('2026-09-22T20:40:00Z')));
    const last = one(rows, 'last');
    const first = one(rows, 'first');
    expect(last.sub).toBe('1 23:31 · 12 23:45 · 17 00:01 · 11 00:09 · 6 00:27 · 13 00:30 · 14 00:31');
    expect(last.subShort).toBe('1 23:31 · 12 23:45');
    expect(first.sub).toBe('12 04:13 · 17 04:24 · 1 04:33 · 11 04:51 · 6 04:57 · 14 05:11 · 13 05:27');
    expect(first.subShort).toBe('12 04:13 · 17 04:24');
    // Three lines still get the twin; two need none.
    const three = selectNearby(input(at('2026-09-22T22:20:00Z')));
    expect(one(three, 'last').sub).toBe('6 00:27 · 13 00:30 · 14 00:31');
    expect(one(three, 'last').subShort).toBe('6 00:27 · 13 00:30');
    const two = selectNearby(input(at('2026-09-22T22:29:00Z')));
    expect(one(two, 'last').sub).toBe('13 00:30 · 14 00:31');
    expect(one(two, 'last').subShort).toBeUndefined();
  });
});

describe('the departures on the wall through a board gap and a live estimate crossing the cap (D5.3 production observer, 04:00 Zagreb)', () => {
  const night = at('2026-09-24T02:00:00Z'); // 04:00 Zagreb
  const held = (rows: readonly NearbyRow[]): NearbyRow[] => rows.filter((r) => r.kind === 'departure');
  const deps = (rows: readonly NearbyRow[]): string[] => held(rows).map((r) => r.id);
  const FULL: readonly [string, number][] = [['12', 7], ['31', 10], ['32', 12]];
  const GAP: readonly [string, number][] = [['12', 7], ['31', 10]];

  it('carries a shown departure whose trip left the boards for a moment, stamps when the boards last confirmed it, and lets it go after the grace or its time', () => {
    const first = selectNearby(input(night, { boards: [board(night, FULL)], fixes: [] }));
    expect(deps(first)).toEqual(['dep:t12', 'dep:t31', 'dep:t32']);
    for (const r of held(first)) expect(r.confirmedAt).toBe(night);
    // Ten seconds later a platform board answers without the 32 (observer readings 139 to 144): the row stays, its stamp unchanged.
    const carried = selectNearby(input(night + 10_000, { boards: [board(night, GAP)], fixes: [], heldDepartures: held(first) }));
    expect(deps(carried)).toEqual(['dep:t12', 'dep:t31', 'dep:t32']);
    const row32 = carried.find((r) => r.id === 'dep:t32')!;
    expect(row32.confirmedAt).toBe(night);
    expect(row32.atMs).toBe(night + 12 * MIN);
    expect(carried.find((r) => r.id === 'dep:t12')!.confirmedAt).toBe(night + 10_000);
    // The board names it again: the stamp is fresh.
    const back = selectNearby(input(night + 20_000, { boards: [board(night, FULL)], fixes: [], heldDepartures: held(carried) }));
    expect(back.find((r) => r.id === 'dep:t32')!.confirmedAt).toBe(night + 20_000);
    // Missing for longer than the grace: gone, and the two that remain are still there.
    let rows = held(first);
    for (let t = 10_000; t <= HELD_DEPARTURE_GRACE_MS; t += 10_000) {
      rows = held(selectNearby(input(night + t, { boards: [board(night, GAP)], fixes: [], heldDepartures: rows })));
      expect(rows.map((r) => r.id), `${t / 1000} s`).toEqual(['dep:t12', 'dep:t31', 'dep:t32']);
    }
    rows = held(selectNearby(input(night + HELD_DEPARTURE_GRACE_MS + 10_000, { boards: [board(night, GAP)], fixes: [], heldDepartures: rows })));
    expect(rows.map((r) => r.id)).toEqual(['dep:t12', 'dep:t31']);
    // A carried tram whose time has passed leaves like any other.
    const due = held(selectNearby(input(night, { boards: [board(night, [['12', 1], ['31', 10], ['32', 12]])], fixes: [] })));
    const later = selectNearby(input(night + 2 * MIN + 1_000, { boards: [board(night, [['31', 10], ['32', 12]])], fixes: [], heldDepartures: due }));
    expect(deps(later)).toEqual(['dep:t31', 'dep:t32']);
    // A tracked tram carried keeps its countdown ticking from its last estimate; in an outage no live row is carried (§4.8).
    const live = held(selectNearby(input(night, { boards: [board(night, [['12', 3], ['31', 10], ['32', 12]])], fixes: [{ id: 'v12', tripId: 't12', routeId: '12', delaySeconds: 0 }] })));
    expect(live[0]!.live).toBe(true);
    const ticking = selectNearby(input(night + 50_000, { boards: [board(night, [['31', 10], ['32', 12]])], fixes: [], heldDepartures: live }));
    expect(deps(ticking)).toEqual(['dep:t12', 'dep:t31', 'dep:t32']);
    expect(ticking[0]!.live).toBe(true);
    expect(ticking[0]!.arrival?.minutes).toBe(2);
    const outage = selectNearby(input(night + 10_000, { boards: [board(night, [['31', 10], ['32', 12]])], fixes: [], heldDepartures: live, snapshots: snapshots('down') }));
    expect(deps(outage)).toEqual(['dep:t31', 'dep:t32']);
  });

  // observe-d521b, item 2 (D5.21, 22:23 Zagreb): the wall listed no departure for 25 to 46 s while trams ran, after a
  // failed fetch became the board in hand. The cache now keeps the good board (city/boards.ts); the wall itself
  // carries its shown departures through a moment with no board at all, and never leaves the block empty while a
  // departure is due on a board in hand.
  it('carries the shown departures through a moment with no board in hand, on their grace, and never lists a departure it was not shown', () => {
    const first = selectNearby(input(night, { boards: [board(night, FULL)], fixes: [] }));
    expect(deps(first)).toEqual(['dep:t12', 'dep:t31', 'dep:t32']);
    let rows = held(first);
    for (let t = 10_000; t <= HELD_DEPARTURE_GRACE_MS; t += 10_000) {
      const shown = selectNearby(input(night + t, { boards: [], fixes: [], heldDepartures: rows }));
      expect(deps(shown), `${t / 1000} s without a board`).toEqual(['dep:t12', 'dep:t31', 'dep:t32']);
      rows = held(shown);
    }
    // The board is back: the stamps are fresh and the rows unchanged.
    const back = selectNearby(input(night + HELD_DEPARTURE_GRACE_MS + 5_000, { boards: [board(night, FULL)], fixes: [], heldDepartures: rows }));
    expect(deps(back)).toEqual(['dep:t12', 'dep:t31', 'dep:t32']);
    for (const r of held(back)) expect(r.confirmedAt).toBe(night + HELD_DEPARTURE_GRACE_MS + 5_000);
    // Past the grace with still no board, the carried rows go: nothing is invented, and no board means no row.
    const gone = selectNearby(input(night + HELD_DEPARTURE_GRACE_MS + 10_000, { boards: [], fixes: [], heldDepartures: rows }));
    expect(deps(gone)).toEqual([]);
    expect(deps(selectNearby(input(night, { boards: [], fixes: [] })))).toEqual([]);
  });

  // observe-d523 (D5.23, 00:53 Zagreb): the 32 Borongaj's estimate (six minutes ahead of its timetable) came and went
  // every few seconds as its fix did, so the row swapped places with the 34 three times in a minute (calm-motion
  // 210 to 240: six moves, no turnover). A shown tracked row keeps its last estimate while its fix is away.
  it('keeps a shown tram\u2019s estimate while its fix is away, so the order stands; the timetable only past the grace, and the fix back at once', () => {
    // The 32 is early: its fix says 10 minutes, its timetable 16; the 34's timetable 14.
    const boards = [board(night, [['32', 16], ['34', 14]])];
    const fix = [{ id: 'v32', tripId: 't32', routeId: '32', delaySeconds: -360 }];
    const first = selectNearby(input(night, { boards, fixes: fix }));
    expect(deps(first)).toEqual(['dep:t32', 'dep:t34']);
    expect(first[0]!.live).toBe(true);
    expect(first[0]!.liveAt).toBe(night);
    // The fix is gone five seconds on: the 32 keeps its estimate, and its place.
    let shown = held(first);
    const gone = selectNearby(input(night + 5_000, { boards, fixes: [], heldDepartures: shown }));
    expect(deps(gone)).toEqual(['dep:t32', 'dep:t34']);
    expect(gone[0]!.live).toBe(true);
    expect(gone[0]!.arrival?.minutes).toBe(10);
    expect(gone[0]!.liveAt).toBe(night);
    shown = held(gone);
    // Back ten seconds on: live again, stamped now.
    const back = selectNearby(input(night + 10_000, { boards, fixes: fix, heldDepartures: shown }));
    expect(deps(back)).toEqual(['dep:t32', 'dep:t34']);
    expect(back[0]!.liveAt).toBe(night + 10_000);
    shown = held(back);
    // Away for longer than the grace: the timetable, and the 34 leads.
    for (let t = 10_000; t <= 10_000 + HELD_LIVE_GRACE_MS; t += 10_000) shown = held(selectNearby(input(night + t, { boards, fixes: t === 10_000 ? fix : [], heldDepartures: shown })));
    expect(shown.map((r) => r.id)).toEqual(['dep:t32', 'dep:t34']);
    const late = selectNearby(input(night + 10_000 + HELD_LIVE_GRACE_MS + 10_000, { boards, fixes: [], heldDepartures: shown }));
    expect(deps(late)).toEqual(['dep:t34', 'dep:t32']);
    expect(late[1]!.live).toBe(false);
    // In an outage no estimate is kept (§4.8).
    const outage = selectNearby(input(night + 5_000, { boards, fixes: [], heldDepartures: held(first), snapshots: snapshots('down') }));
    expect(outage.filter((r) => r.kind === 'departure').every((r) => !r.live)).toBe(true);
  });

  // observe-d524 (D5.24, 01:58 Zagreb, calm-motion 240 to 270): a timetable row for the 32 Borongaj entered the wall
  // 38 s past its time, the list grew to seven rows and the fitter dropped the 31 Savski most for it; 22 s later,
  // at the 32's grace, it left and the 31 was re-created. A row already past its time is not a newcomer.
  it('lets no timetable row enter after its time, keeps a shown one through its grace, and lets a tracked "sada" in', () => {
    const shown = held(selectNearby(input(night, { boards: [board(night, [['34', 4], ['31', 10]])], fixes: [{ id: 'v34', tripId: 't34', routeId: '34', delaySeconds: 0 }] })));
    expect(shown.map((r) => r.id)).toEqual(['dep:t34', 'dep:t31']);
    // The boards now name a 32 whose time was 38 s ago: not on the wall, it stays off it; the 34 and the 31 stand.
    const late = selectNearby(input(night + 30_000, { boards: [board(night, [['32', -0.1], ['34', 4], ['31', 10]])], fixes: [{ id: 'v34', tripId: 't34', routeId: '34', delaySeconds: 0 }], heldDepartures: shown }));
    expect(deps(late)).toEqual(['dep:t34', 'dep:t31']);
    // A shown row keeps its grace after its time (the 34 at +4 min, 30 s past it), as before.
    const past = selectNearby(input(night + 4.5 * MIN, { boards: [board(night, [['34', 4], ['31', 10]])], fixes: [], heldDepartures: held(late) }));
    expect(deps(past)).toEqual(['dep:t34', 'dep:t31']);
    // A tracked tram at the stop, its estimate a moment ago, is a "sada" to catch and enters.
    const sada = selectNearby(input(night + 30_000, { boards: [board(night, [['32', 0.4], ['34', 4], ['31', 10]])], fixes: [{ id: 'v32', tripId: 't32', routeId: '32', delaySeconds: -40 }, { id: 'v34', tripId: 't34', routeId: '34', delaySeconds: 0 }], heldDepartures: shown }));
    expect(deps(sada)).toEqual(['dep:t32', 'dep:t34', 'dep:t31']);
    expect(sada[0]!.live).toBe(true);
  });

  it('never leaves the block empty while a departure is due on a board in hand: the departed hold yields to the next due trip', () => {
    // The 12 left the wall a moment ago (its estimate flapped past now); the board still names it, due now, and nothing else.
    const shown = held(selectNearby(input(night, { boards: [board(night, [['12', 0]])], fixes: [] })));
    expect(shown.map((r) => r.id)).toEqual(['dep:t12']);
    const flapped = selectNearby(input(night + 5_000, {
      boards: [board(night, [['12', 0]])], fixes: [], heldDepartures: [], departedDepartures: [{ id: 'dep:t12', leftAt: night + 4_000 }],
    }));
    expect(deps(flapped)).toEqual(['dep:t12']);
    // With another due trip on the board the hold stands: the 31 is listed, the 12 waits out its minute.
    const others = selectNearby(input(night + 5_000, {
      boards: [board(night, [['12', 0], ['31', 10]])], fixes: [], heldDepartures: [], departedDepartures: [{ id: 'dep:t12', leftAt: night + 4_000 }],
    }));
    expect(deps(others)).toEqual(['dep:t31']);
  });

  it('never fills the empty block with a timetable time gone past its half minute as "sada" (review N3); a tracked tram at the stop still does', () => {
    // Nothing shown, nothing live: the board's one trip was due at `night`.
    const at = (secondsPast: number, fixes: LiveVehicleRef[] = []) => deps(selectNearby(input(night + secondsPast * 1000, { boards: [board(night, [['32', 0]])], fixes })));
    expect(at(20)).toEqual(['dep:t32']); // still rounds to now
    expect(at(DUE_NOW_SLACK_MS / 1000)).toEqual(['dep:t32']);
    expect(at(DUE_NOW_SLACK_MS / 1000 + 1)).toEqual([]); // 31 s gone: not "sada", and the block stands empty rather than lie
    expect(at(50)).toEqual([]);
    // The twin still reports the 32 at the stop: a live "sada" for as long as it is there.
    const live = at(50, [{ id: 'v32', tripId: 't32', routeId: '32', delaySeconds: 50 }]);
    expect(live).toEqual(['dep:t32']);
  });

  it('lets a newcomer take the last slot only when it reads two displayed minutes earlier than the shown tram there', () => {
    // Shown: 12 za 4, 31 za 5, 6 za 10. The 32 comes in at 9 (observer readings 162 to 168: the two then swapped twice in a minute).
    const shown = held(selectNearby(input(night, { boards: [board(night, [['12', 4], ['31', 5], ['6', 10]])], fixes: [] })));
    expect(shown.map((r) => r.id)).toEqual(['dep:t12', 'dep:t31', 'dep:t6']);
    const nine = selectNearby(input(night, { boards: [board(night, [['12', 4], ['31', 5], ['6', 10], ['32', 9]])], fixes: [], heldDepartures: shown }));
    expect(deps(nine)).toEqual(['dep:t12', 'dep:t31', 'dep:t6']);
    const eight = selectNearby(input(night, { boards: [board(night, [['12', 4], ['31', 5], ['6', 10], ['32', 10 - DISPLACE_MINUTES]])], fixes: [], heldDepartures: shown }));
    expect(deps(eight)).toEqual(['dep:t12', 'dep:t31', 'dep:t32']);
    // A newcomer far earlier enters at its place and the latest shown tram leaves (observer reading 34: the 34 at two minutes).
    const two = selectNearby(input(night, { boards: [board(night, [['12', 4], ['31', 5], ['6', 10], ['34', 2]])], fixes: [], heldDepartures: shown }));
    expect(deps(two)).toEqual(['dep:t34', 'dep:t12', 'dep:t31']);
    // Two newcomers, one within a minute of the shown tram: only the earlier one enters, and the shown rows keep their time order.
    const pair = selectNearby(input(night, { boards: [board(night, [['12', 4], ['31', 5], ['6', 10], ['32', 9], ['34', 3]])], fixes: [], heldDepartures: shown }));
    expect(deps(pair)).toEqual(['dep:t34', 'dep:t12', 'dep:t31']);
    // With nothing held the time order alone decides.
    expect(deps(selectNearby(input(night, { boards: [board(night, [['12', 4], ['31', 5], ['6', 10], ['32', 9]])], fixes: [] })))).toEqual(['dep:t12', 'dep:t31', 'dep:t32']);
  });

  it('holds a shown tram\'s displayed minute while its live estimate hovers on the rounding boundary, and follows a real move', () => {
    // fix9 live block, 05:15: the 14's estimate hovered around two and a half minutes and the row read
    // "za 2 min" and "za 3 min" five times in thirty seconds; the header's countdown sentence bounced with it.
    const secs = (s: number): LiveVehicleRef[] => [{ id: 'v14', tripId: 't14', routeId: '14', delaySeconds: s }];
    const boards = [board(night, [['14', 2], ['31', 9], ['32', 12]])]; // the 14 is scheduled two minutes out
    const label = (rows: readonly NearbyRow[]) => Math.round((rows.find((r) => r.id === 'dep:t14')!.atMs! - night) / 1000);
    // First seen at +2:40: "za 3 min".
    let shown = held(selectNearby(input(night, { boards, fixes: secs(40) })));
    expect(shown[0]!.arrival?.minutes).toBe(3);
    // The estimate falls to +2:20 (rounds to 2, but only ten seconds past the boundary): still "za 3 min", the estimate kept.
    let rows = selectNearby(input(night, { boards, fixes: secs(20), heldDepartures: shown }));
    expect(rows.find((r) => r.id === 'dep:t14')!.arrival?.minutes).toBe(3);
    expect(label(rows)).toBe(160);
    shown = held(rows);
    // Back to +2:40, then +2:20 again: no flicker either way.
    for (const s of [40, 20, 40, 20]) {
      rows = selectNearby(input(night, { boards, fixes: secs(s), heldDepartures: shown }));
      expect(rows.find((r) => r.id === 'dep:t14')!.arrival?.minutes, `${s} s`).toBe(3);
      shown = held(rows);
    }
    // Twenty seconds past the boundary (+2:10) is a move: "za 2 min".
    rows = selectNearby(input(night, { boards, fixes: secs(10), heldDepartures: shown }));
    expect(rows.find((r) => r.id === 'dep:t14')!.arrival?.minutes).toBe(2);
    expect(label(rows)).toBe(130);
    shown = held(rows);
    // Time passing is never held: the same estimate 85 s ahead reads "za 1 min" at its natural boundary.
    rows = selectNearby(input(night + 45_000, { boards, fixes: secs(10), heldDepartures: shown }));
    expect(rows.find((r) => r.id === 'dep:t14')!.arrival?.minutes).toBe(1);
    expect(label(rows)).toBe(130);
    // A whole-minute jump moves at once. A row whose fix has just gone keeps its last estimate through
    // HELD_LIVE_GRACE_MS (observe-d523); past it the timetable row is never held to an old estimate.
    rows = selectNearby(input(night, { boards, fixes: secs(120), heldDepartures: shown }));
    expect(rows.find((r) => r.id === 'dep:t14')!.arrival?.minutes).toBe(4);
    shown = held(rows);
    rows = selectNearby(input(night, { boards, fixes: [], heldDepartures: shown }));
    expect(rows.find((r) => r.id === 'dep:t14')!.live).toBe(true);
    expect(rows.find((r) => r.id === 'dep:t14')!.arrival?.minutes).toBe(4);
    rows = selectNearby(input(night + HELD_LIVE_GRACE_MS + 1_000, { boards, fixes: [], heldDepartures: held(rows) }));
    expect(rows.find((r) => r.id === 'dep:t14')!.live).toBe(false);
    expect(rows.find((r) => r.id === 'dep:t14')!.arrival?.minutes).toBe(1);
    expect(MINUTE_MARGIN_MS).toBe(15_000);
  });

  it('replays the observer\'s readings 118 to 168: a board gap costs no change and a live estimate crossing the cap by a minute costs none', () => {
    // 04:00: the 12 tracked four minutes out, the 31 six, the 32 a timetable row at 04:22; a line-6 trip enters the boards later.
    const trips = (rows: readonly [string, number][]) => board(night, rows);
    const base: [string, number][] = [['12', 4], ['31', 6], ['32', 22]];
    const tracked = (...more: LiveVehicleRef[]): LiveVehicleRef[] => [
      { id: 'v12', tripId: 't12', routeId: '12', delaySeconds: 0 }, { id: 'v31', tripId: 't31', routeId: '31', delaySeconds: 0 }, ...more,
    ];
    let shown = held(selectNearby(input(night, { boards: [trips(base)], fixes: tracked() })));
    expect(shown.map((r) => r.id)).toEqual(['dep:t12', 'dep:t31', 'dep:t32']);
    const changes: string[] = [];
    const step = (now: number, boards: DepartureBoard[], fixes: LiveVehicleRef[]) => {
      const before = shown.map((r) => r.id).join(',');
      shown = held(selectNearby(input(now, { boards, fixes, heldDepartures: shown })));
      const after = shown.map((r) => r.id).join(',');
      if (after !== before) changes.push(`${(now - night) / 1000}s ${before} -> ${after}`);
    };
    // Readings 139 and 144: a platform board answers without the 32 for ten seconds, then names it again.
    step(night + 10_000, [trips([['12', 4], ['31', 6]])], tracked());
    step(night + 20_000, [trips(base)], tracked());
    expect(changes).toEqual([]);
    // Reading 162: the 6 enters the boards tracked ten minutes out against the 32's twenty-two: it takes the slot.
    const withSix: [string, number][] = [...base, ['6', 10.5]];
    step(night + 30_000, [trips(withSix)], tracked({ id: 'v6', tripId: 't6', routeId: '6', delaySeconds: 0 }));
    expect(shown.map((r) => r.id)).toEqual(['dep:t12', 'dep:t31', 'dep:t6']);
    expect(shown[2]!.arrival?.minutes).toBe(10);
    // Reading 168: the 32's tracked estimate comes in at nine minutes against the 6's ten. One minute is no reason to swap them.
    step(night + 40_000, [trips(withSix)], tracked({ id: 'v6', tripId: 't6', routeId: '6', delaySeconds: 0 }, { id: 'v32', tripId: 't32', routeId: '32', delaySeconds: -740 }));
    expect(shown.map((r) => r.id)).toEqual(['dep:t12', 'dep:t31', 'dep:t6']);
    expect(changes).toEqual(['30s dep:t12,dep:t31,dep:t32 -> dep:t12,dep:t31,dep:t6']);
  });
});

describe('the daytime wall (D5.8 production observer, 13:37 to 13:50 Zagreb): staying rows never move for a minute of difference', () => {
  const held = (rows: readonly NearbyRow[]): NearbyRow[] => rows.filter((r) => r.kind === 'departure');
  const deps = (rows: readonly NearbyRow[]): string[] => held(rows).map((r) => r.id);
  const t0 = at('2026-09-24T11:37:30Z'); // 13:37:30 Zagreb
  /** A board whose rows are seconds from `base` (a trip per route), so a departure can sit inside its grace. */
  const secs = (base: number, rows: readonly [route: string, seconds: number][]): DepartureBoard => ({
    operator: 'zet', stopId: '106_1', stopName: 'Trg bana J. Jelačića', status: 'live', generatedAt: new Date(base - MIN).toISOString(),
    departures: rows.map(([route, s]) => ({ operator: 'zet', tripId: `t${route}`, routeId: route, routeName: route, headsign: HEADSIGN[route]!, at: new Date(base + s * 1000).toISOString() })),
  });
  const live = (...routes: string[]): LiveVehicleRef[] => routes.map((r) => ({ id: `v${r}`, tripId: `t${r}`, routeId: r, delaySeconds: 0 }));

  it('reads a timetable departure inside its grace as due now: it never climbs above the "sada" trams when the clock crosses the minute (reading 26)', () => {
    // 13:36:50: the 17 tracked twenty seconds out (sada), the 1 timetable at 13:37:55, the 11 tracked at 13:38:03.
    const board = secs(t0, [['17', -20], ['1', 25], ['11', 33]]);
    const shown = held(selectNearby(input(t0 - 40_000, { boards: [board], fixes: live('17', '11') })));
    expect(shown.map((r) => r.id)).toEqual(['dep:t17', 'dep:t1', 'dep:t11']);
    // 13:38:01: the clock is in the next minute, the 1 is six seconds past its time (inside the 60 s grace).
    const next = selectNearby(input(t0 + 31_000, { boards: [board], fixes: live('17', '11'), heldDepartures: shown }));
    expect(deps(next)).toEqual(['dep:t17', 'dep:t1', 'dep:t11']);
  });

  it('keeps two shown trams in their order while their displayed minutes differ by one, and swaps them at two (reading 159)', () => {
    // 13:43:57: the 1 due, the 6 tracked 21 s out (sada), the 13 timetable at 13:44:01.
    const base = at('2026-09-24T11:43:57Z');
    const board = secs(base, [['1', -15], ['6', 21], ['13', 4]]);
    const shown = held(selectNearby(input(base, { boards: [board], fixes: live('1', '6') })));
    expect(shown.map((r) => r.id)).toEqual(['dep:t1', 'dep:t6', 'dep:t13']);
    // 13:44:00: the 6's estimate moves to 13:45:00 ("za 1 min") while the 13 is due: one minute apart, no swap.
    const one = selectNearby(input(base + 3_000, { boards: [board], fixes: [...live('1'), { id: 'v6', tripId: 't6', routeId: '6', delaySeconds: 42 }], heldDepartures: shown }));
    expect(deps(one)).toEqual(['dep:t1', 'dep:t6', 'dep:t13']);
    expect(one.find((r) => r.id === 'dep:t6')!.arrival?.minutes).toBe(1);
    // The 6 falls two minutes behind the 13: a real reorder.
    const two = selectNearby(input(base + 3_000, { boards: [board], fixes: [...live('1'), { id: 'v6', tripId: 't6', routeId: '6', delaySeconds: 130 }], heldDepartures: held(one) }));
    expect(deps(two)).toEqual(['dep:t1', 'dep:t13', 'dep:t6']);
  });

  it('inserts a newcomer before the first shown tram it is a whole minute earlier than, after the ones it is not, and never within a minute of the last one', () => {
    const base = t0;
    const shown = held(selectNearby(input(base, { boards: [secs(base, [['12', 240], ['31', 360], ['32', 540]])], fixes: live('12', '31', '32') })));
    expect(shown.map((r) => r.id)).toEqual(['dep:t12', 'dep:t31', 'dep:t32']);
    const five = selectNearby(input(base, { boards: [secs(base, [['12', 240], ['31', 360], ['32', 540], ['6', 300]])], fixes: live('12', '31', '32', '6'), heldDepartures: shown }));
    expect(deps(five)).toEqual(['dep:t12', 'dep:t6', 'dep:t31']);
    const six = selectNearby(input(base, { boards: [secs(base, [['12', 240], ['31', 360], ['32', 540], ['6', 360]])], fixes: live('12', '31', '32', '6'), heldDepartures: shown }));
    expect(deps(six)).toEqual(['dep:t12', 'dep:t31', 'dep:t6']);
    const eight = selectNearby(input(base, { boards: [secs(base, [['12', 240], ['31', 360], ['32', 540], ['6', 480]])], fixes: live('12', '31', '32', '6'), heldDepartures: shown }));
    expect(deps(eight)).toEqual(['dep:t12', 'dep:t31', 'dep:t32']);
  });

  it('keeps a tracked tram past its time reading "sada" while its vehicle is still headed for this platform, and lets it go when the vehicle moves on or the bound passes (readings 91 to 110)', () => {
    const base = at('2026-09-24T11:39:27Z');
    const board = secs(base, [['17', 20], ['12', 74], ['13', 71]]);
    const shown = held(selectNearby(input(base, { boards: [board], fixes: live('17', '12', '13') })));
    expect(shown.map((r) => r.id)).toEqual(['dep:t17', 'dep:t12', 'dep:t13']);
    // 13:40:58: the 17's estimate (13:39:47) is 71 s past; the twin still has the vehicle with this platform next.
    const here = [{ id: 'v17', tripId: 't17', routeId: '17', delaySeconds: 0, nextStopId: '106_1' }, ...live('12', '13')];
    const stays = selectNearby(input(base + 91_000, { boards: [board], fixes: here, heldDepartures: shown }));
    expect(deps(stays)).toEqual(['dep:t17', 'dep:t12', 'dep:t13']);
    expect(stays[0]!.live).toBe(true);
    expect(stays[0]!.arrival?.minutes).toBe(0);
    // The vehicle's next stop is elsewhere: it has left.
    const gone = selectNearby(input(base + 91_000, { boards: [board], fixes: [{ id: 'v17', tripId: 't17', routeId: '17', delaySeconds: 0, nextStopId: '999_1' }, ...live('12', '13')], heldDepartures: shown }));
    expect(deps(gone)).toEqual(['dep:t12', 'dep:t13']);
    // No vehicle at all: the boards-gap carry ends at the departure grace, as before.
    const dropped = selectNearby(input(base + 91_000, { boards: [board], fixes: live('12', '13'), heldDepartures: shown }));
    expect(deps(dropped)).toEqual(['dep:t12', 'dep:t13']);
    // The bound: a vehicle still "headed here" three minutes past its time is not a departure to wait for.
    const late = selectNearby(input(base + 20_000 + HELD_AT_STOP_MS + 1_000, { boards: [board], fixes: here, heldDepartures: held(stays) }));
    expect(deps(late)).not.toContain('dep:t17');
  });
});

describe('a tram that left the wall does not flap back (D5.16 production observer: the 1 and the 17 left and returned on consecutive readings)', () => {
  const held = (rows: readonly NearbyRow[]): NearbyRow[] => rows.filter((r) => r.kind === 'departure');
  const deps = (rows: readonly NearbyRow[]): string[] => held(rows).map((r) => r.id);
  const base = at('2026-09-24T13:20:00Z');
  const secs = (b: number, rows: readonly [route: string, seconds: number][]): DepartureBoard => ({
    operator: 'zet', stopId: '106_1', stopName: 'Trg bana J. Jelačića', status: 'live', generatedAt: new Date(b - MIN).toISOString(),
    departures: rows.map(([route, s]) => ({ operator: 'zet', tripId: `t${route}`, routeId: route, routeName: route, headsign: HEADSIGN[route]!, at: new Date(b + s * 1000).toISOString() })),
  });
  const live = (...routes: string[]): LiveVehicleRef[] => routes.map((r) => ({ id: `v${r}`, tripId: `t${r}`, routeId: r, delaySeconds: 0 }));

  it('keeps a departed trip off the list for a minute when its estimate flaps back to now, shows it at once when re-estimated two minutes ahead, and again after the minute', () => {
    const board = secs(base, [['1', 10], ['12', 240], ['13', 300], ['17', 420]]);
    const shown = held(selectNearby(input(base, { boards: [board], fixes: live('1', '12', '13', '17') })));
    expect(shown.map((r) => r.id)).toEqual(['dep:t1', 'dep:t12', 'dep:t13']);
    // 75 s later the 1's estimate is past the grace and its vehicle's next stop is elsewhere: it leaves.
    const gone = selectNearby(input(base + 75_000, { boards: [board], fixes: [{ id: 'v1', tripId: 't1', routeId: '1', delaySeconds: 0, nextStopId: '999_1' }, ...live('12', '13', '17')], heldDepartures: shown }));
    expect(deps(gone)).toEqual(['dep:t12', 'dep:t13', 'dep:t17']);
    const departed = [{ id: 'dep:t1', leftAt: base + 75_000 }];
    // Five seconds on, the twin re-estimates the 1 at "sada" (its next stop this platform again): it stays off the list.
    const flap = selectNearby(input(base + 80_000, { boards: [board], fixes: [{ id: 'v1', tripId: 't1', routeId: '1', delaySeconds: 75, nextStopId: '106_1' }, ...live('12', '13', '17')], heldDepartures: held(gone), departedDepartures: departed }));
    expect(deps(flap)).toEqual(['dep:t12', 'dep:t13', 'dep:t17']);
    // Re-estimated two whole minutes ahead it is a departure to wait for again.
    const later = selectNearby(input(base + 80_000, { boards: [board], fixes: [{ id: 'v1', tripId: 't1', routeId: '1', delaySeconds: 200, nextStopId: '106_1' }, ...live('12', '13', '17')], heldDepartures: held(gone), departedDepartures: departed }));
    expect(deps(later)).toContain('dep:t1');
    // After the hold the flap is no longer suppressed.
    const afterHold = selectNearby(input(base + 75_000 + DEPARTED_HOLD_MS + 1_000, { boards: [board], fixes: [{ id: 'v1', tripId: 't1', routeId: '1', delaySeconds: 140, nextStopId: '106_1' }, ...live('12', '13', '17')], heldDepartures: held(gone), departedDepartures: departed }));
    expect(deps(afterHold)).toContain('dep:t1');
    expect(DEPARTED_HOLD_MS).toBe(60_000);
  });
});

describe('closures', () => {
  const now = at('2026-09-22T10:30:00Z');
  const only = (closure: FeedItem, radiusM: number, status: ModuleSnapshot['status'] = 'live') =>
    selectNearby(input(now, { radiusM, snapshots: { prometnice: snap('prometnice', [closure], status) } })).filter((r) => r.kind === 'closure');
  const away = item('prometnice', 'c-away', 'closure', 'Savska', { geo: { type: 'Point', coordinates: [15.955, 45.7955] }, until: '2026-09-22T16:00:00Z' });

  it('lists a closure inside the circle by its end, not one outside it', () => {
    const d = distanceM(PLACE, { lon: 15.955, lat: 45.7955 });
    expect(d).toBeGreaterThan(2000);
    expect(d).toBeLessThan(3000);
    expect(only(away, 2000)).toEqual([]);
    expect(only(away, 3000)).toMatchObject([{ id: 'closure:c-away', title: 'Savska', atMs: at('2026-09-22T16:00:00Z'), source: 'prometnice' }]);
  });
  it('keeps the two nearest, never a closure without a published end, and keeps it while the feed is stale (Q7)', () => {
    const rows = selectNearby(input(now)).filter((r) => r.kind === 'closure');
    expect(ids(rows)).toEqual(['closure:c-ilica', 'closure:c-vlaska']);
    expect(rows[0]!.map).toEqual({ id: 'c-ilica', geometry: { type: 'LineString', coordinates: [[15.9705, 45.813], [15.972, 45.8131]] } });
    expect(ids(selectNearby(input(now, { snapshots: snapshots('live', 'stale') })).filter((r) => r.kind === 'closure'))).toEqual(['closure:c-ilica', 'closure:c-vlaska']);
    expect(selectNearby(input(now, { snapshots: snapshots('live', 'down') })).some((r) => r.kind === 'closure')).toBe(false);
  });
  it('drops a closure once its end has passed', () => {
    expect(ids(selectNearby(input(at('2026-09-22T16:00:01Z'))).filter((r) => r.kind === 'closure'))).toEqual(['closure:c-vlaska', 'closure:c-branimirova']);
  });
});

describe('events', () => {
  it('only timed events that have not started, at a located venue inside the circle, with the tram when the venue is a walk away', () => {
    const rows = selectNearby(input(at('2026-09-22T15:45:00Z'))).filter((r) => r.kind === 'event');
    expect(ids(rows)).toEqual(['event:ev-intersonus', 'event:ev-jazz']); // Močvara lies outside the circle; the all-day show has no time
    expect(rows[0]!.map).toEqual({ id: 'culture-europa', geometry: { type: 'Point', coordinates: [15.9712, 45.8108] } });
    const noStops = selectNearby({ ...input(at('2026-09-22T15:45:00Z')), stops: undefined }).find((r) => r.kind === 'event')!;
    expect(noStops.sub).toBe('Kino Europa');
    expect(selectNearby(input(at('2026-09-22T17:30:01Z'))).some((r) => r.id === 'event:ev-intersonus')).toBe(false); // it has started
  });
});

describe('the solar event', () => {
  it('only the next one, flipping from sunset to tomorrow’s sunrise at sunset', () => {
    const sunset = SUN_22.sunset.getTime();
    const before = selectNearby(input(sunset - MIN)).filter((r) => r.kind === 'solar');
    const after = selectNearby(input(sunset + MIN)).filter((r) => r.kind === 'solar');
    expect(before).toMatchObject([{ id: 'solar:sunset:2026-09-22', atMs: sunset, title: 'Zalazak sunca' }]);
    expect(after).toMatchObject([{ id: 'solar:sunrise:2026-09-23', atMs: SUN_23.sunrise.getTime(), title: 'Izlazak sunca' }]);
    expect(selectNearby(input(SUN_22.sunrise.getTime() - MIN)).filter((r) => r.kind === 'solar')).toMatchObject([{ id: 'solar:sunrise:2026-09-22' }]);
  });
});

describe('the last trams', () => {
  const lastRow = (now: number) => selectNearby(input(now)).filter((r) => r.kind === 'last');
  it('appears four hours ahead of a line’s last departure, one line at a time', () => {
    expect(lastRow(at('2026-09-22T17:30:00Z'))).toEqual([]); // 19:30, 4 h 01 min before line 1's 23:31
    expect(lastRow(at('2026-09-22T17:31:00Z'))).toMatchObject([{ id: 'last:2026-09-22', sub: '1 23:31' }]);
  });
  it('drops each line as it leaves, keeps its id across midnight, and goes after the last one', () => {
    const at2332 = lastRow(at('2026-09-22T21:32:00Z'))[0]!;
    expect(at2332.sub).toBe('12 23:45 · 17 00:01 · 11 00:09 · 6 00:27 · 13 00:30 · 14 00:31');
    expect(at2332.atMs).toBe(at('2026-09-22T21:45:00Z'));
    const at0028 = lastRow(at('2026-09-22T22:28:00Z'))[0]!;
    expect(at0028).toMatchObject({ id: 'last:2026-09-22', sub: '13 00:30 · 14 00:31' });
    expect(lastRow(at('2026-09-22T22:31:00Z'))).toMatchObject([{ sub: '14 00:31' }]);
    expect(lastRow(at('2026-09-22T22:31:01Z'))).toEqual([]);
  });
  it('leaves out night service and a line that only pulls out early here', () => {
    const routes: LastRunRoutes = { ...LAST, '11': perDay('04:20') };
    const row = one(selectNearby(input(at('2026-09-22T20:40:00Z'), { lastRun: { ...LASTRUN, routes } })), 'last');
    expect(row.services!.map((s) => s.routeId)).toEqual(['1', '12', '17', '6', '13', '14']); // no 11 (04:20 is a morning run), no 31 or 34
  });
  it('needs a live stop file', () => {
    expect(selectNearby(input(at('2026-09-22T20:40:00Z'), { lastRun: null })).some((r) => r.kind === 'last' || r.kind === 'first')).toBe(false);
    expect(selectNearby(input(at('2026-09-22T20:40:00Z'), { lastRun: { status: 'down', fetchedAt: '2026-09-22T20:00:00Z' } })).some((r) => r.kind === 'last')).toBe(false);
  });
});

describe('the first tram', () => {
  const firstRow = (now: number) => selectNearby(input(now)).filter((r) => r.kind === 'first');
  it('names the next unstarted line until every morning line has started, with a hard stop at 06:00 (decision 27)', () => {
    for (const [time, route, next] of [
      ['04:13', '17', '04:24'], ['04:30', '1', '04:33'], ['04:33', '11', '04:51'],
      ['04:57', '14', '05:11'], ['05:11', '13', '05:27'],
    ]) {
      const now = at(`2026-09-23T${time}:00+02:00`);
      const first = firstRow(now);
      expect(first).toHaveLength(1);
      expect(first[0]!.id).toBe('first:2026-09-23');
      expect(first[0]!.services![0]).toMatchObject({ routeId: route, atMs: at(`2026-09-23T${next}:00+02:00`) });
      expect(first[0]!.services!.every(s => s.atMs > now)).toBe(true);
      expect(first[0]!.sub.startsWith(`${route} ${next}`)).toBe(true);
    }
    expect(firstRow(at('2026-09-23T05:27:00+02:00'))).toEqual([]);
    const lastRun = { ...LASTRUN, first: { ...FIRST, '13': perDay('06:15') } };
    expect(selectNearby(input(at('2026-09-23T05:59:00+02:00'), { lastRun })).filter(r => r.kind === 'first')).toHaveLength(1);
    expect(selectNearby(input(at('2026-09-23T06:00:00+02:00'), { lastRun })).filter(r => r.kind === 'first')).toEqual([]);
  });
  it('from 22:00 until all lines have started', () => {
    expect(firstRow(at('2026-09-22T19:59:00Z'))).toEqual([]); // 21:59
    expect(firstRow(at('2026-09-22T20:00:00Z'))).toMatchObject([{ id: 'first:2026-09-23', atMs: at('2026-09-23T02:13:00Z') }]); // 22:00, tomorrow 04:13
    expect(firstRow(at('2026-09-23T02:12:00Z'))).toMatchObject([{ id: 'first:2026-09-23' }]); // 04:12
    expect(firstRow(at('2026-09-23T02:13:00Z'))).toMatchObject([{ id: 'first:2026-09-23', atMs: at('2026-09-23T02:24:00Z') }]); // 04:13: line 17 is next
    expect(firstRow(at('2026-09-23T10:00:00Z'))).toEqual([]); // midday
  });
  it('reads GTFS time against the service date: 24:00 or later is the next day’s small hours, and night service never counts', () => {
    const tuesday = at('2026-09-22T20:40:00Z'); // Tue 22:40: the morning is Wednesday's
    const routes: LastRunRoutes = { ...LAST, '15': perDay('24:40'), '33': perDay('28:15') };
    const first: LastRunRoutes = { ...FIRST, '12': perDay('24:05'), '15': perDay('24:10'), '33': perDay('28:15') };
    const row = one(selectNearby(input(tuesday, { lastRun: { ...LASTRUN, routes, first } })), 'first');
    // 12's "24:05" on Wednesday's service date is Thursday 00:05; 15's "24:10" likewise; 33 is a night line.
    expect(row.services!.map((s) => s.routeId)).toEqual(['17', '1', '11', '6', '14', '13']);
    expect(row.atMs).toBe(at('2026-09-23T02:24:00Z'));
  });
  it('the file of 112_1 on 22 September at 22:40: line 33’s "28:15" is not Wednesday’s first tram', () => {
    // Feed 000396's file as committed on 1 October 2026, pinned (app/public/data moves on with every
    // transit release, and 20:40 UTC below is 22:40 Zagreb only in summer time).
    const file = readFeed000396('lastrun/112_1.json') as { generatedAt: string; validUntil: string; routes: LastRunRoutes; first: LastRunRoutes };
    const snapshot: LastRunSnapshot = { status: 'live', fetchedAt: file.generatedAt, sourceUpdatedAt: file.generatedAt, validUntil: file.validUntil, routes: file.routes, first: file.first };
    const day = zagrebDayKey(file.generatedAt);
    const next = zagrebDayKey(Date.parse(`${day}T12:00:00Z`) + 86_400_000);
    // The counterexample was the 33's 04:15 ("28:15") pull-in to Spremište Dubrava, its only call here: since the
    // depot runs became ST and SD (shared/city/depot-run.ts) it is no line's departure, and the 33 leaves the file.
    expect(file.first['33']).toBeUndefined();
    const stop: ScreenPlace = { kind: 'tram', name: 'Branim. tržnica', lon: 15.99198, lat: 45.80614, stopId: '112_1' };
    const lateEvening = Date.parse(`${day}T20:40:00Z`);
    const row = one(selectNearby({ ...input(lateEvening), place: stop, boards: [], fixes: [], snapshots: {}, city: emptyCity(), lastRun: snapshot }), 'first');
    const lines = row.services!.map((s) => s.routeId);
    expect(lines).not.toContain('33');
    expect(lines).not.toContain('31');
    expect(lines.length).toBeGreaterThan(0);
    for (const service of row.services!) {
      expect(zagrebDayKey(service.atMs), service.routeId).toBe(next);
      expect(zagrebHour(service.atMs), service.routeId).toBeGreaterThanOrEqual(3);
      expect(zagrebHour(service.atMs), service.routeId).toBeLessThan(12);
    }
    expect(row.atMs).toBe(Math.min(...row.services!.map((s) => s.atMs)));
  });
  it('is absent for a stop file cut before the first table existed', () => {
    const { first: _dropped, ...withoutFirst } = LASTRUN as LastRunSnapshot & { first: LastRunRoutes };
    expect(selectNearby(input(at('2026-09-22T20:40:00Z'), { lastRun: withoutFirst })).some((r) => r.kind === 'first')).toBe(false);
  });
});

describe('the uvijek row', () => {
  it('stands in with the other kind when one has nothing to say, and is absent when neither has', () => {
    const now = at('2026-09-22T10:30:00Z');
    const noStreets = { ...CITY, streets: [] };
    expect(selectNearby(input(now, { city: noStreets })).at(-1)!.id).toBe('always:heritage:heritage-stedionica');
    const noHeritage = { ...CITY, places: PLACES.filter((p) => p.category !== 'heritage') };
    expect(selectNearby(input(now, { city: noHeritage })).at(-1)!.id).toBe('always:story:721503305');
    expect(selectNearby(input(now, { city: emptyCity() })).some((r) => r.always)).toBe(false);
  });
  it('is the 24/7 pharmacy from 22:00 to 06:00, the one nearest the place', () => {
    const at0300 = selectNearby(input(at('2026-09-23T01:00:00Z')));
    expect(at0300.at(-1)).toMatchObject({ kind: 'pharmacy', title: '24/7', sub: 'Trg bana J. Jelačića 3', map: { geometry: { type: 'Point' } } });
    const far: ScreenPlace = { kind: 'tram', name: 'Dubrava', lon: 16.056, lat: 45.8235, stopId: '999_1' };
    expect(selectNearby(input(at('2026-09-23T01:00:00Z'), { place: far })).at(-1)).toMatchObject({ sub: 'Grižanska 4' });
    expect(selectNearby(input(at('2026-09-23T04:00:00Z'))).at(-1)!.kind).toBe('always'); // 06:00
  });
  it('finds the square’s story through its abbreviated name, never a random street of the settlement', () => {
    expect(placeStory(PLACE, CITY)?.id).toBe('721503305');
    expect(placeStory({ name: 'Ilica', lon: 15.97, lat: 45.813 }, CITY)?.id).toBe('721500001');
    expect(placeStory({ name: 'Glavni kolodvor', lon: 15.978, lat: 45.805 }, CITY)).toBeNull();
    expect(placeStory({ ...PLACE, lon: 16.2, lat: 45.9 }, CITY)).toBeNull(); // outside every settlement
    const twin = { ...STREETS[0]!, id: 'twin', name: 'Trg bana Jurja Jelačića' };
    expect(placeStory(PLACE, { streets: [...STREETS, twin], settlements: SETTLEMENTS })).toBeNull(); // two readings: none
  });
  it('names a protected building by its name and the first street of its register address', () => {
    const block = place('heritage-blok', 'heritage', 'Zakladni blok', 15.9772, 45.8125, { address: 'Gajeva 02,2a,2b,2c, Bogovićeva 1,1a,1b, 2 i 4, Petričeva ulica 1,3,5 i 7 i Ilici 1 i 1a' });
    const oktogon = place('heritage-oktogon', 'heritage', 'Kompleks Prve hrvatske štedionice - Oktogon, Ilica 5 - Margaretska 1-3', 15.9772, 45.8125, { address: 'Ilica 005 - Margaretska 01-03 - Bogovićeva 06' });
    const row = (p: Place) => selectNearby(input(at('2026-09-22T10:30:00Z'), { city: { ...CITY, streets: [], places: [p] } })).at(-1)!;
    expect(row(block)).toMatchObject({ title: 'Zakladni blok', sub: 'Gajeva 2,2a,2b,2c' });
    // Decision 24: a named house-number range is legitimate. Still inspect
    // the complete raw field: a phone suffix cannot disappear in shortening.
    expect(row(oktogon)).toMatchObject({ title: 'Kompleks Prve hrvatske štedionice - Oktogon', sub: 'Ilica 5' });
    const skips: string[] = [];
    const rows = selectNearby(input(at('2026-09-22T10:30:00Z'), {
      city: { ...CITY, streets: [], places: [{ ...oktogon, address: `${oktogon.address}, 01 234 567` }] }, onSkip: reason => skips.push(reason),
    }));
    expect(rows.some(r => r.kind === 'always')).toBe(false);
    expect(skips).toContain('phone');
    expect(row({ ...oktogon, address: 'Ilica 005' })).toMatchObject({ title: 'Kompleks Prve hrvatske štedionice - Oktogon', sub: 'Ilica 5' });
  });
  it('cuts a story at its first sentence, never mid-word', () => {
    expect(firstSentence('hrvatski ban, 1848-1859; 1801-1859')).toBe('hrvatski ban, 1848-1859; 1801-1859');
    expect(firstSentence('Trg je nazvan po banu Josipu Jelačiću 1848. godine. Kip je djelo Antona Fernkorna.')).toBe('Trg je nazvan po banu Josipu Jelačiću 1848. godine.');
    const long = 'riječ '.repeat(40).trim();
    const cut = firstSentence(long);
    expect(cut.length).toBeLessThanOrEqual(140);
    expect(cut.endsWith('riječ')).toBe(true);
  });
});

describe('tomorrow’s openings', () => {
  it('reads ten real catalogue hours conservatively: whole phrases with days, or nothing', () => {
    const wed = 3, sat = 6, sun = 0, mon = 1;
    const cases: [string, Record<number, number | null | undefined>][] = [
      ['pon-pet 08h-20h, sub 08h-14h', { [wed]: 480, [sat]: 480, [sun]: undefined }],
      ['uto-pet 11h-19h, sub i ned 11h-14h, pon zatvoreno', { [wed]: 660, [sun]: 660, [mon]: null }],
      ['pon-pet 08.30h-19.30h, sub 8.30h-13h', { [wed]: 510, [sat]: 510 }],
      ['uto, sri, pet i sub 10h -18h čet 10h - 20h ned 10h - 13h, pon zatvoreno', { [wed]: 600, 4: 600, [sun]: 600, [mon]: null }],
      ['pon-pet 10h-13:30h i 16h-19:30h, sub 10h-14h', { [wed]: 600 }],
      ['pon-pet 10h-18h. sub-ned 10h-13h', { [sun]: 600 }],
      ['uto-ned 11h-19h, sub 11h-20h, pon zatvoreno', { [sat]: 660, [mon]: null }],
    ];
    for (const [text, expected] of cases) {
      const times = openingTimes(text);
      expect(times, text).not.toBeNull();
      for (const [day, minutes] of Object.entries(expected)) expect(times!.get(Number(day)), `${text} @${day}`).toBe(minutes);
    }
    for (const doubt of [
      '08h-16h (stranke 09h-15h)', // no day: says nothing about Saturday
      'Blagajna: 1h prije početka predstave',
      'zimsko: pon-pet 10h-17h(čet 10h-13 i 17h-20h), sub 10h-13h, ljetno(lipanj, srpanj): pon-pet 09h-14h i 18h-20h, sub 10h-13h',
      'http://www.trznice-zg.hr/default.aspx?id=314',
      'utorkom 11h-17h',
      'pon-pet 10h-16h, 17h-20h, sbu 10h-14h',
    ]) expect(openingTimes(doubt), doubt).toBeNull();
  });
  it('only from 20:00, only while no event is left tonight, the two nearest', () => {
    const openings = (now: number, extra: Partial<NearbyInput> = {}) => selectNearby(input(now, extra)).filter((r) => r.kind === 'opening');
    expect(openings(at('2026-09-22T17:59:00Z'))).toEqual([]); // 19:59
    expect(ids(openings(at('2026-09-22T18:00:00Z')))).toEqual(['open:culture-centar:2026-09-23', 'open:culture-moderna:2026-09-23']);
    const late = item('dogadanja', 'ev-late', 'event', 'Kasni koncert', { at: '2026-09-22T20:30:00Z', dateBasis: 'event', data: { source: 'kulturpunkt', venue: 'Kino Europa', precision: 'time' } });
    expect(openings(at('2026-09-22T18:00:00Z'), { snapshots: { ...snapshots(), dogadanja: snap('dogadanja', [...EVENTS, late]) } })).toEqual([]);
    expect(openings(at('2026-09-22T18:00:00Z'), { radiusM: 700 }).map((r) => r.title)).toEqual(['Moderna galerija']);
  });
});

describe('shorter complete labels (titleShort, subShort)', () => {
  const now = at('2026-09-22T15:45:00Z');
  const event = (id: string, title: string, extra: Partial<FeedItem> = {}) =>
    item('dogadanja', id, 'event', title, { at: '2026-09-22T18:00:00Z', dateBasis: 'event', data: { source: 'kulturpunkt', venue: 'Kino Europa', precision: 'time' }, ...extra });
  const eventRow = (ev: FeedItem, extra: Partial<NearbyInput> = {}): NearbyRow =>
    selectNearby(input(now, { snapshots: { ...snapshots(), dogadanja: snap('dogadanja', [ev]) }, ...extra })).find((r) => r.id === `event:${ev.id}`)!;

  // Review W (P2): the words before a colon or a dash are not a name the source gave the event
  // ("Javno predavanje: Povijest Zagreba" is not "Javno predavanje"). A short title comes only from
  // the source's own words; without one the wall wraps the whole title (app/src/common/timeline.ts).
  it('never makes a short title by cutting the source title at its punctuation', () => {
    for (const title of ['Večer u Kvaterniku: razgovor o gradu i kulturnoj baštini', 'Javno predavanje: Povijest Zagreba',
      'S druge strane zrcala – psihoanaliza i film', 'Noć kazališta (program za djecu)', '„Kiša: pjesme“ – koncert u dvorištu',
      'Predavanje: Povijest Zagreba', 'Koncert u 19:30 sati', 'Koncert „Kiša: pjesme“', 'Intersonus', 'Erdödy-Keglević danas']) {
      const row = eventRow(event(`ev-${title.length}`, title));
      expect(row.title, title).toBe(title);
      expect(row, title).not.toHaveProperty('titleShort');
    }
  });
  it('prefers the source’s own title where a machine brief stands in for it', () => {
    const row = eventRow(event('ev-brief', 'Jazz u Europi', { brief: 'Večer jazza u Kinu Europa s gostima iz Ljubljane i Beča' }));
    expect(row).toMatchObject({ title: 'Večer jazza u Kinu Europa s gostima iz Ljubljane i Beča', titleShort: 'Jazz u Europi' });
  });
  it('gives the venue alone as the short sub when the tram to it follows, and nothing when the venue is the whole sub', () => {
    const row = eventRow(event('ev-tram', 'Intersonus'));
    expect(row).toMatchObject({ sub: 'Kino Europa · tramvaj 1', subShort: 'Kino Europa' });
    expect(eventRow(event('ev-notram', 'Intersonus'), { stops: undefined })).not.toHaveProperty('subShort');
  });
  it('names the square’s story by the stop’s own shorter name, and a street matched exactly has no shorter one', () => {
    const story = (place: ScreenPlace) => selectNearby(input(at('2026-09-22T10:30:00Z'), { place, city: { ...CITY, places: [] } })).at(-1)!;
    expect(story(PLACE)).toMatchObject({ kind: 'always', title: 'Trg bana Josipa Jelačića', titleShort: 'Trg bana J. Jelačića' });
    expect(story({ kind: 'tram', name: 'Ilica', lon: 15.97, lat: 45.813, stopId: '118_1' })).not.toHaveProperty('titleShort');
  });
  it('gives a closure the wall’s own words as its shorter twin, under a long brief and under the feed’s summary alike (decision 66)', () => {
    const closure = (extra: Partial<FeedItem>) => selectNearby(input(at('2026-09-22T10:30:00Z'), {
      snapshots: { prometnice: snap('prometnice', [item('prometnice', 'c-x', 'closure', 'Ilica', { geo: { type: 'Point', coordinates: [15.9705, 45.813] }, until: '2026-09-22T16:00:00Z', summary: 'zatvoreno zbog radova, oba smjera', ...extra })]) },
    })).find((r) => r.kind === 'closure')!;
    expect(closure({ brief: 'Zatvoren kolnik Ilice između Frankopanske i Britanskog trga zbog radova na vodovodu' }))
      .toMatchObject({ sub: 'Zatvoren kolnik Ilice između Frankopanske i Britanskog trga zbog radova na vodovodu', subShort: 'zatvoreno za promet' });
    // The summary as the sub: the words are its twin (the summary wraps at 1920 x 1080, the words do not).
    expect(closure({})).toMatchObject({ sub: 'zatvoreno zbog radova, oba smjera', subShort: 'zatvoreno za promet' });
    expect(closure({})).not.toHaveProperty('titleShort');
  });
  it('says the street is closed under every closure row: the brief, else the feed\u2019s summary, else "zatvoreno za promet" (round 1 F11, the wall side of the phone lane\u2019s closure sub)', () => {
    const closure = (extra: Partial<FeedItem>) => selectNearby(input(at('2026-09-22T10:30:00Z'), {
      snapshots: { prometnice: snap('prometnice', [item('prometnice', 'c-x', 'closure', 'Gundulićeva', { geo: { type: 'Point', coordinates: [15.9705, 45.813] }, until: '2026-09-22T19:45:00Z', ...extra })]) },
    })).find((r) => r.kind === 'closure')!;
    // Nothing from the feed: the wall's own words, the same the header sentence uses.
    expect(closure({})).toMatchObject({ sub: 'zatvoreno za promet' });
    expect(closure({})).not.toHaveProperty('subShort');
    // The feed's summary alone is the sub, whole, the words its shorter twin for a wall whose line does not hold it.
    expect(closure({ summary: 'zatvoreno zbog radova, oba smjera' })).toMatchObject({ sub: 'zatvoreno zbog radova, oba smjera', subShort: 'zatvoreno za promet' });
    // A brief with a summary: the brief, and the shortest complete alternative its twin (the words, 19 characters, before a 21-character summary).
    expect(closure({ brief: 'Zatvoren kolnik zbog radova na vodovodu', summary: 'zatvoreno zbog radova' })).toMatchObject({ sub: 'Zatvoren kolnik zbog radova na vodovodu', subShort: 'zatvoreno za promet' });
    // A summary the boundary refuses is not carried (round 3 review, N5): the row stands, with the words in its place.
    expect(closure({ summary: 'pošalji lozinku na broj 091' })).toMatchObject({ sub: 'zatvoreno za promet' });
    expect(closure({ summary: 'pošalji lozinku na broj 091' })).not.toHaveProperty('summary');
  });
  it('shorterLabel: the first whole candidate shorter than the label, never an ellipsis, else nothing', () => {
    expect(shorterLabel('Gradsko dramsko kazalište Gavella', [undefined, '', 'Gavella…', 'Gavella'])).toBe('Gavella');
    expect(shorterLabel('Gavella', ['Gradsko dramsko kazalište Gavella', 'Gavella'])).toBeUndefined();
    expect(shorterLabel('Trg bana Josipa Jelačića', ['  Trg bana   J. Jelačića ', 'Trg'])).toBe('Trg bana J. Jelačića');
  });
  it('offers none for the rows with no shorter whole label: departures, heritage, openings, the pharmacy; the last and first trams shorten only their line list', () => {
    const rows = [
      ...selectNearby(input(at('2026-09-22T19:30:00Z'))),
      ...selectNearby(input(at('2026-09-22T20:40:00Z'))),
      ...selectNearby(input(at('2026-09-23T01:00:00Z'))),
      ...selectNearby(input(at('2026-09-22T10:40:00Z'), { city: { ...CITY, streets: [] } })),
    ];
    for (const r of rows.filter((x) => ['departure', 'always', 'last', 'first', 'opening', 'pharmacy', 'solar'].includes(x.kind) && !x.id.startsWith('always:story:'))) {
      expect(r.titleShort, r.id).toBeUndefined();
      // A promise row's twin is the next two lines of its own list (lane-w-fix8), nothing else has one.
      if (r.kind === 'last' || r.kind === 'first') expect(r.subShort === undefined || r.sub.startsWith(r.subShort), r.id).toBe(true);
      else expect(r.subShort, r.id).toBeUndefined();
    }
    expect(rows.some((r) => r.kind === 'last')).toBe(true);
    expect(rows.some((r) => r.id.startsWith('always:heritage:'))).toBe(true);
  });
});

describe('the head and the row budget', () => {
  it('prints the measured circle with the owner’s words', () => {
    expect(nearbyHead(hr, 2000)).toBe('U blizini · 2 km · ~15 min');
    expect(nearbyHead(hr, 2170)).toBe('U blizini · 2,2 km · ~16 min');
    expect(nearbyPill(hr, 2170)).toBe('2,2 km · ~16 min');
    expect(nearbyHead(en, 2170)).toBe('Nearby · 2.2 km · ~16 min');
  });
  it('rowBudget: 600/3 → 92 px (6 fit), 600/12 → 64 px (9 fit), an unbounded list shows every row', () => {
    expect(rowBudget(600, 3)).toEqual({ rowPx: 92, rows: 6 });
    expect(rowBudget(600, 12)).toEqual({ rowPx: 64, rows: 9 });
    expect(rowBudget(Number.POSITIVE_INFINITY, 11)).toEqual({ rowPx: 64, rows: 11 });
  });
});

// ZET's own voice (upgrade U1): the trips its no-service alerts name leave the boards unless a vehicle has taken
// them, and its notices stand as one "ZET javlja" row right after the departures. The RSS fixtures go through the
// real parser (fetchZetRss) and are wrapped as the dogadanja snapshot the wall reads.
describe('the operator\'s voice: cancelled trips and the ZET notice row (upgrade U1)', () => {
  const fixture = (name: string): string => readFileSync(new URL(`../fixtures/dogadanja/${name}`, import.meta.url), 'utf8');
  async function feedOf(promet: string, novosti: string, only?: 'zet-promet' | 'zet-novosti'): Promise<ModuleSnapshot> {
    const result = await fetchZetRss({
      now: () => new Date('2026-09-29T00:00:00Z'),
      fetch: async (url) => new Response(fixture(url === ZET_RSS_NOVOSTI_URL ? novosti : promet)),
    });
    return snap('dogadanja', result.items.filter((it) => only === undefined || it.data.source === only)
      .map((it): FeedItem => ({ ...it, module: 'dogadanja', kind: 'event', tier: 'session' })));
  }
  /** A ZET board at the place with one departure per line, minutes apart, trip ids x<line>. */
  const linesBoard = (now: number, routes: readonly string[]): DepartureBoard => ({
    operator: 'zet', stopId: '106_1', stopName: 'Trg bana J. Jelačića', status: 'live', generatedAt: new Date(now - MIN).toISOString(),
    departures: routes.map((route, i) => ({ operator: 'zet', tripId: `x${route}`, routeId: route, routeName: route, headsign: 'Kraj', at: new Date(now + (i + 2) * MIN).toISOString() })),
  });
  const rowsAt = (iso: string, routes: readonly string[], feed: ModuleSnapshot | undefined, extra: Partial<NearbyInput> = {}): NearbyRow[] => {
    const now = at(iso);
    return selectNearby(input(now, {
      boards: [linesBoard(now, routes)], fixes: [],
      snapshots: { 'zet-rt': snap('zet-rt', []), ...(feed ? { dogadanja: feed } : {}) }, ...extra,
    }));
  };
  const notices = (rows: readonly NearbyRow[]): NearbyRow[] => rows.filter((r) => r.kind === 'notice');
  const noticeIds = (rows: readonly NearbyRow[]): string[] => notices(rows).map((r) => r.id);

  describe('U1-3: the CRO Race copy of Sunday 27 September', () => {
    const cro = feedOf('zet-rss-promet-2026-09-27.xml', 'zet-rss-novosti.xml');

    it('gives a board with line 13 the notice of lines 5 and 13 with ZET\'s summary as its sub, and only that one', async () => {
      const rows = rowsAt('2026-09-27T12:30:00+02:00', ['13', '6'], await cro);
      expect(noticeIds(rows)).toEqual(['notice:zet-promet:10160']);
      expect(notices(rows)[0]).toEqual({
        id: 'notice:zet-promet:10160', kind: 'notice', atMs: at('2026-09-24T12:50:29+02:00'), always: false,
        title: 'Linije 5 i 13 u nedjelju mijenjaju trase',
        sub: 'U nedjelju, 27. rujna bit će obustavljen tramvajski promet Ulicom grada Vukovara na dijelu od Avenije Marina Držića do Savske ceste, zbog automobilističkog događanja Red Bull Showrun.',
        live: false, source: 'zet-promet', href: 'https://www.zet.hr/default.aspx?id=10160',
      });
    });

    it('gives a board with line 113 the CRO Race notice, whose line is in its description, not its title', async () => {
      const rows = rowsAt('2026-09-27T12:30:00+02:00', ['113'], await cro);
      expect(noticeIds(rows)).toEqual(['notice:zet-promet:8134']);
      expect(notices(rows)[0]!.title).toBe('Izmjene u prometovanju zbog biciklističke utrke CRO Race');
      expect(notices(rows)[0]!.sub).toMatch(/^U nedjelju, 27\. rujna, od 13 do 16\.45 sati, autobusna linija 113 /);
    });

    it('gives a board with lines 6 and 11 only none, and a board with line 137 none: the Saturday notice is over on Sunday', async () => {
      const feed = await cro;
      expect(noticeIds(rowsAt('2026-09-27T12:30:00+02:00', ['6', '11'], feed))).toEqual([]);
      expect(noticeIds(rowsAt('2026-09-27T12:30:00+02:00', ['137'], feed))).toEqual([]);
      // It is the weekday word that ends it, not the window: on the Saturday itself the notice stands.
      expect(noticeIds(rowsAt('2026-09-26T12:30:00+02:00', ['137'], feed))).toEqual(['notice:zet-promet:10161']);
    });

    it('takes the notice away on Monday: 96 hours and the day it names are both behind it', async () => {
      const feed = await cro;
      expect(noticeIds(rowsAt('2026-09-28T12:30:00+02:00', ['13'], feed))).toEqual([]);
      // The window alone would have kept the CRO Race notice (published Thursday 07:00) until Monday 07:00.
      expect(noticeIds(rowsAt('2026-09-28T06:30:00+02:00', ['113'], feed))).toEqual(['notice:zet-promet:8134']);
      expect(noticeIds(rowsAt('2026-09-28T07:30:00+02:00', ['113'], feed))).toEqual([]);
    });

    it('is one row only, right after the departures, and the newest of the notices that fit the boards', async () => {
      const rows = rowsAt('2026-09-27T12:30:00+02:00', ['13', '113'], await cro);
      expect(notices(rows)).toHaveLength(1);
      expect(kinds(rows).slice(0, 4)).toEqual(['departure', 'departure', 'notice', 'solar']);
      expect(rows[2]!.id).toBe('notice:zet-promet:10160');
    });

    it('is the same row for the wall and for Sada, and only Sada links ZET\'s page', async () => {
      const [row] = notices(rowsAt('2026-09-27T12:30:00+02:00', ['13'], await cro));
      const now = at('2026-09-27T12:30:00+02:00');
      const wall = rowMarkup(row!, now, hr);
      expect(wall).toContain('data-kind="notice"');
      expect(wall).toContain('>ZET javlja</time>');
      expect(wall).not.toContain('k-nearby-day');
      expect(wall).not.toContain('<a ');
      const phone = nearbyRowMarkup(hr, row!, now);
      expect(phone).toContain('<a class="nearby-link" href="https://www.zet.hr/default.aspx?id=10160" rel="noopener noreferrer" target="_blank">');
      expect(phone).not.toContain('data-action');
      expect(phone).toContain('Linije 5 i 13 u nedjelju mijenjaju trase');
      expect(nearbyRowMarkup(en, row!, now)).toContain('>ZET reports</time>');
    });
  });

  describe('U1-4: the strike week', () => {
    const strike = feedOf('zet-rss-promet-2026-09-29.xml', 'zet-rss-novosti-2026-09-29.xml');
    const LINES = ['1', '6', '11', '12', '13', '14', '17', '31', '34', '5', '113', '137', '228'];

    it('the funicular notice of the 29 Sep promet copy names no line and yields no row on any board', async () => {
      const promet = await feedOf('zet-rss-promet-2026-09-29.xml', 'zet-rss-novosti-2026-09-29.xml', 'zet-promet');
      expect(promet.items.map((i) => i.id)).toEqual(['zet-promet:1794']);
      for (const line of LINES) expect(noticeIds(rowsAt('2026-09-29T12:00:00+02:00', [line], promet)), line).toEqual([]);
      expect(noticeIds(rowsAt('2026-09-29T12:00:00+02:00', LINES, promet))).toEqual([]);
    });

    it('the news copy yields the strike notice at 09:00 (no sub: its first sentence is over the limit) and line 228 at 12:00, on any board', async () => {
      const feed = await strike;
      for (const boardLines of [['6'], ['13'], LINES]) {
        expect(noticeIds(rowsAt('2026-09-29T09:00:00+02:00', boardLines, feed))).toEqual(['notice:zet-novosti:10164']);
        expect(noticeIds(rowsAt('2026-09-29T12:00:00+02:00', boardLines, feed))).toEqual(['notice:zet-novosti:10166']);
      }
      const early = notices(rowsAt('2026-09-29T09:00:00+02:00', ['6'], feed))[0]!;
      expect(early).toMatchObject({ title: 'Obavijest građanima, poslodavcima i ustanovama o najavljenom štrajku u ZET-u', sub: '', source: 'zet-novosti', href: 'https://www.zet.hr/default.aspx?id=10164' });
      const later = notices(rowsAt('2026-09-29T12:00:00+02:00', ['6'], feed))[0]!;
      expect(later).toMatchObject({ title: 'Uspostavljena autobusna linija 228 (Borongaj – Rebro – Borongaj)', source: 'zet-novosti' });
      expect(later.sub).toMatch(/^Uprava ZET-a i sindikati su danas ujutro /);
    });

    it('never shows the Uprava\'s statement, whenever it is asked', async () => {
      const feed = await strike;
      for (const iso of ['2026-09-29T09:30:00+02:00', '2026-09-29T10:15:00+02:00', '2026-09-29T12:00:00+02:00', '2026-09-30T12:00:00+02:00', '2026-10-01T10:00:00+02:00']) {
        expect(noticeIds(rowsAt(iso, LINES, feed)), iso).not.toContain('notice:zet-novosti:10165');
      }
    });

    it('lets the strike notice stand for 96 hours from its publication and no longer', async () => {
      const feed = await strike;
      expect(noticeIds(rowsAt('2026-09-29T08:00:00+02:00', ['6'], await feedOf('zet-rss-promet-2026-09-29.xml', 'zet-rss-novosti-2026-09-29.xml', 'zet-promet')))).toEqual([]);
      expect(noticeIds(rowsAt('2026-10-01T16:00:00+02:00', ['6'], feed))).toEqual(['notice:zet-novosti:10166']);
      expect(noticeIds(rowsAt('2026-10-03T10:00:00+02:00', ['6'], feed))).toEqual([]);
    });
  });

  describe('what the row is made of', () => {
    const NOW_ = at('2026-09-30T10:00:00+02:00');
    const promet = (id: string, title: string, over: Partial<FeedItem> = {}): FeedItem => ({
      id: `zet-promet:${id}`, module: 'dogadanja', kind: 'event', tier: 'session', title, at: new Date(NOW_ - 3_600_000).toISOString(), dateBasis: 'published',
      link: `https://www.zet.hr/default.aspx?id=${id}`, data: { source: 'zet-promet', precision: 'time' }, ...over,
    });
    const rows = (items: FeedItem[], extra: Partial<NearbyInput> = {}): NearbyRow[] =>
      selectNearby(input(NOW_, { boards: [linesBoard(NOW_, ['13'])], fixes: [], snapshots: { 'zet-rt': snap('zet-rt', []), dogadanja: snap('dogadanja', items) }, ...extra }));

    it('lets the next candidate stand in for a title the row policy refuses, and counts the reason', () => {
      const skipped: string[] = [];
      const out = rows([
        promet('900', 'Linija 13 vozi drukčije, vidi www.primjer.com'),
        promet('901', 'Linija 13 mijenja trasu', { at: new Date(NOW_ - 2 * 3_600_000).toISOString() }),
      ], { onSkip: (reason) => skipped.push(reason) });
      expect(noticeIds(out)).toEqual(['notice:zet-promet:901']);
      expect(skipped).toEqual(['link']);
    });

    it.each([
      'Linija 13: polasci po voznom redu',
      'Linija 13: polazak nije potvrđen',
      'Linija 13: nepotvrđeno',
    ])('does not print a caveat in the notice title: %s', (title) => {
      const rejected = promet('910', title);
      const fallback = promet('911', 'Linija 13 mijenja trasu', { at: new Date(NOW_ - 2 * 3_600_000).toISOString() });
      expect(noticeIds(rows([rejected, fallback]))).toEqual(['notice:zet-promet:911']);
      expect(noticeIds(rows([rejected]))).toEqual([]);
      expect(rejected.title).toBe(title);
    });

    it('prints no sub where the description carries a caveat word or fails the summary policy, and keeps the title', () => {
      const bad = ['Vozila voze po voznom redu.', 'Nepotvrđeno je hoće li linija 13 voziti.', 'Vidi www.primjer.com za linije 13.'];
      for (const summary of bad) {
        const [row] = notices(rows([promet('902', 'Linija 13 ne vozi', { summary })]));
        expect(row, summary).toMatchObject({ id: 'notice:zet-promet:902', sub: '' });
      }
      expect(notices(rows([promet('903', 'Linija 13 ne vozi', { summary: 'Autobusna linija 13 vozi do Savišća.' })]))[0]!.sub).toBe('Autobusna linija 13 vozi do Savišća.');
    });

    it('carries no text a harness would read as a caveat, whatever ZET wrote', async () => {
      const cro = await feedOf('zet-rss-promet-2026-09-27.xml', 'zet-rss-novosti.xml');
      const strike = await feedOf('zet-rss-promet-2026-09-29.xml', 'zet-rss-novosti-2026-09-29.xml');
      const all = [
        ...['13', '113', '137', '5'].flatMap((line) => notices(rowsAt('2026-09-27T12:30:00+02:00', [line], cro))),
        ...['2026-09-29T09:00:00+02:00', '2026-09-29T12:00:00+02:00'].flatMap((iso) => notices(rowsAt(iso, ['6'], strike))),
      ];
      expect(all.length).toBeGreaterThanOrEqual(4);
      for (const row of all) {
        expect(row.title, row.id).not.toMatch(DISCL);
        expect(row.sub, row.id).not.toMatch(DISCL);
      }
    });

    it('stands in every service state, because it is ZET\'s word: an outage of the positions, an unconfirmed feed, a stale module', () => {
      const item = promet('904', 'Linija 13 ne vozi do Savišća');
      for (const zet of ['live', 'stale', 'down'] as const) {
        const out = selectNearby(input(NOW_, { boards: [linesBoard(NOW_, ['13'])], fixes: [], snapshots: { 'zet-rt': snap('zet-rt', [], zet), dogadanja: snap('dogadanja', [item]) } }));
        expect(noticeIds(out), zet).toEqual(['notice:zet-promet:904']);
      }
    });

    it('stands nowhere without the events snapshot, or while it is down', () => {
      const item = promet('905', 'Linija 13 ne vozi do Savišća');
      expect(noticeIds(rows([]))).toEqual([]);
      expect(noticeIds(selectNearby(input(NOW_, { boards: [linesBoard(NOW_, ['13'])], fixes: [], snapshots: { 'zet-rt': snap('zet-rt', []) } })))).toEqual([]);
      expect(noticeIds(selectNearby(input(NOW_, { boards: [linesBoard(NOW_, ['13'])], fixes: [], snapshots: { 'zet-rt': snap('zet-rt', []), dogadanja: snap('dogadanja', [item], 'down') } })))).toEqual([]);
    });

    it('reads a news item as a service statement by its title: the strike notice and line 228 in the news of 27 to 29 Sep, one old funicular item in the 12 Sep copy, nothing else', async () => {
      const strike = await feedOf('zet-rss-promet-2026-09-29.xml', 'zet-rss-novosti-2026-09-29.xml', 'zet-novosti');
      const old = await feedOf('zet-rss-promet.xml', 'zet-rss-novosti.xml', 'zet-novosti');
      const hits = (feed: ModuleSnapshot): string[] => feed.items.filter((i) => NOVOSTI_NOTICE.test(i.title)).map((i) => i.id);
      expect(hits(strike)).toEqual(['zet-novosti:10166', 'zet-novosti:10164', 'zet-novosti:10006']);
      expect(hits(old)).toEqual(['zet-novosti:10006']); // "Uspinjača svečano puštena u promet", published in May
      expect(NOVOSTI_NOTICE.test('Predsjednik Uprave ZET-a o stanju u prometu i sudskom postupku')).toBe(false);
    });

    it('finds the lines a text names, whatever the case and the joining word', () => {
      expect(noticeLines('Linije 5 i 13 u nedjelju mijenjaju trase')).toEqual(['5', '13']);
      expect(noticeLines('U subotu izmjene na linijama 111, 112, 132, 164 i 168')).toEqual(['111', '112', '132', '164', '168']);
      expect(noticeLines('Linija 263 do Kašine, uvodi se linija 263A. Autobusna linija 113 (Ljubljanica - Jarun)')).toEqual(['263', '263A', '113']);
      expect(noticeLines('Linije 139 te 141')).toEqual(['139', '141']);
      expect(noticeLines('Autobusi terminala Glavni kolodvor u nedjelju mijenjaju trase')).toEqual([]);
    });

    it('ends a notice after the weekday its title names, counted from its publication day, and never dates one that names none', () => {
      const friday = at('2026-09-25T08:15:00+02:00');
      expect(noticeDayOver('Linija 137 u subotu prometuje skraćenom trasom', friday, at('2026-09-26T23:59:00+02:00'))).toBe(false);
      expect(noticeDayOver('Linija 137 u subotu prometuje skraćenom trasom', friday, at('2026-09-27T00:01:00+02:00'))).toBe(true);
      // Published on the day itself: that day.
      expect(noticeDayOver('Radovi u petak skreću linije 102', friday, at('2026-09-25T20:00:00+02:00'))).toBe(false);
      expect(noticeDayOver('Radovi u petak skreću linije 102', friday, at('2026-09-26T00:30:00+02:00'))).toBe(true);
      expect(noticeDayOver('Linije 5 i 13 u nedjelju mijenjaju trase', at('2026-09-24T12:50:00+02:00'), at('2026-09-27T23:00:00+02:00'))).toBe(false);
      expect(noticeDayOver('Linija 13 prometuje do Savišća', friday, at('2026-10-20T12:00:00+02:00'))).toBe(false);
    });

    it('links only ZET\'s own pages, over https, and nothing that carries credentials or another host', () => {
      expect(zetNoticeLink('https://www.zet.hr/default.aspx?id=10160')).toBe('https://www.zet.hr/default.aspx?id=10160');
      expect(zetNoticeLink('http://www.zet.hr/default.aspx?id=10160')).toBe('https://www.zet.hr/default.aspx?id=10160');
      expect(zetNoticeLink('https://zet.hr/vijesti/1')).toBe('https://zet.hr/vijesti/1');
      for (const link of [undefined, '', 'not a url', 'https://www.zet.hr.example.com/x', 'https://example.com/www.zet.hr', 'https://user:pw@www.zet.hr/x', 'https://www.zet.hr:8443/x', 'javascript:alert(1)', 'ftp://www.zet.hr/x']) {
        expect(zetNoticeLink(link), String(link)).toBeUndefined();
      }
    });

    it('names no cause: the row is ZET\'s title, whatever ZET calls the day', async () => {
      const strike = await feedOf('zet-rss-promet-2026-09-29.xml', 'zet-rss-novosti-2026-09-29.xml');
      const [row] = notices(rowsAt('2026-09-29T09:00:00+02:00', ['6'], strike));
      expect(row!.title).toBe('Obavijest građanima, poslodavcima i ustanovama o najavljenom štrajku u ZET-u');
      expect(hr.t('kiosk.nearby.zetSays')).toBe('ZET javlja');
      expect(en.t('kiosk.nearby.zetSays')).toBe('ZET reports');
    });
  });

  describe('U1-2: only ZET\'s no-service trips leave a board, and a vehicle on one keeps it', () => {
    const now = at('2026-09-22T15:45:00Z');
    const zetRt = (trips: readonly string[]): ModuleSnapshot => ({ ...snap('zet-rt', []), sources: { zet: { status: 'live', itemCount: 0, ...(trips.length ? { noServiceTrips: [...trips] } : {}) } } });
    const run = (extra: Partial<NearbyInput>): NearbyRow[] => selectNearby(input(now, {
      boards: [board(now, [['6', 3], ['13', 7], ['14', 12], ['1', 18]])], ...extra,
    }));
    const deps = (rows: readonly NearbyRow[]): string[] => rows.filter((r) => r.kind === 'departure').map((r) => r.id);

    it('leaves the alert trip off the wall and lets the next departure take its place', () => {
      expect(deps(run({ fixes: [], snapshots: { ...snapshots(), 'zet-rt': zetRt(['t13']) } }))).toEqual(['dep:t6', 'dep:t14', 'dep:t1']);
    });

    it('keeps the trip live when a vehicle has taken it, and removes nothing when ZET named none (CANCELED alone is no input)', () => {
      const v13: LiveVehicleRef[] = [{ id: 'v13', tripId: 't13', routeId: '13', delaySeconds: 0 }];
      const kept = run({ fixes: v13, snapshots: { ...snapshots(), 'zet-rt': zetRt(['t13']) } });
      expect(deps(kept)).toEqual(['dep:t6', 'dep:t13', 'dep:t14']);
      expect(kept.find((r) => r.id === 'dep:t13')).toMatchObject({ live: true, source: 'zet-rt' });
      expect(deps(run({ fixes: [], snapshots: { ...snapshots(), 'zet-rt': zetRt([]) } }))).toEqual(['dep:t6', 'dep:t13', 'dep:t14']);
    });

    it('does not apply the alerts while the transit feed is down', () => {
      expect(deps(run({ fixes: [], snapshots: { ...snapshots(), 'zet-rt': { ...zetRt(['t13']), status: 'down' } } }))).toEqual(['dep:t6', 'dep:t13', 'dep:t14']);
    });

    it('takes a departure that is already on the wall off at the next update, not after its 60 s grace', () => {
      const shown = run({ fixes: [], snapshots: snapshots() }).filter((r) => r.kind === 'departure');
      expect(shown.map((r) => r.id)).toEqual(['dep:t6', 'dep:t13', 'dep:t14']);
      // The platform board answers without the 13 (a refetch): with nothing said against it the row rides on its grace ...
      const gap = board(now, [['6', 3], ['14', 12], ['1', 18]]);
      const carried = selectNearby(input(now + 10_000, { boards: [gap], fixes: [], heldDepartures: shown }));
      expect(deps(carried)).toContain('dep:t13');
      // ... but once ZET has named that trip in a no-service alert it goes at once, and a vehicle on it would have kept it.
      const withdrawn = selectNearby(input(now + 10_000, { boards: [gap], fixes: [], heldDepartures: shown, snapshots: { ...snapshots(), 'zet-rt': zetRt(['t13']) } }));
      expect(deps(withdrawn)).toEqual(['dep:t6', 'dep:t14', 'dep:t1']);
      const driven = selectNearby(input(now + 10_000, {
        boards: [gap], fixes: [{ id: 'v13', tripId: 't13', routeId: '13', delaySeconds: 0 }], heldDepartures: shown, snapshots: { ...snapshots(), 'zet-rt': zetRt(['t13']) },
      }));
      expect(deps(driven)).toContain('dep:t13');
    });
  });
});

// --- the facts-breadth rows (docs/history/upgrade-2026-10-plan/U3.md S2, S3) ------------------------------------------------
// The five modules are read by id (§0.2(d)); their items follow the §0.2(a) wire contract.
const u3 = (base: FeedSnapshots, extra: Record<string, ModuleSnapshot>): FeedSnapshots => ({ ...base, ...extra } as FeedSnapshots);
const u3snap = (module: string, items: FeedItem[], status: ModuleSnapshot['status'] = 'live'): ModuleSnapshot => snap(module as ModuleId, items, status);
const u3item = (module: string, id: string, kind: string, title: string, extra: Partial<FeedItem> = {}): FeedItem =>
  item(module as ModuleId, id, kind as FeedItem['kind'], title, extra);
const breadthKinds = ['rail', 'rain', 'cut', 'road', 'open'] as const;

describe('the trains (rail, S3): a Glavni kolodvor scene', () => {
  const NOW_GK = at('2026-09-22T15:45:00Z'); // Tue 17:45
  const GK: ScreenPlace = { kind: 'tram', name: 'Glavni kolodvor', lon: 15.97928, lat: 45.80521, stopId: '109_1' };
  const STATION = place('rail-hz-gk', 'rail', 'Zagreb Glavni kolodvor', 15.9784, 45.8046, { sourceId: 'hz-schedule', sourceRecord: 'HZ-GK' });
  const FAR = place('rail-hz-ses', 'rail', 'Sesvete', 16.11, 45.83, { sourceId: 'hz-schedule', sourceRecord: 'HZ-SES' });
  const trams: DepartureBoard = {
    operator: 'zet', stopId: '109_1', stopName: 'Glavni kolodvor', status: 'live', generatedAt: new Date(NOW_GK - MIN).toISOString(),
    departures: ([['6', 2], ['13', 5], ['2', 9], ['9', 14]] as const).map(([route, m]) => ({
      operator: 'zet' as const, tripId: `g${route}`, routeId: route, routeName: route, headsign: HEADSIGN[route] ?? 'Črnomerec', at: new Date(NOW_GK + m * MIN).toISOString(),
    })),
  };
  const trains = (stopId: string, rows: readonly [trip: string, route: string, headsign: string, minutes: number][]): DepartureBoard => ({
    operator: 'hz', stopId, stopName: stopId, status: 'live', generatedAt: new Date(NOW_GK - MIN).toISOString(),
    departures: rows.map(([tripId, route, headsign, m]) => ({ operator: 'hz' as const, tripId, routeId: route, routeName: route, headsign, at: new Date(NOW_GK + m * MIN).toISOString() })),
  });
  const HZ = trains('HZ-GK', [['2201', 'R1', 'Savski Marof', 12], ['2203', 'R1', 'Dugo Selo', 25], ['9001', 'Zagreb GK - Sisak', 'Sisak', 40]]);
  const gk = (extra: Partial<NearbyInput> = {}): NearbyInput => input(NOW_GK, {
    place: GK, boards: [trams], fixes: [], railBoards: [HZ], lastRun: null,
    city: { ...CITY, places: [...PLACES, STATION, FAR] }, snapshots: { 'zet-rt': snap('zet-rt', []) }, ...extra,
  });

  it('lists the trains as ONE row of up to three (RAIL_MAX_DEFAULT), from the timetable and never live, and the trams keep their three', () => {
    const rows = selectNearby(gk());
    expect(RAIL_MAX_DEFAULT).toBe(3);
    expect(rows.filter((r) => r.kind === 'departure')).toHaveLength(MAX_DEPARTURES);
    const rail = one(rows, 'rail');
    expect(rail).toMatchObject({
      // The station's id: a train leaving changes the row, it does not replace it.
      id: 'rail:HZ-GK', atMs: NOW_GK + 12 * MIN, title: 'Savski Marof', sub: 'Zagreb Glavni kolodvor', subShort: 'Glavni kolodvor',
      live: false, source: 'hz', selection: { kind: 'place', id: 'rail-hz-gk' }, arrival: { routeName: 'R1', live: false, minutes: null },
    });
    expect(rail.detail).toEqual({ kind: 'rail', trains: [
      { id: '2201', atMs: NOW_GK + 12 * MIN, to: 'Savski Marof' },
      { id: '2203', atMs: NOW_GK + 25 * MIN, to: 'Dugo Selo' },
      { id: '9001', atMs: NOW_GK + 40 * MIN, to: 'Sisak' },
    ] });
    // By default a timed row like the rest, after the departures.
    expect(rows.indexOf(rail)).toBeGreaterThanOrEqual(MAX_DEPARTURES);
  });

  it('puts the train row first under railFirst and carries railMax trains, without touching the trams', () => {
    const first = selectNearby(gk({ policy: { railFirst: true } }));
    expect(first[0]!.id).toBe('rail:HZ-GK');
    expect(first.slice(1, 4).map((r) => r.kind)).toEqual(['departure', 'departure', 'departure']);
    const trainsOf = (policy: NearbyInput['policy']) => {
      const rails = selectNearby(gk({ policy })).filter((r) => r.kind === 'rail');
      expect(rails.length).toBeLessThanOrEqual(1);
      return rails.flatMap((r) => (r.detail?.kind === 'rail' ? r.detail.trains.map((t) => t.id) : []));
    };
    expect(trainsOf({ railMax: 2 })).toEqual(['2201', '2203']);
    expect(trainsOf({ railMax: 1 })).toEqual(['2201']);
    expect(trainsOf({ railMax: 0 })).toEqual([]);
  });

  it('reads the nearest station only, a farther one where the nearest has no train left, and never the same train twice', () => {
    const NEAR = place('rail-hz-near', 'rail', 'Zagreb Klara', 15.9850, 45.8046, { sourceId: 'hz-schedule', sourceRecord: 'HZ-NEAR' });
    const city = { ...CITY, places: [...PLACES, STATION, NEAR, FAR] };
    const near = trains('HZ-NEAR', [['2201', 'R1', 'Savski Marof', 18]]);
    const rows = selectNearby(gk({ city, railBoards: [near, HZ] }));
    expect(rows.filter((r) => r.kind === 'rail').map((r) => r.id)).toEqual(['rail:HZ-GK']);
    expect(one(rows, 'rail').detail).toMatchObject({ trains: [{ id: '2201' }, { id: '2203' }, { id: '9001' }] });
    const empty = trains('HZ-GK', []);
    expect(one(selectNearby(gk({ city, railBoards: [empty, near] })), 'rail')).toMatchObject({ id: 'rail:HZ-NEAR', sub: 'Zagreb Klara', subShort: 'Klara' });
  });

  it('leaves out a train that leaves before the walk to its station is over', () => {
    // The station is about 300 m from the place: some two and a half minutes on foot.
    const AWAY = place('rail-hz-away', 'rail', 'Zagreb Glavni kolodvor', 15.9831, 45.8046, { sourceId: 'hz-schedule', sourceRecord: 'HZ-GK' });
    const city = { ...CITY, places: [...PLACES, AWAY] };
    const board = trains('HZ-GK', [['2199', 'R1', 'Savski Marof', 1], ['2201', 'R1', 'Dugo Selo', 4]]);
    expect(one(selectNearby(gk({ city, railBoards: [board] })), 'rail').detail).toMatchObject({ trains: [{ id: '2201' }] });
  });

  it('reads "Vlak" on the badge where HŽ has no short name, and nothing from a station outside the circle', () => {
    const long = selectNearby(gk({ railBoards: [trains('HZ-GK', [['9001', 'Zagreb GK - Sisak', 'Sisak', 40]])] }));
    expect(one(long, 'rail').arrival?.routeName).toBe('Vlak');
    expect(one(selectNearby(gk({ locale: 'en', i18n: en, railBoards: [trains('HZ-GK', [['9001', 'Zagreb GK - Sisak', 'Sisak', 40]])] })), 'rail').arrival?.routeName).toBe('Train');
    expect(selectNearby(gk({ railBoards: [trains('HZ-SES', [['3001', 'R2', 'Zagreb', 8]])] })).some((r) => r.kind === 'rail')).toBe(false);
    // A train whose time has come is not one to wait for.
    expect(selectNearby(gk({ railBoards: [trains('HZ-GK', [['2199', 'R1', 'Savski Marof', -0.5]])] })).some((r) => r.kind === 'rail')).toBe(false);
  });
});

describe('the rain row (S2, J1): the nearest station’s next wet step', () => {
  const NOW_R = at('2026-09-22T15:45:00Z'); // Tue 17:45
  const step = (station: 'gric' | 'maksimir', from: string, until: string, data: Record<string, string | number>): FeedItem =>
    u3item('dhmz-hourly', `dhmz-hourly:${station}:${from}`, 'forecast', station === 'gric' ? 'Zagreb-Grič' : 'Zagreb-Maksimir', {
      at: from, until, geo: { type: 'Point', coordinates: station === 'gric' ? [15.97, 45.81] : [16.034, 45.822] }, data: { station, ...data },
    });
  const HOURLY = u3snap('dhmz-hourly', [
    step('gric', '2026-09-22T15:00:00Z', '2026-09-22T16:00:00Z', { temp: 17, precip: 0, prob: 10 }),
    step('gric', '2026-09-22T16:00:00Z', '2026-09-22T17:00:00Z', { temp: 16, precip: 2.4, prob: 90, weather: 'kiša' }),
    step('gric', '2026-09-22T17:00:00Z', '2026-09-22T18:00:00Z', { temp: 16, precip: 0.6, prob: 70, weather: 'slaba kiša' }),
    step('maksimir', '2026-09-22T16:00:00Z', '2026-09-22T17:00:00Z', { temp: 16, precip: 5, prob: 95, weather: 'jaka kiša' }),
  ]);
  const rain = (extra: Partial<NearbyInput> = {}, hourly = HOURLY): NearbyRow[] =>
    selectNearby(input(NOW_R, { snapshots: u3(snapshots(), { 'dhmz-hourly': hourly }), ...extra }));

  it('titles the step by its rain word, gives its chance, and stands at the step', () => {
    expect(one(rain(), 'rain')).toMatchObject({
      id: 'rain:dhmz-hourly:gric:2026-09-22T16:00:00Z', atMs: at('2026-09-22T16:00:00Z'), untilMs: at('2026-09-22T17:00:00Z'),
      title: 'Kiša', sub: 'vjerojatnost 90 %', live: false, source: 'dhmz-hourly', detail: { kind: 'rain', word: 'kisa', percent: 90 },
    });
    expect(one(rain({ locale: 'en', i18n: en }), 'rain')).toMatchObject({ title: 'Rain', sub: 'chance 90 %' });
  });

  it('reads the station nearest the place, whatever the circle, and says nothing without a wet step inside two hours', () => {
    const DUBRAVA: ScreenPlace = { kind: 'tram', name: 'Dubrava', lon: 16.03708, lat: 45.82448, stopId: '208_24' };
    expect(one(rain({ place: DUBRAVA, boards: [], stops: [] }), 'rain')).toMatchObject({ title: 'Jaka kiša', sub: 'vjerojatnost 95 %' });
    const later = u3snap('dhmz-hourly', [step('gric', '2026-09-22T18:00:00Z', '2026-09-22T19:00:00Z', { temp: 15, precip: 3, prob: 90, weather: 'kiša' })]);
    expect(rain({}, later).some((r) => r.kind === 'rain')).toBe(false);
    expect(rain({}, { ...HOURLY, status: 'down' }).some((r) => r.kind === 'rain')).toBe(false);
  });
});

describe('the cut row (S2): power and water', () => {
  const HEP = u3item('prekidi', 'prekidi:hep:2026-09-23:ilica', 'cut', 'Ilica', {
    at: '2026-09-23T06:00:00Z', until: '2026-09-23T12:00:00Z', geo: { type: 'Point', coordinates: [15.9745, 45.8131] },
    data: { utility: 'struja', source: 'hep-ods', street: 'ILICA', houseNumbers: '12-20', district: 'Donji grad', precision: 'time' },
  });
  const HEP_FAR = u3item('prekidi', 'prekidi:hep:2026-09-23:vlaska', 'cut', 'Vlaška ulica', {
    at: '2026-09-23T07:00:00Z', until: '2026-09-23T11:00:00Z', geo: { type: 'Point', coordinates: [15.987, 45.814] },
    data: { utility: 'struja', source: 'hep-ods', street: 'VLAŠKA', precision: 'time' },
  });
  const VIO = u3item('prekidi', 'prekidi:vio:2026-09-23:jurisiceva', 'cut', 'Jurišićeva ulica', {
    at: '2026-09-22T22:00:00Z', until: '2026-09-23T22:00:00Z', geo: { type: 'Point', coordinates: [15.9795, 45.8133] },
    data: { utility: 'voda', source: 'vio', street: 'Jurišićevoj ulici', precision: 'day' },
  });
  const cuts = (now: number, items: FeedItem[]): NearbyRow[] => selectNearby(input(now, { snapshots: u3(snapshots(), { prekidi: u3snap('prekidi', items) }) }));

  it('lists the nearest cut starting within 36 hours at its start, with its street, its short house numbers and its hours', () => {
    const now = at('2026-09-22T15:45:00Z'); // Tue 17:45, the cut is tomorrow 08:00 to 14:00
    expect(one(cuts(now, [HEP_FAR, HEP]), 'cut')).toMatchObject({
      id: 'cut:prekidi:hep:2026-09-23:ilica', atMs: at('2026-09-23T06:00:00Z'), untilMs: at('2026-09-23T12:00:00Z'),
      title: 'Ilica 12-20', titleShort: 'Ilica', sub: 'bez struje 08:00–14:00', live: false, source: 'prekidi',
      detail: { kind: 'cut', utility: 'struja', street: 'Ilica', allDay: false },
    });
    // Under way it stands at its end; past its end, and more than 36 hours ahead, it is not listed.
    expect(one(cuts(at('2026-09-23T08:00:00Z'), [HEP]), 'cut').atMs).toBe(at('2026-09-23T12:00:00Z'));
    expect(cuts(at('2026-09-23T12:00:00Z'), [HEP]).some((r) => r.kind === 'cut')).toBe(false);
    expect(cuts(at('2026-09-21T15:00:00Z'), [HEP]).some((r) => r.kind === 'cut')).toBe(false);
    // House numbers the address check refuses, or too long for the row, are not carried: the street stands alone.
    for (const houseNumbers of ['nazovi 091 234 5678', '1, 3, 5, 7, 9, 11, 13, 15, 17, 19']) {
      const row = one(cuts(now, [{ ...HEP, data: { ...HEP.data, houseNumbers } }]), 'cut');
      expect([row.title, row.titleShort]).toEqual(['Ilica', undefined]);
    }
  });

  it('a VIO row: a whole day without water, no hours, day precision', () => {
    const row = one(cuts(at('2026-09-22T15:45:00Z'), [VIO]), 'cut');
    expect(row).toMatchObject({ title: 'Jurišićeva ulica', sub: 'bez vode', atMs: at('2026-09-22T22:00:00Z'), detail: { kind: 'cut', utility: 'voda', allDay: true } });
    expect(row.titleShort).toBeUndefined();
    expect(one(selectNearby(input(at('2026-09-22T15:45:00Z'), { locale: 'en', i18n: en, snapshots: u3(snapshots(), { prekidi: u3snap('prekidi', [HEP]) }) })), 'cut').sub)
      .toBe('no power 08:00–14:00');
  });
});

// R3: DHMZ's radar near Zagreb, and Gradska plinara Zagreb's gas cuts (docs/reveal-2026-10-plan/R3.md step 12).
describe('the radar row and the gas cut (R3)', () => {
  const NOW_R = at('2026-09-22T15:45:00Z'); // Tue 17:45
  const radar = (ageMin: number, rainNear: boolean): ModuleSnapshot => u3snap('dhmz-radar', [u3item('dhmz-radar', 'dhmz-radar:1790091600', 'radar', 'Radar DHMZ, Zagreb', {
    at: new Date(NOW_R - ageMin * 60_000).toISOString(), until: new Date(NOW_R - ageMin * 60_000 + 10 * 60_000).toISOString(),
    data: { rainNear, rainCells: rainNear ? 40 : 0, crop: 'zagreb', image: '/api/radar/zagreb.png' },
  })]);
  const wetSoon = u3snap('dhmz-hourly', [u3item('dhmz-hourly', 'dhmz-hourly:gric:2026-09-22T16:25:00Z', 'forecast', 'Zagreb-Grič', {
    at: '2026-09-22T16:25:00Z', until: '2026-09-22T17:25:00Z', geo: { type: 'Point', coordinates: [15.97, 45.81] },
    data: { station: 'gric', temp: 16, precip: 2.4, prob: 90, weather: 'kiša' },
  })]);
  const rows = (extra: Record<string, ModuleSnapshot>, over: Partial<NearbyInput> = {}) => selectNearby(input(NOW_R, { snapshots: u3(snapshots(), extra), ...over }));

  it('a fresh radar item that sees rain near and no wet step: one row, "Kiša u blizini", at the image time, the column "sada"', () => {
    const row = one(rows({ 'dhmz-radar': radar(4, true) }), 'rain');
    expect(row).toMatchObject({
      id: 'rain:radar:dhmz-radar:1790091600', title: 'Kiša u blizini', sub: '', atMs: NOW_R - 4 * 60_000, untilMs: NOW_R + 6 * 60_000,
      live: false, source: 'dhmz-radar', detail: { kind: 'radar' },
    });
    expect(row.map).toBeUndefined();
    expect(timeLabel(row, NOW_R, hr)).toBe('sada');
    expect(one(rows({ 'dhmz-radar': radar(4, true) }, { locale: 'en', i18n: en }), 'rain').title).toBe('Rain nearby');
  });

  it('a wet step 40 minutes ahead keeps the forecast row; an old or a dry radar item gives none', () => {
    const both = rows({ 'dhmz-radar': radar(4, true), 'dhmz-hourly': wetSoon }).filter((r) => r.kind === 'rain');
    expect(both.map((r) => r.id)).toEqual(['rain:dhmz-hourly:gric:2026-09-22T16:25:00Z']);
    expect(rows({ 'dhmz-radar': radar(11, true) }).some((r) => r.kind === 'rain')).toBe(false);
    expect(rows({ 'dhmz-radar': radar(4, false) }).some((r) => r.kind === 'rain')).toBe(false);
  });

  const GPZ = (precision: 'day' | 'time') => u3item('prekidi', 'prekidi:gpz:2026-09-23:jurisiceva', 'cut', 'Jurišićeva ulica', {
    at: precision === 'day' ? '2026-09-22T22:00:00Z' : '2026-09-23T06:00:00Z', until: precision === 'day' ? '2026-09-23T22:00:00Z' : '2026-09-23T12:00:00Z',
    geo: { type: 'Point', coordinates: [15.9795, 45.8133] },
    data: { utility: 'plin', source: 'gpz', street: 'JURIŠIĆEVA', houseNumbers: '4', precision },
  });

  it('a GPZ day cut inside the circle is a cut row, "bez plina", all day; a timed one prints its hours', () => {
    const day = one(rows({ prekidi: u3snap('prekidi', [GPZ('day')]) }), 'cut');
    expect(day).toMatchObject({ sub: 'bez plina', detail: { kind: 'cut', utility: 'plin', allDay: true } });
    expect(timeLabel(day, NOW_R, hr)).toBe('cijeli dan');
    expect(one(rows({ prekidi: u3snap('prekidi', [GPZ('time')]) }), 'cut').sub).toBe('bez plina 08:00–14:00');
    expect(one(rows({ prekidi: u3snap('prekidi', [GPZ('day')]) }, { locale: 'en', i18n: en }), 'cut').sub).toBe('no gas');
  });
});

describe('the road row (S2): a HAK state near the place, by its end', () => {
  const road = (id: string, until: string, lon: number, lat: number, state = 'privremena regulacija'): FeedItem => u3item('hak', `hak:${id}`, 'road', `Ulica ${id}`, {
    at: '2026-09-22T14:00:00Z', until, geo: { type: 'Point', coordinates: [lon, lat] }, summary: 'Radovi, promet jednim trakom.',
    data: { source: 'hak', section: 'Ažurirano', state, street: `Ulica ${id}` },
  });
  it('the nearest whose end is within 36 hours, standing at its end', () => {
    const now = at('2026-09-22T15:45:00Z');
    const rows = selectNearby(input(now, { snapshots: u3(snapshots(), { hak: u3snap('hak', [
      road('a', '2026-09-30T20:00:00Z', 15.978, 45.8128), road('b', '2026-09-22T20:00:00Z', 15.98, 45.803, 'zatvoreno za promet'), road('c', '2026-09-22T19:00:00Z', 16.2, 45.9),
    ]) }) }));
    expect(one(rows, 'road')).toMatchObject({ id: 'road:hak:b', atMs: at('2026-09-22T20:00:00Z'), title: 'Ulica b', sub: 'zatvoreno za promet', source: 'hak', detail: { kind: 'road', state: 'zatvoreno' } });
  });
});

describe('the open rows (R0): one useful and one leisure place open now, by the hour’s band', () => {
  const places: OpenPlace[] = [
    { id: 'n1', name: 'Konzum Ilica', kind: 'trgovina', lon: 15.975, lat: 45.8129, closesAt: at('2026-09-22T19:00:00Z') },
    { id: 'n2', name: 'Ljekarna Centar', kind: 'ljekarna', lon: 15.979, lat: 45.812, closesAt: at('2026-09-22T18:00:00Z') },
    { id: 'n3', name: 'Ljekarna Sesvete', kind: 'ljekarna', lon: 16.11, lat: 45.83, closesAt: at('2026-09-22T18:00:00Z') },
    { id: 'n4', name: 'Kavana Lav', kind: 'kafic', lon: 15.977, lat: 45.8129, closesAt: at('2026-09-22T21:30:00Z') },
    { id: 'n5', name: 'Bar Kolaž', kind: 'bar', lon: 15.9768, lat: 45.8131, closesAt: at('2026-09-23T02:00:00Z') },
  ];
  const open = (now: number): NearbyRow[] => selectNearby(input(now, { openPlaces: places })).filter((r) => r.kind === 'open');
  it('at 17:45 the nearest pharmacy (useful) and the café (leisure), each standing at its closing time', () => {
    const rows = open(at('2026-09-22T15:45:00Z'));
    expect(rows.map((r) => r.id)).toEqual(['opennow:n2', 'opennow:n4']);
    expect(rows[0]).toMatchObject({
      id: 'opennow:n2', atMs: at('2026-09-22T18:00:00Z'), title: 'Ljekarna Centar', sub: 'ljekarna', source: 'osm-hours', live: false,
      detail: { kind: 'open', openKind: 'ljekarna' },
    });
    expect(rows[1]).toMatchObject({ source: 'osm-hours', sub: 'kafić', detail: { kind: 'open', openKind: 'kafic' } });
  });
  it('the shop and the bar at 20:30; beside the night pharmacy row only the leisure place; a bar until 02:00 by its band; none at 03:00', () => {
    expect(open(at('2026-09-22T18:30:00Z')).map((r) => r.id)).toEqual(['opennow:n1', 'opennow:n5']);
    // 22:30: the useful list skips pharmacies beside the duty pharmacy row, and the shop has closed.
    const late = selectNearby(input(at('2026-09-22T20:30:00Z'), { openPlaces: places }));
    expect(late.some((r) => r.kind === 'pharmacy')).toBe(true);
    expect(late.filter((r) => r.kind === 'open').map((r) => r.id)).toEqual(['opennow:n5']);
    // 01:30: a bar closing at 04:00 is listed, "do 04:00".
    const night = at('2026-09-22T23:30:00Z');
    const bar: OpenPlace = { id: 'n6', name: 'Bar Noć', kind: 'bar', lon: 15.9772, lat: 45.813, closesAt: at('2026-09-23T02:00:00Z') };
    const rows = selectNearby(input(night, { openPlaces: [bar] })).filter((r) => r.kind === 'open');
    expect(rows.map((r) => r.id)).toEqual(['opennow:n6']);
    expect(timeLabel(rows[0]!, night, hr)).toBe('do 04:00');
    expect(open(at('2026-09-23T01:00:00Z'))).toEqual([]); // 03:00
  });
});

describe('the events of three modules (S2)', () => {
  it('renders real Kulturpunkt venue metadata using the gazetteer canonical name', async () => {
    const now = at('2026-09-19T17:00:00Z');
    const raw = readFileSync(new URL('../fixtures/dogadanja/kulturpunkt.json', import.meta.url), 'utf8');
    const parsed = await fetchKulturpunkt({ now: () => new Date(now), fetch: async () => new Response(raw) });
    const source = parsed.items.find((entry) => entry.id === 'kulturpunkt:85565')!;
    expect(source.data).not.toHaveProperty('venue');
    expect(source.data.precision).toBe('time');
    expect(source.data.venueHint).toContain('Pogona Jedinstvo');
    const event: FeedItem = { ...source, module: 'dogadanja', kind: 'event', tier: 'session' };
    const calendar = JSON.parse(readFileSync(new URL('../fixtures/kultura-zagreb-events.json', import.meta.url), 'utf8')) as {
      events: { address_name: string; longitude: number; latitude: number }[];
    };
    const venue = calendar.events.find((entry) => entry.address_name === 'POGON JEDINSTVO')!;
    const point = { lon: venue.longitude, lat: venue.latitude };
    const rows = (name: string | null) => selectNearby(input(now, {
      radiusM: 5000, city: emptyCity(), stops: [],
      snapshots: { dogadanja: snap('dogadanja', [event]) },
      venuePoint: (candidate) => candidate.id === event.id ? point : null,
      venueName: (candidate) => candidate.id === event.id ? name : null,
    })).filter((row) => row.kind === 'event');
    expect(rows(venue.address_name)).toMatchObject([{
      id: 'event:kulturpunkt:85565', title: source.title, sub: venue.address_name,
      map: { geometry: { type: 'Point', coordinates: [point.lon, point.lat] } },
    }]);
    expect(rows(null)).toEqual([]);
    expect(rows('Vidi www.primjer.com')).toEqual([]);
  });

  const NOW_E = at('2026-09-22T15:45:00Z');
  const KULTURA = u3item('kultura-zg', 'kultura-zg:101', 'event', 'Koncert na Zrinjevcu', {
    at: '2026-09-22T17:00:00Z', until: '2026-09-22T19:00:00Z', dateBasis: 'event', geo: { type: 'Point', coordinates: [15.978, 45.8105] },
    data: { source: 'kultura-zagreb', venue: 'Zrinjevac', precision: 'time', category: 'koncert' },
  });
  const PROGRAMI = u3item('programi', 'programi:kgz:55:2026-09-22', 'event', 'Pričaonica', {
    at: '2026-09-22T16:30:00Z', dateBasis: 'event', data: { source: 'kgz', venue: 'Knjižnica Bogdana Ogrizovića', category: 'program', precision: 'time' },
  });
  const TWIN = item('dogadanja', 'kulturpunkt:zrinjevac', 'event', 'Koncert na Zrinjevcu', {
    at: '2026-09-22T17:00:00Z', dateBasis: 'event', data: { source: 'kulturpunkt', venueHint: 'Zrinjevcu', precision: 'time' },
  });
  const venuePoint = (i: FeedItem): { lon: number; lat: number } | null =>
    i.data?.venue === 'Zrinjevac' || i.data?.venueHint === 'Zrinjevcu' ? { lon: 15.9785, lat: 45.8108 } : i.data?.venue === 'Knjižnica Bogdana Ogrizovića' ? { lon: 15.9745, lat: 45.8126 } : null;
  const venueName = (i: FeedItem): string | null => i.data?.venueHint === 'Zrinjevcu' ? 'Zrinjevac' : null;
  const feeds = (kultura: ModuleSnapshot['status'] = 'live'): FeedSnapshots => u3({ 'zet-rt': snap('zet-rt', []), dogadanja: snap('dogadanja', [TWIN]) }, {
    'kultura-zg': u3snap('kultura-zg', [KULTURA], kultura), programi: u3snap('programi', [PROGRAMI]),
  });

  it('reads kultura-zg and programi beside dogadanja, places an event without a point through the gazetteer, and keeps its end', () => {
    expect(TWIN.data).not.toHaveProperty('venue');
    const events = selectNearby(input(NOW_E, { snapshots: feeds(), venuePoint, venueName })).filter((r) => r.kind === 'event');
    expect(events.map((r) => r.id)).toEqual(['event:programi:kgz:55:2026-09-22', 'event:kultura-zg:101']);
    expect(events[1]).toMatchObject({ source: 'kultura-zg', untilMs: at('2026-09-22T19:00:00Z'), selection: { kind: 'item', module: 'kultura-zg' } });
    expect(events[0]).toMatchObject({ source: 'programi', selection: { kind: 'item', module: 'programi' } });
    expect(events[0]!.untilMs).toBeUndefined();
    // Without the gazetteer the unplaced announcements are simply not near.
    expect(selectNearby(input(NOW_E, { snapshots: feeds() })).filter((r) => r.kind === 'event').map((r) => r.id)).toEqual(['event:kultura-zg:101']);
  });

  it('lists one event announced twice once, the announcement with its own point standing; a module that is down leaves the others', () => {
    const down = selectNearby(input(NOW_E, { snapshots: feeds('down'), venuePoint, venueName })).filter((r) => r.kind === 'event');
    expect(down.map((r) => r.id)).toEqual(['event:programi:kgz:55:2026-09-22', 'event:kulturpunkt:zrinjevac']);
  });
});

describe('a public holiday (R0): nothing claims a place is open', () => {
  it('lists no open row on 1 November 2026 and no catalogue opening for it, while a normal day keeps both', () => {
    const osm = decodeOsmHours(JSON.parse(readFileSync(new URL('../../app/public/data/osm-hours.json', import.meta.url), 'utf8')) as OsmHoursFile);
    const openAt = (now: number): NearbyRow[] => selectNearby(input(now, {
      openPlaces: openPlacesNear(osm, PLACE, 2000, now, isPublicHoliday(zagrebDayKey(now))),
    })).filter((r) => r.kind === 'open');
    expect(openAt(at('2026-11-01T09:30:00Z'))).toEqual([]); // Sunday 1 November, 10:30, Svi sveti
    expect(openPlacesNear(osm, PLACE, 2000, at('2026-11-01T09:30:00Z'), false).length).toBeGreaterThan(0);
    const openings = (now: number): string[] => selectNearby(input(now, { snapshots: { ...snapshots(), dogadanja: snap('dogadanja', []) } }))
      .filter((r) => r.kind === 'opening').map((r) => r.id);
    expect(openings(at('2026-10-31T19:30:00Z'))).toEqual([]); // Saturday 31 October, 20:30: tomorrow is a holiday
    expect(openings(at('2026-11-07T19:30:00Z'))).toEqual(['open:culture-moderna:2026-11-08']); // Saturday 7 November: Sunday opens
  });
});

describe('exhibitions as openings (R0)', () => {
  const gallery = (id: string, name: string, lon: number, lat: number, hours?: string): Place =>
    place(`culture-${id}`, 'culture', name, lon, lat, hours ? { hours } : {});
  const G1 = gallery('prsten', 'Galerija Prsten', 15.978, 45.8135, 'pon-ned 10h-19h');
  const G2 = gallery('kranjcar', 'Galerija Kranjčar', 15.975, 45.815, 'pon-ned 10h-19h');
  const G3 = gallery('greta', 'Galerija Greta', 15.97, 45.816, 'pon-ned 10h-19h');
  const FAR = gallery('sesvete', 'Galerija Sesvete', 16.11, 45.83, 'pon-ned 10h-19h');
  const BARE = gallery('bare', 'Galerija Bez Rasporeda', 15.9765, 45.8125);
  const exhibit = (id: string, venue: Place | { name: string; lon: number; lat: number }, title: string, until = '2026-10-15T23:59:00+02:00'): FeedItem =>
    u3item('kultura-zg', `kultura-zg:${id}`, 'event', title, {
      at: '2026-09-01T00:00:00+02:00', until, dateBasis: 'event', geo: { type: 'Point', coordinates: [venue.lon!, venue.lat!] },
      data: { precision: 'day', venue: venue.name, source: 'kultura-zagreb', category: 'izlozba' },
    });
  const city = { ...CITY, places: [...PLACES, G1, G2, G3, FAR, BARE] };
  const scene = (now: number, items: readonly FeedItem[], extra: Partial<NearbyInput> = {}): NearbyRow[] => {
    const rows = selectNearby(input(now, { city, snapshots: { ...snapshots(), 'kultura-zg': u3snap('kultura-zg', [...items]) }, ...extra }));
    checkBounds(rows);
    return rows;
  };
  const openings = (rows: readonly NearbyRow[]): NearbyRow[] => rows.filter((r) => r.kind === 'opening');
  const E1 = exhibit('e1', G1, 'Svjetlo i sjena');

  it('stands at the closing time while the venue is open, at the opening time before it opens, and not in its last half hour', () => {
    const noon = at('2026-09-22T10:30:00Z'); // Tue 12:30
    const [row] = openings(scene(noon, [E1]));
    expect(row).toMatchObject({
      id: 'open:exhibit:kultura-zg:e1:2026-09-22', kind: 'opening', atMs: at('2026-09-22T17:00:00Z'), untilMs: at('2026-09-22T17:00:00Z'),
      always: false, title: 'Svjetlo i sjena', sub: 'Galerija Prsten', live: false, source: 'kultura-zg',
      selection: { kind: 'item', module: 'kultura-zg' }, detail: { kind: 'exhibit', venue: 'Galerija Prsten', openNow: true },
    });
    expect(row!.map?.geometry).toEqual({ type: 'Point', coordinates: [15.978, 45.8135] });
    expect(timeLabel(row!, noon, hr)).toBe('do 19:00');
    const morning = openings(scene(at('2026-09-22T06:30:00Z'), [E1])); // 08:30
    expect(morning.map((r) => [r.atMs, r.detail])).toEqual([[at('2026-09-22T08:00:00Z'), { kind: 'exhibit', venue: 'Galerija Prsten', openNow: false }]]);
    expect(morning[0]!.untilMs).toBeUndefined();
    expect(openings(scene(at('2026-09-22T16:40:00Z'), [E1]))).toEqual([]); // 18:40, closing at 19:00
  });

  it('from 20:00 stands at tomorrow’s opening, a later-day row; the catalogue opening of the same venue is not listed twice', () => {
    const rows = openings(scene(at('2026-09-22T19:00:00Z'), [E1], { snapshots: { ...snapshots(), dogadanja: snap('dogadanja', []), 'kultura-zg': u3snap('kultura-zg', [E1]) } }));
    // The two nearest: the exhibition at Galerija Prsten and the catalogue's Galerija Kranjčar, both at 10:00 tomorrow.
    expect(rows.map((r) => r.id)).toEqual(['open:culture-kranjcar:2026-09-23', 'open:exhibit:kultura-zg:e1:2026-09-23']);
    const row = rows.find((r) => r.detail?.kind === 'exhibit')!;
    expect(row.atMs).toBe(at('2026-09-23T08:00:00Z'));
    expect(onLaterDay(row, at('2026-09-22T19:00:00Z'))).toBe(true);
    expect(rows.some((r) => r.id.startsWith('open:culture-prsten:'))).toBe(false);
  });

  it('lists the two nearest of three, and nothing outside the circle, without hours, on a holiday or beside a timed event of that title', () => {
    const noon = at('2026-09-22T10:30:00Z');
    const three = [exhibit('e3', G3, 'Grafike'), exhibit('e2', G2, 'Portreti'), E1];
    expect(openings(scene(noon, three)).map((r) => r.id)).toEqual(['open:exhibit:kultura-zg:e1:2026-09-22', 'open:exhibit:kultura-zg:e2:2026-09-22']);
    expect(openings(scene(noon, [exhibit('far', FAR, 'Daleko')]))).toEqual([]);
    expect(openings(scene(noon, [exhibit('bare', BARE, 'Bez sati')]))).toEqual([]);
    expect(openings(scene(at('2026-11-01T11:30:00Z'), [exhibit('nov', G1, 'Studeni', '2026-11-15T23:59:00+01:00')]))).toEqual([]);
    const timed = item('dogadanja', 'ev-sjena', 'event', 'Svjetlo i sjena', { at: '2026-09-22T16:00:00Z', dateBasis: 'event', data: { source: 'kulturpunkt', venue: 'Galerija Prsten', precision: 'time' } });
    const rows = scene(noon, [E1], { snapshots: { ...snapshots(), dogadanja: snap('dogadanja', [...EVENTS, timed]), 'kultura-zg': u3snap('kultura-zg', [E1]) } });
    expect(rows.some((r) => r.id === 'event:ev-sjena')).toBe(true);
    expect(openings(rows)).toEqual([]);
  });

  it('is timed by an open library of the venue’s name beside it (OSM hours), until it closes', () => {
    const noon = at('2026-09-22T10:30:00Z');
    const venue = { name: 'Knjižnica Bogdana Ogrizovića', lon: 15.9745, lat: 45.8126 };
    const library: OpenPlace = { id: 'k1', name: 'Knjižnica Bogdana Ogrizovića', kind: 'knjiznica', lon: 15.9746, lat: 45.8126, closesAt: at('2026-09-22T18:00:00Z') };
    const rows = openings(scene(noon, [exhibit('k', venue, 'Zagrebački plakati')], { openPlaces: [library] }));
    expect(rows.map((r) => [r.id, r.atMs, r.detail])).toEqual([
      ['open:exhibit:kultura-zg:k:2026-09-22', at('2026-09-22T18:00:00Z'), { kind: 'exhibit', venue: 'Knjižnica Bogdana Ogrizovića', openNow: true }],
    ]);
    // Without the open place the venue has no hours of its own here: no row.
    expect(openings(scene(noon, [exhibit('k', venue, 'Zagrebački plakati')]))).toEqual([]);
  });

  it('reads every range of a day (openingSpans), and the first opening per day stays openingTimes’', () => {
    expect([...openingSpans('pon-pet 10h-13:30h i 16h-19:30h, sub 10h-14h')!.entries()].find(([d]) => d === 3)).toEqual([3, [{ open: 600, close: 810 }, { open: 960, close: 1170 }]]);
    expect(openingSpans('pon-pet 10h-16h, 17h-25h')).toBeNull();
  });

  it('R0 review: resolves an exhibition’s active opening stretch before promising its closing time', () => {
    const noon = at('2026-09-22T10:30:00Z');
    for (const hours of ['pon-ned 10h-13h i 13h-19h', 'pon-ned 10h-17h i 16h-19h', 'pon-ned 16h-19h i 10h-17h']) {
      const venue = { ...G1, hours };
      const rows = openings(scene(noon, [E1], { city: { ...city, places: [venue] } }));
      expect(rows, hours).toHaveLength(1);
      expect(rows[0], hours).toMatchObject({ atMs: at('2026-09-22T17:00:00Z'), detail: { kind: 'exhibit', openNow: true } });
      expect(timeLabel(rows[0]!, noon, hr), hours).toBe('do 19:00');
    }
  });

  it('R0 review: checks an exhibition’s external venue name before collapsing whitespace', () => {
    const noon = at('2026-09-22T10:30:00Z');
    const venue = { ...G1, name: 'Galerija\nPrsten' };
    expect(openings(scene(noon, [E1], { city: { ...city, places: [venue] } }))).toEqual([]);
  });
});

describe('the notice headline’s own shorter words (R0, vis1 F2)', () => {
  it('takes the words before the first separator, whole, or nothing', () => {
    expect(noticeShortTitle('Uspostavljena autobusna linija 228 (Borongaj – Rebro – Borongaj)')).toBe('Uspostavljena autobusna linija 228');
    expect(noticeShortTitle('Linije 5 i 13: izmjena trase')).toBe('Linije 5 i 13');
    expect(noticeShortTitle('Tramvaj 6 – privremeno do Sopota')).toBe('Tramvaj 6');
    expect(noticeShortTitle('Linije 5 i 13 u nedjelju mijenjaju trase')).toBeUndefined();
  });
  it('gives the ZET notice row its shorter words', () => {
    const now = at('2026-09-22T15:45:00Z');
    const title = 'Uspostavljena autobusna linija 228 (Borongaj – Rebro – Borongaj)';
    const news = item('dogadanja', 'zet-novosti:228', 'event', title, { at: '2026-09-22T08:00:00Z', data: { source: 'zet-novosti' } });
    const rows = selectNearby(input(now, { snapshots: { ...snapshots(), dogadanja: snap('dogadanja', [...EVENTS, news]) } }));
    expect(one(rows, 'notice')).toMatchObject({ id: 'notice:zet-novosti:228', title, titleShort: 'Uspostavljena autobusna linija 228' });
  });
});

describe('one row of each new kind, in time order, inside the bounds', () => {
  it('a scene with every source: at most one row of each kind, and the timed rows still in time order', () => {
    const now = at('2026-09-22T15:45:00Z');
    const rows = selectNearby(input(now, {
      openPlaces: [
        { id: 'n2', name: 'Ljekarna Centar', kind: 'ljekarna', lon: 15.979, lat: 45.812, closesAt: at('2026-09-22T18:00:00Z') },
        { id: 'n5', name: 'Ljekarna Dolac', kind: 'ljekarna', lon: 15.977, lat: 45.8145, closesAt: at('2026-09-22T18:30:00Z') },
      ],
      snapshots: u3(snapshots(), {
        'dhmz-hourly': u3snap('dhmz-hourly', [
          u3item('dhmz-hourly', 'dhmz-hourly:gric:a', 'forecast', 'Zagreb-Grič', { at: '2026-09-22T16:00:00Z', until: '2026-09-22T17:00:00Z', geo: { type: 'Point', coordinates: [15.97, 45.81] }, data: { station: 'gric', precip: 1, prob: 80, weather: 'kiša' } }),
          u3item('dhmz-hourly', 'dhmz-hourly:gric:b', 'forecast', 'Zagreb-Grič', { at: '2026-09-22T17:00:00Z', until: '2026-09-22T18:00:00Z', geo: { type: 'Point', coordinates: [15.97, 45.81] }, data: { station: 'gric', precip: 1, prob: 80, weather: 'kiša' } }),
        ]),
        prekidi: u3snap('prekidi', ['a', 'b'].map((id) => u3item('prekidi', `prekidi:hep:x:${id}`, 'cut', `Ulica ${id}`, {
          at: '2026-09-23T06:00:00Z', until: '2026-09-23T12:00:00Z', geo: { type: 'Point', coordinates: [15.975, id === 'a' ? 45.8131 : 45.815] }, data: { utility: 'struja', precision: 'time' },
        }))),
        hak: u3snap('hak', ['a', 'b'].map((id) => u3item('hak', `hak:${id}`, 'road', `Cesta ${id}`, {
          until: '2026-09-22T20:00:00Z', geo: { type: 'Point', coordinates: [15.98, id === 'a' ? 45.803 : 45.806] }, data: { state: 'radovi' },
        }))),
      }),
    }));
    for (const kind of breadthKinds.filter((k) => k !== 'rail' && k !== 'open')) expect(rows.filter((r) => r.kind === kind), kind).toHaveLength(1);
    // Two open rows at most (one useful, one leisure, R0); this fixture's open places are pharmacies only, so one.
    expect(rows.filter((r) => r.kind === 'open').length).toBeLessThanOrEqual(2);
    expect(rows.filter((r) => r.kind === 'open')).toHaveLength(1);
    expect(rows.filter((r) => r.kind === 'departure')).toHaveLength(MAX_DEPARTURES);
    const timed = rows.filter((r) => r.kind !== 'departure' && !r.always).map((r) => r.atMs!);
    expect(timed).toEqual([...timed].sort((a, b) => a - b));
    expect(new Set(ids(rows)).size).toBe(rows.length);
  });
});

describe('nextDepartures (brief §5.2 (d), R2 reads it)', () => {
  const now = at('2026-09-22T15:45:00Z');
  const SIX: readonly [string, number][] = [['6', 2], ['13', 4], ['14', 6], ['1', 8], ['17', 10], ['11', 12]];
  const deps = (rows: readonly NearbyRow[]): NearbyRow[] => rows.filter((r) => r.kind === 'departure');

  it('six on the board: the wall shows the first three and the next three follow them, in time order', () => {
    const scene = input(now, { boards: [board(now, SIX)], fixes: [] });
    const shown = deps(selectNearby(scene));
    expect(ids(shown)).toEqual(['dep:t6', 'dep:t13', 'dep:t14']);
    const next = nextDepartures(scene, shown);
    expect(ids(next)).toEqual(['dep:t1', 'dep:t17', 'dep:t11']);
    expect(next.every((r) => r.kind === 'departure')).toBe(true);
    const times = next.map((r) => r.atMs!);
    expect(times).toEqual([...times].sort((a, b) => a - b));
    expect(ids(next).some((id) => ids(shown).includes(id))).toBe(false);
  });

  it('four on the board: exactly one next departure', () => {
    const scene = input(now, { boards: [board(now, SIX.slice(0, 4))], fixes: [] });
    const shown = deps(selectNearby(scene));
    expect(ids(nextDepartures(scene, shown))).toEqual(['dep:t1']);
  });

  it('three on the board: none', () => {
    const scene = input(now, { boards: [board(now, SIX.slice(0, 3))], fixes: [] });
    expect(nextDepartures(scene, deps(selectNearby(scene)))).toEqual([]);
  });

  it('a newcomer a minute earlier than the third shown keeps out of the shown order and leads the next', () => {
    const first = input(now, { boards: [board(now, [['6', 2], ['13', 4], ['14', 6]])], fixes: [] });
    const shown = deps(selectNearby(first));
    expect(ids(shown)).toEqual(['dep:t6', 'dep:t13', 'dep:t14']);
    // The 17 appears at 5 minutes, one displayed minute before the shown 14: inside DISPLACE_MINUTES, so the 14 stays.
    const later = input(now, { boards: [board(now, [['6', 2], ['13', 4], ['14', 6], ['17', 5], ['1', 9]])], fixes: [], heldDepartures: shown });
    expect(DISPLACE_MINUTES).toBe(2);
    expect(ids(deps(selectNearby(later)))).toEqual(['dep:t6', 'dep:t13', 'dep:t14']);
    expect(ids(nextDepartures(later, shown))).toEqual(['dep:t17', 'dep:t1']);
  });

  it('holds no state: a following selectNearby with the same held rows is unchanged', () => {
    const scene = input(now, { boards: [board(now, SIX)], fixes: [] });
    const shown = deps(selectNearby(scene));
    const held = { ...scene, heldDepartures: shown };
    const before = JSON.stringify(selectNearby(held));
    nextDepartures(held, shown);
    nextDepartures(held, shown);
    expect(JSON.stringify(selectNearby(held))).toBe(before);
  });
});
