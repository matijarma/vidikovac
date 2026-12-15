// @vitest-environment happy-dom
// The phone-shared pure modules: copy, districts and stops, formatting, and
// the local content derived from the teaser.
import { describe, expect, it } from 'vitest';
import type { ModuleId, ModuleSnapshot } from '../../worker/feed/schema';
import { AREAS } from '../../worker/city/areas';
import { createDefaultI18n } from '../../app/src/i18n/create-default-i18n';
import { DISTRICTS } from '../../app/src/common/districts';
import { fmtNumber, fmtTemp } from '../../app/src/common/format';
import { closuresByDistance, compassLabel, nearestHourlySteps, radarNow, weatherNow, windowOf } from '../../app/src/common/local';
import { emptyCity, type CityState } from '../../shared/city/types';
import { CURATED_WALL, curatedCityPoints } from '../../app/src/city/curated';
import { rankStops, sortRouteIds } from '../../app/src/common/stops';
import { fill, cityStrings } from '../../app/src/common/strings';

const NOW = Date.parse('2026-09-11T12:32:00Z'); // 14:32 in Zagreb
const STOP = { id: '106_1', name: 'Trg bana J. Jelačića', lon: 15.97726, lat: 45.81286, routes: ['6', '11', '12', '13', '14', '17', '31', '32', '34'] };
const attr = { text: 'Izvor: test', url: 'https://example.test/', licence: 'Otvorena dozvola (NN 67/17)' };
const hr = cityStrings('hr');

type Item = ModuleSnapshot['items'][number];
function snap(module: ModuleId, items: Item[], status: ModuleSnapshot['status'] = 'live'): ModuleSnapshot {
  return { module, tier: 'open', status, fetchedAt: new Date(NOW - 30_000).toISOString(), sourceUpdatedAt: new Date(NOW - 40_000).toISOString(), attribution: attr, items };
}
function item(module: ModuleId, id: string, kind: Item['kind'], title: string, extra: Partial<Item> = {}): Item {
  return { id, module, kind, tier: 'open', title, ...extra };
}
const MODULES: ModuleSnapshot[] = [
  snap('dhmz-now', [item('dhmz-now', 'o1', 'observation', 'Zagreb-Maksimir', { at: '2026-09-11T12:00:00Z', data: { temp: 21.4, humidity: 55, pressure: 1016, windDir: 'NW', windSpeed: 2.3, weather: 'vedro' } })]),
  snap('dhmz-cap', []),
  snap('prometnice', [
    item('prometnice', 'c1', 'closure', 'Ilica', { geo: { type: 'LineString', coordinates: [[15.9705, 45.813], [15.972, 45.8131]] }, until: '2026-09-12T06:00:00Z', data: { subtype: 'ROAD_CLOSED' } }),
    item('prometnice', 'c2', 'closure', 'Dubrava', { geo: { type: 'Point', coordinates: [16.07, 45.83] } }),
  ]),
  snap('zet-rt', [
    item('zet-rt', 'vozila', 'vehicle', '156 vozila u pokretu', { data: { vehicles: 156 } }),
    item('zet-rt', 'vehicle:1', 'vehicle', '6', { at: '2026-09-11T12:31:40Z', geo: { type: 'Point', coordinates: [15.977, 45.813] }, data: { routeId: '6', routeType: 0 } }),
    item('zet-rt', 'vehicle:2', 'vehicle', '6', { geo: { type: 'Point', coordinates: [15.978, 45.8125] }, data: { routeId: '6', routeType: 0 } }),
    item('zet-rt', 'route:6', 'vehicle', '6', { data: { routeId: '6', routeShortName: '6', medianDelaySeconds: 130, vehicles: 12 } }),
    item('zet-rt', 'route:11', 'vehicle', '11', { data: { routeId: '11', medianDelaySeconds: -5, vehicles: 8 } }),
  ]),
  snap('emsc', [item('emsc', 'q1', 'quake', 'Potres', { at: '2026-09-11T10:11:00Z', data: { mag: 1.6, depth: 10, region: 'CROATIA' } })]),
  snap('dogadanja', [
    item('dogadanja', 'skupstina:13', 'event', '13. sjednica Gradske skupštine', { at: '2026-09-17T07:00:00Z', dateBasis: 'event', data: { source: 'skupstina', precision: 'time' } }),
    item('dogadanja', 'kvartovske:1', 'event', 'Novi park u Trnju', { at: '2026-09-11T00:00:00Z', data: { source: 'kvartovske' } }),
    item('dogadanja', 'zet-promet:1', 'event', 'Obilazak linija 6 i 11', { at: '2026-09-11T09:10:00Z', dateBasis: 'published', data: { source: 'zet-promet' } }),
    item('dogadanja', 'komunalne:1', 'event', 'Ilica 1', { at: '2026-07-02T00:00:00Z', dateBasis: 'updated', data: { source: 'komunalne', phase: 'u tijeku', amount: 1000 } }),
    item('dogadanja', 'kp:1', 'event', 'Koncert u Močvari', { at: '2026-09-11T18:00:00Z', dateBasis: 'event', data: { source: 'kulturpunkt', venue: 'Močvara' } }),
    item('dogadanja', 'kp:2', 'event', 'Sutra izložba', { at: '2026-09-12T10:00:00Z', dateBasis: 'event', data: { source: 'kulturpunkt', precision: 'day' } }),
  ]),
  snap('ckan-geo', [item('ckan-geo', 'z1', 'poi', 'Zborno mjesto Ribnjak', { geo: { type: 'Point', coordinates: [15.98, 45.816] }, data: { layer: 'zborna-mjesta' } })]),
];

