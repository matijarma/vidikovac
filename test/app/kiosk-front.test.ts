// The front page's two budgeted models (kiosk/front.ts): the events card's
// order of fill and the exceptions card's order of exceptions. Pure: readers
// in, rows out. What the measured room actually is belongs to
// kiosk/invitation.ts and to the e2e; here it is a number.
import { describe, expect, it } from 'vitest';
import type { ModuleId, ModuleSnapshot } from '../../worker/feed/schema';
import type { ActiveVenue, LocatedEvent } from '../../shared/city/events';
import type { Place } from '../../shared/city/types';
import { createDefaultI18n } from '../../app/src/i18n/create-default-i18n';
import { eventCardRows, exceptionRows, prometPanel, tonightPanel, untilDay, type FrontInput } from '../../app/src/kiosk/front';
import { pairedMarkup } from '../../app/src/kiosk/paired';
import { kioskStrings } from '../../app/src/common/strings';
import hrCatalogue from '../../app/src/i18n/hr.json';
import enCatalogue from '../../app/src/i18n/en.json';

const NOW = Date.parse('2026-09-11T12:32:00Z'); // 14:32 in Zagreb, a Friday
const i18n = createDefaultI18n('hr');
const s = kioskStrings('hr');
const attr = { text: 'Izvor: test', url: 'https://example.test/', licence: 'Otvorena dozvola (NN 67/17)' };

type Item = ModuleSnapshot['items'][number];
function snap(module: ModuleId, items: Item[], status: ModuleSnapshot['status'] = 'live'): ModuleSnapshot {
  return { module, tier: 'open', status, fetchedAt: new Date(NOW - 30_000).toISOString(), sourceUpdatedAt: new Date(NOW - 40_000).toISOString(), attribution: attr, items };
}
function item(module: ModuleId, id: string, kind: Item['kind'], title: string, extra: Partial<Item> = {}): Item {
  return { id, module, kind, tier: 'open', title, ...extra };
}
/** A route summary row as zet-rt publishes it: the median the twin measured. */
function route(id: string, medianDelaySeconds: number): Item {
  return item('zet-rt', `route:${id}`, 'vehicle', id, { data: { routeId: id, routeShortName: id, medianDelaySeconds, vehicles: 4 } });
}
function input(modules: ModuleSnapshot[], extra: Partial<FrontInput> = {}): FrontInput {
  return { modules, stop: null, now: NOW, strings: s, i18n, locale: 'hr', lightweight: false, composition: 'wide', ...extra };
}

// --- the events card ----------------------------------------------------------

/** A culture event at a named venue, as the open sources publish it. */
function event(id: string, at: string, title: string, venueName = 'Etnografski muzej'): Item {
  return item('dogadanja', id, 'event', title, { at, dateBasis: 'event', data: { source: 'etnografski', precision: 'time', venue: venueName } });
}
const PLACE: Place = { id: 'emz', category: 'culture', name: 'Etnografski muzej', lon: 15.972, lat: 45.807, sourceId: 'culture', sourceRecord: 'emz' };
function activeVenue(place: Place, items: Item[]): ActiveVenue {
  const events = items.map((it): LocatedEvent => ({ key: it.id, item: it, venueIds: [place.id], location: 'verified', ongoing: false, sources: [it] }));
  return { place, events, count: events.length, ongoing: 0 };
}

