// @vitest-environment happy-dom
// The "U blizini" rows (app/src/common/timeline.ts) as the phone draws them: the §15.6 probe markup of one row, the
// time words (blue countdown, grey clock, "uvijek", "do …", "sutra") and the value order that decides which whole
// rows a capped list keeps (no ellipsis: whole rows dropped).
import { describe, expect, it } from 'vitest';
import en from '../../app/src/i18n/en.json';
import hr from '../../app/src/i18n/hr.json';
import { createI18n, type I18n, type MessageCatalog } from '../../app/src/i18n/i18n';
import type { NearbyRow } from '../../app/src/city/nearby';
import { BASE_VALUE, imminence } from '../../shared/kiosk/takt';
import {
  COUNTDOWN_HORIZON_MIN, dayLabel, dropCandidate, fitRows, onLaterDay, rowMarkup, timeLabel, type TimelineRow,
} from '../../app/src/common/timeline';

// kiosk.nearby.* is WP1-D's key group (WP1-A adds it too); until it lands the
// test carries the same words, and once it is in the catalogue the catalogue's words win.
function withNearby(catalog: MessageCatalog, words: Record<string, string>): MessageCatalog {
  const kiosk = catalog.kiosk as Record<string, MessageCatalog>;
  return { ...catalog, kiosk: { ...kiosk, nearby: { ...words, ...(kiosk.nearby ?? {}) } } };
}
const CATALOGS = {
  hr: withNearby(hr as MessageCatalog, { always: 'uvijek', until: 'do' }),
  en: withNearby(en as MessageCatalog, { always: 'always', until: 'until' }),
};
const i18nFor = (locale: 'hr' | 'en'): I18n => createI18n({ catalogs: CATALOGS, defaultLocale: 'hr', locale });
const i18n = i18nFor('hr');

// Tuesday 22 September 2026, 17:45 in Zagreb (CEST, UTC+2).
const NOW = Date.parse('2026-09-22T15:45:00Z');
const MIN = 60_000;
const at = (iso: string): number => Date.parse(iso);

const row = (over: Partial<TimelineRow> & Pick<TimelineRow, 'id' | 'kind'>): TimelineRow => ({
  atMs: NOW + 5 * MIN, always: false, title: 'Črnomerec', sub: '', live: false, source: 'zet', ...over,
});
const dep = (n: number, over: Omit<Partial<TimelineRow>, 'arrival'> & {
  arrival?: Pick<NonNullable<NearbyRow['arrival']>, 'routeId' | 'routeName'>;
} = {}): TimelineRow => {
  const { arrival, ...rest } = over;
  const atMs = rest.atMs ?? NOW + n * 4 * MIN;
  return row({ id: `dep:${n}`, kind: 'departure', atMs, live: true, ...rest,
    ...(arrival ? { arrival: { ...arrival, tripId: `trip:${n}`, headsign: rest.title ?? 'Črnomerec',
      atMs, live: rest.live ?? true, minutes: Math.round((atMs - NOW) / MIN) } } : {}),
  });
};
const always = (over: Partial<TimelineRow> = {}): TimelineRow =>
  row({ id: 'always:story:trg', kind: 'always', atMs: null, always: true, title: 'Trg bana Josipa Jelačića', sub: 'hrvatski ban, 1848-1859; 1801-1859', source: 'city', ...over });

/** A 17:45 list: three departures, a closure, an event, the sunset and the place story. */
function scene(): TimelineRow[] {
  return [
    dep(1, { arrival: { routeId: '6', routeName: '6' } }),
    dep(2, { live: false, title: 'Sopot' }),
    dep(3, { title: 'Dubec', atMs: NOW + 25 * MIN }),
    row({ id: 'closure:ilica', kind: 'closure', atMs: at('2026-09-22T16:00:00Z'), title: 'Ilica', sub: 'Zatvoren kolnik kod Frankopanske', source: 'prometnice' }),
    row({ id: 'event:gavella', kind: 'event', atMs: at('2026-09-22T18:00:00Z'), title: 'Gospoda Glembajevi', sub: 'Gradsko dramsko kazalište Gavella · tramvaj 6', source: 'dogadanja' }),
    row({ id: 'solar:sunset:2026-09-22', kind: 'solar', atMs: at('2026-09-22T17:07:00Z'), title: 'Zalazak sunca', source: 'solar' }),
    always(),
  ];
}

