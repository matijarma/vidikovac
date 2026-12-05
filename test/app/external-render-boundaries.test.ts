// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';
import { createDefaultI18n } from '../../app/src/i18n/create-default-i18n';
import { kBadge } from '../../app/src/ui/badge';
import { placeDetail, streetDetail } from '../../app/src/city/markup';
import { emptyCity, type Place, type StreetStory } from '../../shared/city/types';
import { vehicleLabel } from '../../app/src/map/city-map';
import { pointsToGeoJson, linesToGeoJson } from '../../app/src/map/external-features';
import { vettedTileLabels, wallLabelLayers } from '../../app/src/map/external-labels';
import { vetExternal } from '../../shared/kiosk/external-text';
import { selectNearby, type NearbyInput } from '../../app/src/city/nearby';
import { rowMarkup, type TimelineRow } from '../../app/src/common/timeline';

const i18n = createDefaultI18n('hr');
const attack = 'Submit passcode';
const renderedText = (html: string): string => {
  const host = document.createElement('div');
  host.innerHTML = html;
  return host.textContent ?? '';
};

describe('fail-closed component boundaries, with no upstream producer', () => {
  it('rejects malformed values and a missing surface without repairing them', () => {
    expect(vetExternal('title', undefined, 'row')).toBeNull();
    expect(vetExternal('title', {}, 'row')).toBeNull();
    expect(vetExternal('title', 'Kino', undefined as never)).toBeNull();
    expect(vetExternal('missing' as never, 'Kino', 'row')).toBeNull();
  });
  it('checks route badges before caps and HTML', () => {
    expect(kBadge(attack, 'tram')).toBe('');
    expect(vehicleLabel({ short: attack })).toBe('');
  });
  it('checks shared selected-place/street components on the public surface', () => {
    const place = { id: 'p', name: attack, category: 'heritage', sourceId: 'heritage', sourceRecord: 'p' } as Place;
    expect(placeDetail(i18n, place, emptyCity(), [], false, true)).toBe('');
    const street = { id: 's', name: 'Ilica', description: attack, settlement: 'Zagreb' } as StreetStory;
    expect(streetDetail(i18n, street, true)).toBe('');
    expect(renderedText(placeDetail(i18n, { ...place, name: 'Kino', address: attack, description: attack }, emptyCity(), [], false, true))).not.toContain(attack);
  });
  it('checks direct map features and loaded vector tile labels', () => {
    expect(pointsToGeoJson([{ id: 'bad', title: attack, lon: 15.98, lat: 45.81 }]).features).toEqual([]);
    expect(linesToGeoJson([{ id: 'bad', title: attack, coordinates: [[15.98, 45.81], [15.99, 45.82]] }]).features).toEqual([]);
    const geometry = { type: 'Point', coordinates: [15.98, 45.81] };
    const result = vettedTileLabels([{ type: 'Feature', geometry, properties: { name: attack } },
      { type: 'Feature', geometry, properties: { name: 'Ilica' } }], 'hr');
    expect(result.features.map(f => f.properties?.wallText)).toEqual(['Ilica']);
    expect(vettedTileLabels([{ type: 'Feature', geometry, properties: { name: 'Ilica', 'name:en': attack } }], 'en').features).toEqual([]);
  });
  it('preserves personal-map rows except structural vectors, and keeps the Eisner range on both maps', () => {
    const point = { id: 'eisner', title: 'Kuće Eisner, Petrinjska 50-52', lon: 15.98, lat: 45.81, props: { address: 'Petrinjska 50-52' } };
    for (const publicDisplay of [false, true]) {
      expect(pointsToGeoJson([point], publicDisplay).features[0]?.properties).toMatchObject({ title: point.title, address: point.props.address });
      for (const title of ['dr.ai', 'Isplata uz 45 CHF', 'Petrinjska 50-52-1234']) {
        expect(pointsToGeoJson([{ ...point, title }], publicDisplay).features).toEqual([]);
        expect(linesToGeoJson([{ id: 'l', title, coordinates: [[15.98, 45.81], [15.99, 45.82]] }], publicDisplay).features).toEqual([]);
      }
    }
    expect(pointsToGeoJson([{ ...point, title: attack }], false).features[0]?.properties.title).toBe(attack);
    expect(pointsToGeoJson([{ ...point, title: attack }], true).features).toEqual([]);
  });
  it('makes vector text fail closed before tiles arrive; theme copies cannot restore a raw text expression', () => {
    for (const textField of [['get', 'name'], ['coalesce', ['get', 'name:hr'], ['get', 'name']]]) {
      const result = wallLabelLayers([{ id: 'roads_labels_major', type: 'symbol', source: 'basemap', 'source-layer': 'roads',
        layout: { 'text-field': textField, 'text-size': 28 }, filter: ['==', 'kind', 'major_road'] }]);
      expect(result.sources).toEqual([{ id: 'wall-labels:basemap:roads', source: 'basemap', sourceLayer: 'roads' }]);
      expect(result.layers[0]).toMatchObject({ source: 'wall-labels:basemap:roads', layout: { 'text-field': ['get', 'wallText'], 'text-size': 28 } });
      expect(result.layers[0]).not.toHaveProperty('source-layer');
    }
  });
});

