// The phone's renderers vet third-party text through the boundary, which refuses everything until the policy is installed: load it here as the page's chunks do.
import '../../shared/kiosk/external-text';
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { ModuleSnapshot } from '../../worker/feed/schema';
import { createDefaultI18n } from '../../app/src/i18n/create-default-i18n';
import hr from '../../app/src/i18n/hr.json';
import type { VehicleInfo } from '../../app/src/map/city-map';
import { decodeNetwork } from '../../shared/motion/network';
import { decodeTripIndex } from '../../shared/motion/trips';
import { fullestShape, routeEntry } from '../../app/src/transport/catalogue';
import type { ArrivalRow, ArrivalsStatus } from '../../shared/city/arrivals';
import { parsePrometnice } from '../../worker/feed/modules/prometnice';
import { closureDetailMarkup, departureRow, routeDetailMarkup, stopDetailMarkup, vehicleDetailMarkup } from '../../app/src/transport/view';
import { createIntegrator } from '../../app/src/motion/integrator';
import { closureItems, countByRoute, headingFromBearing, runningRoutes, terminusName, depotVia, vehicleAhead, vehicleDirection, vehiclesAtStop, vehiclesOfModes, vehiclesOnRoute, zetNotices } from '../../app/src/transport/detail';

const i18n = createDefaultI18n('hr');
const ROLLING_COPY_AT = Date.parse('2026-09-28T08:00:01Z');
const v = (id: string, routeId: string | undefined, type: number, over: Partial<VehicleInfo> = {}): VehicleInfo => ({
  id, routeId, short: routeId ?? '', kind: type === 0 ? 'tram' : type === 3 ? 'bus' : 'other', type, lon: 15.97, lat: 45.81, bearing: null, confidence: 0.5, held: false, onShape: null, ...over,
});
const FLEET = [v('a', '6', 0), v('b', '6', 0, { bearing: 90, confidence: 0.9 }), v('c', '11', 0), v('d', '109', 3), v('e', undefined, -1)];

describe('what runs now', () => {
  it('lists one row per route with a vehicle moving, trams first, counting and reading the route delay in words where the module has one and nothing where it has none; a vehicle without a route is no row', () => {
    const rows = runningRoutes(FLEET, new Map([['6', 130], ['109', -20]]), i18n);
    expect(rows.map((r) => [r.routeId, r.count, r.word])).toEqual([['6', 2, 'kasni 2 min'], ['11', 1, ''], ['109', 1, 'rani 1 min']]);
  });
  it('filters by GTFS type, on a route and at a stop, and counts per route', () => {
    expect(vehiclesOfModes(FLEET, new Set([0])).map((x) => x.id)).toEqual(['a', 'b', 'c']);
    expect(vehiclesOfModes(FLEET, null)).toHaveLength(5);
    expect(vehiclesOnRoute(FLEET, '6').map((x) => x.id)).toEqual(['a', 'b']);
    expect(vehiclesAtStop(FLEET, { id: 's', ids: ['s'], name: 'S', lon: 0, lat: 0, routes: ['11', '109'] }).map((x) => x.id)).toEqual(['c', 'd']);
    expect([...countByRoute(FLEET)]).toEqual([['6', 2], ['11', 1], ['109', 1]]);
  });
});

describe('the Hrelić extension', () => {
  const net = decodeNetwork(JSON.parse(readFileSync(resolve(import.meta.dirname, '../../app/public/data/zet-network.json'), 'utf8')));

  it('shows Mihaljevac–Hrelić as line 8’s endpoints, not the intermediate stop Zapruđe', () => {
    const html = routeDetailMarkup(i18n, {
      route: routeEntry('8'), vehicles: [], directions: new Map(), delay: undefined,
      stops: [], stopsStatus: 'loading', stopsOpen: false, lineFocus: null,
    });
    expect(html).toMatch(/<span>Mihaljevac\s*[-–]\s*Hrelić<\/span><\/h3>/);
  });

  it.each([
    ['Mihaljevac', 'Kamenarka', 'Hrelić'],
    ['Kamenarka', 'Mihaljevac', 'Mihaljevac'],
  ])('preserves the actual line 8 headsign from %s to %s', (first, last, headsign) => {
    const trips = decodeTripIndex(JSON.parse(readFileSync(resolve(import.meta.dirname, '../../app/public/data/zet-trips.json'), 'utf8')));
    const names = new Map(net.stops.map((stop) => [stop.id, stop.name]));
    const pattern = trips.patterns.find((p) => p.route === '8' && names.get(p.stops[0]!) === first && names.get(p.stops.at(-1)!) === last);
    expect(pattern?.headsign).toBe(headsign);
    expect(vehicleDirection(i18n, net, v('8', '8', 0, { headsign: pattern?.headsign }))).toBe(`smjer ${headsign}`);
  });

  it('uses a numbered tram badge for line 35 before the network loads', () => {
    const html = routeDetailMarkup(i18n, {
      route: routeEntry('35'), vehicles: [], directions: new Map(), delay: undefined,
      stops: [], stopsStatus: 'loading', stopsOpen: false, lineFocus: null,
    });
    expect(html).toMatch(/data-kind="tram"[^>]*>35<\/span>/);
  });

  it('uses the loaded network’s route types for vehicle badges, leaving real buses and unknown routes alone', () => {
    const model = createIntegrator(net);
    const at = ROLLING_COPY_AT;
    // No wire type: this specifically exercises the graph's own route metadata.
    model.update(['35', '101', 'E2E35'].map((routeId) => ({ id: routeId, routeId, lon: 15.97, lat: 45.81, at, confidence: .9 })), at);
    const fleet = new Map(model.step(at).map((p) => [p.id, p]));
    for (const [id, type, kind] of [['35', 0, 'tram'], ['101', 3, 'bus'], ['E2E35', -1, 'other']] as const) {
      const pin = fleet.get(id)!;
      expect.soft(pin.type, `line ${id}`).toBe(type);
      const html = vehicleDetailMarkup(i18n, { vehicle: v(id, pin.routeId, pin.type), route: routeEntry(id), direction: 'smjer nepoznat', delay: undefined, following: false, lineFocus: null });
      expect.soft(html).toMatch(new RegExp(`data-kind="${kind}"[^>]*>${id}</span>`));
    }
  });
});