describe('eventCardRows: the events card fills the room it measured', () => {
  const tonight = event('e1', '2026-09-11T17:00:00Z', 'Sa zida na zid');
  const rest = [
    event('e2', '2026-09-11T19:00:00Z', 'Tragovi pripadanja', 'Kino Europa'),
    event('e3', '2026-09-12T18:00:00Z', 'Memorijalna intervencija', 'Kino Europa'),
    event('e4', '2026-09-15T20:00:00Z', 'Intersonus', 'Kino Europa'),
  ];
  const dated = tonightPanel(input([snap('dogadanja', [tonight, ...rest])])).rows;

  it('one venue and three dated events fill a five-row budget as 1 + 3, and invent no fifth row', () => {
    const rows = eventCardRows([activeVenue(PLACE, [tonight])], dated, 5);
    expect(rows.map((row) => row.key)).toEqual(['emz', 'event:e2', 'event:e3', 'event:e4']);
    // The venue row leads with its own count and names what is on there.
    expect(rows[0]).toMatchObject({ lead: '1', title: 'Etnografski muzej', sub: 'Sa zida na zid' });
    // Each filled row carries its time, its title and its venue, nearest in time first.
    expect(rows[1]).toMatchObject({ lead: '21:00', title: 'Tragovi pripadanja' });
    expect(rows[1]!.sub).toContain('Kino Europa');
    expect(rows[2]!.day).toBe('sutra');
  });

  it('never says the same event twice: one a venue row stands for is not filled in again', () => {
    const rows = eventCardRows([activeVenue(PLACE, [tonight, rest[0]!])], dated, 5);
    expect(rows.map((row) => row.key)).toEqual(['emz', 'event:e3', 'event:e4']);
  });

  it('honours the budget exactly: the venues first, then the fill, and nothing half-shown', () => {
    expect(eventCardRows([activeVenue(PLACE, [tonight])], dated, 2).map((row) => row.key)).toEqual(['emz', 'event:e2']);
    expect(eventCardRows([activeVenue(PLACE, [tonight])], dated, 1).map((row) => row.key)).toEqual(['emz']);
    expect(eventCardRows([], dated, 2).map((row) => row.key)).toEqual(['event:e1', 'event:e2']);
  });
});

// --- the exceptions card ------------------------------------------------------

