// @vitest-environment happy-dom
// The seam the unit tests could not see: real upstream samples go through the
// real module parsers, and the layers render from
// that output. Hand-built fixtures let Area A and Area C use two different `data`
// vocabularies while every test stayed green and the dashboard showed
// "Nedostupno" over healthy data (final review, C1). Nothing here builds a
// FeedItem by hand.
// The phone's renderers vet third-party text through the boundary, which refuses everything until the policy is installed: load it here as the page's chunks do.
import '../../shared/kiosk/external-text';
import { describe, expect, it } from 'vitest';
import { MODULES, MODULE_IDS, OPEN_LICENCE, OPEN_MODULES } from '../../worker/feed/registry';
import { isOpenLicenceEvent } from '../../worker/feed/modules/dogadanja/licence';
import { OPEN_DATASETS } from '../../worker/open/catalog';
import type { ModuleId, ModuleSnapshot } from '../../worker/feed/schema';
import { LAYERS } from '../../shared/layers';
import { FIXTURE_CONTEXTS, FIXTURE_NOW, U3_FIXTURE_NOW } from '../feed/fixture-contexts';
import { createDefaultI18n } from '../../app/src/i18n/create-default-i18n';
import { delayTone } from '../../app/src/experience/delay';
import { renderLayer } from '../../app/src/layers';
import { dataText } from '../../app/src/panels/panel';
import { routeDelays } from '../../app/src/layers/u-pokretu';
import { loadSadaFeed } from '../../app/src/city/feed';
import type { DepartureBoard } from '../../shared/city/types';
import type { LayerContext } from '../../app/src/layers/types';

const NOW = FIXTURE_NOW.getTime();
const i18n = createDefaultI18n('hr');
const UNAVAILABLE = i18n.t('common.unavailable'); // "Nedostupno"
const DASH = '–';

const snapshots: Partial<Record<ModuleId, ModuleSnapshot>> = {};
await Promise.all(
  MODULE_IDS.map(async (id) => {
    const produced = await MODULES[id].fetcher(FIXTURE_CONTEXTS[id]);
    snapshots[id] = { ...produced, status: 'live' };
  }),
);

const ctx = () => ({ i18n, snapshots, now: NOW });
// Sada boards the place's stop: the catalogue's Trg bana J. Jelačića and a live board for it, as the page holds them.
const TRG = { id: '106_1', name: 'Trg bana J. Jelačića', lon: 15.97726, lat: 45.81286, routes: ['6', '13'] };
const TRG_BOARD: DepartureBoard = {
  operator: 'zet', stopId: TRG.id, stopName: TRG.name, status: 'live', generatedAt: new Date(NOW - 60_000).toISOString(),
  departures: [3, 9, 15, 21].map((m, i) => ({ operator: 'zet', tripId: `t${i}`, routeId: '6', routeName: '6', headsign: 'Črnomerec', at: new Date(NOW + m * 60_000).toISOString() })),
};
const sadaCtx = (): LayerContext => ({
  ...ctx(), stops: [TRG],
  locationSnapshot: { choice: { mode: 'fixed', point: { lon: TRG.lon, lat: TRG.lat }, label: TRG.name, stopId: TRG.id }, device: null },
  boards: { ensure: () => {}, get: (_op, id) => (id === TRG.id ? TRG_BOARD : undefined), destroy: () => {} },
});
await loadSadaFeed();
const clean = (el: Element | null): string => (el?.textContent ?? '').replace(/\s+/g, ' ').trim();
const panel = (section: HTMLElement, id: string): HTMLElement => {
  const found = section.querySelector<HTMLElement>(`#${id}`);
  expect(found, `panel ${id}`).not.toBeNull();
  return found!;
};

