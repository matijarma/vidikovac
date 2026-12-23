// @vitest-environment happy-dom
// The app's shell at / on the real core stores: navigation, Još and its
// settings, polling aligned to the feed from the first moment, reconciliation
// that keeps focus and typed text, history and exports. There is no session
// (rework 2026-12). Every browser global is injected.
import { beforeAll, beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import type { ModuleId, ModuleSnapshot } from '../../worker/feed/schema';
import type { LayerId } from '../../shared/layers';
import type { ScreenStop } from '../../app/src/core/contracts';
import { createDefaultI18n } from '../../app/src/i18n/create-default-i18n';
import hr from '../../app/src/i18n/hr.json';
import { LAYER_STORAGE_KEY, mountDashboard, type DashboardDeps } from '../../app/src/dashboard';
import { POLL_FALLBACK_MS } from '../../app/src/motion/loop';
import { createCityStore } from '../../app/src/core/city-store';
import { emptyCity, type DepartureBoard } from '../../shared/city/types';
import { createThemeController, THEME_PREFERENCES, type ThemePreference } from '../../app/src/ui/theme';
import { SAVED_STORAGE_KEY } from '../../app/src/core/saved-store';
import { createCityMap, type CityMapOptions } from '../../app/src/map/city-map';
import type { LastRunSnapshot } from '../../app/src/core/lastrun';
import { loadSadaFeed } from '../../app/src/city/feed';
import { loadStops } from '../../app/src/core/screens';
import { stubLocalStorage, stubSessionStorage } from './helpers';
import { fakeCityStore } from '../city/fake-store';
import { decodeNetwork } from '../../shared/motion/network';
import { toPlane } from '../../shared/motion/geo';
import graphBefore from '../fixtures/graph-migration/before.json';
import graphAfter from '../fixtures/graph-migration/after.json';

stubSessionStorage();
stubLocalStorage();
// The workspace's fallback catalogue is not an upstream call in a unit test.
vi.mock('../../app/src/core/screens', () => ({ loadStops: vi.fn(async () => []) }));
// The stop's last-departure file is a static fetch too; the resolver beside it stays real for the band's tiles.
vi.mock('../../app/src/core/lastrun', async (importOriginal) => ({ ...(await importOriginal<typeof import('../../app/src/core/lastrun')>()), loadLastRun: vi.fn(async () => null) }));

const NOW = Date.parse('2026-09-11T12:32:00Z'); // 14:32 in Zagreb

const attr = (module: string) => ({ text: `Izvor: ${module}`, url: 'https://example.test/', licence: 'Otvorena dozvola (NN 67/17)' });
const base = (module: ModuleId, items: ModuleSnapshot['items'] = []): ModuleSnapshot =>
  ({ module, tier: 'open', status: 'live', fetchedAt: new Date(NOW - 30_000).toISOString(), attribution: attr(module), items });
const FIXTURE: Partial<Record<ModuleId, ModuleSnapshot>> = {
  'dhmz-now': base('dhmz-now', [{ id: 'o1', module: 'dhmz-now', kind: 'observation', tier: 'open', title: 'Zagreb-Maksimir', at: '2026-09-11T12:00:00Z', data: { temp: 21, humidity: 54, windDir: 'NW', windSpeed: 2, weather: 'vedro' } }]),
  dogadanja: base('dogadanja', [
    { id: 'kp:1', module: 'dogadanja', kind: 'event', tier: 'session', title: 'Koncert u parku', link: 'https://kulturpunkt.hr/1', at: '2026-09-12T18:00:00Z', dateBasis: 'event', data: { source: 'kulturpunkt', category: 'koncert', precision: 'time', venue: 'Park Ribnjak' } },
    { id: 'kp:2', module: 'dogadanja', kind: 'event', tier: 'session', title: 'Radionica keramike', at: '2026-09-13T10:00:00Z', dateBasis: 'event', data: { source: 'kulturpunkt', category: 'radionica', precision: 'time' } },
  ]),
};
const snapshotOf = (module: ModuleId): ModuleSnapshot => FIXTURE[module] ?? base(module);

/** Trg bana J. Jelačića's platform (DEFAULT_PLACE_STOP_ID): with it in the catalogue, the default place boards it. */
const TRG: ScreenStop = { id: '106_1', name: 'Trg bana J. Jelačića', lon: 15.9773, lat: 45.8131, routes: ['6', '11', '12'] };
function fixedContext(stop: ScreenStop = TRG): void {
  localStorage.setItem('kajima:location:v1', JSON.stringify({ version: 1, migrationComplete: true, choice: { mode: 'fixed', point: { lon: stop.lon, lat: stop.lat }, label: stop.name, stopId: stop.id } }));
}

/** The stop catalogue answers `list` from now until the next test (this file's loadStops answers an empty one). */
function catalogue(list: readonly ScreenStop[]): void {
  vi.mocked(loadStops).mockImplementation(async () => list as never);
}

interface MountOptions {
  wide?: boolean;
  snapshot?: (module: ModuleId) => ModuleSnapshot;
  mapFactory?: unknown;
  lightweight?: boolean;
  loadNetwork?: () => Promise<null>;
  /** A movable clock the dashboard reads. */
  now?: () => number;
  deps?: Partial<DashboardDeps>;
}

function mount(opts: MountOptions = {}) {
  const root = document.createElement('div');
  document.body.replaceChildren(root);
  const now = opts.now ?? (() => NOW);
  const ticks: { fn: () => void; ms: number; cleared: boolean }[] = [];
  const fetchData = vi.fn(async (module: ModuleId) => (opts.snapshot ?? snapshotOf)(module));
  const handle = mountDashboard(root, {
    cityStore:fakeCityStore(),
    createBoards:()=>({get:()=>undefined,ensure:vi.fn(),destroy:vi.fn()}),
    i18n: createDefaultI18n('hr'), now, fetchData,
    mapFactory: opts.mapFactory as never, lightweight: opts.lightweight ?? false,
    loadNetwork: opts.loadNetwork ?? (async () => null), matchMedia: () => ({ matches: Boolean(opts.wide) }),
    setInterval: (fn: () => void, ms: number) => { const t = { fn, ms, cleared: false }; ticks.push(t); return t; },
    clearInterval: (h: unknown) => { (h as { cleared: boolean }).cleared = true; },
    // Landings draw a microtask later here (a frame in the browser), so flush() sees every draw.
    scheduleFrame: (fn: () => void) => queueMicrotask(fn),
    ...opts.deps,
  });
  const tick = (): void => { for (const t of [...ticks]) if (!t.cleared) t.fn(); };
  const armed = (): number[] => ticks.filter((t) => !t.cleared).map((t) => t.ms).sort((a, b) => a - b);
  return { root, handle, fetchData, ticks, tick, armed };
}
const flush = async (): Promise<void> => { for (let i = 0; i < 8; i += 1) await Promise.resolve(); };
const text = (el: Element | null | undefined): string => (el?.textContent ?? '').replace(/\s+/g, ' ').trim();
interface Root { querySelector<E extends Element = Element>(selectors: string): E | null }
function click(root: Root, selector: string): HTMLElement {
  const el = root.querySelector<HTMLElement>(selector);
  expect(el, selector).not.toBeNull();
  el!.click();
  return el!;
}
/** Opens a domain the tab bar does not carry, the way a reader does: Još, then its directory row. */
function openViaMore(root: Root, layer: LayerId): void {
  const primary = root.querySelector<HTMLElement>(`.ki-tabs [data-layer="${layer}"]`);
  if (primary) { primary.click(); return; }
  click(root, '[data-testid=tab-more]');
  click(root, `[data-testid=dir-${layer}]`);
}

/** The rows under "Osobne postavke", by key, in the order Još lists them. */
function settingsKeys(root: Root): string[] {
  const heading = [...(root as ParentNode).querySelectorAll('#layer-directory h3')].find((h) => text(h) === 'Osobne postavke');
  return [...(heading?.parentElement?.querySelectorAll('li.row-dir') ?? [])].map((li) => li.getAttribute('data-key') ?? '');
}
/** The page's real theme controller on the test document, with no stored choice and a light system scheme. */
function realTheme(initial: ThemePreference = 'auto') {
  const media = { matches: false, addEventListener: () => {}, removeEventListener: () => {} } as unknown as MediaQueryList;
  return createThemeController({ root: document.documentElement, media, storage: null, documentRef: document, defaultPreference: initial });
}

beforeEach(() => {
  sessionStorage.clear();
  localStorage.clear();
  // Every test starts on the empty catalogue; a test that needs Trg's platform asks for it with catalogue().
  vi.mocked(loadStops).mockReset().mockImplementation(async () => []);
});
// Sada's list and sentence load as one chunk after the first paint (city/feed.ts); in hand before any mount,
// so every draw here is the finished one and no late repaint lands inside another test.
beforeAll(async () => { expect(await loadSadaFeed()).not.toBeNull(); });

describe('shared optional location', () => {
  it('starts city-wide without requesting GPS and exposes one control on Sada, Karta and Još', async () => {
    const watchPosition = vi.fn();
    const { root, handle } = mount({ lightweight: true, deps: { geolocation: { watchPosition, clearWatch: vi.fn() } } });
    try {
      await flush(); expect(watchPosition).not.toHaveBeenCalled();
      expect(root.querySelector('[data-testid=day-departures]')).toBeNull();
      for (const layer of ['grad-sada', 'u-pokretu'] as const) {
        handle.selectLayer(layer); await flush(); click(root, '[data-action=location]');
        expect(document.querySelector('dialog.location-sheet[open]')).not.toBeNull();
        click(document, '[data-dialog-close]');
      }
      click(root, '[data-testid=tab-more]'); click(root, '[data-action=location]');
      expect(document.querySelector('dialog.location-sheet[open]')).not.toBeNull();
      expect(watchPosition).not.toHaveBeenCalled();
    } finally { handle.destroy(); }
  });
  it('ages device evidence in an open sheet on the shared render-only clock', async () => {
    let now = NOW;
    let success!: PositionCallback;
    const { root, handle, ticks, fetchData } = mount({ lightweight: true, now: () => now, deps: {
      geolocation: { watchPosition: callback => { success = callback; return 1; }, clearWatch: vi.fn() },
    } });
    try {
      await flush(); click(root, '[data-action=location]'); click(document, '[data-location-action=device]');
      success({ coords: { longitude: TRG.lon, latitude: TRG.lat, accuracy: 10 }, timestamp: now } as GeolocationPosition);
      await flush(); click(root, '[data-action=location]');
      const evidence = () => document.querySelector('[data-location-evidence]')?.textContent;
      expect(evidence()).toContain('0 s');
      fetchData.mockClear(); now += 15_000;
      ticks.find(t => !t.cleared && t.ms === 15_000)!.fn(); await flush();
      expect(evidence()).toContain('15 s'); expect(fetchData).not.toHaveBeenCalled();
    } finally { handle.destroy(); }
  });

  it('applies exact map-free context locally and removes boarding when cleared', async () => {
    catalogue([TRG]);
    const ensure = vi.fn();
    const { root, handle } = mount({ lightweight: true, deps: { createBoards: () => ({ get: () => undefined, ensure, destroy: vi.fn() }) } });
    try {
      await flush(); expect(ensure).not.toHaveBeenCalled(); click(root, '[data-action=location]'); click(document, '[data-location-action=fixed]');
      const fill = (key: string, value: string) => { const field = document.querySelector<HTMLInputElement>(`[data-location-field=${key}]`)!; field.value = value; field.dispatchEvent(new Event('input', { bubbles: true })); };
      fill('lat', '45.8131234567'); fill('lon', '15.9772345678');
      document.querySelector('dialog form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); await flush();
      expect(JSON.parse(localStorage.getItem('kajima:location:v1')!).choice.point).toEqual({ lat: 45.8131234567, lon: 15.9772345678 });
      expect(ensure).toHaveBeenCalled(); expect(root.querySelector('[data-testid=day-departures]')).not.toBeNull();
      click(root, '[data-action=location]'); click(document, '[data-location-action=none]'); await flush();
      expect(root.querySelector('[data-testid=day-departures]')).toBeNull();
    } finally { handle.destroy(); }
  });
});

describe('the app without a session (rework 2026-12)', () => {
  it('has no session dependency: it mounts, paints Sada and polls with nothing but the page\'s own deps', async () => {
    expectTypeOf<DashboardDeps>().not.toHaveProperty('session');
    const root = document.createElement('div');
    document.body.replaceChildren(root);
    const fetchData = vi.fn(async (module: ModuleId) => snapshotOf(module));
    const handle = mountDashboard(root, {
      cityStore: fakeCityStore(), createBoards: () => ({ get: () => undefined, ensure: vi.fn(), destroy: vi.fn() }),
      i18n: createDefaultI18n('hr'), now: () => NOW, fetchData, lightweight: true, matchMedia: () => ({ matches: false }),
      setInterval: () => ({}), clearInterval: () => {}, scheduleFrame: (fn: () => void) => queueMicrotask(fn),
    });
    try {
      await flush();
      expect(root.querySelector('#layer-title-grad-sada')?.textContent).toBe('Sada');
      expect(fetchData).toHaveBeenCalledWith('dhmz-now', expect.objectContaining({ signal: expect.any(AbortSignal) }));
      expect(fetchData.mock.calls.every(([module]) => typeof module === 'string')).toBe(true);
    } finally { handle.destroy(); }
  });

  it('a feed refresh asks /api/data/dhmz-now with no Authorization header (the default fetchData, api.ts)', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const module = String(input).split('/').at(-1) as ModuleId;
      return new Response(JSON.stringify(snapshotOf(module)), { status: 200, headers: { 'content-type': 'application/json' } });
    });
    const root = document.createElement('div');
    document.body.replaceChildren(root);
    const handle = mountDashboard(root, {
      cityStore: fakeCityStore(), createBoards: () => ({ get: () => undefined, ensure: vi.fn(), destroy: vi.fn() }),
      i18n: createDefaultI18n('hr'), now: () => NOW, lightweight: true, matchMedia: () => ({ matches: false }),
      setInterval: () => ({}), clearInterval: () => {}, scheduleFrame: (fn: () => void) => queueMicrotask(fn),
    });
    try {
      await vi.waitFor(() => expect(fetchSpy.mock.calls.some(([url]) => String(url) === '/api/data/dhmz-now')).toBe(true));
      const [, init] = fetchSpy.mock.calls.find(([url]) => String(url) === '/api/data/dhmz-now')!;
      expect(new Headers(init?.headers).has('authorization')).toBe(false);
      expect(fetchSpy.mock.calls.some(([url]) => /\/api\/(teaser|scan|kiosk)/.test(String(url)))).toBe(false);
    } finally { handle.destroy(); fetchSpy.mockRestore(); }
  });
});

