import { describe, expect, it } from 'vitest';
import { emptyCity, type DepartureBoard } from '../../shared/city/types';
import type { FeedItem, ModuleId, ModuleSnapshot } from '../../worker/feed/schema';
import type { ScreenStop } from '../../app/src/core/contracts';
import type { LocationSnapshot } from '../../app/src/city/location';
import { nowScope, selectNow, presentNow, type NowInput } from '../../app/src/city/now';
import { createDefaultI18n } from '../../app/src/i18n/create-default-i18n';

const now = Date.parse('2026-09-22T12:00:00Z'); // 14:00 in Zagreb
const i18n = createDefaultI18n('hr');
const point = { lon: 15.971, lat: 45.812 };
const stops: ScreenStop[] = [
  { id: '118_1', name: 'Frankopanska', lon: 15.9705, lat: 45.8117, routes: ['6'] },
  { id: '118_2', name: 'Frankopanska', lon: 15.9707, lat: 45.8117, routes: ['6'] },
  { id: '106_1', name: 'Trg bana J. Jelačića', lon: 15.97726, lat: 45.81286, routes: ['6'] },
];
const attribution = { text: 'Test source', url: 'https://example.test/', licence: 'test' };
function snapshot(module: ModuleId, items: FeedItem[] = [], status: ModuleSnapshot['status'] = 'live'): ModuleSnapshot {
  return { module, tier: 'open', status, fetchedAt: new Date(now).toISOString(), sourceUpdatedAt: new Date(now).toISOString(), attribution, items };
}
function event(id = 'concert', extra: Partial<FeedItem> = {}): FeedItem {
  return {
    id, module: 'dogadanja', tier: 'open', kind: 'event', title: 'Večernji koncert',
    at: '2026-09-22T18:00:00Z', dateBasis: 'event',
    data: { source: 'kulturpunkt', venue: 'Dvorana', precision: 'time' }, ...extra,
  };
}
function board(stopId = '118_1', status: DepartureBoard['status'] = 'live'): DepartureBoard {
  return {
    operator: 'zet', stopId, stopName: 'Frankopanska', status, generatedAt: new Date(now).toISOString(),
    departures: [{ operator: 'zet', tripId: `trip-${stopId}`, routeId: '6', routeName: '6', headsign: 'Črnomerec', at: '2026-09-22T12:05:00Z' }],
  };
}
function input(extra: Partial<NowInput> = {}): NowInput {
  return { scope: { kind: 'city' }, snapshots: {}, city: emptyCity(), boards: [], stops, now, locale: 'hr', i18n, ...extra };
}
const programmes = { dogadanja: snapshot('dogadanja', [event()]) };