describe('every layer renders the real feed output', () => {
  it('shows the Maksimir observation as numbers with pressure as a measured fact', () => {
    const weather = renderLayer('zrak-i-nebo', ctx());
    expect(clean(weather.querySelector('.wx-figures'))).toMatch(/\d+([.,]\d+)? hPa/);
    expect(clean(weather)).not.toContain(UNAVAILABLE);
    expect(clean(weather)).not.toContain(DASH);
  });

  it('renders real feed conditions and explicit fixed-stop departures without unavailable fields or time placeholders', () => {
    const section = renderLayer('grad-sada', sadaCtx());
    expect(section.querySelectorAll('[data-testid=day-departures] > li.sada-departure').length).toBeGreaterThanOrEqual(1);
    expect(section.querySelector('[data-testid=now-opportunities]')?.getAttribute('data-scope')).toBe('nearby');
    expect(section.querySelectorAll('[data-testid=now-conditions] li.nearby-row').length).toBeGreaterThan(0);
    expect(section.querySelectorAll('[aria-busy="true"], [data-action=retry], .skeleton')).toHaveLength(0);
    expect(clean(section)).not.toContain(UNAVAILABLE);
    // A dash where a time should stand is the placeholder this guards against; titles and subs are the
    // sources' own words (GTFS writes "Črnomerec – Sopot"), so only the times are read here.
    const figures = section.querySelectorAll('.sada-departure .t-eta, .nearby-when, .nearby-pill');
    expect(figures.length).toBeGreaterThan(0);
    for (const figure of figures) expect(clean(figure), figure.outerHTML).not.toContain(DASH);
  });

  it('does not board a supplied stop/board without a chosen origin', () => {
    const section = renderLayer('grad-sada', { ...sadaCtx(), locationSnapshot: { choice: { mode: 'none' }, device: null } });
    expect(section.querySelector('[data-testid=day-departures]')).toBeNull();
    expect(section.querySelector('[data-testid=now-opportunities]')?.getAttribute('data-scope')).toBe('city');
    expect(section.querySelector('[data-testid=sada-place]')).toBeNull();
  });

  it('shows today’s forecast as a real range', () => {
    const weather = panel(renderLayer('zrak-i-nebo', ctx()), 'wx-range');
    expect(clean(weather.querySelector('[data-testid=forecast-range]'))).toMatch(/^od -?\d+ do -?\d+ °C$/);
    expect(clean(weather)).not.toContain(DASH);
  });

  it('shows every quake with a magnitude and a depth', () => {
    const body = panel(renderLayer('zrak-i-nebo', ctx()), 'wx-quakes');
    const rows = [...body.querySelectorAll('[data-testid=quake-row]')];
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(clean(row)).toMatch(/M \d+([.,]\d+)?/);
      expect(clean(row)).toMatch(/dubina \d+([.,]\d+)? km/);
      expect(clean(row)).not.toContain(DASH);
    }
  });

  it('shows at most three departures on Sada, never a delay tile or the fleet count', () => {
    const gradSada = renderLayer('grad-sada', sadaCtx());
    const rows = gradSada.querySelectorAll('[data-testid=day-departures] > li.sada-departure');
    expect(rows.length).toBeGreaterThanOrEqual(1);
    expect(rows.length).toBeLessThanOrEqual(3);
    expect(gradSada.querySelectorAll('.tl[data-domain=transit], .day-stop-prompt')).toHaveLength(0);
    expect(clean(gradSada)).not.toMatch(/\d+ vozil/);
  });

  it('computes a delay per route from the feed, but Karta lists none of them: the per-route table left the phone (WP4, Q8)', () => {
    const delays = routeDelays(snapshots['zet-rt']);
    expect(delays.length).toBeGreaterThan(0);
    // Every value is a delay word: never an arrival, never the fleet count.
    const deviating = delays.filter((d) => delayTone(i18n, d.meanDelay) !== 'none');
    expect(deviating.length).toBeGreaterThan(0);
    // The per-route summary rows are the only source of a delay; the pins carry none.
    expect(delays.length).toBe(snapshots['zet-rt']!.items.filter((i) => i.id.startsWith('route:')).length);

    // Karta is the timeline's map: the place, its list and the vehicles, with no delay table and no fleet count.
    const karta = renderLayer('u-pokretu', ctx());
    expect(karta.querySelectorAll('[data-testid=delay-row], [data-testid=u-pokretu-delays]').length).toBe(0);
    expect(clean(karta)).not.toMatch(/\d+ vozil/);
    expect(clean(karta)).not.toContain(DASH);
  });

  it('lists Događanja for culture/community sources and Grad radi for the Assembly and communal works, from the real dogadanja fixtures', () => {
    const kultura = renderLayer('kultura', ctx());
    const eventRows = [...kultura.querySelectorAll('[data-testid=event-row], [data-testid=undated-row]')];
    expect(eventRows.length).toBeGreaterThan(0);
    for (const row of eventRows) expect(clean(row)).not.toBe('');
    expect(clean(kultura)).not.toContain(UNAVAILABLE);
    expect(eventRows.map(clean).join(' ')).not.toContain('Skupština');

    const uprava = renderLayer('uprava-i-pravo', ctx());
    const cityRows = [...uprava.querySelectorAll('[data-testid=city-work-row]')];
    expect(cityRows.length).toBeGreaterThan(0);
    for (const row of cityRows) expect(clean(row)).not.toBe('');
    expect(clean(uprava)).not.toContain(UNAVAILABLE);
  });

  it('numbers every act of the Glasnik', () => {
    const body = panel(renderLayer('uprava-i-pravo', ctx()), 'cv-gazette');
    const rows = [...body.querySelectorAll('[data-testid=act-row]')];
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) expect(clean(row)).toMatch(/\d+\/\d{4}/);
  });

  it('renders every layer without a single unavailable field', () => {
    for (const layer of LAYERS) {
      const section = renderLayer(layer, ctx());
      expect(clean(section), layer).not.toContain(UNAVAILABLE);
    }
  });

  it('renders every layer without a raw brace anywhere in its text, not only the footer (E8)', () => {
    for (const layer of LAYERS) {
      const text = renderLayer(layer, ctx()).textContent ?? '';
      expect(text, layer).not.toContain('{');
      expect(text, layer).not.toContain('}');
    }
  });

  it('fills every attribution template so no brace reaches a panel footer (R-62)', () => {
    for (const layer of LAYERS) {
      const section = renderLayer(layer, ctx());
      for (const attr of section.querySelectorAll('[data-testid=panel-attr]')) {
        expect(attr.textContent, layer).not.toContain('{');
        expect(attr.textContent, layer).not.toContain('}');
      }
    }
  });
});