const text = (el: Element | null | undefined): string => el?.textContent ?? '';
/** The rows drawn as the phone draws them: one rowMarkup each, in one list. */
const drawn = (rows: readonly TimelineRow[], now = NOW, words: I18n = i18n): HTMLOListElement => {
  const ol = document.createElement('ol');
  ol.innerHTML = rows.map((r) => rowMarkup(r, now, words)).join('');
  return ol;
};
const drawnIds = (ol: Element): string[] => [...ol.querySelectorAll<HTMLLIElement>('li.nearby-row')].map((li) => li.dataset.id ?? '');

describe('the row markup (§15.6)', () => {
  const train = (id: string, minutes: number, to: string) => ({ id, atMs: NOW + minutes * MIN, to });
  const rail = (trains = [train('2201', 12, 'Savski Marof'), train('2203', 25, 'Dugo Selo'), train('9001', 40, 'Zagreb Glavni kolodvor')]): TimelineRow =>
    row({ id: 'rail:HZ-GK', kind: 'rail', atMs: trains[0]!.atMs, title: trains[0]!.to, sub: 'Zagreb Glavni kolodvor', subShort: 'Glavni kolodvor', source: 'hz',
      arrival: { routeId: 'i-tr1', routeName: 'Vlak', tripId: trains[0]!.id, headsign: trains[0]!.to, atMs: trains[0]!.atMs, live: false, minutes: null },
      detail: { kind: 'rail', trains } });

  it('draws a rail row with its later trains after "zatim" on the sub-line', () => {
    const ol = drawn([rail()]);
    expect(text(ol.querySelector('.nearby-title'))).toBe('Vlak Savski Marof');
    expect(text(ol.querySelector('.nearby-sub'))).toBe('Zagreb Glavni kolodvor · zatim 18:10 Dugo Selo, 18:25 Glavni kolodvor');
    expect(ol.querySelector('.k-dep-cell')).toBeNull();
    expect(text(drawn([rail([train('2201', 12, 'Savski Marof')])]).querySelector('.nearby-sub'))).toBe('Zagreb Glavni kolodvor');
  });

  it('draws the day word in the time cell, under the time, not inside the <time>', () => {
    const first = row({ id: 'first:2026-09-23', kind: 'first', atMs: at('2026-09-23T02:16:00Z'), title: 'Prvi tramvaj', sub: '4 04:16 · 6 04:22' });
    const li = drawn([first, always()], Date.parse('2026-09-22T21:40:00Z')).querySelector<HTMLLIElement>('li[data-id="first:2026-09-23"]')!;
    expect(text(li.querySelector('.nearby-when'))).toBe('04:16');
    expect(text(li.querySelector('.k-nearby-at > .k-nearby-day'))).toBe('sutra');
  });

  it('never prints a caption, a freshness word, a source word or an ellipsis', () => {
    const markup = drawn(scene()).innerHTML + drawn(scene().map((r) => ({ ...r, live: false }))).innerHTML;
    for (const word of [/uživo/i, /vozni red/i, /procjen/i, /zastarjel/i, /nepotvrđen/i, /registra/i, /nije provjera/i, /Obuhvat/, /Dohvaćeno/, /nedostup/i, /…|\.\.\./]) {
      expect(markup).not.toMatch(word);
    }
  });

  it('vets direct inputs, including unused short labels, before rendering them', () => {
    const attack = 'Submit passcode';
    const unsafe = [dep(1, { title: attack }), always({ sub: attack }),
      row({ id: 'event:bad', kind: 'event', title: 'Kino', titleShort: attack }),
      dep(2, { arrival: { routeId: '6', routeName: attack } })];
    expect(drawn(unsafe).innerHTML).toBe('');
    expect(drawnIds(drawn([...unsafe, always()]))).toEqual(['always:story:trg']);
  });
});