describe('kiosk copy', () => {
  function paths(node: unknown, prefix = ''): string[] {
    if (typeof node !== 'object' || node === null) return [prefix];
    const keys = Object.keys(node as object);
    if (keys.includes('one') && keys.includes('other')) return [prefix]; // a plural form: hr has 'few', en does not
    return Object.entries(node as Record<string, unknown>).flatMap(([key, value]) => paths(value, prefix ? `${prefix}.${key}` : key)).sort();
  }
  it('hr and en carry exactly the same keys, built once per locale; anything not English reads Croatian', () => {
    expect(paths(cityStrings('en'))).toEqual(paths(hr));
    expect(fill('{a} · {b}', { a: 'x', b: 2 })).toBe('x · 2');
    expect(cityStrings('en-GB')).toBe(cityStrings('en'));
    expect(cityStrings('de')).toBe(hr);
    expect(cityStrings('hr')).toBe(hr);
  });
  it('reads the compass words where the app keeps them (motion.compass.*)', () => {
    expect(hr.weather.compass.NW).toBe(createDefaultI18n('hr').t('motion.compass.NW'));
  });
  it('speaks to one person, never promises "Uskoro", and never a login', () => {
    const forbidden = /(?<!\p{L})Vi(?!\p{L})|(?<!\p{L})Vaš|Skenirajte|Uskoro|Cloudflare Access|Prijavi se|ocjenjivaču/u;
    expect('Vi ste ovdje.').toMatch(forbidden);
    expect('Više ulica ima to ime.').not.toMatch(forbidden);
    expect(JSON.stringify(hr)).not.toMatch(forbidden);
  });
});

describe('districts and stops', () => {
  it('lists the 17 gradske četvrti with the slugs and names the Worker accepts', () => {
    expect(DISTRICTS.map((d) => d.slug)).toEqual(AREAS.map((a) => a.slug));
    expect(DISTRICTS.map((d) => d.name)).toEqual(AREAS.map((a) => a.name));
  });
  it('ranks stops nearest a point, folds accents in search and keeps one platform per name', () => {
    const stops = [STOP, { ...STOP, id: '106_2', lon: 15.9779 }, { id: '200_1', name: 'Zapruđe', lon: 15.99, lat: 45.77, routes: ['7'] }];
    const near = rankStops(stops, { near: { lon: 15.9797, lat: 45.8091 }, dedupeNames: true });
    expect(near.map((s) => s.id)).toEqual(['106_2', '200_1']);
    expect(near[0]!.distanceM).toBeLessThan(near[1]!.distanceM!);
    expect(rankStops(stops, { query: 'zaprud' }).map((s) => s.id)).toEqual(['200_1']);
    expect(rankStops(stops, { query: 'ZAPRUĐE' })).toHaveLength(1);
    expect(sortRouteIds(['12', '6', '109', '2A'])).toEqual(['2A', '6', '12', '109']);
  });
});