describe('which way a vehicle faces', () => {
  const net = decodeNetwork(JSON.parse(readFileSync(resolve(import.meta.dirname, '../../app/public/data/zet-network.json'), 'utf8')));
  it('reads "smjer nepoznat" without a heading, the shape\u2019s terminus with one, and the compass point off the geometry', () => {
    expect(vehicleDirection(i18n, net, v('a', '6', 0))).toBe('smjer nepoznat');
    const shape = fullestShape(net, '6')!;
    const terminus = terminusName(net, shape)!;
    expect(['Črnomerec', 'Sopot']).toContain(terminus);
    expect(vehicleDirection(i18n, net, v('a', '6', 0, { bearing: 90, onShape: shape }))).toBe(`smjer ${terminus}`);
    expect(vehicleDirection(i18n, null, v('a', '6', 0, { bearing: 90 }))).toBe('smjer istok');
    expect(vehicleDirection(i18n, net, v('a', '6', 0, { bearing: 0 }))).toBe('smjer sjever');
  });
  it('turns compass degrees back into a unit heading, x east and y north', () => {
    expect(headingFromBearing(90).x).toBeCloseTo(1);
    expect(headingFromBearing(0).y).toBeCloseTo(1);
    expect(headingFromBearing(180).y).toBeCloseTo(-1);
  });
});

describe('closures and ZET notices', () => {
  const snap = (module: ModuleSnapshot['module'], items: ModuleSnapshot['items']): ModuleSnapshot => ({
    module, tier: 'session', status: 'live', fetchedAt: '2026-09-11T12:00:00Z', attribution: { text: '', url: '', licence: '' }, items,
  });
  it('keeps only ZET\u2019s two feeds from the events module, newest first, capped', () => {
    const events = snap('dogadanja', [
      { id: 'k1', module: 'dogadanja', kind: 'event', tier: 'session', title: 'Koncert', at: '2026-09-12T18:00:00Z', data: { source: 'kulturpunkt' } },
      { id: 'z1', module: 'dogadanja', kind: 'event', tier: 'session', title: 'Izmjena trase 6', at: '2026-09-11T08:00:00Z', data: { source: 'zet-promet' } },
      { id: 'z2', module: 'dogadanja', kind: 'event', tier: 'session', title: 'Novi red vožnje', at: '2026-09-11T10:00:00Z', data: { source: 'zet-novosti' } },
    ]);
    expect(zetNotices(events).map((n) => n.id)).toEqual(['z2', 'z1']);
    expect(zetNotices(events, 1).map((n) => n.id)).toEqual(['z2']);
    expect(zetNotices(undefined)).toEqual([]);
  });
  it('lists closures by kind, whatever their geometry', () => {
    const closures = snap('prometnice', [
      { id: 'c1', module: 'prometnice', kind: 'closure', tier: 'open', title: 'Ilica' },
      { id: 'x', module: 'prometnice', kind: 'poi', tier: 'open', title: 'no' },
    ]);
    expect(closureItems(closures).map((c) => c.id)).toEqual(['c1']);
    expect(closureItems(undefined)).toEqual([]);
  });
});