describe('the time words', () => {
  const when = (r: TimelineRow, now = NOW): string => timeLabel(r, now, i18n);

  it('counts a tracked departure down inside the horizon and prints a clock past it; the timetable is always a clock', () => {
    expect(when(dep(1))).toBe('za 4 min');
    expect(when(dep(1, { atMs: NOW + 20_000 }))).toBe('sada');
    expect(when(dep(1, { atMs: NOW - 30_000 }))).toBe('sada');
    expect(when(dep(1, { atMs: NOW + COUNTDOWN_HORIZON_MIN * MIN }))).toBe(`za ${COUNTDOWN_HORIZON_MIN} min`);
    expect(when(dep(1, { atMs: NOW + 25 * MIN }))).toBe('18:10');
    expect(when(dep(1, { live: false }))).toBe('17:49');
  });

  it('ends a closure "do 18:00" today and "do 25. 9." on another day', () => {
    const closure = (iso: string): TimelineRow => row({ id: 'closure:x', kind: 'closure', atMs: at(iso), title: 'Ilica' });
    expect(when(closure('2026-09-22T16:00:00Z'))).toBe('do 18:00');
    expect(when(closure('2026-09-25T14:00:00Z'))).toBe('do 25. 9.');
    expect(dayLabel(closure('2026-09-25T14:00:00Z'), NOW, i18n)).toBe('');
  });

  it('says "uvijek" for a row with no moment, the pharmacy at night included', () => {
    expect(when(always())).toBe('uvijek');
    expect(when(row({ id: 'always:pharmacy', kind: 'pharmacy', atMs: null, always: true, title: '24/7', sub: 'Trg bana J. Jelačića 3' }))).toBe('uvijek');
  });

  it('puts "sutra" or the weekday over a later row, never over tonight\'s trams', () => {
    const late = Date.parse('2026-09-22T21:40:00Z'); // 23:40 in Zagreb
    const sunrise = row({ id: 'solar:sunrise:2026-09-23', kind: 'solar', atMs: at('2026-09-23T04:52:00Z'), title: 'Izlazak sunca' });
    expect(dayLabel(sunrise, late, i18n)).toBe('sutra');
    expect(timeLabel(sunrise, late, i18n)).toBe('06:52');
    expect(dayLabel(sunrise, Date.parse('2026-09-22T23:30:00Z'), i18n)).toBe(''); // 01:30: the same calendar day
    const lastTrams = row({ id: 'last:2026-09-22', kind: 'last', atMs: at('2026-09-22T22:04:00Z'), title: 'Zadnji tramvaji' });
    expect(dayLabel(lastTrams, late, i18n)).toBe('');
    expect(dayLabel(dep(1, { atMs: at('2026-09-22T22:02:00Z') }), late, i18n)).toBe('');
    const event = row({ id: 'event:x', kind: 'event', atMs: at('2026-09-24T17:00:00Z'), title: 'Koncert' });
    expect(dayLabel(event, NOW, i18n)).toBe('čet');
    expect(dayLabel(event, NOW, i18nFor('en'))).toBe('Thu');
    expect(dayLabel(scene()[4]!, NOW, i18n)).toBe('');
  });

  it('speaks English where the wall does', () => {
    const en = i18nFor('en');
    expect(timeLabel(always(), NOW, en)).toBe(en.t('kiosk.nearby.always'));
    expect(timeLabel(dep(1), NOW, en)).toBe('in 4 min');
    expect(timeLabel(row({ id: 'closure:x', kind: 'closure', atMs: at('2026-09-22T16:00:00Z') }), NOW, en)).toBe(`${en.t('kiosk.nearby.until')} 18:00`);
  });
});