describe('prometPanel exceptions: what a rider would notice, and nothing else', () => {
  it('drops an outlier median: half an hour is where news stops and noise starts', () => {
    const { rows, more } = exceptionRows(input([snap('zet-rt', [route('281', -4_440), route('6', 240)])]));
    expect(rows.map((row) => row.title)).toEqual(['kasni 4 min']);
    expect(more).toBe(0);
  });

  it('counts a line as an exception only from three minutes: two is the timetable breathing', () => {
    const modules = [snap('zet-rt', [route('6', 120), route('11', -120), route('12', 180), route('13', -180)])];
    const { rows, more } = exceptionRows(input(modules));
    expect(rows.map((row) => row.key)).toEqual(['line:12', 'line:13']);
    expect(rows.map((row) => row.title)).toEqual(['kasni 3 min', 'rani 3 min']);
    // The ones under the threshold are not counted for the meta either.
    expect(more).toBe(0);
    expect(prometPanel(input(modules, { prometMode: 'exceptions', composition: 'compact' })).meta).toBe('');
    expect(prometPanel(input([snap('zet-rt', [route('6', 120)])], { prometMode: 'exceptions' })).note).toBe('Linije voze po voznom redu');
  });

  it("becomes a stop's board when a caller supplies its arrivals, with no note under it on the wall", () => {
    const modules = [snap('zet-rt', [route('6', 240)])];
    const supplied = [{ key: 'arrival:t1', leadMarkup: '<span>6</span>', title: 'Črnomerec' }];
    const panel = prometPanel(input(modules, { prometMode: 'exceptions', prometRows: supplied }));
    // The rows are the caller's, not the city's exceptions, and the kicker and
    // credit the card always had are untouched.
    expect(panel.rows).toEqual(supplied);
    // No note stands under the rows (companion brief §12 "Never"): each row's
    // colour and accessible word say tracked or timetable. The credit is the
    // source alone, never a fetch time.
    expect(panel.note).toBeUndefined();
    expect(panel.footMarkup).toBeUndefined();
    expect(panel.kicker).toBe(s.say.transit);
    expect(panel.credit).toBe('ZET');
    const stale = prometPanel(input([snap('zet-rt', [route('6', 240)], 'stale')], { prometMode: 'exceptions', prometRows: supplied }));
    expect(stale.credit).toBe('ZET · zastarjelo');
    // With no rows supplied the card is the city's exceptions, exactly as before.
    expect(prometPanel(input(modules, { prometMode: 'exceptions' })).rows.map((row) => row.title)).toEqual(['kasni 4 min']);
  });

  it('lets the board answer for itself: a dead vehicle feed never speaks under a live board', () => {
    const supplied = [{ key: 'a', leadMarkup: '<span>6</span>', title: 'Črnomerec', trail: '01:07' }];
    // The realtime module is down. Four good scheduled departures must not be
    // captioned "ZET trenutačno ne odgovara" -- they came off the timetable.
    const dead = [snap('zet-rt', [], 'down')];
    const live = prometPanel(input(dead, { prometMode: 'exceptions', prometRows: supplied, prometBoard: { status: 'live', total: 1, platforms: 1 } }));
    expect(live.note).toBeUndefined();
    // Without a board the same dead feed still says so: that is its own card.
    expect(prometPanel(input(dead, { prometMode: 'exceptions' })).note).toBe('ZET trenutačno ne odgovara.');
    // The board's own states, each said as itself.
    const empty = (status: 'down' | 'none' | 'stale' | 'live') =>
      prometPanel(input([snap('zet-rt', [route('6', 240)])], { prometMode: 'exceptions', prometRows: [], prometBoard: { status, total: 0, platforms: 1 } })).note;
    expect(empty('down')).toBe('Vozni red trenutačno nije dostupan.');
    expect(empty('none')).toBe('Učitavanje podataka ZET-a');
    expect(empty('stale')).toBe('Zastarjelo: izvor ne odgovara, stanje nije potvrđeno');
    expect(empty('live')).toBe('Nema najavljenih polazaka.');
  });

  it('captions a board with its own stop and counts the rows it had no room for', () => {
    const supplied = [{ key: 'a', leadMarkup: '<span>6</span>', title: 'Črnomerec', trail: '01:07' }];
    const stop = { id: '106_1', name: 'Trg bana J. Jelačića', lon: 15.977, lat: 45.813, routes: ['6'] };
    const panel = prometPanel(input([snap('zet-rt', [route('6', 240)])], {
      prometMode: 'exceptions', prometRows: supplied, stop, prometBoard: { status: 'live', total: 6, platforms: 2 },
    }));
    expect(panel.meta).toBe('Trg bana J. Jelačića · 2 perona');
    expect(panel.footMarkup).toContain('<p class="k-line-more k-row-more">prikazano 1 od 6</p>');
    // One platform is not worth saying; the whole board shown is not worth counting.
    const one = prometPanel(input([snap('zet-rt', [route('6', 240)])], {
      prometMode: 'exceptions', prometRows: supplied, stop, prometBoard: { status: 'live', total: 1, platforms: 1 },
    }));
    expect(one.meta).toBe('Trg bana J. Jelačića');
    expect(one.footMarkup).toBeUndefined();
  });

  it('orders late before early, trams before buses, then the largest first', () => {
    const modules = [snap('zet-rt', [
      route('109', 300), // a bus, late
      route('11', 200),  // a tram, late
      route('6', 900),   // a tram, later
      route('2', -300),  // a tram, early
    ])];
    const { rows } = exceptionRows(input(modules, { composition: 'portrait' }));
    expect(rows.map((row) => row.key)).toEqual(['line:6', 'line:11', 'line:109']);
    expect(rows.map((row) => row.tone)).toEqual(['late', 'late', 'late']);
  });

  it('puts a route the table has no type for after the buses, never before the trams', () => {
    const modules = [snap('zet-rt', [route('X9', 600), route('109', 300), route('6', 200)])];
    const { rows } = exceptionRows(input(modules, { composition: 'portrait' }));
    expect(rows.map((row) => row.key)).toEqual(['line:6', 'line:109', 'line:X9']);
  });

  // A screen standing at a stop, under a header that names it, was printing
  // two late buses that do not call there: it reads as the stop's own board
  // and it is not one. Its own lines come first; the count behind them is
  // still the city's, because a late line elsewhere is still news on a wall.
  it('puts the screen stop’s own lines first, and counts the rest of the city all the same', () => {
    const modules = [snap('zet-rt', [
      route('109', 900), // a bus, the latest in the city, but not this stop's
      route('6', 300),   // a tram this stop is on
      route('11', 200),  // a tram this stop is on, less late
      route('2', 600),   // a tram, later than both, but not this stop's
    ])];
    const stop = { id: '106_1', name: 'Trg bana J. Jelačića', lon: 15.97726, lat: 45.81286, routes: ['6', '11'] };
    const own = exceptionRows(input(modules, { stop, composition: 'portrait' }));
    expect(own.rows.map((row) => row.key)).toEqual(['line:6', 'line:11', 'line:2']);
    // Within the stop's own lines and within the rest, the city order is untouched.
    expect(own.more).toBe(1);
    expect(prometPanel(input(modules, { stop, prometMode: 'exceptions', composition: 'portrait' })).meta).toContain('+1 linija kasni');
    // With no stop configured the card is the city's, in the city's own order.
    const city = exceptionRows(input(modules, { composition: 'portrait' }));
    expect(city.rows.map((row) => row.key)).toEqual(['line:2', 'line:6', 'line:11']);
    expect(city.more).toBe(1);
    // A stop whose lines are all running to time does not push anything ahead of the news.
    const calm = { ...stop, routes: ['31', '32'] };
    expect(exceptionRows(input(modules, { stop: calm, composition: 'portrait' })).rows.map((row) => row.key)).toEqual(['line:2', 'line:6', 'line:11']);
  });

  it('caps the card per composition and counts the rest for the meta', () => {
    const modules = [snap('zet-rt', [route('6', 900), route('11', 600), route('12', 400), route('13', 200)])];
    expect(exceptionRows(input(modules)).rows).toHaveLength(3);
    expect(exceptionRows(input(modules)).more).toBe(1);
    expect(exceptionRows(input(modules, { composition: 'compact' })).rows).toHaveLength(2);
    expect(exceptionRows(input(modules, { composition: 'compact' })).more).toBe(2);
    const panel = prometPanel(input(modules, { prometMode: 'exceptions' }));
    expect(panel.meta).toContain('+1 linija kasni');
    expect(panel.note).toBeUndefined();
  });

  it('says the network runs to plan when nothing plausible is left', () => {
    const panel = prometPanel(input([snap('zet-rt', [route('281', -4_440), route('6', 10)])], { prometMode: 'exceptions' }));
    expect(panel.rows).toEqual([]);
    expect(panel.note).toBe('Linije voze po voznom redu');
  });
});