it('reconciles an open phone Karta and refreshes the shared network loader after a graph change', async () => {
  const oldNet = decodeNetwork(graphBefore);
  const newNet = decodeNetwork(graphAfter);
  let deployed = false;
  const loadNetwork = vi.fn(async () => deployed ? newNet : oldNet);
  const factory = vi.fn((options: CityMapOptions) => createCityMap(options, {
    now: () => NOW, loadMaplibre: async () => { throw new Error('no WebGL'); },
  }));
  const d = mount({
    mapFactory: factory, deps: { loadNetwork },
    snapshot: module => module !== 'zet-rt' ? snapshotOf(module) : {
      ...base('zet-rt'), sourceUpdatedAt: new Date(NOW).toISOString(),
      items: [{
        id: 'vehicle:1', module: 'zet-rt', kind: 'vehicle', tier: 'session', title: '6',
        at: new Date(NOW - 12_000).toISOString(),
        geo: { type: 'Point', coordinates: [15.978, 45.808] },
        data: { routeId: '6', routeType: 0, confidence: 0.9 },
        motion: {
          path: 'path:6:1:e641be7c', network: (deployed ? newNet : oldNet).graphHash,
          generatedAt: NOW + (deployed ? 1000 : 0),
          plan: [[0, deployed ? 8427.7 : 10924.2], [90, deployed ? 8427.7 : 10924.2]],
        },
      }],
    },
  });
  try {
    d.handle.selectLayer('u-pokretu');
    await flush();
    await vi.dynamicImportSettled();
    await flush();
    const index = factory.mock.calls.findIndex(([o]) => o.container.dataset.testid === 'map-canvas');
    expect(index).toBeGreaterThanOrEqual(0);
    const map = factory.mock.results[index].value;
    const options = factory.mock.calls[index][0];
    expect(map.network?.()).toBe(oldNet);
    deployed = true;
    d.tick();
    await flush();
    await flush();
    expect(map.network?.()).toBe(newNet);
    const vehicle = map.vehicles!()[0];
    const p = toPlane(vehicle.lon, vehicle.lat);
    const expected = newNet.toPathPoint(0, 8427.7);
    expect(Math.hypot(p.x - expected.x, p.y - expected.y)).toBeLessThan(1);
    expect(options.reloadNetwork).toBeTypeOf('function');
    expect(await options.loadNetwork!()).toBe(newNet);
    expect(loadNetwork).toHaveBeenCalledTimes(2);
  } finally { d.handle.destroy(); }
});

// After one deploy the map and the schematic host both ask the shared loader
// for the artefact past the cache; while one such request is pending the
// second joins it (review of lane/t-schema, finding 2).
it('coalesces concurrent forced network reloads into one request, and a later one asks again', async () => {
  const net = decodeNetwork(graphBefore);
  let finish!: (value: typeof net | null) => void;
  const loadNetwork = vi.fn(() => new Promise<typeof net | null>((resolve) => { finish = resolve; }));
  const factory = vi.fn((options: CityMapOptions) => createCityMap(options, {
    now: () => NOW, loadMaplibre: async () => { throw new Error('no WebGL'); },
  }));
  const d = mount({ mapFactory: factory, deps: { loadNetwork } });
  try {
    d.handle.selectLayer('u-pokretu');
    await flush();
    finish(net);
    await flush();
    const options = factory.mock.calls.find(([o]) => o.container.dataset.testid === 'map-canvas')![0];
    expect(loadNetwork).toHaveBeenCalledTimes(1);
    const first = options.reloadNetwork!();
    const second = options.reloadNetwork!();
    expect(loadNetwork).toHaveBeenCalledTimes(2);
    finish(net);
    expect(await first).toBe(net);
    expect(await second).toBe(net);
    // Settled: the next forced call is a new request, and the plain loader now answers with it.
    const third = options.reloadNetwork!();
    expect(loadNetwork).toHaveBeenCalledTimes(3);
    finish(net);
    expect(await third).toBe(net);
    expect(await options.loadNetwork!()).toBe(net);
    expect(loadNetwork).toHaveBeenCalledTimes(3);
  } finally { d.handle.destroy(); }
});