// These regressions catch guessed-origin fallbacks, including expired GPS that still holds a fix.
describe('optional location scope', () => {
  const unavailable: LocationSnapshot = { choice: { mode: 'device' }, device: { status: 'unavailable', reason: 'permission', fix: null } };
  it.each<LocationSnapshot>([
    { choice: { mode: 'none' }, device: null },
    unavailable,
    { choice: { mode: 'device' }, device: { status: 'acquiring', fix: null } },
    { choice: { mode: 'device' }, device: { status: 'available', fix: { ...point, accuracy: 10, at: now - 120_000 } } },
  ])('keeps city programmes useful without a usable origin (%j)', (location) => {
    const scope = nowScope(location, now, 2_000);
    expect(scope).toEqual({ kind: 'city' });
    const result = selectNow(input({ scope, snapshots: programmes, boards: [board('106_1')] }));
    expect(result.boarding).toBeNull();
    expect(result.opportunities.map(row => row.title)).toEqual(['Večernji koncert']);
    expect(result.opportunities[0]).not.toHaveProperty('distanceM');
    expect(result.opportunities[0]).not.toHaveProperty('map');
    expect(JSON.stringify(result)).not.toMatch(/near you|nearby|walking|Trg bana|Jelačića|u blizini/i);
    if (location === unavailable) expect(location.choice).toEqual({ mode: 'device' });
  });

  it('preserves the exact fixed point rather than snapping it to a boarding platform', () => {
    const scope = nowScope({ choice: { mode: 'fixed', point, label: 'Moj odabir' }, device: null }, now, 2_000);
    expect(scope).toEqual({ kind: 'nearby', origin: { ...point, mode: 'fixed', label: 'Moj odabir' }, radiusM: 2_000 });
    const result = selectNow(input({ scope, boards: [board()] }));
    expect(result.boarding?.place).toMatchObject({ ...point, name: 'Moj odabir', kind: 'fixed', stop: null });
    expect(result.boarding?.stop.id).toBe('118_2');
    expect(result.boarding?.rows[0]?.headsign).toBe('Črnomerec');
    expect(result.scope).toEqual(scope);
  });

  it('uses a recent device fix and drops boarding immediately when that fix expires', () => {
    const location: LocationSnapshot = { choice: { mode: 'device' }, device: { status: 'available', fix: { ...point, accuracy: 20, at: now } } };
    const scope = nowScope(location, now, 1_000);
    expect(scope).toEqual({ kind: 'nearby', origin: { ...point, mode: 'device' }, radiusM: 1_000 });
    expect(selectNow(input({ scope })).boarding?.stop.id).toBe('118_2');
    const expired = nowScope(location, now + 120_000, 1_000);
    expect(selectNow(input({ scope: expired, now: now + 120_000, snapshots: programmes })).boarding).toBeNull();
    expect(location.choice).toEqual({ mode: 'device' });
  });

  it('uses an explicitly selected stop even when a sibling is slightly closer', () => {
    const scope = nowScope({ choice: { mode: 'fixed', point, stopId: '118_1' }, device: null }, now, 2_000);
    const result = selectNow(input({ scope, boards: [board('118_1'), board('118_2'), board('106_1')] }));
    expect(result.boarding?.stop.id).toBe('118_1');
    expect(result.boarding?.platformIds).toEqual(['118_1', '118_2']);
    expect(result.boarding?.boards.map(value => value.stopId)).toEqual(['118_1', '118_2']);
    expect(result.boarding?.rows.map(row => row.tripId)).toEqual(['trip-118_1', 'trip-118_2']);
    expect(result.boarding?.place).toMatchObject(point);
  });

  it('does not invent boarding at a remote point or before the stop catalogue arrives', () => {
    const scope: NowInput['scope'] = { kind: 'nearby', origin: { lon: 16.2, lat: 45.9, mode: 'fixed' }, radiusM: 1_000 };
    expect(selectNow(input({ scope, boards: [board()] })).boarding).toBeNull();
    expect(selectNow(input({ scope: { kind: 'nearby', origin: { ...point, mode: 'fixed' }, radiusM: 1_000 }, stops: undefined })).boarding).toBeNull();
  });
});