// --- multi-day events --------------------------------------------------------------

describe('a multi-day event says until when, never "cijeli dan" [O-53]', () => {
  /** A culture event with a precision and an end, as the open sources publish it. */
  function dated(id: string, at: string, precision: 'time' | 'day' | 'range', until?: string): Item {
    return item('dogadanja', id, 'event', `Događanje ${id}`, { at, until, dateBasis: 'event', data: { source: 'etnografski', precision, venue: 'Etnografski muzej' } });
  }
  const oneDay = dated('d1', '2026-09-11T00:00:00+02:00', 'day');
  const fair = dated('d2', '2026-09-11T00:00:00+02:00', 'day', '2026-09-25T23:59:00+02:00');
  const range = dated('r1', '2026-09-12T00:00:00+02:00', 'range', '2026-09-14T23:59:00+02:00');
  const festival = dated('t1', '2026-09-11T17:00:00Z', 'time', '2026-09-18T20:00:00Z');
  const exhibition = dated('o1', '2026-09-01T07:00:00Z', 'time', '2026-09-30T16:00:00Z');
  const lead = (rows: ReturnType<typeof tonightPanel>['rows'], id: string) => rows.find((row) => row.key === `event:${id}`);

  it('reads "do 25. 9." from events.untilDate, the day and the month on one line, and nothing for an end the same day', () => {
    expect(untilDay(fair, i18n)).toBe('do 25.\u00a09.');
    expect(untilDay(oneDay, i18n)).toBe('');
    expect(untilDay(dated('d3', '2026-09-11T00:00:00+02:00', 'day', '2026-09-11T23:59:00+02:00'), i18n)).toBe('');
    expect(untilDay(fair, createDefaultI18n('en'))).toBe('until 25.\u00a09.');
  });

  it('the paired Kultura panel: an all-day row that runs on leads with its end day, a single day keeps "cijeli dan", a clock stays a clock', () => {
    const rows = tonightPanel(input([snap('dogadanja', [oneDay, fair, range, festival, exhibition])])).rows;
    expect(lead(rows, 'd1')).toMatchObject({ lead: 'cijeli dan' });
    expect(lead(rows, 'd2')).toMatchObject({ lead: 'do 25.\u00a09.' });
    expect(lead(rows, 'r1')).toMatchObject({ lead: 'do 14.\u00a09.', day: 'sutra' });
    expect(lead(rows, 't1')).toMatchObject({ lead: '19:00' });
    // Begun on an earlier day: its start clock is not today's, so the row says when it closes.
    expect(lead(rows, 'o1')).toMatchObject({ lead: 'do 30.\u00a09.', day: 'u tijeku' });
  });

  it('the paired culture layer: today\'s and tomorrow\'s all-day rows say until when, a range has no midnight clock, a running one has no weekday', () => {
    const snapshots = { dogadanja: snap('dogadanja', [oneDay, fair, range, festival, exhibition, dated('r2', '2026-09-11T00:00:00+02:00', 'range', '2026-09-13T23:59:00+02:00')]) };
    const { main } = pairedMarkup({ layer: 'kultura', strings: s, i18n, locale: 'hr', snapshots, now: NOW, stop: null, selection: null, lightweight: false, size: 'wide' });
    const aside = (title: string) => main.match(new RegExp(`k-row-aside">([^<]*)</span>${title}<`))?.[1];
    expect(aside('Događanje d1')).toBe('cijeli dan');
    expect(aside('Događanje d2')).toBe('do 25.\u00a09.');
    expect(aside('Događanje r2')).toBe('do 13.\u00a09.');
    expect(aside('Događanje r1')).toBe('do 14.\u00a09.');
    expect(aside('Događanje o1')).toBe('do 30.\u00a09.');
    expect(main).not.toContain('00:00');
    expect(main).not.toMatch(/do (?:pon|uto|sri|čet|pet|sub|ned) /u);
  });

  it('keeps one "do {date}" in the catalogue: events.untilDate, no kiosk.paired twin', () => {
    expect(hrCatalogue.events.untilDate).toBe('do {date}');
    expect(enCatalogue.events.untilDate).toBe('until {date}');
    expect(hrCatalogue.kiosk.paired).not.toHaveProperty('ongoingUntil');
    expect(enCatalogue.kiosk.paired).not.toHaveProperty('ongoingUntil');
  });
});