describe('the stop catalogue failing (WP4)', () => {
  const TRG = { id: '106_1', name: 'Trg bana J. Jelačića', lon: 15.97726, lat: 45.81286, routes: ['6', '11'] };
  it('says once that the timetable is unavailable, in one row that is not busy, and asks again at most three times', async () => {
    const load = vi.mocked((await import('../../app/src/core/screens')).loadStops);
    load.mockClear();
    load.mockImplementation(async () => { throw new Error('stops-unavailable'); });
    try {
      const { root, tick } = mount();
      await flush();
      expect(root.querySelector('[data-testid=day-departures]')).toBeNull(); // no chosen origin, not an unavailable default board
      for (let i = 0; i < 5; i += 1) { tick(); await flush(); }
      expect(load).toHaveBeenCalledTimes(3);
      expect(root.querySelector('[data-testid=day-departures]')).toBeNull();
    } finally {
      load.mockImplementation(async () => []);
    }
  });
  it('a retry that answers can board an explicitly chosen stop', async () => {
    fixedContext();
    const load = vi.mocked((await import('../../app/src/core/screens')).loadStops);
    load.mockClear();
    load.mockImplementationOnce(async () => { throw new Error('stops-unavailable'); }).mockImplementationOnce(async () => [TRG]);
    const { root, tick } = mount();
    // The draw after the failure asks again; the second answer lands.
    for (let i = 0; i < 3; i += 1) { tick(); await flush(); }
    expect(load).toHaveBeenCalledTimes(2);
    const section = root.querySelector('section.sada-departures')!;
    expect(section.getAttribute('aria-label')).toBe('Sljedeći polasci, Trg bana J. Jelačića');
    expect(text(section)).not.toContain('nije dostupan');
  });
});
describe('shell and navigation', () => {
  it('renders the wordmark and four phone tabs Sada · Karta · Statistika · Još; no session element, no safety shortcut, no kvart select, no sidebar, no canvas', () => {
    const { root } = mount();
    expect(text(root.querySelector('.ki-wordmark'))).toBe('Kaj ima?');
    expect(root.querySelector('[data-testid=session-label]')).toBeNull();
    expect(root.querySelector('[data-testid=safety-shortcut]')).toBeNull();
    expect([...root.querySelectorAll('.ki-tabs .ki-tab')].map((t) => text(t))).toEqual(['Sada', 'Karta', 'Statistika', 'Još']);
    // Događanja is a Još row now [O-51], never a tab.
    expect(root.querySelector('.ki-tabs [data-layer=kultura]')).toBeNull();
    expect(root.querySelector('[data-testid=tab-more]')).not.toBeNull();
    expect(root.querySelectorAll('.ki-side-link')).toHaveLength(0);
    expect(root.querySelector('[data-testid=kvart-select]')).toBeNull();
    expect(root.querySelector('main#ki-main')).not.toBeNull();
    expect(root.querySelectorAll('canvas')).toHaveLength(0);
    expect(root.querySelector('#layer-grad-sada')).not.toBeNull();
  });
  it('names the app and the active domain in the one hidden h1 and the document title', () => {
    const { root } = mount();
    const title = root.querySelector<HTMLElement>('[data-testid=dash-title]')!;
    expect(title.tagName).toBe('H1');
    expect(title.classList.contains('visually-hidden')).toBe(true);
    expect(text(title)).toBe('Kaj ima? · Sada');
    openViaMore(root, 'kultura');
    expect(text(title)).toBe('Kaj ima? · Događanja');
    expect(document.title).toBe('Kaj ima? · Događanja');
    // One word for the map everywhere: the tab, the title and the kiosk pill say Karta (layers.u-pokretu).
    click(root, '.ki-tabs [data-action=nav][data-layer=u-pokretu]');
    expect(document.title).toBe('Kaj ima? · Karta');
  });
  it('opens a domain from the tab bar: the workspace swaps and the tab is current', () => {
    const { root } = mount();
    click(root, '.ki-tabs [data-action=nav][data-layer=u-pokretu]');
    expect(root.querySelector('#layer-u-pokretu')).not.toBeNull();
    expect(root.querySelector('#layer-grad-sada')).toBeNull();
    expect(root.querySelector('.ki-tabs [data-layer=u-pokretu]')?.getAttribute('aria-current')).toBe('page');
    expect(root.querySelector('.ki-tabs [data-layer=grad-sada]')?.getAttribute('aria-current')).toBe('false');
  });
  it('Još opens the labelled directory: Spremljeno, then the week’s agenda with its count line, Vrijeme and Grad, then the settings; it names the open domain on its tab', async () => {
    const { root } = mount();
    await flush();
    click(root, '[data-testid=tab-more]');
    await flush();
    expect(root.querySelector('#layer-directory')).not.toBeNull();
    expect(text(root.querySelector('#layer-directory'))).not.toContain('Ostale domene');
    expect([...root.querySelectorAll('.dir-item[data-layer]')].map((a) => a.getAttribute('data-layer'))).toEqual(['kultura', 'zrak-i-nebo', 'uprava-i-pravo']);
    expect([...root.querySelectorAll('#layer-directory h3')].map((h) => text(h))).toEqual(['Spremljeno', 'Odredišta', 'Osobne postavke']);
    expect(text(root.querySelector('[data-testid=saved-section] .city-meta'))).toBe('Spremi liniju, stajalište ili mjesto na karti. Ovdje ih možeš ponovno otvoriti na ovom uređaju.');
    // The fixture's two dated events fall inside the page's seven-day window; nothing is running.
    expect(text(root.querySelector('[data-testid=dir-kultura] .row-title'))).toBe('Događanja ovaj tjedan');
    expect(text(root.querySelector('[data-testid=dir-kultura] .row-sub'))).toBe('2 događanja');
    expect(text(root.querySelector('[data-testid=dir-kultura] .row-sub'))).toMatch(/događanj/);
    expect(root.querySelector('[data-testid=tab-more]')?.getAttribute('aria-expanded')).toBe('true');
    // Every personal setting, in the owner's order (no theme controller in this mount: no theme row).
    expect(settingsKeys(root)).toEqual(['language', 'bike-lanes', 'refresh']);
    click(root, '[data-testid=dir-zrak-i-nebo]');
    expect(root.querySelector('#layer-zrak-i-nebo')).not.toBeNull();
    expect(text(root.querySelector('[data-testid=tab-more]'))).toBe('Vrijeme');
    expect(root.querySelector('[data-testid=tab-more]')?.getAttribute('aria-current')).toBe('page');
  });
  // Rework 2026-12: the session row, the countdown switch and the /hitno link went with the session, and the
  // Sigurnost row with its layer (L3).
  it('Još lists no session row and no countdown row on either surface, and links /o-aplikaciji/ first and never /hitno', async () => {
    for (const wide of [false, true]) {
      const { root, handle } = mount({ wide });
      await flush();
      click(root, wide ? '[data-testid=status-more]' : '[data-testid=tab-more]');
      expect(root.querySelector('#layer-directory'), `wide=${wide}`).not.toBeNull();
      expect(root.querySelector('[data-testid=dir-session]')).toBeNull();
      expect(root.querySelector('[data-testid=dir-countdown]')).toBeNull();
      expect(settingsKeys(root)).toEqual(['language', 'bike-lanes', 'refresh']);
      expect(root.querySelector('[data-testid=dir-sigurnost]')).toBeNull();
      expect([...root.querySelectorAll('.dir-pages a')].map((a) => a.getAttribute('href'))).toEqual(['/o-aplikaciji/', '/izvori/', '/privatnost/', '/pristupacnost/']);
      expect(root.querySelector('a[href="/hitno"]')).toBeNull();
      handle.destroy();
    }
  });
  it('offers no in-app-highlights control even when old preferences exist', () => {
    const legacy = '{"works":true}';
    localStorage.setItem('kajima:notify:v1', legacy);
    const { root, handle } = mount();
    try {
      click(root, '[data-testid=tab-more]');
      expect(root.querySelector('[data-testid=dir-notify]')).toBeNull();
      expect(root.querySelector('[data-action=notify]')).toBeNull();
      expect(document.querySelector('[data-testid=notify-sheet]')).toBeNull();
      expect(localStorage.getItem('kajima:notify:v1')).toBe(legacy);
    } finally { handle.destroy(); }
  });
  it('remembers the last layer for the next visit in the tab and ignores an invalid stored value (R-60)', () => {
    const first = mount();
    openViaMore(first.root, 'uprava-i-pravo');
    expect(sessionStorage.getItem(LAYER_STORAGE_KEY)).toBe('uprava-i-pravo');
    first.handle.destroy();
    const second = mount();
    expect(second.root.querySelector('#layer-uprava-i-pravo')).not.toBeNull();
    second.handle.destroy();
    sessionStorage.setItem(LAYER_STORAGE_KEY, 'not-a-real-layer');
    expect(mount().root.querySelector('#layer-grad-sada')).not.toBeNull();
  });
  it('save and unsave bubble from any workspace control into the saved store, which persists them', () => {
    const { root } = mount();
    // Probes on the shell root itself, which no region repaint reconciles away; the detail head's own buttons are T2.7's.
    const shell = root.querySelector<HTMLElement>('.ki')!;
    shell.insertAdjacentHTML('beforeend', '<button type="button" data-action="save" data-kind="route" data-id="6" data-testid="probe-save"></button><button type="button" data-action="unsave" data-kind="route" data-id="6" data-testid="probe-unsave"></button>');
    click(root, '[data-testid=probe-save]');
    expect(JSON.parse(localStorage.getItem(SAVED_STORAGE_KEY) ?? 'null')).toEqual([{ kind: 'route', id: '6' }]);
    click(root, '[data-testid=probe-unsave]');
    expect(JSON.parse(localStorage.getItem(SAVED_STORAGE_KEY) ?? 'null')).toEqual([]);
  });
  it.each([
    ['hr', 'Možeš spremiti najviše 12 stavki. Ukloni jednu da spremiš novu.'],
    ['en', 'You can save up to 12 items. Remove one to save another.'],
  ] as const)('announces only a new save over the limit in %s, without changing the current place', async (locale, message) => {
    const held = Array.from({ length: 12 }, (_, i) => ({ kind: 'route', id: String(i) }));
    localStorage.setItem(SAVED_STORAGE_KEY, JSON.stringify(held));
    const { root, handle } = mount({ lightweight: true, deps: { i18n: createDefaultI18n(locale) } });
    try {
      await flush();
      const shell = root.querySelector<HTMLElement>('.ki')!;
      const place = text(root.querySelector('[data-testid=sada-place]'));
      shell.insertAdjacentHTML('beforeend', '<button data-action="save" data-kind="route" data-id="1" data-testid="probe-duplicate"></button><button data-action="city-save" data-id="new-place" data-testid="probe-new-place"></button><button data-action="save" data-kind="stop" data-id="new-stop" data-testid="probe-new-stop"></button><button data-action="unsave" data-kind="route" data-id="1" data-testid="probe-remove"></button>');
      const feedback = () => text(root.querySelector('[data-testid=announce-polite]'));
      click(root, '[data-testid=probe-duplicate]');
      expect(feedback()).toBe('');
      click(root, '[data-testid=probe-new-stop]');
      expect(feedback()).toBe(message);
      click(root, '[data-testid=probe-new-place]');
      expect(feedback()).toBe(message);
      expect(JSON.parse(localStorage.getItem(SAVED_STORAGE_KEY)!)).toEqual(held);
      click(root, '[data-testid=probe-remove]');
      click(root, '[data-testid=probe-new-place]');
      expect(feedback()).toBe('');
      expect(JSON.parse(localStorage.getItem(SAVED_STORAGE_KEY)!)).toContainEqual({ kind: 'place', id: 'new-place' });
      expect(text(root.querySelector('[data-testid=sada-place]'))).toBe(place);
    } finally { handle.destroy(); }
  });
});
describe('Još\'s settings rows', () => {
  it('the refresh switch pauses every poll behind the paused banner, and the language row switches the page live', async () => {
    const { root, fetchData, tick } = mount();
    await flush();
    click(root, '[data-testid=tab-more]');
    // Refreshing: a switch whose sub-line is the state; off, the banner says so and no poll goes out.
    const refresh = root.querySelector<HTMLElement>('[data-testid=dir-refresh]')!;
    expect(refresh.getAttribute('role')).toBe('switch');
    expect(refresh.getAttribute('aria-checked')).toBe('true');
    expect(text(refresh)).toBe('Osvježavanje podataka Uključeno');
    refresh.click();
    expect(refresh.getAttribute('aria-checked')).toBe('false');
    expect(text(refresh.querySelector('.row-sub'))).toBe('Zaustavljeno');
    expect(root.querySelector('[data-testid=paused-banner]')).not.toBeNull();
    fetchData.mockClear();
    tick();
    await flush();
    expect(fetchData).not.toHaveBeenCalled();
    // The banner's own way back switches the row on again.
    click(root, '[data-testid=paused-banner] [data-action=resume]');
    expect(root.querySelector('[data-testid=paused-banner]')).toBeNull();
    expect(root.querySelector('[data-testid=dir-refresh]')?.getAttribute('aria-checked')).toBe('true');
    // The language: one row that speaks the language a tap moves to (owner, 30 Sep 2026), so a reader who does not
    // understand the page finds it in their own words; the sub-line says the current one in the page's language.
    const language = root.querySelector<HTMLElement>('[data-testid=dir-language]')!;
    expect(language.hasAttribute('role')).toBe(false);
    expect(text(language.querySelector('.row-title'))).toBe('Language: English');
    expect(text(language.querySelector('.row-sub'))).toBe('Trenutno: hrvatski');
    expect(language.getAttribute('aria-label')).toBe('Language: English. Change the language to English.');
    expect(language.getAttribute('lang'), 'the name is read in the voice of the language it names').toBe('en');
    expect(language.querySelector('.row-title')?.getAttribute('lang')).toBe('en');
    expect(language.querySelector('.row-sub')?.getAttribute('lang')).toBe('hr');
    language.click();
    expect(text(language.querySelector('.row-title'))).toBe('Jezik: hrvatski');
    expect(text(language.querySelector('.row-sub'))).toBe('Currently: English');
    expect(language.getAttribute('aria-label')).toBe('Jezik: hrvatski. Promijeni jezik u hrvatski.');
    expect(language.getAttribute('lang')).toBe('hr');
    expect(language.querySelector('.row-title')?.getAttribute('lang')).toBe('hr');
    expect(language.querySelector('.row-sub')?.getAttribute('lang')).toBe('en');
    expect(text(root.querySelector('[data-testid=dash-title]'))).toBe('Kaj ima? · More');
    expect([...root.querySelectorAll('.ki-tabs .ki-tab')].map((t) => text(t))).toEqual(['Now', 'Map', 'Statistics', 'More']);
    expect(localStorage.getItem('vidikovac-locale')).toBe('en');
    language.click();
    expect(text(language)).toBe('Language: English Trenutno: hrvatski');
  });
  it('the rows are reconciled: a tap keeps the pressed row focused, and the language row keeps the focus while the whole client is said again in English', () => {
    const { root } = mount();
    click(root, '[data-testid=tab-more]');
    const lanes = root.querySelector<HTMLButtonElement>('[data-testid=dir-bike-lanes]')!;
    lanes.focus();
    expect(document.activeElement).toBe(lanes);
    lanes.click();
    expect(lanes.getAttribute('aria-checked')).toBe('true');
    expect(text(lanes.querySelector('.row-sub'))).toBe(hr.directory.bikeLanesAlways);
    expect(root.querySelector('[data-testid=dir-bike-lanes]')).toBe(lanes);
    expect(document.activeElement).toBe(lanes);
    const refresh = root.querySelector<HTMLButtonElement>('[data-testid=dir-refresh]')!;
    refresh.focus();
    refresh.click();
    expect(root.querySelector('[data-testid=dir-bike-lanes]')).toBe(lanes);
    expect(document.activeElement).toBe(refresh);
    expect(text(refresh.querySelector('.row-sub'))).toBe('Zaustavljeno');
    const language = root.querySelector<HTMLButtonElement>('[data-testid=dir-language]')!;
    language.focus();
    language.click();
    expect(root.querySelector('[data-testid=dir-language]')).toBe(language);
    expect(document.activeElement).toBe(language);
    expect(document.documentElement.lang).toBe('en');
    expect([...root.querySelectorAll('#layer-directory h3')].map((h) => text(h))).toEqual(['Saved', 'Destinations', 'Preferences']);
    // The value is announced by the row's own text: the sub-line is a polite live region.
    expect(language.querySelector('.row-sub')?.getAttribute('aria-live')).toBe('polite');
    language.click();
    expect(document.documentElement.lang).toBe('hr');
  });
  it('the theme row cycles the preference in its fixed order and the page takes the theme at once', () => {
    const theme = realTheme();
    const { root, handle } = mount({ deps: { theme } });
    click(root, '[data-testid=tab-more]');
    expect(settingsKeys(root)).toEqual(['language', 'theme', 'bike-lanes', 'refresh']);
    const row = root.querySelector<HTMLButtonElement>('[data-testid=dir-theme]')!;
    expect(row.hasAttribute('role')).toBe(false);
    expect(row.hasAttribute('aria-pressed')).toBe(false);
    expect(text(row)).toBe(`${hr.common.theme.label} ${hr.common.theme.auto}`);
    expect(row.getAttribute('aria-label')).toBe(`Tema: ${hr.common.theme.auto}. Sljedeća: ${hr.common.theme.light}.`);
    row.focus();
    const seen: string[] = [];
    for (let i = 0; i < THEME_PREFERENCES.length; i += 1) {
      row.click();
      seen.push(document.documentElement.getAttribute('data-theme') ?? '');
      expect(text(row.querySelector('.row-sub'))).toBe(hr.common.theme[theme.getPreference()]);
      expect(root.querySelector('[data-testid=dir-theme]')).toBe(row);
      expect(document.activeElement).toBe(row);
    }
    expect(seen).toEqual([...THEME_PREFERENCES.slice(1), THEME_PREFERENCES[0]]);
    row.click();
    row.click();
    expect(document.documentElement.getAttribute('data-theme-resolved')).toBe('dark');
    expect(row.getAttribute('aria-label')).toBe(`Tema: ${hr.common.theme.dark}. Sljedeća: ${hr.common.theme.solar}.`);
    handle.destroy();
    theme.destroy();
    document.documentElement.removeAttribute('data-theme');
    document.documentElement.removeAttribute('data-theme-resolved');
  });
});
describe('polling on the feed store', () => {
  it('fetches the active domain’s modules from the mount, with no token, then only the new domain’s after a switch', async () => {
    const { root, fetchData, tick } = mount();
    await flush();
    // Current Sada answers and the header, without unused forecast/reference sources.
    expect(fetchData.mock.calls.map((c) => c[0]).sort()).toEqual(['dhmz-cap', 'dhmz-now', 'dogadanja', 'kultura-zg', 'programi', 'prometnice', 'zet-rt']);
    expect(fetchData.mock.calls.every((call) => typeof call[0] === 'string')).toBe(true);
    // Kultura is a Još row now: the directory's own refresh is cleared away, the row's switch is what is measured.
    click(root, '[data-testid=tab-more]');
    await flush();
    fetchData.mockClear();
    click(root, '[data-testid=dir-kultura]');
    await flush();
    // Kultura lists the City's programme and the libraries' beside dogadanja (U3); the shell's own dhmz-now (the
    // header's weather chip, SHELL_MODULES) rides along on every layer.
    expect(fetchData.mock.calls.map((c) => c[0])).toEqual(['dogadanja', 'kultura-zg', 'programi', 'dhmz-now']);
    fetchData.mockClear();
    tick();
    await flush();
    expect(fetchData).toHaveBeenCalledTimes(4);
  });
  it.each([false, true])('polls only Sada answer/header sources (wide=%s), loading others on their destinations', async wide => {
    const { handle, fetchData, ticks } = mount({ wide, lightweight: true });
    const unused: ModuleId[] = ['dhmz-forecast', 'emsc', 'glasnik', 'dhmz-hourly', 'dhmz-radar', 'dhmz-bio', 'dhmz-waves'];
    const used: ModuleId[] = ['dhmz-now', 'dhmz-cap', 'zet-rt', 'prometnice', 'dogadanja', 'kultura-zg', 'programi'];
    try {
      await flush();
      expect(fetchData.mock.calls.map(([id]) => id).sort()).toEqual([...used].sort());
      fetchData.mockClear();
      ticks.find(t => !t.cleared && t.ms === 30_000)!.fn(); await flush();
      expect(fetchData.mock.calls.map(([id]) => id).sort()).toEqual(used.filter(id => id !== 'zet-rt').sort());
      expect(fetchData.mock.calls.some(([id]) => unused.includes(id))).toBe(false);
      fetchData.mockClear(); handle.selectLayer('zrak-i-nebo'); await flush();
      for (const id of unused.filter(id => id !== 'glasnik')) expect(fetchData.mock.calls.filter(([module]) => module === id)).toHaveLength(1);
      fetchData.mockClear(); handle.selectLayer('uprava-i-pravo'); await flush();
      expect(fetchData.mock.calls.filter(([id]) => id === 'glasnik')).toHaveLength(1);
    } finally { handle.destroy(); }
  });

  it('polls transit on its own beat (fallback, source phase or validUntil) and everything else every 30 s, refreshing only the due lane (R-TE4)', async () => {
    const { armed, fetchData, ticks } = mount();
    await flush();
    // Whatever the active domain's modules are today, the slow lane is all of them but transit.
    const active = [...new Set(fetchData.mock.calls.map((c) => c[0]))];
    // The two network lanes and the independent visible age clock.
    expect(armed()).toEqual([POLL_FALLBACK_MS, 15_000, 30_000]);
    fetchData.mockClear();
    ticks.find((t) => !t.cleared && t.ms === POLL_FALLBACK_MS)!.fn();
    await flush();
    expect(fetchData.mock.calls.map((c) => c[0])).toEqual(['zet-rt']);
    fetchData.mockClear();
    ticks.find((t) => !t.cleared && t.ms === 30_000)!.fn();
    await flush();
    expect(fetchData.mock.calls.map((c) => c[0]).sort()).toEqual(active.filter((m) => m !== 'zet-rt').sort());

    const aligned = mount({ snapshot: (module) => ({ ...snapshotOf(module), ...(module === 'zet-rt' ? { sourceUpdatedAt: new Date(NOW - 5_000).toISOString() } : {}) }) });
    await flush();
    expect(aligned.armed()).toEqual([8_500, 15_000, 30_000]);
    const twin = mount({ snapshot: (module) => ({ ...snapshotOf(module), ...(module === 'zet-rt' ? { sourceUpdatedAt: new Date(NOW - 5_000).toISOString(), validUntil: new Date(NOW + 6_500).toISOString() } : {}) }) });
    await flush();
    expect(twin.armed()).toEqual([8_000, 15_000, 30_000]);
  });
});