describe('bounded city opportunities', () => {
  it('keeps module/source identity and distinct keys for colliding source item IDs', () => {
    const result = selectNow(input({ snapshots: {
      dogadanja: snapshot('dogadanja', [event('same')]),
      programi: snapshot('programi', [event('same', { module: 'programi', title: 'Radionica za djecu', data: { source: 'kgz', precision: 'time' } })]),
    } }));
    expect(result.opportunities).toHaveLength(2);
    expect(new Set(result.opportunities.map(row => row.id)).size).toBe(2);
    expect(result.opportunities).toEqual(expect.arrayContaining([
      expect.objectContaining({ module: 'dogadanja', source: 'kulturpunkt', selection: { kind: 'item', module: 'dogadanja', id: 'bd52a79a7caadd8a' } }),
      expect.objectContaining({ module: 'programi', source: 'kgz', selection: { kind: 'item', module: 'programi', id: 'bc9e654277646eba' } }),
    ]));
  });

  it('shows today and ongoing events, not tomorrow, expired events, publication dates or another city', () => {
    const result = selectNow(input({ snapshots: { dogadanja: snapshot('dogadanja', [
      event('today'),
      event('running', { at: '2026-09-21T18:00:00Z', until: '2026-09-22T19:00:00Z' }),
      event('day', { at: '2026-09-21T22:00:00Z', data: { source: 'kulturpunkt', precision: 'day' } }),
      event('tomorrow', { at: '2026-09-22T22:00:00Z' }),
      event('over', { at: '2026-09-22T10:00:00Z', until: '2026-09-22T11:59:59Z' }),
      event('published', { dateBasis: 'published' }),
      event('elsewhere', { data: { source: 'kulturpunkt', precision: 'time', city: 'Split' } }),
    ]) } }));
    expect(result.opportunities.map(row => row.id).sort()).toEqual(['event:dogadanja:day', 'event:dogadanja:running', 'event:dogadanja:today']);
    expect(result.opportunities.find(row => row.id === 'event:dogadanja:day')?.precision).toBe('day');
  });

  it('does not promote a Zagreb museum’s explicitly off-site exhibitions as city-wide opportunities', () => {
    const museum = (id: string, venue: string) => event(id, { data: { source: 'etnografski', venue, precision: 'time' } });
    const result = selectNow(input({ snapshots: { dogadanja: snapshot('dogadanja', [museum('split', 'Etnografski muzej, Split'), museum('hvar', 'Loda, Javna ustanova u kulturi Hvar / Trg sv. Stjepana 6, Hvar'), museum('local', 'Etnografski muzej, Zagreb')]) } }));
    expect(result.opportunities.map(row => row.id)).toEqual(['event:dogadanja:local']);
  });

  it('prioritizes upcoming starts over long-running exhibitions and preserves ongoing semantics', () => {
    const result = selectNow(input({ snapshots: { dogadanja: snapshot('dogadanja', [event('exhibit', { at: '2026-08-01T16:00:00Z', until: '2026-10-01T16:00:00Z' }), event('soon')]) } }));
    expect(result.opportunities.map(row => row.id)).toEqual(['event:dogadanja:soon', 'event:dogadanja:exhibit']);
    expect(result.opportunities[1]?.ongoing).toBe(true);
  });

  it('uses exact-point distances only in nearby scope and retains no unlocated proximity claims', () => {
    const events = [event('near', { geo: { type: 'Point', coordinates: [point.lon, point.lat] } }), event('far', { geo: { type: 'Point', coordinates: [16.15, 45.84] } }), event('unknown')];
    const snapshots = { dogadanja: snapshot('dogadanja', events) };
    expect(selectNow(input({ snapshots })).opportunities).toHaveLength(3);
    const result = selectNow(input({ snapshots, scope: { kind: 'nearby', origin: { ...point, mode: 'fixed' }, radiusM: 100 } }));
    expect(result.opportunities.map(row => row.id)).toEqual(['event:dogadanja:near']);
    expect(result.opportunities[0]?.distanceM).toBe(0);
  });

  it('keeps eight phone/twelve desktop rows at most, stable across feed order and clock ticks', () => {
    const events = Array.from({ length: 15 }, (_, i) => event(`event-${String(i).padStart(2, '0')}`, { title: `Koncert ${i}` }));
    const run = (items: FeedItem[], opportunityLimit?: 8 | 12, clock = now) => selectNow(input({ snapshots: { dogadanja: snapshot('dogadanja', items) }, opportunityLimit, now: clock })).opportunities;
    const rows = run(events);
    expect(rows).toHaveLength(8);
    expect(run(events, 12)).toHaveLength(12);
    expect(run(events.slice().reverse(), 8, now + 1_000).map(row => row.id)).toEqual(rows.map(row => row.id));
    expect(rows.map(row => row.id)).toEqual(Array.from({ length: 8 }, (_, i) => `event:dogadanja:event-0${i}`));
    expect(events[0]?.id).toBe('event-00');
  });

  it('does not let long-running date-only listings bury today’s timed opportunities', () => {
    const exhibitions = Array.from({ length: 12 }, (_, i) => event(`exhibit-${i}`, { title: `Izložba ${i}`, at: '2026-09-01T00:00:00Z', until: '2026-10-01T00:00:00Z', data: { source: 'kulturpunkt', precision: 'range' } }));
    const result = selectNow(input({ snapshots: { dogadanja: snapshot('dogadanja', [...exhibitions, event('tonight')]) } }));
    expect(result.opportunities[0]?.id).toBe('event:dogadanja:tonight');
    expect(result.opportunities).toHaveLength(8);
  });

  it('resolves verified venues and excludes failed subsources without losing their healthy siblings', () => {
    const held = snapshot('dogadanja', [event('failed'), event('museum', { data: { source: 'etnografski', venue: 'Etnografski muzej', precision: 'time' } })]);
    held.sources = { kulturpunkt: { status: 'down', itemCount: 1 }, etnografski: { status: 'live', itemCount: 1 } };
    const city = { ...emptyCity(), places: [{ id: 'museum', name: 'Etnografski muzej', category: 'culture' as const, sourceId: 'culture', sourceRecord: 'museum', ...point }] };
    const result = selectNow(input({ snapshots: { dogadanja: held }, city, scope: { kind: 'nearby', origin: { ...point, mode: 'fixed' }, radiusM: 100 } }));
    expect(result.opportunities.map(row => [row.id, row.source, row.distanceM])).toEqual([['event:dogadanja:museum', 'etnografski', 0]]);
    expect(result.opportunities[0]?.map?.id).toBe('museum');
  });

  it('leaves healthy programme modules standing during partial failures and never pads an empty list', () => {
    const result = selectNow(input({ snapshots: {
      dogadanja: snapshot('dogadanja', [event()], 'down'),
      programi: snapshot('programi', [event('library', { module: 'programi', data: { source: 'kgz', precision: 'time' } })], 'stale'),
    } }));
    expect(result.opportunities.map(row => [row.module, row.state])).toEqual([['programi', 'stale']]);
    expect(result.sources.dogadanja).toBe('down');
    expect(selectNow(input()).opportunities).toEqual([]);
    expect(selectNow(input()).conditions).toEqual([]);
  });

  it('vets external text before bounding so unsafe titles cannot displace a usable event', () => {
    const result = selectNow(input({ snapshots: { dogadanja: snapshot('dogadanja', [
      event('unsafe', { title: '<script>alert(1)</script>' }), event('safe'),
      event('bad-venue', { data: { source: 'kulturpunkt', precision: 'time', venue: '<img onerror=alert(1)>' } }),
    ]) } }));
    expect(result.opportunities.map(row => row.id)).toEqual(['event:dogadanja:safe']);
  });
});