describe('tonightPanel reads the City’s whole programme (R0)', () => {
  it('lists a kultura-zg item tonight once beside a dogadanja twin of the same title and start, and credits the shown sources', () => {
    const twin = event('d1', '2026-09-11T18:00:00Z', 'Noć u muzeju');
    const city = item('kultura-zg', 'kultura-zg:9', 'event', 'Noć u muzeju', { at: '2026-09-11T18:00:00Z', dateBasis: 'event', data: { source: 'kultura-zagreb', precision: 'time', venue: 'Etnografski muzej' } });
    const own = item('kultura-zg', 'kultura-zg:10', 'event', 'Koncert u parku', { at: '2026-09-11T19:00:00Z', dateBasis: 'event', data: { source: 'kultura-zagreb', precision: 'time', venue: 'Zrinjevac' } });
    const panel = tonightPanel(input([snap('dogadanja', [twin]), snap('kultura-zg', [city, own])]));
    expect(panel.rows.map((row) => row.key)).toEqual(['event:d1', 'event:kultura-zg:10']);
    expect(panel.credit).toBe('Etnografski muzej · Guru za kulturu');
    expect(panel.state).toBe('live');
    // dogadanja down: the City's calendar still answers, and the panel is live.
    const down = tonightPanel(input([snap('dogadanja', [], 'down'), snap('kultura-zg', [own])]));
    expect(down.rows.map((row) => row.key)).toEqual(['event:kultura-zg:10']);
    expect(down.state).toBe('live');
  });
});