describe('the page seen again (lane tab-return)', () => {
  function visibility(initial: 'hidden' | 'visible') {
    let state = initial;
    const original = Object.getOwnPropertyDescriptor(document, 'visibilityState');
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
    return {
      set(next: typeof initial) { state = next; document.dispatchEvent(new Event('visibilitychange')); },
      cached(type: 'pagehide' | 'pageshow') { window.dispatchEvent(Object.assign(new Event(type), { persisted: true })); },
      cleanup() {
        if (original) Object.defineProperty(document, 'visibilityState', original);
        else delete (document as unknown as Record<string, unknown>).visibilityState;
      },
    };
  }
  const timed = { setInterval: (fn: () => void, ms: number) => setInterval(fn, ms), clearInterval: (h: unknown) => clearInterval(h as ReturnType<typeof setInterval>) };

  it('defers an initially hidden boot, makes one foreground request per source, and stops timers on destroy', async () => {
    vi.useFakeTimers({ now: NOW });
    const page = visibility('hidden');
    const cityFetch = vi.fn(async (url: RequestInfo | URL) => Response.json(String(url).endsWith('/manifest')
      ? { schema: 1, sources: [] } : { schema: 1, bikes: [], sources: [] }));
    const { handle, fetchData, root } = mount({ lightweight: true, now: Date.now, deps: {
      ...timed, cityStore: createCityStore(cityFetch as typeof fetch, { lifecycle: 'external' }),
    } });
    try {
      await vi.advanceTimersByTimeAsync(120_000);
      expect(fetchData).not.toHaveBeenCalled();
      expect(cityFetch).not.toHaveBeenCalled();
      expect(loadStops).not.toHaveBeenCalled();
      page.set('visible');
      await vi.advanceTimersByTimeAsync(0);
      const modules = fetchData.mock.calls.map(([id]) => id);
      expect(modules).toContain('dhmz-now');
      expect(modules.length).toBe(new Set(modules).size);
      expect(cityFetch.mock.calls.map(([url]) => url).sort()).toEqual(['/api/city/live', '/api/city/manifest']);
      expect(root.querySelector('[data-testid=paused-banner]')).toBeNull();
      handle.destroy();
      await vi.advanceTimersByTimeAsync(120_000);
      expect(fetchData).toHaveBeenCalledTimes(modules.length);
      expect(cityFetch).toHaveBeenCalledTimes(2);
    } finally { handle.destroy(); page.cleanup(); vi.useRealTimers(); }
  });

  it.each([true, false])('ages paused Weather warnings and air with weather observation=%s, without requests', async observation => {
    vi.useFakeTimers({ now: NOW });
    const page = visibility('visible');
    const city = fakeCityStore({ ...emptyCity(), live: {
      schema: 1, generatedAt: new Date(NOW).toISOString(), bikes: [], consultations: [],
      sources: [{ id: 'air', name: 'air', url: 'https://example.test', licence: 'Open', status: 'live', count: 1, fetchedAt: new Date(NOW).toISOString() }],
      air: [{ id: '155', name: 'Zagreb-1', lon: 15.97, lat: 45.81, index: 2, observedAt: new Date(NOW - 6 * 3600_000 + 60_000).toISOString() }],
    } });
    const ensure = vi.spyOn(city, 'ensure'), refresh = vi.spyOn(city, 'refresh');
    const { handle, fetchData, root } = mount({ lightweight: true, now: Date.now, deps: { ...timed, cityStore: city }, snapshot: module => {
      if (module === 'dhmz-cap') return base(module, [{ id: 'expiring', module, kind: 'warning', tier: 'open', title: 'Warning', severity: 'moderate', at: new Date(NOW - 60_000).toISOString(), until: new Date(NOW + 60_000).toISOString(), data: { event: 'Wind' } }]);
      if (module === 'dhmz-now' && !observation) return base(module);
      return snapshotOf(module);
    } });
    try {
      handle.selectLayer('zrak-i-nebo'); await vi.advanceTimersByTimeAsync(0);
      click(root, '[data-testid=tab-more]'); click(root, '[data-testid=dir-refresh]');
      handle.restore('#layer=zrak-i-nebo'); await vi.advanceTimersByTimeAsync(0);
      expect(root.querySelectorAll('[data-testid=warning-row]')).toHaveLength(1);
      const air = () => text(root.querySelector('[data-selection*="air-155"]'));
      expect(air()).toContain(hr.city['airIndex-2']);
      fetchData.mockClear(); ensure.mockClear(); refresh.mockClear();
      await vi.advanceTimersByTimeAsync(120_000);
      expect(root.querySelectorAll('[data-testid=warning-row]')).toHaveLength(0);
      expect(air()).toContain(hr.city.freshUnknown);
      expect(fetchData).not.toHaveBeenCalled(); expect(ensure).not.toHaveBeenCalled(); expect(refresh).not.toHaveBeenCalled();
    } finally { handle.destroy(); page.cleanup(); vi.useRealTimers(); }
  });

  it('keeps the user pause through bfcache return but ages held weather and departures without network', async () => {
    fixedContext();
    vi.useFakeTimers({ now: NOW });
    const page = visibility('visible');
    catalogue([TRG]);
    const held: DepartureBoard = { operator: 'zet', stopId: TRG.id, stopName: TRG.name, status: 'live', generatedAt: new Date(NOW).toISOString(),
      departures: [{ operator: 'zet', tripId: 'held-trip', routeId: '6', routeName: '6', headsign: 'TeSt HeLd', at: new Date(NOW + 20_000).toISOString() }] };
    const ensure = vi.fn();
    const cityFetch = vi.fn(async (url: RequestInfo | URL) => Response.json(String(url).endsWith('/manifest')
      ? { schema: 1, sources: [] } : { schema: 1, bikes: [], sources: [] }));
    const { handle, fetchData, root } = mount({ lightweight: true, now: Date.now, snapshot: module => {
      const snapshot = snapshotOf(module);
      return module === 'dhmz-now' ? { ...snapshot, items: snapshot.items.map(item => ({ ...item, at: new Date(NOW - 3 * 60 * 60_000 + 15_000).toISOString() })) } : snapshot;
    }, deps: { ...timed, cityStore: createCityStore(cityFetch as typeof fetch, { lifecycle: 'external' }),
      createBoards: () => ({ get: (operator, stopId) => operator === 'zet' && stopId === TRG.id ? held : undefined, ensure, destroy: vi.fn() }),
    } });
    try {
      await vi.advanceTimersByTimeAsync(0);
      const weather = () => root.querySelector('[data-testid=status-weather]');
      const departures = () => root.querySelectorAll('[data-testid=day-departures] > li.sada-departure');
      expect(weather()?.hasAttribute('data-stale')).toBe(false);
      expect(departures()).toHaveLength(1);
      click(root, '[data-testid=tab-more]');
      click(root, '[data-testid=dir-refresh]');
      handle.restore('#layer=grad-sada');
      fetchData.mockClear(); cityFetch.mockClear(); ensure.mockClear();
      page.set('hidden'); page.cached('pagehide');
      await vi.advanceTimersByTimeAsync(16_000);
      expect(weather()?.hasAttribute('data-stale')).toBe(false);
      page.set('visible'); page.cached('pageshow');
      expect(weather()?.getAttribute('data-stale')).toBe('true');
      await vi.advanceTimersByTimeAsync(100_000);
      expect(departures()).toHaveLength(0);
      expect(fetchData).not.toHaveBeenCalled();
      expect(cityFetch).not.toHaveBeenCalled();
      expect(ensure).not.toHaveBeenCalled();
      click(root, '[data-testid=paused-banner] [data-action=resume]');
      await vi.advanceTimersByTimeAsync(0);
      const modules = fetchData.mock.calls.map(([id]) => id);
      expect(modules).toContain('dhmz-now');
      expect(modules.length).toBe(new Set(modules).size);
      expect(cityFetch.mock.calls.map(([url]) => url)).toEqual(['/api/city/live']);
    } finally { handle.destroy(); page.cleanup(); vi.useRealTimers(); }
  });

  it('aborts a default fetch on hide and keeps module retry deadlines through a paired return', async () => {
    vi.useFakeTimers({ now: NOW });
    const page = visibility('visible');
    let firstTransit: AbortSignal | null | undefined;
    const calls: string[] = [];
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const path = String(input);
      if (!path.startsWith('/api/data/')) return Response.json({});
      calls.push(path);
      if (path === '/api/data/dhmz-now' && calls.filter(p => p === path).length === 1) return Response.json({}, { status: 429, headers: { 'retry-after': '60' } });
      if (path === '/api/data/zet-rt' && !firstTransit) {
        firstTransit = init?.signal;
        return new Promise((_resolve, reject) => firstTransit?.addEventListener('abort', () => reject(firstTransit?.reason)));
      }
      return Response.json(snapshotOf(path.split('/').at(-1) as ModuleId));
    });
    const { handle } = mount({ lightweight: true, now: Date.now, deps: { ...timed, fetchData: undefined } });
    try {
      await vi.advanceTimersByTimeAsync(0);
      const initial = calls.length;
      page.set('hidden'); page.cached('pagehide');
      expect(firstTransit?.aborted).toBe(true);
      await vi.advanceTimersByTimeAsync(15_000);
      expect(calls).toHaveLength(initial);
      page.set('visible'); page.cached('pageshow');
      await vi.advanceTimersByTimeAsync(0);
      expect(calls.slice(initial)).toHaveLength(initial - 1);
      expect(calls.filter(p => p === '/api/data/dhmz-now')).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(59_999);
      expect(calls.filter(p => p === '/api/data/dhmz-now')).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(calls.filter(p => p === '/api/data/dhmz-now')).toHaveLength(2);
    } finally { handle.destroy(); page.cleanup(); fetch.mockRestore(); vi.useRealTimers(); }
  });

  it('does not label the newest held module fetch as aggregate offline data age', async () => {
    const { root, handle } = mount({ lightweight: true, deps: { pwa: {
      snapshot: () => ({ offline: true, dataAt: null, updateReady: false }), subscribe: () => () => {}, applyUpdate: () => {},
    } } });
    try {
      await flush();
      expect(root.querySelector('[data-testid=pwa-offline]')).not.toBeNull();
      expect(root.querySelector('.ki-pwa-age')).toBeNull();
    } finally { handle.destroy(); }
  });

  it('asks every feed at once after a while away, not on the next beat, and nothing after a glance at another tab', async () => {
    let t = NOW;
    let state = 'visible';
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
    const flip = (next: string): void => { state = next; document.dispatchEvent(new Event('visibilitychange')); };
    try {
      const { fetchData, handle } = mount({ now: () => t });
      await flush();
      const active = [...new Set(fetchData.mock.calls.map((c) => c[0]))].sort();
      fetchData.mockClear();
      flip('hidden');
      t += 3_000;
      flip('visible');
      await flush();
      expect(fetchData).not.toHaveBeenCalled(); // a glance away: the beats carry on
      flip('hidden');
      t += 120_000; // two minutes in another tab, or a locked phone
      flip('visible');
      await flush();
      expect(fetchData.mock.calls.map((c) => c[0]).sort()).toEqual(active);
      handle.destroy();
      fetchData.mockClear();
      flip('hidden');
      t += 120_000;
      flip('visible');
      await flush();
      expect(fetchData).not.toHaveBeenCalled(); // a destroyed page listens to nothing
    } finally {
      delete (document as unknown as Record<string, unknown>).visibilityState;
    }
  });
});