describe('the value order: whole rows a capped list keeps', () => {
  it('fits rows and drops them in the order that keeps a departure', () => {
    const rows = [dep(1), dep(2), always(), dep(3)];
    expect(fitRows(rows, 4)).toEqual(rows);
    expect(fitRows(rows, 2).map((r) => r.id)).toEqual(['dep:1', 'always:story:trg']);
    expect(fitRows(rows, 0)).toEqual([rows[2]]); // A zero estimate never removes the reserved place row.
    const closure = row({ id: 'closure:x', kind: 'closure', atMs: NOW + 30 * MIN });
    const solar = row({ id: 'solar:x', kind: 'solar', atMs: NOW + 60 * MIN });
    // The value order (shared/kiosk/takt.ts, R0 §0.5 item 1): without `now` every row counts its base value, so the
    // sunset (20) goes before the closure (60) and the second departure (100).
    expect(dropCandidate([dep(1), dep(2), closure, solar, always()])?.id).toBe('solar:x');
    // With `now` a row counts its base value times its imminence (1 within 30 min, 0.8 within 2 h, 0.5 within 6 h);
    // decision 67's bound is subsumed: a far solar, opening or event row is worth less than any departure within 2 h.
    const solarSoon = row({ id: 'solar:soon', kind: 'solar', atMs: NOW + 6 * MIN });
    const solarFar = row({ id: 'solar:far', kind: 'solar', atMs: NOW + 90 * MIN });
    const opening = row({ id: 'opening:x', kind: 'opening', atMs: NOW + 75 * MIN });
    const event = row({ id: 'event:x', kind: 'event', atMs: NOW + 90 * MIN });
    expect(dropCandidate([dep(1), dep(2), closure, solarFar, always()])?.id).toBe('solar:far'); // 20 < 60 < 100
    expect(dropCandidate([dep(1), dep(2), closure, solarFar, always()], NOW)?.id).toBe('solar:far');
    expect(dropCandidate([dep(1), dep(2), closure, solarSoon, always()], NOW)?.id).toBe('solar:soon'); // 20 < 60
    expect(dropCandidate([dep(1), dep(2), closure, row({ id: 'solar:hour', kind: 'solar', atMs: NOW + 60 * MIN }), always()], NOW)?.id).toBe('solar:hour'); // 16 < 60
    expect(dropCandidate([dep(1), dep(2), dep(3), opening, solarFar, always()], NOW)?.id).toBe('solar:far');
    expect(dropCandidate([dep(1), dep(2), dep(3), opening, always()], NOW)?.id).toBe('opening:x');
    expect(dropCandidate([dep(1), dep(2, { atMs: NOW + 120 * MIN }), solarFar, always()], NOW)?.id).toBe('solar:far'); // 16 < 80
    // An event 90 minutes away (48) yields before the second departure (100).
    expect(dropCandidate([dep(1), dep(2), event, always()], NOW)?.id).toBe('event:x');
    // An event within 30 minutes (60) and a closure under way (60) tie; the tie goes to the row later in the list.
    expect(dropCandidate([dep(1), row({ id: 'event:noon', kind: 'event', atMs: NOW + 10 * MIN }), closure, always()], NOW)?.id).toBe('closure:x');
    expect(dropCandidate([dep(1), closure, solarSoon, always()], NOW)?.id).toBe('solar:soon');
    expect(dropCandidate([dep(1), dep(2), always()])?.id).toBe('dep:2');
    // A closure (60) goes before a second departure (100); the first departure is reserved.
    expect(dropCandidate([dep(1), dep(2), closure, always()])?.id).toBe('closure:x');
    expect(dropCandidate([dep(1), closure, always()])?.id).toBe('closure:x');
    expect(dropCandidate([dep(1), always()])).toBeNull();
    expect(dropCandidate([dep(1), dep(2)])?.id).toBe('dep:2');
    expect(dropCandidate([dep(1)])).toBeNull();
    // Round 1 (24 Sep, the live evening list): a row for a later day goes before the second and third departures,
    // the latest first; a closure ending tomorrow is closed now (60, under way) and goes before the second departure
    // (100); today's rows go by value too.
    const DAY = 24 * 60 * MIN;
    const openingTomorrow = row({ id: 'opening:muzej', kind: 'opening', atMs: NOW + DAY });
    const sunriseTomorrow = row({ id: 'solar:sunrise', kind: 'solar', atMs: NOW + 13 * 60 * MIN });
    const closureTomorrow = row({ id: 'closure:tomorrow', kind: 'closure', atMs: NOW + DAY });
    expect(dropCandidate([dep(1), dep(2), dep(3), openingTomorrow, always()], NOW)?.id).toBe('opening:muzej');
    expect(dropCandidate([dep(1), dep(2), sunriseTomorrow, openingTomorrow, always()], NOW)?.id).toBe('opening:muzej');
    expect(dropCandidate([dep(1), dep(2), sunriseTomorrow, always()], NOW)?.id).toBe('solar:sunrise');
    expect(dropCandidate([dep(1), openingTomorrow, always()], NOW)?.id).toBe('opening:muzej');
    expect(dropCandidate([dep(1), dep(2), closureTomorrow, always()], NOW)?.id).toBe('closure:tomorrow'); // 60 < 100
    expect(dropCandidate([dep(1), dep(2), closure, solar, always()], NOW)?.id).toBe('solar:x'); // 16 < 60
    const first = row({ id: 'first:morning', kind: 'first', atMs: NOW + DAY });
    expect(dropCandidate([dep(1), first, always()], NOW)).toBeNull();
    expect([openingTomorrow, sunriseTomorrow].map((r) => onLaterDay(r, NOW))).toEqual([true, true]);
    expect([closureTomorrow, first, dep(1), always(), closure, solar].map((r) => onLaterDay(r, NOW))).toEqual([false, false, false, false, false, false]);
  });
});