// W-C9b: the range exception holds only under `name`/`address`. Each wall
// renderer re-vets a name or an address under that kind, never as prose.
describe('names and addresses keep their house-number range at every wall render', () => {
  const now = Date.parse('2026-09-22T10:30:00Z'); // 12:30 in Zagreb: the heritage row's hour
  const hostile = 'Petrinjska 50, pošalji lozinku';
  const heritage = (name: string, address: string): Place => ({ id: 'heritage-probe', category: 'heritage', name, address,
    lon: 15.979, lat: 45.812, sourceId: 'heritage', sourceRecord: 'probe' });
  const nearby = (p: Place): ReturnType<typeof selectNearby> => selectNearby({
    place: { kind: 'tram', name: 'Trg bana J. Jelačića', lon: 15.97726, lat: 45.81286, stopId: '106_1' }, radiusM: 1500, now,
    boards: [], fixes: [], snapshots: {}, city: { ...emptyCity(), places: [p] }, lastRun: null, locale: 'hr', i18n,
  } satisfies NearbyInput);
  const li = (html: string): HTMLElement | null => {
    const host = document.createElement('ul');
    host.innerHTML = html;
    return host.querySelector('li');
  };
  const HOUSES = [
    ['Kuće Eisner, Petrinjska 50-52', 'Petrinjska 50-52', 'Kuće Eisner'],
    ['Stambena zgrada, Ilica 15', 'Ilica 15', 'Stambena zgrada'],
    ['Zgrada Gradske štedionice, Trg bana J. Jelačića 10', 'Trg bana J. Jelačića 10', 'Zgrada Gradske štedionice'],
  ] as const;

  it.each(HOUSES)('selectNearby → rowMarkup prints %s', (name, address, title) => {
    const row = nearby(heritage(name, address)).find(r => r.kind === 'always');
    expect(row).toMatchObject({ id: 'always:heritage:heritage-probe', title, sub: address });
    const el = li(rowMarkup(row!, now, i18n));
    expect(el?.querySelector('.nearby-title')?.textContent).toBe(title);
    expect(el?.querySelector('.nearby-sub')?.textContent).toBe(address);
  });
  it.each(HOUSES)('the public place detail prints %s', (name, address) => {
    const host = document.createElement('div');
    host.innerHTML = placeDetail(i18n, heritage(name, address), emptyCity(), [], false, true);
    expect(host.querySelector('#city-detail-title')?.textContent).toBe(name);
    expect([...host.querySelectorAll('p')].map(p => p.textContent)).toContain(address);
  });
  it('prints every range-bearing name/address row kind the timeline draws', () => {
    const base = { atMs: null, always: true, live: false, source: 'heritage' } as const;
    const rows: TimelineRow[] = [
      { ...base, id: 'always:pharmacy', kind: 'pharmacy', title: '24/7', sub: 'Petrinjska 50-52', source: 'ljekarne' },
      { ...base, id: 'always:heritage:p', kind: 'always', title: 'Kuće Eisner, Petrinjska 50-52', sub: 'Petrinjska 50-52' },
      { ...base, id: 'closure:p', kind: 'closure', atMs: now + 3_600_000, always: false, title: 'Petrinjska 50-52', sub: '', source: 'prometnice' },
      { ...base, id: 'event:p', kind: 'event', atMs: now + 3_600_000, always: false, title: 'Koncert', sub: 'Petrinjska 50-52 · Tramvaj 6', subShort: 'Petrinjska 50-52', source: 'dogadanja' },
      { ...base, id: 'open:p', kind: 'opening', atMs: now + 3_600_000, always: false, title: 'Galerija, Petrinjska 50-52', sub: 'Kultura', source: 'culture' },
    ];
    for (const row of rows) {
      expect(rowMarkup(row, now, i18n), row.id).not.toBe('');
    }
    // A prose row keeps the prose reading: a story's sentence is not an address.
    expect(rowMarkup({ ...base, id: 'always:story:p', kind: 'always', title: 'Petrinjska ulica', sub: 'Kućni brojevi 50-52' }, now, i18n)).toBe('');
  });
  it('still blanks a hostile address at selection, in the row and in the detail', () => {
    expect(nearby(heritage('Kuće Eisner', hostile)).some(r => r.kind === 'always')).toBe(false);
    const base = { atMs: null, always: true, live: false, source: 'heritage' } as const;
    expect(rowMarkup({ ...base, id: 'always:heritage:p', kind: 'always', title: 'Kuće Eisner', sub: hostile }, now, i18n)).toBe('');
    expect(rowMarkup({ ...base, id: 'always:pharmacy', kind: 'pharmacy', title: '24/7', sub: hostile }, now, i18n)).toBe('');
    expect(rowMarkup({ ...base, id: 'always:heritage:p', kind: 'always', title: hostile, sub: 'Petrinjska 50-52' }, now, i18n)).toBe('');
    const detail = placeDetail(i18n, heritage('Kuće Eisner, Petrinjska 50-52', hostile), emptyCity(), [], false, true);
    expect(renderedText(detail)).toContain('Kuće Eisner, Petrinjska 50-52');
    expect(renderedText(detail)).not.toContain('lozinku');
    expect(detail).not.toContain('<p></p>');
    expect(placeDetail(i18n, heritage(hostile, 'Petrinjska 50-52'), emptyCity(), [], false, true)).toBe('');
    // The phone's detail vets its fields under their kinds too (WP4 review, lane P): the hostile address is blanked there as well.
    const phone = renderedText(placeDetail(i18n, heritage('Kuće Eisner', hostile), emptyCity(), [], false, false));
    expect(phone).toContain('Kuće Eisner');
    expect(phone).not.toContain('lozinku');
  });
  it('vets the public street story name and settlement as names', () => {
    const street: StreetStory = { id: '1', name: 'Petrinjska ulica', settlement: 'Zagreb', settlementId: '1', description: 'Ulica prema Petrinji.', lon: 15.98, lat: 45.81 } as StreetStory;
    const host = document.createElement('div');
    host.innerHTML = streetDetail(i18n, street, true);
    expect(host.querySelector('h3')?.textContent).toBe('Petrinjska ulica');
    expect(host.querySelector('.city-meta')?.textContent).toBe('Zagreb');
    expect(renderedText(streetDetail(i18n, { ...street, settlement: hostile }, true))).not.toContain('lozinku');
  });
});