describe('reconciliation across polls', () => {
  it('preserves a transport search and its caret before a renderer can reparent the controller', async () => {
    const { root, tick, handle } = mount();
    await flush();
    handle.selectLayer('u-pokretu');
    const input = root.querySelector<HTMLInputElement>('[data-testid=transport-search]')!;
    input.focus();
    input.value = 'Trg';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.setSelectionRange(1, 2);
    tick();
    await flush();
    expect(root.querySelector('[data-testid=transport-search]')).toBe(input);
    expect(document.activeElement).toBe(input);
    expect(input.value).toBe('Trg');
    expect(input.selectionStart).toBe(1);
    expect(input.selectionEnd).toBe(2);
    handle.destroy();
  });
  it('keeps the workspace node, the focused search field and its typed text through a poll, filtering as you type', async () => {
    const { root, tick } = mount();
    await flush();
    openViaMore(root, 'kultura');
    await flush();
    const section = root.querySelector('#layer-kultura')!;
    const input = root.querySelector<HTMLInputElement>('#events-search')!;
    input.focus();
    input.value = 'keramik';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    const rows = () => [...root.querySelectorAll('[data-testid=event-row]')].map(text).join(' ');
    expect(rows()).toContain('Radionica keramike');
    expect(rows()).not.toContain('Koncert u parku');
    tick();
    await flush();
    expect(root.querySelector('#layer-kultura')).toBe(section);
    expect(document.activeElement).toBe(input);
    expect(input.value).toBe('keramik');
    expect(rows()).not.toContain('Koncert u parku');
  });
  it('opens an item detail in place, and Back returns to the list', async () => {
    const { root } = mount();
    await flush();
    openViaMore(root, 'kultura');
    await flush();
    click(root, '[data-testid=event-row] [data-action=select]');
    expect(root.querySelector('.ws-split')?.getAttribute('data-detail-open')).toBe('true');
    expect(text(root.querySelector('#ws-detail-title'))).toBe('Koncert u parku');
    click(root, '[data-action=back]');
    expect(root.querySelector('.ws-split')?.getAttribute('data-detail-open')).toBe('false');
  });
  it('item actions read the current item through delegation, never a closure from an earlier render', async () => {
    const onItemCopy = vi.fn();
    const onItemShare = vi.fn();
    const { root } = mount({ deps: { onItemCopy, onItemShare } });
    await flush();
    openViaMore(root, 'kultura');
    await flush();
    click(root, '[data-testid=event-row] [data-action=select]');
    click(root, '[data-action=copy-item]');
    expect(onItemCopy.mock.calls[0]![0].title).toBe('Koncert u parku');
    click(root, '[data-action=share-item]');
    expect(onItemShare.mock.calls[0]![0].link).toBe('https://kulturpunkt.hr/1');
  });
});
describe('failure and recovery', () => {
  it('keeps the last good data marked stale when a module fails, and a failed module offers a retry that fetches again', async () => {
    let failNow = false;
    const { root, fetchData, tick, handle } = mount({ snapshot: (module) => {
      if (module === 'glasnik') throw new Error('down');
      if (failNow && module === 'dhmz-now') throw new Error('boom');
      return snapshotOf(module);
    } });
    await flush();
    // Sada retains the last source observation; the detailed retry lives on its module's page.
    const weather = text(root.querySelector('[data-kind=weather] .nearby-title'));
    expect(weather).not.toBe('');
    expect(root.querySelector('#layer-grad-sada [data-action=retry]')).toBeNull();
    failNow = true;
    tick();
    await flush();
    // The weather failed after a good answer: Sada keeps its sentence, Vrijeme keeps 21 °C marked stale.
    expect(text(root.querySelector('[data-kind=weather] .nearby-title'))).toBe(weather);
    expect(root.querySelector('[data-kind=weather]')?.getAttribute('data-state')).toBe('stale');
    handle.selectLayer('zrak-i-nebo');
    await flush();
    expect(root.querySelector('#layer-zrak-i-nebo [data-testid=panel-status][data-status=stale]')).not.toBeNull();
    expect(text(root.querySelector('#layer-zrak-i-nebo'))).toContain('21 °C');
    handle.selectLayer('uprava-i-pravo');
    await flush();
    fetchData.mockClear();
    click(root, '#layer-uprava-i-pravo [data-action=retry][data-module=glasnik]');
    await flush();
    expect(fetchData.mock.calls.map((c) => c[0])).toEqual(['glasnik']);
  });
});

describe('the full map view (transport)', () => {
  it('history fetches the restored domain immediately', async () => {
    const { handle, fetchData } = mount();
    await flush();
    fetchData.mockClear();
    handle.restore('#layer=uprava-i-pravo&q=private-text');
    await flush();
    // Grad reads the gazette and the merged events, and the header's weather chip DHMZ's observation.
    expect(fetchData.mock.calls.map((call) => call[0]).sort()).toEqual(['dhmz-now', 'dogadanja', 'glasnik']);
    expect(handle.activeLayer()).toBe('uprava-i-pravo');
    handle.destroy();
  });
  it('records the input modality so a pointer tap paints no heading ring while keyboard focus keeps it', () => {
    const { root } = mount();
    const shell = root.querySelector<HTMLElement>('.ki')!;
    expect(shell.dataset.modality).toBeUndefined();
    shell.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    expect(shell.dataset.modality).toBe('pointer');
    shell.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
    expect(shell.dataset.modality).toBe('keyboard');
    shell.dispatchEvent(new KeyboardEvent('keydown', { key: 'Shift', bubbles: true }));
    expect(shell.dataset.modality).toBe('keyboard');
  });
  function navigationFixture(hash = '') {
    const entries = [{ url: `/${hash}`, state: null as unknown }];
    let index = 0;
    let listener: ((event: 'popstate') => void) | undefined;
    const step = (delta: number) => queueMicrotask(() => {
      if (!entries[index + delta]) return;
      index += delta; listener?.('popstate');
    });
    const port: NonNullable<DashboardDeps['navigationPort']> = {
      read: () => entries[index]!,
      replaceState: (state, url) => { entries[index] = { state, url }; },
      pushState: (state, url) => { entries.splice(++index, Infinity, { state, url }); },
      go: step, nextFrame: queueMicrotask,
      subscribe: fn => { listener = fn; return () => { listener = undefined; }; },
    };
    return { port, entries, current: port.read, step };
  }

  it('switches Još and domains without replaying prior tabs on Back or Forward', async () => {
    const h = navigationFixture();
    const { root, handle } = mount({ wide: true, deps: { navigationPort: h.port } });
    await flush();
    click(root, '[data-testid=status-more]'); await flush();
    expect(h.current().url).toContain('jos=1');
    click(root, '[data-testid=dir-kultura]'); await flush();
    expect(h.entries.map(e => e.url)).toEqual(['/#layer=grad-sada', '/#layer=kultura']);
    h.step(-1); await flush();
    expect(handle.activeLayer()).toBe('grad-sada');
    h.step(1); await flush();
    expect(handle.activeLayer()).toBe('kultura');
    click(root, '[data-testid=status-more]'); await flush();
    root.querySelector<HTMLElement>('.ki')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await flush();
    expect(h.current().url).toBe('/#layer=grad-sada');
    expect(h.entries.map(e => e.url)).toEqual(['/#layer=grad-sada', '/#layer=grad-sada&jos=1']);
    handle.destroy();
  });

  it('replaces event peers, leaves polls and toggles out of history, and restores detail Back by traversal', async () => {
    const h = navigationFixture('#layer=kultura');
    const { root, tick, handle } = mount({ wide: true, deps: { navigationPort: h.port } });
    await flush();
    const rows = () => [...root.querySelectorAll<HTMLElement>('[data-testid=event-row] [data-action=select]')];
    rows()[0]!.focus(); rows()[0]!.click(); await flush();
    const first = h.current().url;
    expect(first).toMatch(/layer=kultura&kind=item&id=[0-9a-f]{16}&module=dogadanja/);
    rows()[1]!.click(); await flush();
    const peer = h.current().url;
    expect(peer).not.toBe(first);
    expect(h.entries).toHaveLength(3);
    tick(); await flush();
    expect(h.current().url).toBe(peer);
    click(root, '[data-action=back]'); await flush();
    expect(h.current().url).toBe('/#layer=kultura');
    expect(root.querySelector('.ws-split')?.getAttribute('data-detail-open')).toBe('false');
    expect(document.activeElement).toBe(rows()[0]);
    expect(h.entries).toHaveLength(3);
    h.step(1); await flush();
    expect(h.current().url).toBe(peer);
    handle.destroy();
  });
  it('keeps the map parent’s private search, scroll and focus through 50 distinct peers', async () => {
    const h = navigationFixture('#layer=u-pokretu');
    const { root, handle } = mount({ wide: true, lightweight: true, deps: { navigationPort: h.port } });
    await flush();
    const search = root.querySelector<HTMLInputElement>('[data-testid=transport-search]')!;
    const sheet = root.querySelector<HTMLElement>('[data-testid=transport-detail]')!;
    search.focus(); search.value = '6'; search.dispatchEvent(new Event('input', { bubbles: true }));
    sheet.scrollTop = 76;
    const link = document.createElement('button');
    link.dataset.action = 'nav'; link.dataset.layer = 'u-pokretu';
    root.querySelector('.ki')!.append(link);
    for (let i = 1; i <= 50; i++) {
      link.dataset.selection = JSON.stringify({ kind: 'route', id: String(i) });
      link.click(); await flush();
    }
    expect(h.entries).toHaveLength(3);
    expect(h.entries.every(entry => !entry.url.includes('query'))).toBe(true);
    h.step(-1); await flush();
    expect(search.value).toBe('6');
    expect(sheet.scrollTop).toBe(76);
    expect(document.activeElement).toBe(search);
    handle.destroy();
  });

  it('canonicalizes legacy direct links and ignores a detail with an invalid layer', async () => {
    const legacy = navigationFixture('#room=AB&ticket=secret&layer=u-pokretu&kind=route&id=6');
    const mountLegacy = mount({ wide: true, deps: { navigationPort: legacy.port } });
    await flush();
    expect(legacy.current().url).toBe('/#layer=u-pokretu&kind=route&id=6');
    mountLegacy.handle.destroy();
    const invalid = navigationFixture('#layer=invalid&kind=stop&id=106_1&q=private');
    const mountInvalid = mount({ wide: true, deps: { navigationPort: invalid.port } });
    await flush();
    expect(invalid.entries.map(entry => entry.url)).toEqual(['/#layer=grad-sada']);
    mountInvalid.handle.destroy();
  });
  it('is a view mode on the shell with the status line kept; Escape and another domain leave it', async () => {
    const mapFactory = vi.fn((_options: CityMapOptions) => ({ update: vi.fn(), destroy: vi.fn(), pause: vi.fn(), resume: vi.fn() }));
    const { root, handle } = mount({ wide: true, mapFactory });
    await flush();
    handle.selectLayer('u-pokretu');
    await flush();
    const dash = root.querySelector<HTMLElement>('.ki')!;
    // The full-map button went with Karta's map menu (WP4); the desk's chevron is what collapses the board into
    // the page's map view.
    expect(root.querySelector('[data-testid=map-full-toggle]')).toBeNull();
    const chevron = root.querySelector<HTMLButtonElement>('.t-sheet-toggle')!;
    chevron.focus();
    chevron.click();
    expect(dash.dataset.view).toBe('map');
    // Karta's own maps; Sada's band (sada-map-canvas) is a map of its own, released when Karta opens.
    const karta = () => mapFactory.mock.calls.map(([o], i) => ({ o, i })).filter(({ o }) => o.container.dataset.testid === 'map-canvas');
    expect(karta()).toHaveLength(1);
    expect(root.querySelector('[data-testid=status-line] [data-testid=status-more]')).not.toBeNull();
    // The map/schema switch stays in the sheet's head, with no group to pick first [O-72].
    const mode = root.querySelector<HTMLButtonElement>('[data-testid=map-mode-toggle]')!;
    mode.focus();
    mode.click();
    expect(karta()).toHaveLength(2);
    expect(karta()[1]?.o.renderer).toBe('schema');
    expect(mapFactory.mock.results[karta()[0]!.i]?.value.destroy).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem('kajima:map-mode:v1')).toBe('schema');
    expect(dash.dataset.view).toBe('map');
    expect(document.activeElement).toBe(mode);
    dash.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(dash.dataset.view).toBe('layers');
    handle.selectLayer('kultura');
    expect(root.querySelector('[data-testid=map-canvas]')).toBeNull();
    handle.destroy();
    // A new desktop page restores schema only for Promet.
    mapFactory.mockClear();
    const desk = mount({ wide: true, mapFactory });
    await flush();
    desk.handle.selectLayer('u-pokretu');
    await flush();
    expect(mapFactory.mock.calls.find(([o])=>o.container.dataset.testid==='map-canvas')?.[0].renderer).toBe('schema');
    await flush();
    expect(mapFactory.mock.calls.filter(([o]) => o.container.dataset.testid === 'map-canvas').at(-1)?.[0].renderer).toBe('schema');
    desk.handle.destroy();
  });
});