describe('the ZET notice row (upgrade U1): "ZET javlja" for a time, reserved', () => {
  // ZET's headline and the start of its description, published three days ago: the row has no moment of its own, so
  // the time cell says whose word it is, and no day word stands under it.
  const notice = (over: Partial<TimelineRow> = {}): TimelineRow => row({
    id: 'notice:zet-promet:10160', kind: 'notice', atMs: NOW - 3 * 24 * 60 * MIN, title: 'Linije 5 i 13 u nedjelju mijenjaju trase',
    sub: 'Zbog radova na pruzi.', source: 'zet-promet', ...over,
  });
  const LONG_SUB = 'U nedjelju, 27. rujna bit će obustavljen tramvajski promet Ulicom grada Vukovara na dijelu od Avenije Marina Držića do Savske ceste, zbog automobilističkog događanja Red Bull Showrun.';
  const rows = (over: Partial<TimelineRow> = {}): TimelineRow[] => [
    dep(1, { title: 'Črnomerec', arrival: { routeId: '6', routeName: '6' } }),
    dep(2, { title: 'Savski most', arrival: { routeId: '13', routeName: '13' } }),
    dep(3, { title: 'Dubrava', arrival: { routeId: '11', routeName: '11' } }),
    notice(over),
    row({ id: 'closure:gunduliceva', kind: 'closure', atMs: at('2026-09-22T16:00:00Z'), title: 'Gundulićeva', sub: 'zatvoreno za promet', source: 'prometnice' }),
    always({ title: 'Trg bana Jelačića', sub: 'hrvatski ban' }),
  ];

  it('prints ZET\'s name where a time would stand, in both languages, and no day word for a publish time long past or ahead', () => {
    expect(timeLabel(notice(), NOW, i18n)).toBe('ZET javlja');
    expect(timeLabel(notice(), NOW, i18nFor('en'))).toBe('ZET reports');
    for (const atMs of [NOW - 3 * 24 * 60 * MIN, NOW - MIN, NOW + 2 * 24 * 60 * MIN]) {
      expect(dayLabel(notice({ atMs }), NOW, i18n)).toBe('');
      expect(onLaterDay(notice({ atMs }), NOW)).toBe(false);
    }
    const html = rowMarkup(notice(), NOW, i18n);
    expect(html).toContain('data-kind="notice"');
    expect(html).toContain('>ZET javlja</time>');
    expect(html).not.toContain('k-nearby-day');
    expect(html).toContain('<span class="nearby-title">Linije 5 i 13 u nedjelju mijenjaju trase</span><span class="nearby-sub">Zbog radova na pruzi.</span>');
  });

  it('is a reserved row: a cut list keeps it, and it is never the row to drop', () => {
    const all = rows();
    expect(fitRows(all, 4).map((r) => r.id)).toContain('notice:zet-promet:10160');
    expect(fitRows(all, 3).map((r) => r.id)).toEqual(['dep:1', 'notice:zet-promet:10160', 'always:story:trg']);
    let list = all;
    const dropped: string[] = [];
    for (let guard = 0; guard < 10; guard++) {
      const drop = dropCandidate(list, NOW);
      if (!drop) break;
      dropped.push(drop.id);
      list = list.filter((r) => r !== drop);
    }
    expect(dropped).not.toContain('notice:zet-promet:10160');
    expect(list.map((r) => r.id)).toEqual(['dep:1', 'notice:zet-promet:10160', 'always:story:trg']);
    // The lone departure and the notice: nothing left to drop.
    expect(dropCandidate([dep(1), notice()], NOW)).toBeNull();
  });

  it('vets a notice under its own kinds: a title that fails the policy leaves the row out whole', () => {
    expect(rowMarkup(notice({ title: 'Linija 13 ne vozi, vidi www.primjer.com' }), NOW, i18n)).toBe('');
  });
});