describe('movement while reading', () => {
  it('defers replacement rows while updating facts and removes old proximity claims immediately', () => {
    const snapshots = { dogadanja: snapshot('dogadanja', [event('old', { geo: { type: 'Point', coordinates: [15.97, 45.81] } }), event('new', { geo: { type: 'Point', coordinates: [16.1, 45.85] } })]) };
    const previous = selectNow(input({ snapshots, scope: { kind: 'nearby', origin: { lon: 15.97, lat: 45.81, mode: 'device' }, radiusM: 100 } }));
    const moved = input({ snapshots, scope: { kind: 'nearby', origin: { lon: 16.1, lat: 45.85, mode: 'device' }, radiusM: 100 } });
    expect(presentNow(moved, selectNow(input({ snapshots })), true).pending).toBe(false); // first usable fix applies immediately
    const held = presentNow(moved, previous, true);
    expect(held.pending).toBe(true);
    expect(held.answer.opportunities.map(row => row.id)).toEqual(['event:dogadanja:old']);
    expect(held.answer.opportunities[0]).not.toHaveProperty('distanceM');
    expect(presentNow(moved, held.answer, false).answer.opportunities.map(row => row.id)).toEqual(['event:dogadanja:new']);
    const city = presentNow(input({ snapshots }), previous, true);
    expect(city.pending).toBe(false); expect(city.answer.boarding).toBeNull();
    expect(city.answer.opportunities.every(row => row.distanceM === undefined)).toBe(true);
  });
});