describe('the sticky header in flow', () => {
  it('groups the wordmark in one status line with no session pill, no safety control, no desktop search on the phone and no kvart select, and keeps the assertive region visually hidden', () => {
    const { root } = mount();
    const head = root.querySelector<HTMLElement>('header.ki-head');
    expect(head).not.toBeNull();
    expect(head!.dataset.testid).toBe('status-line');
    expect(head!.querySelector('.ki-wordmark')).not.toBeNull();
    expect(head!.querySelector('[data-testid=kvart-select]')).toBeNull();
    expect(head!.querySelector('[data-testid=session-label]')).toBeNull();
    expect(head!.querySelector('[data-testid=safety-shortcut]')).toBeNull();
    expect(head!.querySelector('[data-testid=status-search]')).toBeNull();
    expect(text(root.querySelector('.ki-wordmark'))).toBe('Kaj ima?');
    expect(text(root.querySelector('.ki-wordmark .ki-wordmark-mark'))).toBe('?');
    const alert = root.querySelector<HTMLElement>('[data-testid=announce-assertive]')!;
    expect(alert.classList.contains('visually-hidden')).toBe(true);
    expect(alert.classList.contains('ki-alert')).toBe(true);
    expect(alert.getAttribute('aria-live')).toBe('assertive');
    expect(head!.contains(alert)).toBe(false);
  });
  it('reports the poll on the shell: data-loading is true while a fetch is pending and false once it lands', async () => {
    const pending = mount({ deps: { fetchData: () => new Promise<never>(() => {}) } });
    await flush();
    expect(pending.handle.element.dataset.loading).toBe('true');
    // The header's hairline is for a slow fetch alone (SLOW_FETCH_MS): armed with the fetch, lit only once it fires
    // with the fetch still out, so a poll that answers in time never shows a line (owner, 30 Sep).
    expect(pending.handle.element.dataset.slow).toBeUndefined();
    const slow = pending.ticks.filter((t) => !t.cleared && t.ms === 1_200);
    expect(slow).toHaveLength(1);
    slow[0]!.fn();
    expect(pending.handle.element.dataset.slow).toBe('true');
    pending.handle.destroy();
    expect(pending.ticks.filter((t) => !t.cleared && t.ms === 1_200)).toHaveLength(0);
    const landed = mount();
    await flush();
    expect(landed.handle.element.dataset.loading).toBe('false');
    expect(landed.handle.element.dataset.slow).toBeUndefined();
    expect(landed.ticks.filter((t) => !t.cleared && t.ms === 1_200)).toHaveLength(0);
  });
  it('a silent source raises no banner: the banners row stays empty while the sections carry their own badges (owner, 5 Oct 2026)', async () => {
    const failing = (...down: ModuleId[]) => (module: ModuleId): ModuleSnapshot => {
      if (down.includes(module)) throw new Error('down');
      return snapshotOf(module);
    };
    const two = mount({ snapshot: failing('glasnik', 'emsc') });
    await flush();
    expect(two.root.querySelector('[data-testid=sources-down]')).toBeNull();
    expect(two.root.querySelector('[data-testid=banners]')!.children).toHaveLength(0);
    expect(text(two.root)).not.toContain('ne odgovara');
    two.handle.destroy();
  });
  it('a layer change or a closed directory on the phone scrolls the document to the top; the desktop keeps its scroll', () => {
    const win = globalThis as { scrollTo?: (options: ScrollToOptions) => void };
    const original = win.scrollTo;
    const scrollTo = vi.fn();
    win.scrollTo = scrollTo;
    try {
      const phone = mount();
      click(phone.root, '.ki-tabs [data-action=nav][data-layer=u-pokretu]');
      expect(scrollTo).toHaveBeenCalledWith({ top: 0 });
      scrollTo.mockClear();
      click(phone.root, '[data-testid=tab-more]');
      click(phone.root, '[data-testid=dir-zrak-i-nebo]');
      expect(scrollTo).toHaveBeenCalledWith({ top: 0 });
      phone.handle.destroy();
      scrollTo.mockClear();
      const desk = mount({ wide: true });
      click(desk.root, '[data-testid=status-more]');
      click(desk.root, '[data-testid=dir-kultura]');
      expect(desk.root.querySelector('#layer-kultura')).not.toBeNull();
      expect(scrollTo).not.toHaveBeenCalled();
      desk.handle.destroy();
    } finally {
      win.scrollTo = original;
    }
  });
});

// B.5: the rail is gone, and so is the kvart aside. One shell of five regions
// in reading order on both surfaces; the CSS orders and sizes them but never
// hides a control that exists.
describe('the shell regions', () => {
  it('is four children in order: the status line, banners, main and the tab bar, with no presentation band, no rail, no sidebar, no kvart aside and no FAB slot', () => {
    const { root } = mount();
    const shell = root.querySelector<HTMLElement>('.ki')!;
    const order = [...shell.children].filter((el) => !el.matches('h1, p')).map((el) => el.className);
    expect(order).toEqual(['ki-head ki-status', 'ki-banners', 'ki-main', 'ki-tabbar']);
    expect(shell.querySelector('.ki-presentation')).toBeNull();
    expect(shell.querySelector('.ki-rail')).toBeNull();
    expect(shell.querySelector('nav.ki-side')).toBeNull();
    expect(shell.querySelector('.ki-kvart')).toBeNull();
    const head = shell.querySelector<HTMLElement>('header.ki-head')!;
    expect(head.parentElement).toBe(shell);
    expect(head.dataset.region).toBe('status');
    expect(shell.querySelector('[data-region=fab]')).toBeNull();
    expect(shell.querySelector('nav.ki-tabbar')?.getAttribute('aria-label')).toBe('Domene');
    expect(shell.dataset.fab).toBeUndefined();
  });
});

// T2.7: motion that reports a fact. A workspace switch fades the incoming
// layer in (signage.css's ki-enter); a poll that repaints the same place, or
// a reduced-motion/lightweight page, never sees it move at all.
describe('motion: the workspace fades in on a switch, never on a redraw', () => {
  const main = (root: Root): HTMLElement => root.querySelector<HTMLElement>('[data-testid=dash-view]')!;

  it('marks main with data-enter on a layer switch and clears it once the fallback timer fires', () => {
    const { root, tick } = mount();
    expect(main(root).dataset.enter).toBeUndefined();
    click(root, '.ki-tabs [data-action=nav][data-layer=u-pokretu]');
    expect(main(root).dataset.enter).toBe('1');
    tick();
    expect(main(root).dataset.enter).toBeUndefined();
  });

  it('marks main again when the directory opens, and again when it closes back to a domain', () => {
    const { root } = mount();
    click(root, '[data-testid=tab-more]');
    expect(main(root).dataset.enter).toBe('1');
    click(root, '[data-testid=dir-zrak-i-nebo]');
    expect(main(root).dataset.enter).toBe('1');
  });

  it('never sets it under reducedMotion, even across a real layer switch', () => {
    const { root } = mount({ deps: { reducedMotion: true } });
    click(root, '.ki-tabs [data-action=nav][data-layer=u-pokretu]');
    expect(main(root).dataset.enter).toBeUndefined();
  });

  it('never sets it on the lightweight path', () => {
    const { root } = mount({ lightweight: true });
    click(root, '.ki-tabs [data-action=nav][data-layer=u-pokretu]');
    expect(main(root).dataset.enter).toBeUndefined();
  });

  it('does not mark main on the initial paint, nor on the first poll\'s re-render of the same layer', async () => {
    const { root } = mount();
    expect(main(root).dataset.enter).toBeUndefined();
    await flush();
    expect(main(root).dataset.enter).toBeUndefined();
  });
});