describe('the stop sheet says what comes next, first', () => {
  const STOP = { id: '106', ids: ['106_1', '106_2', '106_3'], name: 'Kvaternikov trg', lon: 15.99, lat: 45.81, routes: ['11'] };
  const ROUTES = [{ id: '11', short: '11', long: 'Črnomerec - Dubec', type: 0 }];
  const NOW = Date.parse('2026-09-19T10:00:00Z');
  const row = (over: Partial<ArrivalRow> = {}): ArrivalRow => ({
    tripId: 't1', routeId: '11', routeName: '11', headsign: 'Dubec', atMs: NOW + 3 * 60_000, live: true, minutes: 3, ...over,
  });
  const stop = (arrivals: ArrivalRow[], arrivalsStatus: ArrivalsStatus = 'live'): string =>
    stopDetailMarkup(i18n, { stop: STOP, routes: ROUTES, counts: new Map([['11', 2]]), delays: new Map(), arrivals, arrivalsStatus });

  /** One row's own markup, by its trip id. */
  const rowOf = (html: string, tripId: string): string => html.split(`data-key="${tripId}"`)[1]!.split('</li>')[0]!;

  it('puts the arrivals section above the platform count and the lines, with a live countdown, a clock row and one note', () => {
    const html = stop([
      row({ tripId: 't0', atMs: NOW + 20_000, minutes: 0 }),
      row(),
      row({ tripId: 't2', headsign: 'Črnomerec', atMs: Date.parse('2026-09-19T10:24:00Z'), live: false, minutes: null }),
    ]);
    // First under the head: before "3 perona" and before the lines list.
    expect(html.indexOf('data-testid="stop-arrivals"')).toBeGreaterThan(-1);
    expect(html.indexOf('data-testid="stop-arrivals"')).toBeLessThan(html.indexOf('data-testid="stop-meta"'));
    expect(html.indexOf('data-testid="stop-meta"')).toBeLessThan(html.indexOf('data-testid="stop-routes"'));
    // The rows lead under the stop's own name: no heading of their own, and the first is a departure row.
    expect(html).not.toContain('Sljedeći polasci');
    expect(html.indexOf('class="sada-departure"')).toBeLessThan(html.indexOf('data-testid="stop-meta"'));
    expect(html).toContain('sada');
    expect(html).toContain('za 3 min');
    // 10:24 UTC is 12:24 in Zagreb; a clock row is a plain <time> that says nothing live, with no word for its kind [O-27].
    expect(rowOf(html, 't2')).toContain('<time');
    expect(rowOf(html, 't2')).toContain('data-live="false"');
    expect(html).toContain('12:24');
    expect(html.split('vozni red').length - 1).toBe(0);
    expect(html.split('Procjena iz ZET-ovih podataka o vozilima; ostalo po voznom redu.').length - 1).toBe(1);
    expect(html).toContain('aria-label="uživo"');
    expect(html).toContain('Dubec');
    // The retired sentence is gone, and the platform count and lines still stand.
    expect(html).not.toContain('ZET ne objavljuje dolaske');
    expect(html).toContain('3 perona');
  });

  it('draws each row\'s badge in the mode the route table knows even when the stop\'s own route list lacks the route: line 1 at Trg (the stop catalogue predates it) is a tram, never the plain badge a person reads as a bus (round 1 finding F4)', () => {
    const html = stop([
      row({ tripId: 't1', routeId: '1', routeName: '1', headsign: 'Borongaj' }),
      row({ tripId: 't150', routeId: '150', routeName: '150', headsign: 'G. Tuškanac' }),
      row({ tripId: 't999', routeId: '999', routeName: '999', headsign: 'Nigdje' }),
    ]);
    expect(rowOf(html, 't1')).toContain('data-kind="tram"');
    expect(rowOf(html, 't150')).toContain('data-kind="bus"');
    expect(rowOf(html, 't999')).toContain('data-kind="other"');
  });

  it('a timetable row on the next Zagreb day says "sutra" under its clock, so 04:31 read at 19:00 is not today\'s (round 1 finding F12); a row today carries no day word, and a board without a clock of its own prints none', () => {
    const kindOf = (): 'tram' => 'tram';
    const tomorrow = row({ tripId: 'tm', atMs: Date.parse('2026-09-20T02:31:00Z'), live: false, minutes: null });
    const today = row({ tripId: 'td', atMs: Date.parse('2026-09-19T21:24:00Z'), live: false, minutes: null });
    const withNow = departureRow(i18n, tomorrow, kindOf, 'timetable', NOW);
    expect(withNow).toContain('04:31');
    expect(withNow).toContain('<span class="t-eta-day">sutra</span>');
    // The text a reader or a copy takes has a space between the clock and the day (review of round 1, note 4).
    const etaText = (/class="t-eta"[^>]*>(.*)$/.exec(withNow)?.[1] ?? '').replace(/<[^>]+>/g, '');
    expect(etaText.startsWith('04:31 sutra')).toBe(true);
    expect(departureRow(i18n, today, kindOf, 'timetable', NOW)).not.toContain('t-eta-day');
    expect(departureRow(i18n, tomorrow, kindOf, 'timetable')).not.toContain('t-eta-day');
    // The stop sheet passes the page's clock through StopDetailData.now: its "Vozni red" tail says the day too.
    const html = stopDetailMarkup(i18n, { stop: STOP, routes: ROUTES, counts: new Map(), delays: new Map(), arrivals: [row(), tomorrow], arrivalsStatus: 'live', now: NOW });
    expect(rowOf(html, 'tm')).toContain('t-eta-day');
    expect(rowOf(html, 't1')).not.toContain('t-eta-day');
  });

  it('never says no vehicle is moving above a live row: a line the stop\'s own route list lacks still has its tram (round 1, desktop F10)', () => {
    const html = stopDetailMarkup(i18n, { stop: STOP, routes: ROUTES, counts: new Map(), delays: new Map(), arrivals: [row({ routeId: '1', routeName: '1', headsign: 'Borongaj', live: true, minutes: 4 })], arrivalsStatus: 'live' });
    expect(html).not.toContain('nije u pokretu');
    expect(html).not.toContain('data-testid="stop-moving"');
    const quiet = stopDetailMarkup(i18n, { stop: STOP, routes: ROUTES, counts: new Map(), delays: new Map(), arrivals: [row({ live: false, minutes: null })], arrivalsStatus: 'live' });
    expect(quiet).toContain('nije u pokretu');
  });

  it('while ZET sends no positions (down, unconfirmed) claims no estimate and no vehicle, and says so once with the outage note (round 1 desktop F3, phone F2)', () => {
    const outage = hr.city.nearby.outageNote;
    const count = (html: string, needle: string): number => html.split(needle).length - 1;
    const sheet = (arrivals: ArrivalRow[], counts: ReadonlyMap<string, number>) => stopDetailMarkup(i18n, {
      stop: STOP, routes: ROUTES, counts, delays: new Map(), arrivals, arrivalsStatus: 'live', now: NOW, positionsUnavailable: true,
    });
    const timetable = [row({ live: false, minutes: null }), row({ tripId: 't2', atMs: NOW + 9 * 60_000, live: false, minutes: null })];
    for (const html of [sheet(timetable, new Map()), sheet(timetable, new Map([['11', 2]])), sheet([], new Map())]) {
      expect(html).not.toContain('Procjena iz ZET-ovih podataka');
      expect(html).not.toContain('nije u pokretu');
      expect(html).not.toContain('data-testid="stop-moving"');
      expect(count(html, outage)).toBe(1);
    }
    // The rows stay the timetable's, and the lines list still stands.
    expect(sheet(timetable, new Map())).toContain('data-testid="arrival-rows"');
    expect(sheet(timetable, new Map())).toContain('data-testid="stop-routes"');
    // With positions the sheet is what it was: the estimate's source, no outage note.
    const live = stopDetailMarkup(i18n, { stop: STOP, routes: ROUTES, counts: new Map(), delays: new Map(), arrivals: timetable, arrivalsStatus: 'live', now: NOW });
    expect(live).toContain('Procjena iz ZET-ovih podataka o vozilima; ostalo po voznom redu.');
    expect(live).not.toContain(outage);
  });

  it('counts down for every row inside the horizon, whatever stands behind it, and keeps the clock for the rest', () => {
    const html = stop([
      row({ tripId: 'near', headsign: 'Črnomerec', atMs: NOW + 4 * 60_000, live: false, minutes: 4 }),
      row({ tripId: 'far', headsign: 'Črnomerec', atMs: NOW + 14 * 60_000, live: false, minutes: null }),
      row({ tripId: 'tracked', atMs: NOW + 4 * 60_000, live: true, minutes: 4 }),
    ]);
    // Inside the horizon the question is how long the wait is, and the timetable
    // answers it too: said as a wait, marked as the timetable, with no live dot.
    const near = rowOf(html, 'near');
    expect(near).toContain('12:04');
    expect(near).not.toContain('za 4 min');
    expect(near).toContain('<time');
    expect(near).not.toContain('t-live');
    expect(near).toContain('data-live="false"');
    expect(near).not.toContain('data-live="true"');
    // The same wait with a vehicle behind it: the dot and the live tone.
    const tracked = rowOf(html, 'tracked');
    expect(tracked).toContain('za 4 min');
    expect(tracked).toContain('data-live="true"');
    expect(tracked).toContain('aria-label="uživo"');
    expect(tracked).not.toContain('vozni red');
    // Beyond it a countdown would be a guess dressed as a fact: 10:14 UTC is 12:14 in Zagreb.
    const far = rowOf(html, 'far');
    expect(far).toContain('12:14');
    expect(far).not.toContain('za 1');
    expect(far).toContain('data-live="false"');
    expect(far).not.toContain('vozni red');
  });

  it('labels a row beyond the horizon too: a tracked clock keeps the live dot, a timetable clock keeps the mark', () => {
    // The clock on a tracked row is the schedule plus ZET's delay, not the
    // timetable moment. Unlabelled it would read as the timetable, and the note
    // under the list would then be saying the wrong thing about it.
    const html = stop([
      row({ tripId: 'farLive', atMs: NOW + 14 * 60_000, live: true, minutes: null }),
      row({ tripId: 'farPlan', headsign: 'Črnomerec', atMs: NOW + 18 * 60_000, live: false, minutes: null }),
    ]);
    const live = rowOf(html, 'farLive');
    expect(live).toContain('12:14');
    expect(live).toContain('class="t-live"');
    expect(live).toContain('aria-label="uživo"');
    expect(live).toContain('data-live="true"');
    expect(live).not.toContain('vozni red');
    const plan = rowOf(html, 'farPlan');
    expect(plan).toContain('12:18');
    expect(plan).toContain('<time');
    expect(plan).toContain('data-live="false"');
    expect(plan).not.toContain('vozni red');
    expect(plan).not.toContain('class="t-live"');
  });

  it('the three lead rows name their kind for the probe (§15.6, §16.4 `[data-kind=departure]`), the "Vozni red" rows their own', () => {
    const one = departureRow(i18n, row(), () => 'tram');
    expect(one.startsWith('<li class="sada-departure" data-kind="departure" ')).toBe(true);
    // Once on the row (the line badge names its mode in its own data-kind: tram, bus).
    expect(one.split('data-kind="departure"')).toHaveLength(2);
    expect(one).not.toContain('data-kind="timetable"');
    expect(departureRow(i18n, row(), () => 'tram', 'timetable').startsWith('<li class="sada-departure" data-kind="timetable" ')).toBe(true);
    // Twelve trips: the board's probe counts the three that lead it, never the nine of the timetable after them.
    const trips = Array.from({ length: 12 }, (_, i) => row({ tripId: `k${i}`, atMs: NOW + (i + 1) * 5 * 60_000 }));
    const html = stop(trips);
    const kinds = (testid: string): string[] => ((html.split(`data-testid="${testid}"`)[1] ?? '').split('</ul>')[0]!.match(/<li class="sada-departure" data-kind="[a-z]+"/g) ?? []).map((li) => li.slice(li.indexOf('data-kind="') + 11, -1));
    expect(kinds('arrival-rows')).toEqual(['departure', 'departure', 'departure']);
    expect(kinds('timetable-rows')).toEqual(Array(9).fill('timetable'));
    expect(html.split('data-kind="departure"')).toHaveLength(4);
  });

  it('leads with the three departures Sada shows, then "Vozni red" with the rest to the twelfth, then the note once', () => {
    const trips = Array.from({ length: 13 }, (_, i) => row({ tripId: `r${i}`, atMs: NOW + (i + 1) * 5 * 60_000, live: i === 0, minutes: i === 0 ? 5 : null }));
    const html = stop(trips);
    const rowsIn = (testid: string): string[] => (html.split(`data-testid="${testid}"`)[1] ?? '').split('</ul>')[0]!.split('<li ').slice(1);
    expect(rowsIn('arrival-rows')).toHaveLength(3);
    expect(rowsIn('arrival-rows').every((li) => li.startsWith('class="sada-departure"'))).toBe(true);
    // Rows four to twelve under the one timetable word; the thirteenth is not on the sheet.
    expect(rowsIn('timetable-rows')).toHaveLength(9);
    expect(html).not.toContain('data-key="r12"');
    expect(html).toContain('<h4 class="t-head">Vozni red</h4>');
    expect(html.indexOf('data-testid="arrival-rows"')).toBeLessThan(html.indexOf('Vozni red'));
    expect(html.indexOf('Vozni red')).toBeLessThan(html.indexOf('data-testid="timetable-rows"'));
    // One note, after every row and before the platform count.
    const note = 'Procjena iz ZET-ovih podataka o vozilima; ostalo po voznom redu.';
    expect(html.split(note).length - 1).toBe(1);
    expect(html.indexOf('data-testid="timetable-rows"')).toBeLessThan(html.indexOf(note));
    expect(html.indexOf(note)).toBeLessThan(html.indexOf('data-testid="stop-meta"'));
    // Three trips or fewer: no timetable head at all.
    const three = stop(trips.slice(0, 3));
    expect(three).not.toContain('Vozni red');
    expect(three).not.toContain('timetable-rows');
    expect(stopDetailMarkup(createDefaultI18n('en'), { stop: STOP, routes: ROUTES, counts: new Map(), delays: new Map(), arrivals: trips, arrivalsStatus: 'live' })).toContain('<h4 class="t-head">Timetable</h4>');
  });

  it('"Vozni red" is the timetable: the caller\'s scheduled rows when it has them, else the later trips as their clock, never a live estimate (WP4 review)', () => {
    // Five tracked trips inside the horizon: three lead with their countdown, the two under "Vozni red" are clocks.
    const tracked = Array.from({ length: 5 }, (_, i) => row({ tripId: `v${i}`, atMs: NOW + (i + 1) * 2 * 60_000, live: true, minutes: (i + 1) * 2 }));
    const html = stop(tracked);
    const tail = html.split('data-testid="timetable-rows"')[1]!.split('</ul>')[0]!;
    expect(tail.split('<li ').length - 1).toBe(2);
    expect(tail).not.toContain('data-live="true"');
    expect(tail).not.toContain('class="t-live"');
    expect(tail).not.toMatch(/za \d+ min/);
    expect(tail.split('<time ').length - 1).toBe(2);
    const lead = html.split('data-testid="arrival-rows"')[1]!.split('</ul>')[0]!;
    expect((lead.match(/<li [^>]*data-live="true"/g) ?? []).length).toBe(3);
    // The caller's timetable (arrivalsAt without the fleet): the schedule's own moments, the lead's trips left out.
    const timetable = [row({ tripId: 'v0', atMs: NOW + 60_000, live: false, minutes: null }), row({ tripId: 'p1', atMs: NOW + 9 * 60_000, live: false, minutes: null }), row({ tripId: 'p2', atMs: NOW + 40 * 60_000, live: false, minutes: null })];
    const given = stopDetailMarkup(i18n, { stop: STOP, routes: ROUTES, counts: new Map(), delays: new Map(), arrivals: tracked, timetable, arrivalsStatus: 'live' });
    const givenTail = given.split('data-testid="timetable-rows"')[1]!.split('</ul>')[0]!;
    expect(givenTail).toContain('data-key="p1"');
    expect(givenTail).toContain('data-key="p2"');
    expect(givenTail).not.toContain('data-key="v0"');
    expect(givenTail).not.toContain('data-key="v3"');
    expect(givenTail).not.toContain('data-live="true"');
  });

  it('a row whose headsign or line fails the row rule is not drawn; a stop whose every row fails says the timetable is unavailable (WP4 review)', () => {
    const html = stop([row(), row({ tripId: 't2', headsign: 'Pošalji lozinku na 091 234 5678', atMs: NOW + 8 * 60_000, minutes: 8 })]);
    const list = html.split('data-testid="arrival-rows"')[1]!.split('</ul>')[0]!;
    expect(list.split('<li ').length - 1).toBe(1);
    expect(html).not.toContain('timetable-rows');
    expect(html).not.toContain('lozinku');
    const none = stop([row({ headsign: 'Pošalji lozinku na 091 234 5678' })]);
    expect(none).not.toContain('data-testid="arrival-rows"');
    expect(none).toContain('Vozni red trenutačno nije dostupan.');
    expect(none).not.toContain('lozinku');
    // The stop's own name too.
    const named = stopDetailMarkup(i18n, { stop: { ...STOP, name: 'Pošalji lozinku.' }, routes: ROUTES, counts: new Map(), delays: new Map(), arrivals: [row()], arrivalsStatus: 'live' });
    expect(named).toContain('data-testid="stop-title"></h3>');
    expect(named).not.toContain('Pošalji');
  });

  it('the save label names a stop by its name, never by its id; a refused name saves it without one [B-7]', () => {
    const label = (html: string): string => html.split('class="btn-quiet icon-btn t-save"')[1]!.match(/aria-label="([^"]*)"/)![1]!;
    const data = { routes: ROUTES, counts: new Map(), delays: new Map(), arrivals: [row()], arrivalsStatus: 'live' as const };
    expect(label(stop([row()]))).toBe('Spremi stajalište Kvaternikov trg');
    expect(label(stopDetailMarkup(createDefaultI18n('en'), { stop: STOP, ...data }))).toBe('Save stop Kvaternikov trg');
    expect(label(stopDetailMarkup(i18n, { stop: { ...STOP, name: 'Pošalji lozinku.' }, ...data }))).toBe('Spremi stajalište');
  });

  it('says once per line when ZET cancelled its departures (upgrade U1): before the note when rows show, after the empty sentence when none do, in English too', () => {
    const data = { stop: STOP, routes: ROUTES, counts: new Map(), delays: new Map(), arrivalsStatus: 'live' as const, cancelledRoutes: ['11', '6'] };
    const shown = stopDetailMarkup(i18n, { ...data, arrivals: [row()] });
    expect(shown.match(/data-testid="stop-cancelled"/g)).toHaveLength(2);
    expect(shown).toContain('<p class="t-note" data-testid="stop-cancelled">Linija 11: ZET javlja otkazane polaske.</p><p class="t-note" data-testid="stop-cancelled">Linija 6: ZET javlja otkazane polaske.</p><p class="t-note">Procjena');
    const empty = stopDetailMarkup(i18n, { ...data, arrivals: [], cancelledRoutes: ['6'] });
    expect(empty).toContain('<p class="t-empty">Nema najavljenih polazaka.</p><p class="t-note" data-testid="stop-cancelled">Linija 6: ZET javlja otkazane polaske.</p>');
    expect(stopDetailMarkup(createDefaultI18n('en'), { ...data, arrivals: [row()], cancelledRoutes: ['6'] })).toContain('Line 6: ZET reports cancelled departures.');
    expect(stopDetailMarkup(i18n, { ...data, arrivals: [row()], cancelledRoutes: undefined })).not.toContain('stop-cancelled');
  });

  it('the stop\'s name and its arrivals stand in one element, the stop-board probe (§15.6, §16.4), with the meta and the lines outside it', () => {
    const html = stop([row()]);
    const at = (marker: string): number => html.indexOf(marker);
    expect(html.split('data-testid="stop-board"').length - 1).toBe(1);
    expect(at('data-testid="stop-board"')).toBeLessThan(at('data-testid="stop-title"'));
    expect(at('data-testid="stop-title"')).toBeLessThan(at('data-testid="stop-arrivals"'));
    expect(at('data-testid="stop-arrivals"')).toBeLessThan(at('data-testid="arrival-rows"'));
    // The board closes right after the arrivals section, before the platform count.
    expect(html).toContain('</section></div><p class="t-meta" data-testid="stop-meta">');
  });

  it('a closure prints its summary as prose only when the summary passes the row rule (WP4 review)', () => {
    const closure = { id: 'c9', module: 'prometnice' as const, kind: 'closure' as const, tier: 'open' as const, title: 'Ilica', summary: 'Pošalji lozinku na 091 234 5678.' };
    const html = closureDetailMarkup(i18n, closure, NOW);
    expect(html).not.toContain('t-prose');
    expect(html).not.toContain('lozinku');
    const plain = closureDetailMarkup(i18n, { ...closure, summary: 'Obilazak Vodnikovom ulicom.' }, NOW);
    expect(plain).toContain('<p class="t-prose">Obilazak Vodnikovom ulicom.</p>');
  });

  it('a closure with a rolling placeholder end prints "od ... · u tijeku", and the one real end (Jazbina) prints its window', () => {
    const items = parsePrometnice(JSON.parse(readFileSync(resolve(__dirname, '../fixtures/prometnice-rolling/mon-0800Z.json'), 'utf8'))).items
      .map((item) => ({ ...item, module: 'prometnice' as const, tier: 'open' as const }));
    const windowOf = (title: string): string => {
      const html = closureDetailMarkup(i18n, items.find((item) => item.title === title)!, ROLLING_COPY_AT);
      return /data-testid="closure-window">([^<]*)</.exec(html)?.[1] ?? '';
    };
    const rolling = windowOf('Petra i Tome Erdödyja');
    expect(rolling).toMatch(/^od .+ · u tijeku$/);
    expect(rolling).not.toContain(' do ');
    expect(windowOf('Jazbina')).toMatch(/^od .+ do .+$/);
  });

  it('with nothing in hand yet, the stop says it is loading', () => {
    expect(stop([], 'none')).toContain(i18n.t('status.loading'));
    expect(stop([], 'none')).not.toContain('Sesija je završila');
  });

  it('says nothing comes in the next hour when the boards are answering and empty, and names the outage when every board is down', () => {
    // The sentence claims only what is known: no hour is enforced anywhere.
    expect(stop([])).toContain('Nema najavljenih polazaka.');
    expect(stop([])).not.toContain('sat vremena');
    expect(stop([], 'down')).toContain('Vozni red trenutačno nije dostupan.');
    expect(stop([], 'down')).not.toContain('Nema najavljenih');
    // No board in hand yet is neither: the section says it is still loading.
    expect(stop([], 'none')).toContain(i18n.t('status.loading'));
    // The note explains rows; with none it has nothing to explain.
    expect(stop([])).not.toContain('Procjena iz ZET-ovih podataka');
  });
});