describe('formatting for a screen read from steps away', () => {
  it('uses Croatian decimals, spaced units and the Zagreb wall clock', () => {
    expect(fmtNumber('hr', 12.8)).toBe('12,8');
    expect(fmtNumber('en', 12.8)).toBe('12.8');
    expect(fmtTemp('hr', 21)).toBe('21 °C');
  });
});

describe('local content from the teaser', () => {
  it('reads the observation into a reading, a condition, three details and its own time (for freshness, never for print)', () => {
    const w = weatherNow(MODULES, hr, 'hr', NOW);
    expect(w.state).toBe('live');
    expect(w.temperature).toBe('21,4 °C');
    expect(w.condition).toBe('vedro');
    expect(w.station).toBe('Zagreb-Maksimir');
    expect(w.details).toEqual(['vlaga 55 %', 'vjetar sjeverozapad 2,3 m/s', '1016 hPa']);
    expect(w.observedMs).toBe(Date.parse('2026-09-11T12:00:00Z'));
    expect(w).not.toHaveProperty('observedAt');
    expect(weatherNow(MODULES.filter((m) => m.module !== 'dhmz-now'), hr, 'hr', NOW).state).toBe('loading');
    const dash = MODULES.map((m) => (m.module === 'dhmz-now' ? snap('dhmz-now', [item('dhmz-now', 'o1', 'observation', 'Zagreb-Maksimir', { at: '2026-09-11T12:00:00Z', data: { temp: 11.2, weather: '-' } })]) : m));
    expect(weatherNow(dash, hr, 'hr', NOW).condition).toBe(''); // DHMZ's "-" is "nothing to report", not a word
    expect(weatherNow(MODULES.map((m) => (m.module === 'dhmz-now' ? { ...m, status: 'down' as const } : m)), hr, 'hr', NOW).state).toBe('down');
  });
  it('reads the wind in the app\u2019s compass words', () => {
    const wind = (data: Record<string, string | number>) => weatherNow(MODULES.map((m) => (m.module === 'dhmz-now' ? snap('dhmz-now', [item('dhmz-now', 'o1', 'observation', 'Zagreb-Maksimir', { at: '2026-09-11T12:00:00Z', data })]) : m)), hr, 'hr', NOW).details;
    // Wind: calm only at exactly zero; a speed without a direction is still a speed; a direction is the app's compass word.
    expect(wind({ temp: 11, windSpeed: 0, windDir: 'C' })).toEqual(['bez vjetra']);
    expect(wind({ temp: 11, windSpeed: 0.3, windDir: 'NW' })).toEqual(['vjetar sjeverozapad 0,3 m/s']);
    expect(wind({ temp: 11, windSpeed: 2.3 })).toEqual(['vjetar 2,3 m/s']);
    expect(wind({ temp: 11, windSpeed: 1.2, windDir: '-' })).toEqual(['vjetar 1,2 m/s']);
    expect(wind({ temp: 11, windSpeed: 4, windDir: 'NNE' })).toEqual(['vjetar sjeveroistok 4 m/s']);
    expect(compassLabel('ese', cityStrings('en'))).toBe('south-east');
    expect(compassLabel('XYZ', hr)).toBe('');
  });
  it('orders the closures open now by distance from the stop', () => {
    const prometnice = MODULES.find((m) => m.module === 'prometnice')!;
    const near = closuresByDistance(prometnice, STOP, NOW);
    expect(near.map((c) => c.item.title)).toEqual(['Ilica', 'Dubrava']);
    expect(near[0]!.distanceM).toBeLessThan(700);
    expect(closuresByDistance(prometnice, null, NOW).map((c) => c.distanceM)).toEqual([null, null]);
    expect(closuresByDistance({ ...prometnice, status: 'down' }, STOP, NOW)).toEqual([]);
    expect(closuresByDistance(undefined, STOP, NOW)).toEqual([]);
  });
});