// B.5 / B.8: the status line is one builder painting keyed children by surface;
// the desktop reaches every domain through Još (D10).
describe('the status line', () => {
  const keys = (root: Root): string[] => [...root.querySelector('[data-testid=status-line]')!.children].map((el) => (el as HTMLElement).dataset.key ?? '');

  it('paints the keyed controls in the documented order from the one builder: the weather chip beside the wordmark once an observation is in, Statistika and Još after the spacer at the desk, one row without the clock or a domain bar', async () => {
    const phone = mount();
    expect(keys(phone.root)).toEqual(['wordmark', 'location']);
    expect(phone.root.querySelector('[data-testid=tab-more]')).not.toBeNull();
    await flush();
    expect(keys(phone.root), 'the chip joins once dhmz-now has landed').toEqual(['wordmark', 'weather', 'location']);
    phone.handle.destroy();
    const desk = mount({ wide: true });
    expect(keys(desk.root)).toEqual(['wordmark', 'location', 'space', 'statistics', 'more']);
    await flush();
    expect(keys(desk.root)).toEqual(['wordmark', 'weather', 'location', 'space', 'statistics', 'more']);
    expect(desk.root.querySelector('[data-testid=desk-karta]'), 'no header link into Karta: it stands beside Sada (chunk E)').toBeNull();
    expect(text(desk.root.querySelector('[data-testid=status-more]'))).toBe('Još');
    expect(desk.root.querySelectorAll('.ki-domains [data-layer]')).toHaveLength(0);
    expect(desk.root.querySelector('.ki-domains')).toBeNull();
    expect(desk.root.querySelector('[data-testid=status-clock]')).toBeNull();
    expect(desk.root.querySelector('[data-testid=status-search]')).toBeNull();
    expect(desk.root.querySelector('[data-testid=tab-more]'), 'the desk has no tab bar').toBeNull();
    expect(desk.root.querySelector('[data-testid=cast-fab]')).toBeNull();
    desk.handle.destroy();
  });
  // Rework 2026-12: the pill, "Podijeli grad" and the shield went with the session, on both surfaces and at every
  // moment of the page (the first paint, and after the first poll has landed).
  it('holds no session pill, share button or safety shield on either surface, before or after the first poll', async () => {
    for (const wide of [false, true]) {
      const { root, handle } = mount({ wide });
      for (const moment of ['first paint', 'first poll']) {
        if (moment === 'first poll') await flush();
        const status = root.querySelector<HTMLElement>('[data-testid=status-line]')!;
        for (const key of ['session', 'share', 'safety']) expect(status.querySelector(`[data-key=${key}]`), `${key}, wide=${wide}, ${moment}`).toBeNull();
        for (const id of ['session-label', 'countdown', 'share-city', 'safety-shortcut']) expect(root.querySelector(`[data-testid=${id}]`), `${id}, wide=${wide}, ${moment}`).toBeNull();
      }
      handle.destroy();
    }
  });
  it('the wordmark leads back to Sada inside the app', () => {
    const { root } = mount();
    const wordmark = root.querySelector<HTMLAnchorElement>('.ki-wordmark')!;
    expect(wordmark.getAttribute('href')).toBe('#layer=grad-sada');
    expect(wordmark.getAttribute('aria-label')).toBe('Kaj ima?, natrag na Sada');
    click(root, '.ki-tabs [data-action=nav][data-layer=u-pokretu]');
    click(root, '.ki-wordmark');
    expect(root.querySelector('#layer-grad-sada')).not.toBeNull();
  });
  it('the header carries the weather chip and no clock: the sky\'s glyph and the temperature as the one link into Vrijeme, on both surfaces (owner, 5 Oct 2026) [O-56]', async () => {
    for (const wide of [false, true]) {
      // The first pass leaves the page on Vrijeme (the layer is remembered in the tab's storage); the second starts over, as a fresh visit would.
      sessionStorage.clear();
      localStorage.clear();
      const live = mount({ wide });
      await flush();
      const status = live.root.querySelector<HTMLElement>('[data-testid=status-line]')!;
      expect(status.querySelector('[data-testid=status-clock]')).toBeNull();
      expect(status.querySelector('time')).toBeNull();
      const chip = status.querySelector<HTMLAnchorElement>('[data-testid=status-weather]')!;
      expect(chip, `surface wide=${wide}`).not.toBeNull();
      expect(chip.classList.contains('ki-weather')).toBe(true);
      expect(chip.dataset.key).toBe('weather');
      expect(chip.getAttribute('href')).toBe('#layer=zrak-i-nebo');
      expect(chip.dataset.action).toBe('nav');
      expect(chip.dataset.layer).toBe('zrak-i-nebo');
      expect(text(chip)).toBe('21 °C');
      expect(chip.querySelector('svg use')?.getAttribute('href')).toBe('#icon-sun');
      expect(chip.getAttribute('aria-label')).toBe('vedro, 21 °C, zalazak 19:16. Otvori Vrijeme.');
      expect(chip.getAttribute('aria-current')).toBe('false');
      chip.click();
      expect(live.root.querySelector('#layer-zrak-i-nebo')).not.toBeNull();
      expect(live.root.querySelector<HTMLElement>('[data-testid=status-weather]')!.getAttribute('aria-current')).toBe('page');
      live.handle.destroy();
    }
  });
  it('desktop transport navigation exposes the single search field in lightweight mode: Karta is on the page from the first draw', () => {
    const { root } = mount({ wide: true, lightweight: true });
    expect(root.querySelector('#layer-grad-sada')).not.toBeNull();
    expect(root.querySelector('#layer-u-pokretu')).not.toBeNull();
    expect(root.querySelector('#ki-main [data-testid=transport-search]')).not.toBeNull();
  });
});

// WP4 step 12 (seam S6), rework 2026-12: the phone's sentence is the page's rotation over the templates alone
// (city/sentence-api.ts createLocalSentences), read through the wall's own sequence; no route is asked for it.
describe('Sada\'s sentence (WP4 step 12)', () => {
  it('shows one template sentence with its kicker, within the 80-character budget, and asks no route for it, then or on a poll', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('', { status: 404 }));
    const { root, tick, handle } = mount();
    try {
      await flush();
      expect(root.querySelector('[data-testid=sada-sentence]')).toBeNull();
      expect(root.querySelector('[data-kind=weather]')).not.toBeNull();
      tick();
      await flush();
      expect(root.querySelector('[data-testid=sada-sentence]')).toBeNull();
      expect(root.querySelector('[data-kind=weather]')).not.toBeNull();
      expect(fetchSpy.mock.calls.some(([url]) => String(url).includes('/api/kiosk/sentences'))).toBe(false);
    } finally { handle.destroy(); fetchSpy.mockRestore(); }
  });

  // Round 1 desktop F1: the rotation started before ZET's snapshot landed, the sunset took the card, and its dwell held
  // it for 24 s after a silent snapshot arrived. The card waits for ZET's answer. F6 (L14's defect 6): the state is then
  // said once, by the note above the departures; the card takes the next fact of its rotation.
  it.each([
    ['silent', { status: 'live' as const, service: true }, 'ZET: u pokretu 2 vozila, po voznom redu oko 460. Polasci su iz voznog reda, bez potvrde vozila.', 'u pokretu 2 vozila'],
    ['down', { status: 'down' as const, service: false }, hr.city.nearby.outageNote, 'ne šalje položaje vozila'],
  ])('opens cold on a %s fleet without blocking other facts, then shows the boarding note once', async (_state, o, note, said) => {
    fixedContext(); catalogue([TRG]);
    const fresh = new Date(NOW - 10_000).toISOString();
    const zet: ModuleSnapshot = {
      ...base('zet-rt', []), tier: 'session', status: o.status, sourceUpdatedAt: fresh,
      sources: { zet: { status: 'live', itemCount: 2, sourceUpdatedAt: fresh, ...(o.service ? { service: {
        state: 'silent', since: new Date(NOW - 3_600_000).toISOString(), expected: 460, seen: 2, ratio: 0, confidence: 1, baseline: 'declared', byMode: { tram: [0, 150], bus: [2, 310] },
      } } : {}) } },
    };
    let answer!: () => void;
    const zetAnswers = new Promise<void>((resolve) => { answer = resolve; });
    const fetchData = vi.fn(async (module: ModuleId) => {
      if (module !== 'zet-rt') return snapshotOf(module);
      await zetAnswers;
      return zet;
    });
    const { root, handle } = mount({ deps: { fetchData } });
    await flush();
    await flush();
    // Everything else has answered; the card holds its place and says nothing yet.
    const card = () => root.querySelector<HTMLElement>('[data-testid=sada-sentence]');
    expect(card()).toBeNull();
    expect(root.querySelector('[data-kind=weather]')).not.toBeNull();
    answer();
    await flush();
    await flush();
    expect(card()).toBeNull();
    expect(root.querySelector('[data-kind=weather]')).not.toBeNull();
    expect([...root.querySelectorAll('[data-testid=sada-note]')].map(text)).toEqual([note]);
    expect(text(root.querySelector('#layer-grad-sada')).split(said)).toHaveLength(2);
    handle.destroy();
  });
});

// WP4 step 8 (chunk E): the desk is the phone, wider [O-56]. Sada and Karta stand side by side in one
// .ki-desk pair whenever either is the layer; the pair is reconciled, so the live map is one node for the page's life.
describe('the desk pair (WP4 chunk E)', () => {
  const STOP = TRG;
  const factory = () => vi.fn((_options: CityMapOptions) => ({ update: vi.fn(), destroy: vi.fn(), pause: vi.fn(), resume: vi.fn() }));
  const kartaMaps = (mapFactory: ReturnType<typeof factory>) => mapFactory.mock.calls.filter(([o]) => o.container.dataset.testid === 'map-canvas');

  it('stands Sada and Karta side by side from the first draw, titled Sada, on its own stage, with Karta\'s one map and no band', async () => {
    const mapFactory = factory();
    const { root, handle } = mount({ wide: true, mapFactory });
    await flush();
    const dash = root.querySelector<HTMLElement>('.ki')!;
    expect(dash.dataset.stage).toBe('desk');
    const pair = root.querySelector<HTMLElement>('[data-testid=dash-view] > .ki-desk[data-key=desk]')!;
    expect(pair).not.toBeNull();
    expect([...pair.children].map((el) => el.id)).toEqual(['layer-grad-sada', 'layer-u-pokretu']);
    expect(pair.querySelector('#layer-title-grad-sada')?.textContent).toBe('Sada');
    expect(pair.querySelector('[data-testid=transport-workspace]')).not.toBeNull();
    expect(pair.querySelector('[data-testid=transport-search]')).not.toBeNull();
    // The desk holds one map, Karta's: the phone's band is not drawn beside it.
    expect(pair.querySelector('[data-testid=sada-map-band]')).toBeNull();
    expect(kartaMaps(mapFactory)).toHaveLength(1);
    expect(mapFactory.mock.calls.some(([o]) => o.container.dataset.testid === 'sada-map-canvas')).toBe(false);
    expect(document.title).toBe('Kaj ima? · Sada');
    expect(text(root.querySelector('[data-testid=dash-title]'))).toBe('Kaj ima? · Sada');
    handle.destroy();
  });

  it('a poll and a switch between the two keep the same pair, the same workspace node and the same map', async () => {
    const mapFactory = factory();
    const { root, handle, tick } = mount({ wide: true, mapFactory });
    await flush();
    const pair = root.querySelector('.ki-desk')!;
    const sada = root.querySelector('#layer-grad-sada')!;
    const workspace = root.querySelector('[data-testid=transport-workspace]')!;
    const canvas = root.querySelector('[data-testid=map-canvas]')!;
    tick();
    await flush();
    expect(root.querySelector('.ki-desk')).toBe(pair);
    expect(root.querySelector('#layer-grad-sada')).toBe(sada);
    expect(root.querySelector('[data-testid=transport-workspace]')).toBe(workspace);
    expect(root.querySelector('[data-testid=map-canvas]')).toBe(canvas);
    handle.selectLayer('u-pokretu');
    await flush();
    expect(root.querySelector('.ki-desk')).toBe(pair);
    expect(root.querySelector('[data-testid=transport-workspace]')).toBe(workspace);
    expect(root.querySelector('[data-testid=map-canvas]')).toBe(canvas);
    expect(kartaMaps(mapFactory)).toHaveLength(1);
    expect(document.title).toBe('Kaj ima? · Sada');
    handle.selectLayer('grad-sada');
    await flush();
    expect(root.querySelector('[data-testid=transport-workspace]')).toBe(workspace);
    // Leaving the pair for a Još domain releases Karta's map; coming back draws a new one.
    handle.selectLayer('kultura');
    await flush();
    expect(root.querySelector('.ki-desk')).toBeNull();
    expect(root.querySelector('[data-testid=map-canvas]')).toBeNull();
    expect(mapFactory.mock.results[0]!.value.destroy).toHaveBeenCalledTimes(1);
    handle.destroy();
  });

  it('polls the modules of both halves while the pair is shown', async () => {
    const { fetchData, handle } = mount({ wide: true });
    await flush();
    const asked = new Set(fetchData.mock.calls.map((c) => c[0]));
    for (const module of ['zet-rt', 'prometnice', 'dogadanja', 'dhmz-now', 'dhmz-cap', 'kultura-zg', 'programi']) expect(asked.has(module as ModuleId), module).toBe(true);
    handle.destroy();
  });

  it('Karta opened first asks for an explicitly chosen stop’s boards without a visit to Sada', async () => {
    fixedContext(STOP);
    catalogue([STOP]);
    const board = { operator: 'zet', stopId: STOP.id, stopName: STOP.name, status: 'live', generatedAt: new Date(NOW).toISOString(),
      departures: [4, 12, 25].map((m, i) => ({ operator: 'zet', tripId: `t${i}`, routeId: '6', routeName: '6', headsign: 'Črnomerec', at: new Date(NOW + m * 60_000).toISOString() })) };
    let landed = false;
    const cache = { get: vi.fn((_op: string, id: string) => (landed && id === STOP.id ? board : undefined)), ensure: vi.fn(), destroy: vi.fn() };
    const { root, handle } = mount({ deps: { createBoards: () => cache as never, location: { pathname: '/', search: '', hash: '#layer=u-pokretu' } } });
    await flush();
    // Karta alone is on the page: Sada never drew, so nothing but Karta could have asked.
    expect(root.querySelector('#layer-grad-sada')).toBeNull();
    expect(root.querySelector('[data-testid=transport-workspace]')).not.toBeNull();
    expect(cache.ensure).toHaveBeenCalledWith('zet', [STOP.id], expect.any(Function));
    const rows = () => root.querySelectorAll('[data-testid=transport-workspace] [data-testid=day-departures] li.sada-departure[data-kind=departure]').length;
    expect(rows()).toBe(0);
    // The board lands: the repaint Karta asked for draws the departures at the head of the list.
    landed = true;
    (cache.ensure.mock.calls[0]![2] as () => void)();
    await flush();
    expect(rows()).toBeGreaterThanOrEqual(1);
    handle.destroy();
  });

  it('the phone keeps one layer at a time and the map stage for Karta', async () => {
    const { root, handle } = mount();
    await flush();
    expect(root.querySelector('.ki-desk')).toBeNull();
    expect(root.querySelector('#layer-u-pokretu')).toBeNull();
    handle.selectLayer('u-pokretu');
    await flush();
    expect(root.querySelector('.ki-desk')).toBeNull();
    expect(root.querySelector('#layer-grad-sada')).toBeNull();
    expect(root.querySelector<HTMLElement>('.ki')!.dataset.stage).toBe('map');
    expect(document.title).toBe('Kaj ima? · Karta');
    handle.destroy();
  });

  it('the pair\'s Karta repeats nothing Sada lists beside it: an idle sheet with the place and the circle in its peek, one U blizini on the page (round 2, desktop F3)', async () => {
    catalogue([STOP]);
    const { root, handle } = mount({ wide: true });
    await flush();
    const workspace = root.querySelector<HTMLElement>('[data-testid=transport-workspace]')!;
    expect(workspace.querySelector('[data-testid=nearby], [data-testid=nearby-pending], [data-kind=departure]'), 'no rows of its own beside Sada').toBeNull();
    expect(workspace.dataset.idle).toBe('true');
    expect(root.querySelectorAll('[data-testid=now-opportunities]')).toHaveLength(1);
    expect(root.querySelector('#layer-grad-sada [data-testid=now-opportunities]')).not.toBeNull();
    const peek = workspace.querySelector<HTMLElement>('[data-testid=transport-peek]')!;
    expect(text(peek.querySelector('strong'))).toBe('Cijeli grad');
    expect(peek.querySelector('.t-peek-pill')).toBeNull();
    handle.destroy();
  });

  it('widening a phone into a desk moves the live workspace into the pair without re-creating it', async () => {
    const mapFactory = factory();
    const listeners: (() => void)[] = [];
    const media = { matches: false, addEventListener: (_: 'change', fn: () => void) => { listeners.push(fn); }, removeEventListener: () => {} };
    const { root, handle } = mount({ mapFactory, deps: { matchMedia: () => media } });
    await flush();
    handle.selectLayer('u-pokretu');
    await flush();
    const workspace = root.querySelector('[data-testid=transport-workspace]')!;
    const canvas = root.querySelector('[data-testid=map-canvas]')!;
    expect(root.querySelector<HTMLElement>('.ki')!.dataset.stage).toBe('map');
    media.matches = true;
    for (const fn of listeners) fn();
    await flush();
    expect(root.querySelector<HTMLElement>('.ki')!.dataset.stage).toBe('desk');
    expect(root.querySelector('.ki-desk [data-testid=transport-workspace]')).toBe(workspace);
    expect(root.querySelector('.ki-desk [data-testid=map-canvas]')).toBe(canvas);
    expect(root.querySelector('.ki-desk #layer-grad-sada')).not.toBeNull();
    expect(kartaMaps(mapFactory)).toHaveLength(1);
    handle.destroy();
  });
});