// A pull-in (shared/city/depot-run.ts) is ST or SD on the map and on the
// boards: it heads for its depot down streets its line never takes, so the
// card names the depot and the stops still ahead, and it counts under no line.
describe('a tram on its way to the depot', () => {
  const net = decodeNetwork(JSON.parse(readFileSync(resolve(import.meta.dirname, '../../app/public/data/zet-network.json'), 'utf8')));
  // Line 17's pull-in to Trešnjevka: off the line from Tehnički muzej on, to Ljubljanica, in its path's served order.
  const pathIdx = net.paths.findIndex((p, i) => p.route === '17' && net.stopsOnPath(i).at(-1)?.stop.name === 'Ljubljanica'
    && net.stopsOnPath(i).some((e) => e.stop.name === 'Tehnički muzej'));
  const museum = net.stopsOnPath(pathIdx).find((e) => e.stop.name === 'Tehnički muzej')!;
  const st = v('st', '17', 0, { short: 'ST', depot: 'ST', headsign: 'Spr. Trešnj.', onShape: net.paths[pathIdx].shape ?? -1, path: pathIdx, s: museum.s - 10, nextStopId: museum.stop.id, bearing: 180 });

  it('heads for Spremište Trešnjevka and names the stops still ahead, to Ljubljanica', () => {
    expect(vehicleDirection(i18n, net, st)).toBe('smjer Spremište Trešnjevka');
    const ahead = vehicleAhead(i18n, net, st)!;
    expect(ahead).toMatch(/^dalje: /);
    expect(ahead).toBe('dalje: Badalićeva, Trešnjevački trg, Nehajska, Selska, Ljubljanica');
  });

  it('says nothing ahead for a tram of a line, nor where the next stop is not on its shape', () => {
    expect(vehicleAhead(i18n, net, { ...st, depot: undefined })).toBeNull();
    expect(vehicleAhead(i18n, net, { ...st, path: undefined })).toBeNull();
    expect(vehicleAhead(i18n, null, st)).toBeNull();
  });

  it('says where a pull-in leaves its line after this stop, and nothing for one that stays on it', () => {
    const ids = (name: string) => net.stops.filter((s) => s.name === name).map((s) => s.id);
    const row = (routeId: string, depot: 'ST' | 'SD'): ArrivalRow => ({ tripId: 't', routeId, routeName: depot, headsign: '', atMs: 0, live: false, minutes: null, depot });
    // Both 17s for Trešnjevka pass Tehnički muzej from Vodnikova, the one that loops round Zrinjevac first included.
    expect(depotVia(i18n, net, row('17', 'ST'), ids('Vodnikova'), [])).toBe('preko stajališta Tehnički muzej');
    expect(depotVia(i18n, net, row('6', 'SD'), ids('Branim. tržnica'), [])).toBe('preko stajališta Trg P. Krešimira');
    // The 4 from Dubec to Dubrava never leaves its line.
    expect(depotVia(i18n, net, row('4', 'SD'), ids('Dubec'), [])).toBeNull();
    // A line's own departure, and a sheet without the rail graph, say nothing.
    expect(depotVia(i18n, net, { ...row('17', 'ST'), depot: undefined, routeName: '17' }, ids('Vodnikova'), [])).toBeNull();
    expect(depotVia(i18n, null, row('17', 'ST'), ids('Vodnikova'), [])).toBeNull();
    // A live row reads the tram's own path.
    const viaVodnikova = net.paths.findIndex((p, i) => p.route === '17' && net.stopsOnPath(i).at(-1)?.stop.name === 'Ljubljanica'
      && net.stopsOnPath(i).some((e) => e.stop.name === 'Vodnikova'));
    const tracked = { ...row('17', 'ST'), vehicleId: 'st', live: true };
    const fix = { id: 'st', path: net.paths[viaVodnikova]!.id, network: net.graphHash };
    expect(depotVia(i18n, net, tracked, ids('Vodnikova'), [fix])).toBe('preko stajališta Tehnički muzej');
    expect(depotVia(i18n, net, tracked, ids('Vodnikova'), [{ ...fix, network: 'wrong-graph' }])).toBeNull();
    expect(depotVia(i18n, net, tracked, ids('Vodnikova'), [])).toBeNull();
  });

  it('draws the turn as a quiet second line under the depot on the stop sheet row', () => {
    const html = departureRow(i18n, { tripId: 't', routeId: '17', routeName: 'ST', headsign: 'Spremište Trešnjevka', atMs: ROLLING_COPY_AT, live: false, minutes: null, depot: 'ST' }, () => 'tram', 'departure', ROLLING_COPY_AT, 'preko stajališta Tehnički muzej');
    expect(html).toContain('data-depot="ST"');
    expect(html).toContain('<span class="sada-dest">Spremište Trešnjevka<small class="sada-via">preko stajališta Tehnički muzej</small></span>');
  });

  it('counts under ST, never under the line it left', () => {
    const fleet = [v('a', '17', 0), st];
    expect([...countByRoute(fleet)]).toEqual([['17', 1], ['ST', 1]]);
    expect(vehiclesOnRoute(fleet, '17').map((x) => x.id)).toEqual(['a']);
    expect(runningRoutes(fleet, new Map([['17', 60]]), i18n).map((r) => [r.routeId, r.label, r.count])).toEqual([['17', '17', 1], ['ST', 'ST', 1]]);
  });
});