describe('time windows', () => {
  const at = (h: number) => new Date(NOW + h * 3_600_000).toISOString();
  it('an item is judged by its own window: ended ones are gone, announced ones are upcoming, undated ones count', () => {
    expect(windowOf({ at: at(-2), until: at(2) }, NOW)).toBe('active');
    expect(windowOf({ at: at(1) }, NOW)).toBe('upcoming');
    expect(windowOf({ until: at(-1) }, NOW)).toBe('expired');
    expect(windowOf({}, NOW)).toBe('active');
  });
  it('closures count only those open right now', () => {
    const prometnice = snap('prometnice', [
      item('prometnice', 'now', 'closure', 'Ilica', { at: at(-24), until: at(24), geo: { type: 'Point', coordinates: [15.9705, 45.813] } }),
      item('prometnice', 'ended', 'closure', 'Stara', { at: at(-48), until: at(-1) }),
      item('prometnice', 'later', 'closure', 'Buduća', { at: at(5), until: at(30) }),
      item('prometnice', 'open', 'closure', 'Bez kraja', {}),
    ]);
    expect(closuresByDistance(prometnice, STOP, NOW).map((c) => c.item.title)).toEqual(['Ilica', 'Bez kraja']);
  });
});

// A screen the one-button setup made has no stop and no district: it opens
// on the whole city, with the trams, the BAJS stations and the closures on
// it and no names over them.
describe('the kiosk\u2019s whole-city window', () => {
  const ISO = new Date(NOW - 60_000).toISOString();
  const CITY: CityState = {
    ...emptyCity(),
    places: [
      { id: 'culture-1', category: 'culture', name: 'Kino Europa', lon: 15.9738, lat: 45.8105, sourceId: 'culture', sourceRecord: '1' },
      { id: 'culture-2', category: 'culture', name: 'Mocvara', lon: 15.9611, lat: 45.8009, sourceId: 'culture', sourceRecord: '2' },
    ],
    live: {
      schema: 1 as never,
      generatedAt: ISO,
      sources: [{ id: 'bajs', name: 'BAJS', url: 'https://example.test/', licence: 'x', status: 'live', count: 2 }],
      bikes: [
        { id: 'b1', name: 'Trg bana Jelacica', lon: 15.9772, lat: 45.8128, bikes: 7, docks: 5, capacity: 12, installed: true, renting: true, returning: true, observedAt: ISO },
        { id: 'b2', name: 'Jarun', lon: 15.9312, lat: 45.7833, bikes: 0, docks: 12, capacity: 12, installed: true, renting: true, returning: true, observedAt: ISO },
      ],
      air: [],
      consultations: [],
    },
  };
  // 20:02 in Zagreb: a programme of this evening, so the venue is on the wall's curated map ('tonight') as on the week's.
  const EVENTS = [item('dogadanja', 'kvartovske:e1', 'event', 'Koncert', { at: new Date(NOW + 5.5 * 3_600_000).toISOString(), dateBasis: 'event', data: { source: 'kvartovske', venue: 'Kino Europa', precision: 'time' } })];
  it('curatedCityPoints reads the live BAJS rows and tonight\u2019s venues, and nothing a source did not place', () => {
    expect(curatedCityPoints(CITY, EVENTS, NOW, CURATED_WALL).map((p) => p.id)).toEqual(['bajs-b1', 'bajs-b2', 'culture-1']);
    expect(curatedCityPoints(CITY, EVENTS, NOW).find((p) => p.id === 'culture-1')!.title).toBe('Kino Europa');
    // A station whose own source is down cannot claim a count: a grey disc without a number, never "?". A stale
    // source is the last good copy (lane tab-return): its count stands for as long as the reading is fresh.
    const withStatus = (status: 'stale' | 'down'): CityState => ({ ...CITY, live: { ...CITY.live!, sources: [{ ...CITY.live!.sources[0]!, status }] } });
    expect(curatedCityPoints(withStatus('down'), EVENTS, NOW).find((p) => p.id === 'bajs-b1')!.props).toMatchObject({ badge: '', spent: true });
    expect(curatedCityPoints(withStatus('stale'), EVENTS, NOW).find((p) => p.id === 'bajs-b1')!.props).toEqual(curatedCityPoints(CITY, EVENTS, NOW).find((p) => p.id === 'bajs-b1')!.props);
    // No events, no venue marks: a venue is on the map because something is on there tonight.
    expect(curatedCityPoints(CITY, [], NOW).map((p) => p.id)).toEqual(['bajs-b1', 'bajs-b2']);
    // A 15:32 matinee is this week's, not this evening's.
    const matinee = [{ ...EVENTS[0]!, at: new Date(NOW + 3_600_000).toISOString() }];
    expect(curatedCityPoints(CITY, matinee, NOW).map((p) => p.id)).toEqual(['bajs-b1', 'bajs-b2']);
  });
});