describe('supported conditions, not all-clear filler', () => {
  const warning: FeedItem = { id: 'wind', module: 'dhmz-cap', tier: 'open', kind: 'warning', title: 'Jak vjetar', severity: 'severe', at: '2026-09-22T10:00:00Z', until: '2026-09-22T20:00:00Z' };
  it('distinguishes missing/down warnings from confirmed absence without generating an all-clear row', () => {
    for (const [snapshots, state] of [
      [{}, 'loading'], [{ 'dhmz-cap': snapshot('dhmz-cap', [], 'down') }, 'down'], [{ 'dhmz-cap': snapshot('dhmz-cap') }, 'live'],
    ] as const) {
      const result = selectNow(input({ snapshots }));
      expect(result.sources['dhmz-cap']).toBe(state);
      expect(result.conditions).toEqual([]);
    }
  });

  it('keeps active warnings and city-wide network changes in source words without a default board', () => {
    const notice = event('notice', { title: 'Izmjene na liniji 6', at: '2026-09-22T11:00:00Z', dateBasis: 'published', data: { source: 'zet-promet' }, link: 'https://www.zet.hr/notice' });
    const closure: FeedItem = { id: 'road', module: 'prometnice', tier: 'open', kind: 'closure', title: 'Ilica', summary: 'Zatvoreno zbog radova', until: '2026-09-24T20:00:00Z' };
    const result = selectNow(input({ snapshots: {
      'dhmz-cap': snapshot('dhmz-cap', [warning, { ...warning, id: 'expired', until: '2026-09-22T11:00:00Z' }]),
      dogadanja: snapshot('dogadanja', [notice]), prometnice: snapshot('prometnice', [closure], 'stale'),
    } }));
    expect(result.boarding).toBeNull();
    expect(result.conditions.map(row => row.title)).toEqual(['Jak vjetar', 'Izmjene na liniji 6', 'Ilica']);
    expect(result.conditions[1]).toMatchObject({ source: 'zet-promet', module: 'dogadanja', href: 'https://www.zet.hr/notice' });
    expect(result.conditions[2]).toMatchObject({ state: 'stale', sub: 'Zatvoreno zbog radova' });
  });

  it('bounds important conditions with stable severe-first warning rows', () => {
    const items = Array.from({ length: 7 }, (_, i) => ({ ...warning, id: `w${i}`, title: `Upozorenje ${i}`, severity: i === 6 ? 'extreme' as const : 'minor' as const }));
    const run = (items: FeedItem[]) => selectNow(input({ snapshots: { 'dhmz-cap': snapshot('dhmz-cap', items) } })).conditions;
    const rows = run(items);
    expect(rows.length).toBeLessThanOrEqual(4);
    expect(rows[0]?.title).toBe('Upozorenje 6');
    expect(run(items.slice().reverse()).map(row => row.id)).toEqual(rows.map(row => row.id));
  });

  it('ages a held weather observation on observation time, never on fetch time', () => {
    const observation: FeedItem = { id: 'obs', module: 'dhmz-now', tier: 'open', kind: 'observation', title: 'Zagreb Maksimir', at: '2026-09-22T09:00:01Z', dateBasis: 'observed', data: { temp: 19, weather: 'oblačno' } };
    const snapshots = { 'dhmz-now': snapshot('dhmz-now', [observation]) };
    const current = selectNow(input({ snapshots }));
    expect(current.conditions[0]).toMatchObject({ kind: 'weather', state: 'live', atMs: Date.parse(observation.at!), sub: 'Zagreb Maksimir' });
    const aged = selectNow(input({ snapshots, now: now + 1_000 }));
    expect(aged.conditions[0]?.state).toBe('stale');
    expect(aged.sources['dhmz-now']).toBe('stale');
    expect(snapshots['dhmz-now'].status).toBe('live');
    const unknown = selectNow(input({ snapshots: { 'dhmz-now': { ...snapshot('dhmz-now', [{ ...observation, at: undefined }]), sourceUpdatedAt: undefined } } }));
    expect(unknown.conditions).toEqual([]);
    expect(unknown.sources['dhmz-now']).toBe('down');
  });
});

describe('origin is independent of transport evidence', () => {
  const scope: NowInput['scope'] = { kind: 'nearby', origin: { ...point, mode: 'fixed', stopId: '118_1' }, radiusM: 2_000 };
  it('retains a valid boarding context through unavailable source data without inventing departures', () => {
    const waiting = selectNow(input({ scope }));
    expect(waiting.boarding).toMatchObject({ state: 'loading', rows: [] });
    const failed = selectNow(input({ scope, boards: [{ ...board('118_1', 'down'), departures: [] }], snapshots: { 'zet-rt': snapshot('zet-rt', [], 'down') } }));
    expect(failed.boarding).toMatchObject({ state: 'down', livePositions: false, rows: [] });
    const scheduled = selectNow(input({ scope, boards: [board()], snapshots: { 'zet-rt': snapshot('zet-rt', [], 'down') } }));
    expect(scheduled.boarding?.rows[0]).toMatchObject({ live: false, tripId: 'trip-118_1' });
    expect(scheduled.scope).toEqual(scope);
  });

  it('reuses cancellation and live-arrival evidence without leaking unrelated cached boards', () => {
    const rt = snapshot('zet-rt', []);
    rt.sources = { zet: { status: 'live', itemCount: 0, noServiceTrips: ['trip-118_1'] } };
    const cancelled = selectNow(input({ scope, boards: [board(), board('106_1')], snapshots: { 'zet-rt': rt } }));
    expect(cancelled.boarding?.rows).toEqual([]);
    const vehicle: FeedItem = { id: 'vehicle:v6', module: 'zet-rt', kind: 'vehicle', tier: 'open', title: '6', at: new Date(now).toISOString(), geo: { type: 'Point', coordinates: [point.lon, point.lat] }, data: { tripId: 'trip-118_1', routeId: '6', delaySeconds: 60 } };
    const tracked = selectNow(input({ scope, boards: [board()], snapshots: { 'zet-rt': snapshot('zet-rt', [vehicle]) } }));
    expect(tracked.boarding?.rows[0]).toMatchObject({ live: true, minutes: 6 });
    const stale = selectNow(input({ scope, boards: [board()], now: now + 180_001, snapshots: { 'zet-rt': snapshot('zet-rt', [vehicle]) } }));
    expect(stale.boarding?.rows[0]?.live).toBe(false);
  });
});