describe('every source reaches the app; only /open stays licence-selected', () => {
  const merged = snapshots.dogadanja!;
  const source = (item: { data?: unknown }) => dataText(item as never, 'source');

  it('starts from a merged module that really carries Kulturpunkt and Etnografski rows beside the City\u2019s and ZET\u2019s', () => {
    const sources = new Set(merged.items.map(source));
    for (const s of ['kulturpunkt', 'etnografski', 'skupstina', 'kvartovske', 'komunalne']) expect(sources.has(s), s).toBe(true);
  });

  it('keeps dogadanja out of /open and its catalogue: the module is session tier as a whole', () => {
    expect(MODULES.dogadanja.tier).toBe('session');
    expect(OPEN_MODULES).not.toContain('dogadanja');
    expect(OPEN_DATASETS.map((d) => d.module)).not.toContain('dogadanja');
    expect(merged.items.some((item) => !isOpenLicenceEvent(item))).toBe(true);
  });
});

// U3: the October modules that stay (hak and prekidi went in December 2026) go through their real parsers on the pages saved on 29 Sep 2026, and the phone's culture
// list and Sada's provenance render from that output. The clock is that of the fixtures (17:45 in Zagreb).
describe('the October 2026 modules reach the phone from their real fixtures', () => {
  const at = U3_FIXTURE_NOW.getTime();
  const october = () => ({ i18n, snapshots, now: at });

  it('lists the City\'s programme and the libraries\' events on Kultura, each with its own credit and no unavailable field', () => {
    const kultura = renderLayer('kultura', october());
    const rows = [...kultura.querySelectorAll('[data-testid=event-row]')].map(clean);
    expect(rows.length).toBeGreaterThan(0);
    // Guru za kulturu: today\'s evening programme with its venue; the libraries\': the events of 29 and 30 September.
    expect(rows.filter((row) => row.includes('Guru za kulturu')).length).toBeGreaterThan(5);
    expect(rows.filter((row) => row.includes('Knjižnice grada Zagreba')).length).toBeGreaterThan(2);
    for (const row of rows) expect(row, row).not.toContain(UNAVAILABLE);
    const credits = [...kultura.querySelectorAll('[data-testid=panel-attr]')].map(clean);
    expect(credits).toHaveLength(3);
    expect(credits.some((credit) => credit.includes('Izvor: Guru za kulturu, Grad Zagreb (kultura.zagreb.hr), uz poveznicu na svako događanje'))).toBe(true);
    expect(credits.some((credit) => credit.includes('Izvor: Knjižnice grada Zagreba; neslužbeni prikaz'))).toBe(true);
    for (const credit of credits) expect(credit).not.toMatch(/[{}]/);
    expect(clean(kultura)).not.toContain(UNAVAILABLE);
  });

  it('lists today’s real parsed programme in city-wide Sada opportunities', () => {
    const section = renderLayer('grad-sada', { ...october(), locationSnapshot: { choice: { mode: 'none' }, device: null } });
    const opportunities = section.querySelector('[data-testid=now-opportunities]')!;
    expect(opportunities.getAttribute('data-scope')).toBe('city');
    expect(opportunities.querySelectorAll('li.nearby-row').length).toBeGreaterThan(0);
    expect(clean(opportunities)).toContain('Guru za kulturu');
    expect(clean(opportunities)).not.toContain(UNAVAILABLE);
  });

  it('credits every one of the three on Sada with its time filled in, brace-free, and no removed relay', () => {
    const provenance = clean(renderLayer('grad-sada', { ...sadaCtx(), now: at }).querySelector('[data-testid=provenance]'));
    for (const credit of [
      'Izvor: Guru za kulturu, Grad Zagreb (kultura.zagreb.hr)',
      'Izvor: Knjižnice grada Zagreba; neslužbeni prikaz',
      'Izvor: DHMZ, Otvorena dozvola,',
    ]) expect(provenance, credit).toContain(credit);
    expect(provenance).not.toMatch(/[{}]/);
    expect(provenance).not.toMatch(/HAK|HEP ODS|Gradska plinara/);
  });
});