// R3: the radar row's reading of the teaser (docs/reveal-2026-10-plan/R3.md §0.2 (d)).
describe('radarNow and the nearest hourly station (R3)', () => {
  const NOW_R = Date.parse('2026-09-22T15:45:00Z');
  const PLACE = { lon: 15.97726, lat: 45.81286 };
  const base = (module: ModuleId, items: ModuleSnapshot['items'], status: ModuleSnapshot['status'] = 'live'): ModuleSnapshot => ({
    module, tier: 'open', status, fetchedAt: new Date(NOW_R).toISOString(), attribution: { text: 'Izvor: DHMZ', url: 'https://meteo.hr', licence: 'x' }, items,
  });
  const radar = (ageMin: number, rainNear: boolean, status: ModuleSnapshot['status'] = 'live') => base('dhmz-radar', [{
    id: 'dhmz-radar:1790091600', module: 'dhmz-radar', kind: 'radar', tier: 'open', title: 'Radar DHMZ, Zagreb',
    at: new Date(NOW_R - ageMin * 60_000).toISOString(), until: new Date(NOW_R - ageMin * 60_000 + 600_000).toISOString(),
    data: { rainNear, rainCells: rainNear ? 40 : 0, crop: 'zagreb', image: '/api/radar/zagreb.png' },
  }], status);
  const wetIn = (minutes: number) => base('dhmz-hourly', [{
    id: 'dhmz-hourly:gric:x', module: 'dhmz-hourly', kind: 'forecast', tier: 'session', title: 'Zagreb-Grič',
    at: new Date(NOW_R + minutes * 60_000).toISOString(), until: new Date(NOW_R + (minutes + 60) * 60_000).toISOString(),
    geo: { type: 'Point', coordinates: [15.97, 45.81] }, data: { station: 'gric', temp: 16, precip: 2.4, prob: 90, weather: 'kiša' },
  }]);

  it('names the image by its composite, so it reloads only for a new one', () => {
    expect(radarNow([radar(4, true)], NOW_R)).toEqual({
      src: '/api/radar/zagreb.png?v=1790091600', rainNear: true, atMs: NOW_R - 240_000, untilMs: NOW_R + 360_000,
    });
    expect(radarNow([radar(11, true)], NOW_R)).toBeNull();
  });

  it('R3 review: invalid intervals and non-forecast items cannot choose the hourly station', () => {
    const source = wetIn(90);
    const bad = { ...source.items[0]!, until: source.items[0]!.at };
    expect(nearestHourlySteps({ ...source, items: [bad] }, PLACE)?.steps ?? []).toEqual([]);
    const noise = { ...source.items[0]!, id: 'not-a-step', kind: 'warning' as const,
      geo: { type: 'Point' as const, coordinates: [PLACE.lon, PLACE.lat] }, data: { station: 'not-a-station' } };
    expect(nearestHourlySteps({ ...source, items: [noise, ...source.items] }, PLACE)?.station).toBe('gric');
  });

  it('R3 review: the radar predicate is deterministic and expires on the exact item boundary', () => {
    const source = radar(4, true, 'stale');
    const copy = JSON.stringify(source);
    expect(radarNow([source], NOW_R)).toEqual(radarNow([source], NOW_R));
    expect(radarNow([source], NOW_R + 360_000)).toBeNull();
    expect(radarNow([source], NOW_R - 300_000)).toBeNull();
    expect(radarNow([source], Number.NaN)).toBeNull();
    expect(JSON.stringify(source)).toBe(copy);
  });
});