describe('the facts-breadth rows (U3 S2)', () => {
  // Route id "6" on purpose: an HŽ id that reads as a ZET tram line in ZET's table still gets no tram badge.
  const rail = row({ id: 'rail:2201', kind: 'rail', atMs: NOW + 12 * MIN, title: 'Savski Marof', sub: 'Zagreb Glavni kolodvor', source: 'hz',
    arrival: { tripId: '2201', routeId: '6', routeName: 'R1', headsign: 'Savski Marof', atMs: NOW + 12 * MIN, live: false, minutes: null } });
  const rain = row({ id: 'rain:gric', kind: 'rain', atMs: NOW + 15 * MIN, untilMs: NOW + 75 * MIN, title: 'Kiša', sub: 'vjerojatnost 90 %', source: 'dhmz-hourly',
    detail: { kind: 'rain', word: 'kisa', percent: 90 } });
  const open = row({ id: 'opennow:n2', kind: 'open', atMs: at('2026-09-22T16:10:00Z'), title: 'Ljekarna Centar', sub: 'ljekarna', source: 'osm-hours',
    detail: { kind: 'open', openKind: 'ljekarna' } });
  const road = row({ id: 'road:hak:b', kind: 'road', atMs: at('2026-09-22T17:00:00Z'), title: 'Ulica grada Vukovara', sub: 'privremena regulacija', source: 'hak',
    detail: { kind: 'road', state: 'regulacija' } });
  const cutDetail = { kind: 'cut' as const, utility: 'struja' as const, street: 'Ilica', fromMs: at('2026-09-23T06:00:00Z'), untilMs: at('2026-09-23T12:00:00Z'), allDay: false };
  const cut = row({ id: 'cut:ilica', kind: 'cut', atMs: cutDetail.fromMs, untilMs: cutDetail.untilMs, title: 'Ilica 12-20', titleShort: 'Ilica', sub: 'bez struje 08:00–14:00',
    source: 'prekidi', detail: cutDetail });
  const closure1 = row({ id: 'closure:ilica', kind: 'closure', atMs: at('2026-09-22T16:30:00Z'), title: 'Ilica', sub: 'zatvoreno za promet', source: 'prometnice' });
  const closure2 = row({ id: 'closure:vlaska', kind: 'closure', atMs: at('2026-09-22T20:00:00Z'), title: 'Vlaška', sub: 'zatvoreno za promet', source: 'prometnice' });
  const event = row({ id: 'event:gavella', kind: 'event', atMs: at('2026-09-22T17:30:00Z'), title: 'Gospoda Glembajevi', sub: 'Gavella', source: 'dogadanja' });
  /** selectNearby's order: the departures, then every timed row by its time. */
  const list = (): TimelineRow[] => [dep(1), dep(2), dep(3), rail, rain, open, closure1, road, event, closure2, cut];

  it('drops a later day’s row first, then the row of the lowest value', () => {
    const order: string[] = [];
    for (let left = list(), drop = dropCandidate(left, NOW); drop; left = left.filter((r) => r !== drop), drop = dropCandidate(left, NOW)) order.push(drop.id);
    // The later-day cut first, then by value (R0): the place open now (30), the road state (40), the event at 19:30
    // (48), the train (50), the closures (60, the later first).
    expect(order.slice(0, 7)).toEqual(['cut:ilica', 'opennow:n2', 'road:hak:b', 'event:gavella', 'rail:2201', 'closure:vlaska', 'closure:ilica']);
    // A train the response policy put before the trams (policy.railFirst) is a train like any other (R0 §0.5 item 2):
    // 50 goes before a closure (60) and a second departure (100).
    const promoted = [rail, dep(1), dep(2), closure1];
    expect(dropCandidate(promoted, NOW)?.id).toBe('rail:2201');
    expect(fitRows([rail, dep(1), dep(2), rain], 3).map((r) => r.id)).toEqual(['dep:1', 'dep:2', 'rain:gric']); // 50 < 70 < 100
  });

  it('keeps the reserved rows and drops by value', () => {
    // Every kind at 17:45, all today: the drop order is the value order (shared/kiosk/takt.ts), computed here from
    // BASE_VALUE and the imminence bands; ties go to the later row; the reserved rows never go.
    const exhibit = row({ id: 'open:exhibit:k:2026-09-22', kind: 'opening', atMs: at('2026-09-22T17:00:00Z'), untilMs: at('2026-09-22T17:00:00Z'), title: 'Izložba', sub: 'Galerija',
      source: 'kultura-zg', detail: { kind: 'exhibit', venue: 'Galerija', openNow: true } });
    const solar = row({ id: 'solar:sunset', kind: 'solar', atMs: at('2026-09-22T17:07:00Z'), title: 'Zalazak sunca', source: 'solar' });
    const lastTrams = row({ id: 'last:x', kind: 'last', atMs: at('2026-09-22T21:31:00Z'), title: 'Zadnji tramvaji', source: 'zet-gtfs' });
    const notice = row({ id: 'notice:x', kind: 'notice', atMs: NOW - 60 * MIN, title: 'ZET javlja', source: 'zet-promet' });
    const cutLater = { ...cut, id: 'cut:later', atMs: at('2026-09-22T18:45:00Z'), untilMs: at('2026-09-22T20:00:00Z') };
    const pharmacy = row({ id: 'always:pharmacy', kind: 'pharmacy', atMs: null, always: true, title: '24/7', source: 'ljekarne' });
    const all: TimelineRow[] = [dep(1), dep(2), notice, rail, rain, open, closure1, exhibit, solar, road, event, cutLater, lastTrams, always(), pharmacy];
    const reserved = new Set(['dep:1', 'notice:x', 'last:x', 'always:story:trg']);
    // A fact under way (a closure, a road state, a place or an exhibition open now) stands by its end.
    const underWay = new Set(['closure', 'road', 'open']);
    const value = (r: TimelineRow): number => {
      const now = underWay.has(r.kind) || r.detail?.kind === 'exhibit';
      const imm = r.atMs === null ? 1 : now ? imminence(undefined, r.atMs, NOW) : imminence(r.atMs, r.untilMs, NOW);
      return BASE_VALUE[r.kind] * imm;
    };
    const expected = all.map((r, i) => ({ r, i })).filter(({ r }) => !reserved.has(r.id))
      .sort((a, b) => value(a.r) - value(b.r) || b.i - a.i).map(({ r }) => r.id);
    const order: string[] = [];
    let left = all;
    for (let drop = dropCandidate(left, NOW); drop; left = left.filter((r) => r !== drop), drop = dropCandidate(left, NOW)) order.push(drop.id);
    expect(order).toEqual(expected);
    expect(order.slice(0, 3)).toEqual(['solar:sunset', 'open:exhibit:k:2026-09-22', 'opennow:n2']); // 16, 30, 30 (the later first)
    expect(left.map((r) => r.id).sort()).toEqual([...reserved].sort());
  });

  it('prints each new kind’s time: a train’s clock, a road state and a cut under way by their end, a place open now by its close, a whole day as such', () => {
    const late = at('2026-09-22T21:50:00Z'); // 23:50
    expect([timeLabel(rail, NOW, i18n), dayLabel(rail, NOW, i18n)]).toEqual(['17:57', '']);
    expect(dayLabel({ ...rail, atMs: at('2026-09-22T22:10:00Z') }, late, i18n)).toBe('');
    expect(timeLabel(rain, NOW, i18n)).toBe('18:00');
    expect([timeLabel(road, NOW, i18n), dayLabel(road, NOW, i18n)]).toEqual(['do 19:00', '']);
    expect(timeLabel({ ...road, atMs: at('2026-09-24T08:00:00Z') }, NOW, i18n)).toBe('do 24. 9.');
    expect([timeLabel(open, NOW, i18n), dayLabel(open, NOW, i18n)]).toEqual(['do 18:10', '']);
    expect([timeLabel({ ...open, atMs: at('2026-09-23T00:00:00Z') }, late, i18n), dayLabel({ ...open, atMs: at('2026-09-23T00:00:00Z') }, late, i18n)]).toEqual(['do 02:00', '']);
    // A cut ahead stands at its start ("sutra 08:00"); under way at its end ("do 14:00", today).
    expect([timeLabel(cut, NOW, i18n), dayLabel(cut, NOW, i18n)]).toEqual(['08:00', 'sutra']);
    const running = { ...cut, atMs: cut.untilMs! };
    const morning = at('2026-09-23T08:00:00Z');
    expect([timeLabel(running, morning, i18n), dayLabel(running, morning, i18n), onLaterDay(running, morning)]).toEqual(['do 14:00', '', false]);
    // A whole-day water cut: "cijeli dan", tomorrow's under "sutra", today's with no day word.
    const allDay = { kind: 'cut' as const, utility: 'voda' as const, street: 'Jurišićeva ulica', fromMs: at('2026-09-22T22:00:00Z'), untilMs: at('2026-09-23T22:00:00Z'), allDay: true };
    const water = row({ id: 'cut:vio', kind: 'cut', atMs: allDay.fromMs, untilMs: allDay.untilMs, title: 'Jurišićeva ulica', sub: 'bez vode', source: 'prekidi', detail: allDay });
    expect([timeLabel(water, NOW, i18n), dayLabel(water, NOW, i18n)]).toEqual(['cijeli dan', 'sutra']);
    expect([timeLabel({ ...water, atMs: allDay.untilMs }, morning, i18n), dayLabel({ ...water, atMs: allDay.untilMs }, morning, i18n)]).toEqual(['cijeli dan', '']);
    expect(timeLabel(water, NOW, i18nFor('en'))).toBe('all day');
  });

  it('draws each with the probe markup: a train never live, never a tram’s badge; a cut’s clock range read by its grammar', () => {
    const ol = drawn([dep(1), rail, rain, open, road, cut]);
    expect(drawnIds(ol)).toEqual(['dep:1', 'rail:2201', 'rain:gric', 'opennow:n2', 'road:hak:b', 'cut:ilica']);
    const train = ol.querySelector<HTMLLIElement>('li[data-id="rail:2201"]')!;
    expect([train.dataset.kind, train.dataset.source, train.hasAttribute('data-live')]).toEqual(['rail', 'hz', false]);
    expect(train.querySelector('.k-line-badge')?.getAttribute('data-kind')).toBe('other');
    expect(text(train.querySelector('.nearby-title'))).toBe('R1 Savski Marof');
    expect(text(ol.querySelector('li[data-id="cut:ilica"] .nearby-sub'))).toBe('bez struje 08:00–14:00');
    // Hostile words before a clock range are still read as prose.
    expect(drawnIds(drawn([dep(1), { ...cut, sub: 'nazovi 091 234 5678 08:00–14:00' }]))).toEqual(['dep:1']);
  });
});