describe('the desktop directory (D10)', () => {
  it('the desk lists the same four domains under Još as the phone, the week’s agenda first with its count line, and has no tab bar and no domain bar', async () => {
    const today = { id: 'kp:3', module: 'dogadanja' as const, kind: 'event' as const, tier: 'session' as const, title: 'Večer poezije', at: '2026-09-11T17:00:00Z', dateBasis: 'event' as const, data: { source: 'kulturpunkt', category: 'knjizevnost', precision: 'time' } };
    const running = { id: 'kp:4', module: 'dogadanja' as const, kind: 'event' as const, tier: 'session' as const, title: 'Izložba plakata', at: '2026-09-09T08:00:00Z', until: '2026-09-20T18:00:00Z', dateBasis: 'event' as const, data: { source: 'kulturpunkt', category: 'izlozba', precision: 'range' } };
    const { root } = mount({ wide: true, snapshot: (module) => module === 'dogadanja' ? base('dogadanja', [...FIXTURE.dogadanja!.items, today, running]) : snapshotOf(module) });
    await flush();
    expect(root.querySelector('[data-testid=tab-more]')).toBeNull();
    const more = click(root, '[data-testid=status-more]');
    expect(more.getAttribute('aria-expanded')).toBe('true');
    expect(more.getAttribute('aria-current')).toBe('page');
    expect(root.querySelector('#layer-directory')).not.toBeNull();
    await flush();
    expect([...root.querySelectorAll('.dir-item[data-layer]')].map((a) => a.getAttribute('data-layer'))).toEqual(['kultura', 'zrak-i-nebo', 'uprava-i-pravo']);
    expect(root.querySelector('[data-testid=saved-section]')).not.toBeNull();
    expect(root.querySelector('.ki-domains')).toBeNull();
    // Three dated starts this week (today's evening one included) and one exhibition running: the page's own count line.
    expect(text(root.querySelector('[data-testid=dir-kultura] .row-title'))).toBe('Događanja ovaj tjedan');
    expect(text(root.querySelector('[data-testid=dir-kultura] .row-sub'))).toBe('3 događanja · 1 u tijeku');
    click(root, '[data-testid=dir-kultura]');
    expect(root.querySelector('#layer-kultura')).not.toBeNull();
    // The row and the page count the same things.
    expect(text(root.querySelector('[data-testid=ev-count]'))).toContain('3 događanja · 1 u tijeku');
    expect(root.querySelector('[data-testid=status-more]')?.getAttribute('aria-expanded')).toBe('false');
  });
});

describe('the place’s last departures (T3.1, FEED_LASTRUN)', () => {
  const snapshot: LastRunSnapshot = {
    status: 'live', fetchedAt: '2026-09-11T12:00:00Z', sourceUpdatedAt: '2026-09-10T03:00:00Z', validUntil: '2026-10-02T04:00:00Z',
    // Lines that stop early at this stop today: at 14:32 their last trams are within four hours, so U blizini lists them as one row.
    routes: { '6': { '2026-09-11': '18:20' }, '11': { '2026-09-11': '18:05' }, '12': { '2026-09-11': '17:45' } },
  };
  const lastRows = (root: Root): HTMLElement[] => [...(root as ParentNode).querySelectorAll<HTMLElement>('[data-testid=nearby] li.nearby-row[data-kind=last]')];

  it('loads the chosen stop’s last-run file once without restoring the retired timeline', async () => {
    fixedContext(); catalogue([TRG]);
    const loadLastRun = vi.fn(async () => snapshot);
    const { root, tick } = mount({ deps: { loadLastRun } });
    // The first draw has no catalogue yet, so no stop to ask for.
    expect(loadLastRun).not.toHaveBeenCalled();
    await flush();
    expect(loadLastRun).toHaveBeenCalledTimes(1);
    expect(loadLastRun).toHaveBeenCalledWith('106_1');
    expect(lastRows(root)).toHaveLength(0);
    expect(root.querySelector('[data-testid=now-opportunities]')).not.toBeNull();
    tick();
    await flush();
    expect(loadLastRun).toHaveBeenCalledTimes(1);
    expect(lastRows(root)).toHaveLength(0);
  });

  it('asks nothing while no stop is within reach of the place: a catalogue without one near Trg bana J. Jelačića', async () => {
    // This file's loadStops answers an empty catalogue, so the default place has no platform within 800 m.
    const loadLastRun = vi.fn(async () => snapshot);
    mount({ deps: { loadLastRun } });
    await flush();
    expect(loadLastRun).not.toHaveBeenCalled();
  });

  it('a stop without a file, or a down answer, leaves the row absent and the list whole', async () => {
    fixedContext(); catalogue([TRG]);
    for (const answer of [null, { status: 'down' as const, fetchedAt: '2026-09-11T12:00:00Z' }]) {
      const loadLastRun = vi.fn(async () => answer);
      const { root } = mount({ deps: { loadLastRun } });
      await flush();
      expect(loadLastRun).toHaveBeenCalledWith('106_1');
      expect(lastRows(root)).toHaveLength(0);
      expect(root.querySelectorAll('[data-testid=now-conditions] li.nearby-row').length).toBeGreaterThan(0);
    }
  });
});

describe('round 3, phone: draws that land on their own, the stale mark, the alerts row, the lines behind the answer', () => {
  const STOP = TRG;
  it('draws once per frame however many landings come in it: three boards answering in one frame are one draw, and the frame draws the rows', async () => {
    fixedContext(STOP); catalogue([STOP]);
    const board = { operator: 'zet', stopId: STOP.id, stopName: STOP.name, status: 'live', generatedAt: new Date(NOW).toISOString(),
      departures: [4, 12, 25].map((m, i) => ({ operator: 'zet', tripId: `t${i}`, routeId: '6', routeName: '6', headsign: 'Črnomerec', at: new Date(NOW + m * 60_000).toISOString() })) };
    let landed = false;
    const cache = { get: vi.fn((_op: string, id: string) => (landed && id === STOP.id ? board : undefined)), ensure: vi.fn(), destroy: vi.fn() };
    const frames: (() => void)[] = [];
    const { root, handle } = mount({ deps: { createBoards: () => cache as never, scheduleFrame: (fn) => { frames.push(fn); }, location: { pathname: '/', search: '', hash: '#layer=u-pokretu' } } });
    await flush();
    while (frames.length) frames.shift()!();
    const rows = () => root.querySelectorAll('[data-testid=transport-workspace] [data-testid=day-departures] li.sada-departure[data-kind=departure]').length;
    expect(rows()).toBe(0);
    landed = true;
    const settled = cache.ensure.mock.calls[0]![2] as () => void;
    settled(); settled(); settled();
    expect(frames, 'three landings in one frame ask for one draw').toHaveLength(1);
    expect(rows(), 'nothing is drawn before the frame').toBe(0);
    frames.shift()!();
    expect(rows()).toBeGreaterThanOrEqual(1);
    expect(frames).toHaveLength(0);
    handle.destroy();
  });
  it('a stale source raises no banner either; its section says "zastarjelo od" on its own (desktop F23, owner 5 Oct 2026)', async () => {
    const stale = (module: ModuleId): ModuleSnapshot => (module === 'glasnik' ? { ...snapshotOf(module), status: 'stale', staleSince: '2026-09-11T11:00:00Z' } : snapshotOf(module));
    const { root, handle } = mount({ snapshot: stale });
    await flush();
    expect(root.querySelector('[data-testid=sources-down]')).toBeNull();
    expect(root.querySelector('[data-testid=banners]')!.children).toHaveLength(0);
    handle.destroy();
  });
  // Rework 2026-12: the place's stop comes from the catalogue now (there is no screen stop known before the first draw),
  // so the frame lines wait for the catalogue first, then for the stop's board.
  it('the network artefact for the frame\'s lines is asked for after the first board is in hand, never beside it (F3)', async () => {
    fixedContext(STOP); catalogue([STOP]);
    const board = { operator: 'zet', stopId: STOP.id, stopName: STOP.name, status: 'live', generatedAt: new Date(NOW).toISOString(), departures: [] };
    let landed = false;
    const cache = { get: vi.fn((_op: string, id: string) => (landed && id === STOP.id ? board : undefined)), ensure: vi.fn(), destroy: vi.fn() };
    const loadNetwork = vi.fn(async () => null);
    const { handle } = mount({ loadNetwork, deps: { createBoards: () => cache as never } });
    expect(loadNetwork, 'nothing on the first draw, before the catalogue names the place\'s stop').not.toHaveBeenCalled();
    await flush();
    expect(loadNetwork, 'the boards first').not.toHaveBeenCalled();
    landed = true;
    (cache.ensure.mock.calls[0]![2] as () => void)();
    await flush();
    expect(loadNetwork).toHaveBeenCalledTimes(1);
    (cache.ensure.mock.calls[0]![2] as () => void)();
    await flush();
    expect(loadNetwork, 'once').toHaveBeenCalledTimes(1);
    handle.destroy();
  });
});
