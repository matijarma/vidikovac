// @vitest-environment happy-dom
// The app's entry at / (rework 2026-12): it mounts at once, with no code, no room and no socket. An old /d/ or
// /s/ link is redirected here with its fragment, which the dashboard passes through the public codec.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mountDashboard } from '../../app/src/dashboard';
import type { CityMapHandle, CityMapOptions, MapFactory } from '../../app/src/map/city-map';
import { ENGAGEMENT_START_PATH } from '../../shared/engagement';
import { fakeCityStore } from '../city/fake-store';
import { stubLocalStorage, stubSessionStorage } from './helpers';
// T2.6, revised (lane/v-perf): the MapLibre chunk is 278 kB gzipped and 1.5 to 1.8 s of script on a 4x
// throttled phone, so /d/ no longer fetches it on the first idle moment, in front of Sada's first answer. It
// is asked for when Karta is likely: a pointer over or down on anything that opens Karta (its tab, Sada's map
// band, a row that opens on the map), or one of them focused; Sada's band itself loads it once Sada has settled
// (layers/grad-sada.ts), and the desk's Karta, which stands beside Sada, at once. Never on the lightweight path,
// never while the device prefers the schema. Proven by executing the entry (it has no exports; every effect runs
// at import time, exactly like entries/theme-init in test/app/boot.test.ts) with its heavy collaborators mocked
// away, rather than by reading its source.
stubLocalStorage();

stubSessionStorage();

/** The mounted dashboard is a stand-in for the MapLibre tests; the test of the real mount unmocks it. */
const dashboardStandIn = vi.hoisted(() => () => ({ mountDashboard: vi.fn(() => ({ activeLayer: () => 'grad-sada', restore: () => {} })) }));
vi.mock('../../app/src/dashboard', dashboardStandIn);
// The heavy MapLibre + worker module: this test only needs to see whether the
// entry asks for it, never its real contents (a CSS import, WebGL, a worker).
// Re-registered before every run of the entry (vi.doMock below), so each run counts its own loads.
const maplibre = { loads: 0 };
vi.mock('../../app/src/map/maplibre-entry', () => ({}));

/** A fresh #dash and location, then a fresh copy of the entry module (it runs
 *  entirely at import time, so vi.resetModules() plus a dynamic import is how
 *  it is re-run, exactly as test/app/boot.test.ts re-runs entries/theme-init). */
async function importDashboardEntry(search: string, hash = ''): Promise<void> {
  document.body.innerHTML = '<a class="skip-link" href="#ki-main">Skip</a><div id="dash"></div>';
  location.search = search;
  location.hash = hash;
  vi.resetModules();
  vi.doMock('../../app/src/map/maplibre-entry', () => { maplibre.loads += 1; return {}; });
  await import('../../app/src/entries/dashboard');
}

describe('MapLibre is asked for when Karta is likely, not on the first idle moment (T2.6, lane/v-perf)', () => {
  beforeEach(() => { localStorage.removeItem('kajima:map-mode:v1'); maplibre.loads = 0; });
  afterEach(() => {
    localStorage.removeItem('kajima:map-mode:v1');
    delete (globalThis as { requestIdleCallback?: unknown }).requestIdleCallback;
    vi.restoreAllMocks();
  });
  const settle = async (): Promise<void> => { for (let i = 0; i < 20; i += 1) await new Promise((done) => setTimeout(done, 0)); };
  /** Something that opens Karta, as the page draws it: the tab, the band's link, a row's link. */
  function karta(tag = 'button'): HTMLElement {
    const el = document.createElement(tag);
    el.dataset.layer = 'u-pokretu';
    el.innerHTML = '<span class="inner">Karta</span>';
    document.getElementById('dash')!.append(el);
    return el;
  }

  it('focuses main without native fragment navigation, retaining modified clicks', async () => {
    await importDashboardEntry('?lagano=1', '#layer=u-pokretu&kind=route&id=6');
    const main = document.createElement('main');
    main.id = 'ki-main'; main.tabIndex = -1;
    main.scrollIntoView = vi.fn();
    document.getElementById('dash')!.append(main);
    const link = document.querySelector<HTMLAnchorElement>('.skip-link')!;
    const before = location.href;
    const click = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
    link.dispatchEvent(click);
    expect(click.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(main);
    expect(main.scrollIntoView).toHaveBeenCalledOnce();
    expect(location.href).toBe(before);
    const modified = new MouseEvent('click', { bubbles: true, cancelable: true, ctrlKey: true });
    link.dispatchEvent(modified);
    expect(modified.defaultPrevented).toBe(false);
  });

  it('asks for nothing at load and schedules no idle prefetch', async () => {
    const idle = vi.fn();
    (globalThis as { requestIdleCallback?: unknown }).requestIdleCallback = idle;
    const timeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    await importDashboardEntry('?lagano=0');
    await settle();
    expect(idle).not.toHaveBeenCalled();
    expect(timeoutSpy.mock.calls.some(([, ms]) => ms === 2500)).toBe(false);
    expect(maplibre.loads).toBe(0);
  });

  it.each(['pointerover', 'pointerdown', 'focusin'])('asks for it once on %s over anything that opens Karta, a child of it included', async (type) => {
    await importDashboardEntry('?lagano=0');
    const tab = karta();
    document.getElementById('dash')!.append(Object.assign(document.createElement('button'), { textContent: 'Još' }));
    document.querySelector('#dash button:not([data-layer])')!.dispatchEvent(new Event(type, { bubbles: true }));
    await settle();
    expect(maplibre.loads, 'a control that does not open Karta asks for nothing').toBe(0);
    tab.querySelector('.inner')!.dispatchEvent(new Event(type, { bubbles: true }));
    await settle();
    expect(maplibre.loads).toBe(1);
    tab.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    await settle();
    expect(maplibre.loads).toBe(1);
  });

  it('asks for nothing on the lightweight path (?lagano=1)', async () => {
    await importDashboardEntry('?lagano=1');
    karta().dispatchEvent(new Event('pointerdown', { bubbles: true }));
    await settle();
    expect(maplibre.loads).toBe(0);
  });

  it('asks for nothing while the device prefers the schema, and shares the store with the mounted dashboard', async () => {
    localStorage.setItem('kajima:map-mode:v1', 'schema');
    await importDashboardEntry('?lagano=0');
    expect(vi.mocked(mountDashboard).mock.lastCall?.[1].mapMode?.snapshot()).toBe('schema');
    karta('a').dispatchEvent(new Event('pointerover', { bubbles: true }));
    await settle();
    expect(maplibre.loads).toBe(0);
  });
});

/** The real dashboard on a stub network: every request is recorded and answered 404, and no WebSocket may be made. */
function stubNetwork() {
  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('{"error":"not-found"}', { status: 404, headers: { 'content-type': 'application/json' } }));
  const sockets = vi.fn();
  const original = globalThis.WebSocket;
  globalThis.WebSocket = class { constructor(...args: unknown[]) { sockets(...args); throw new Error('no socket in the app'); } } as unknown as typeof WebSocket;
  const urls = (): string[] => fetchSpy.mock.calls.map(([input]) => String(input instanceof Request ? input.url : input));
  const headers = (): Headers[] => fetchSpy.mock.calls.map(([input, init]) => new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined)));
  return { fetchSpy, sockets, urls, headers, restore: () => { globalThis.WebSocket = original; } };
}

/** The entry with the real mountDashboard and a city store whose start is counted. */
async function importRealEntry(hash: string, search = '?lagano=1') {
  localStorage.setItem('vidikovac-locale', 'hr');
  const city = fakeCityStore();
  const start = vi.spyOn(city, 'start');
  document.body.innerHTML = '<a class="skip-link" href="#ki-main">Skip</a><div id="dash"></div>';
  location.search = search;
  location.hash = hash;
  vi.resetModules();
  vi.doUnmock('../../app/src/dashboard');
  vi.doMock('../../app/src/core/city-store', async (importOriginal) => ({ ...(await importOriginal<typeof import('../../app/src/core/city-store')>()), createCityStore: () => city }));
  vi.doMock('../../app/src/map/maplibre-entry', () => ({}));
  await import('../../app/src/entries/dashboard');
  return { city, start };
}

describe('the app opens at once, with no code (rework 2026-12)', () => {
  let net: ReturnType<typeof stubNetwork>;
  beforeEach(() => { net = stubNetwork(); });
  afterEach(() => {
    net.restore();
    vi.doUnmock('../../app/src/core/city-store');
    vi.doMock('../../app/src/dashboard', dashboardStandIn);
    vi.restoreAllMocks();
  });
  const settle = async (): Promise<void> => { for (let i = 0; i < 20; i += 1) await new Promise((done) => setTimeout(done, 0)); };

  it('an empty fragment mounts city-wide Sada, opens no socket, asks nothing of /api/scan and starts the city store once', async () => {
    const { start } = await importRealEntry('');
    await settle();
    expect(document.querySelector('[data-testid=dash]')).not.toBeNull();
    await vi.waitFor(() => expect(document.querySelector('#layer-title-grad-sada')?.textContent).toBe('Sada'));
    expect(document.querySelector('[data-testid=sada-place]')).toBeNull();
    expect(document.querySelector('.ki-empty')).toBeNull();
    expect(net.sockets).not.toHaveBeenCalled();
    expect(net.urls().some((url) => url.includes('/api/scan'))).toBe(false);
    expect(net.urls().some((url) => url.includes('/api/dev/'))).toBe(false);
    expect(start).toHaveBeenCalledTimes(1);
  });

  it('asks the data API with no Authorization header and never a teaser or a sentence route', async () => {
    await importRealEntry('');
    await settle();
    const data = net.urls().filter((url) => url.includes('/api/data/'));
    expect(data.length).toBeGreaterThan(0);
    expect(net.headers().some((h) => h.has('authorization'))).toBe(false);
    expect(net.urls().some((url) => url.includes('/api/teaser') || url.includes('/api/kiosk/'))).toBe(false);
  });

  it('?DEV opens the same app with no code and no DEV session request', async () => {
    await importRealEntry('', '?lagano=1&DEV');
    await settle();
    await vi.waitFor(() => expect(document.querySelector('#layer-title-grad-sada')?.textContent).toBe('Sada'));
    expect(document.querySelector('[data-testid=sada-place]')).toBeNull();
    expect(document.documentElement.dataset.dev).toBe('1');
    expect(net.urls().some((url) => url.includes('/api/dev/'))).toBe(false);
    delete document.documentElement.dataset.dev;
  });
});

it('forwards owner aborts and server Retry-After through the entry’s feed adapter', async () => {
  await importDashboardEntry('?lagano=1');
  const { mountDashboard: currentMount } = await import('../../app/src/dashboard');
  const adapt = vi.mocked(currentMount).mock.lastCall?.[1].fetchData!;
  let received: AbortSignal | null | undefined;
  let release!: (response: Response) => void;
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementationOnce((_input, init) => {
    received = init?.signal;
    return new Promise(resolve => { release = resolve; });
  }).mockResolvedValueOnce(Response.json({}, { status: 429, headers: { 'retry-after': '60' } }));
  try {
    const owner = new AbortController();
    const onRetryAfter = vi.fn();
    const first = adapt('zet-rt', { signal: owner.signal, onRetryAfter });
    const refusal = first.catch(error => error);
    owner.abort();
    release(Response.json({ module: 'zet-rt', items: [] }));
    expect(received?.aborted).toBe(true);
    expect(await refusal).toMatchObject({ name: 'AbortError' });
    const after = Date.now() + 60_000;
    await expect(adapt('zet-rt', { signal: new AbortController().signal, onRetryAfter })).rejects.toMatchObject({ status: 429 });
    expect(onRetryAfter).toHaveBeenCalledTimes(1);
    expect(onRetryAfter.mock.calls[0]?.[0]).toBeGreaterThanOrEqual(after);
  } finally { fetch.mockRestore(); }
});

it('uses the existing polite toast for save-limit feedback from the shell', async () => {
  await importDashboardEntry('?lagano=1');
  const { mountDashboard: currentMount } = await import('../../app/src/dashboard');
  const deps = vi.mocked(currentMount).mock.lastCall?.[1];
  expect(deps?.onSaveLimit).toBeTypeOf('function');
  deps!.i18n.setLocale('en');
  deps!.onSaveLimit!('You can save up to 12 items. Remove one to save another.');
  const toast = document.querySelector('.toast-info[role="status"]');
  expect(toast?.querySelector('.toast-message')?.textContent).toBe('You can save up to 12 items. Remove one to save another.');
  expect(toast?.querySelector('[data-toast-dismiss]')?.getAttribute('aria-label')).toBe('Dismiss notification');
  (toast?.querySelector('[data-toast-dismiss]') as HTMLElement | null)?.click();
});

describe('public fragment ownership at the entry', () => {
  afterEach(() => { vi.restoreAllMocks(); });
  it('hands the legacy URL to the dashboard adapter without an independent history write', async () => {
    const replace = vi.spyOn(history, 'replaceState');
    const hash = '#room=AB&ticket=x&label=Kavana&layer=u-pokretu&kind=stop&id=106_1';
    await importDashboardEntry('?lagano=1', hash);
    expect(vi.mocked(mountDashboard).mock.lastCall?.[1].location?.hash).toBe(hash);
    expect(replace).not.toHaveBeenCalled();
  });
});

// The optional engagement count (app/src/engagement-hooks.ts) starts at boot for the app's surface, with no
// bearer: nothing about it waits for a session any more. happy-dom reports an automated browser
// (navigator.webdriver), which the collector excludes; this test presents an ordinary one.
describe('the optional engagement count', () => {
  beforeEach(() => { Object.defineProperty(navigator, 'webdriver', { configurable: true, get: () => false }); });
  afterEach(() => { delete (navigator as { webdriver?: boolean }).webdriver; vi.restoreAllMocks(); });

  it('starts once at boot as the dashboard surface, with no Authorization header', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => new Promise<Response>(() => {}));
    const starts = () => fetchSpy.mock.calls.filter(([url]) => url === ENGAGEMENT_START_PATH);
    await importDashboardEntry('?lagano=1');
    await vi.waitFor(() => expect(starts()).toHaveLength(1));
    const init = starts()[0]![1]!;
    expect(new Headers(init.headers).has('authorization')).toBe(false);
    expect(JSON.parse(String(init.body))).toEqual({ surface: 'dashboard' });
  });

  it('never starts under ?DEV', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => new Promise<Response>(() => {}));
    await importDashboardEntry('?lagano=1&DEV');
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(fetchSpy.mock.calls.filter(([url]) => url === ENGAGEMENT_START_PATH)).toHaveLength(0);
    delete document.documentElement.dataset.dev;
  });
});

describe('the synchronous, lazy schema factory', () => {
  it('buffers the latest state until import, forwards the handle contract afterwards, and never creates or calls back from a disposed pending renderer', async () => {
    const { createMapRenderer } = await import('../../app/src/map/renderers');
    let resolve!: (module: { createSchemaMap: MapFactory }) => void;
    const module = new Promise<{ createSchemaMap: MapFactory }>((done) => { resolve = done; });
    const loadSchema = vi.fn(() => module);
    const real: CityMapHandle = {
      update: vi.fn(), pause: vi.fn(), resume: vi.fn(), destroy: vi.fn(),
      select: vi.fn(), selection: () => null, follow: vi.fn(), following: () => null,
      setTheme: vi.fn(), setLocale: vi.fn(), setModes: vi.fn(), setClosuresVisible: vi.fn(),
      setFeedState: vi.fn(), setStop: vi.fn(), setOutline: vi.fn(), setEmphasis: vi.fn(),
      setView: vi.fn(), setFitPadding: vi.fn(), resize: vi.fn(), fit: vi.fn(),
      status: () => 'ready', network: () => null, camera: () => null, vehicles: () => [],
    };
    const createSchemaMap = vi.fn((_options: CityMapOptions) => real);
    const onStatus = vi.fn();
    const options: CityMapOptions = {
      renderer: 'schema', container: document.createElement('div'), ariaLabel: 'Shema',
      loadNetwork: async () => null, setTimer: () => 1, clearTimer() {}, onStatus,
    };
    const handle: CityMapHandle = createMapRenderer(options, { loadSchema });
    expect(handle).not.toBeInstanceOf(Promise);
    expect(handle.status?.()).toBe('loading');
    handle.update([], []);
    const points = [{ id: 'v1', title: '6', lon: 15.97, lat: 45.81, at: 1000, type: 0 }];
    handle.update(points, []);
    handle.select?.({ kind: 'vehicle', id: 'v1' }, { fit: true });
    handle.follow?.('v1');
    handle.setTheme?.('dark');
    handle.setLocale?.('en');
    handle.setModes?.(new Set([0]));
    handle.setFeedState?.('stale');
    handle.setFeedState?.('down');
    handle.setStop?.(null);
    handle.setOutline?.(null);
    handle.setEmphasis?.(null);
    handle.setClosuresVisible?.(false);
    handle.setView?.({ zoom: 15 });
    handle.setFitPadding?.({ bottom: 300 });
    handle.resize?.();
    handle.fit?.('city');
    handle.resume();
    handle.pause();
    expect(handle.selection?.()).toEqual({ kind: 'vehicle', id: 'v1' });
    expect(handle.following?.()).toBe('v1');
    expect(handle.camera?.()).toBeNull();
    const canceledStatus = vi.fn();
    const canceled = createMapRenderer({ ...options, container: document.createElement('div'), onStatus: canceledStatus }, { loadSchema });
    canceled.update(points, []);
    canceled.destroy();
    canceled.destroy();
    expect(createSchemaMap).not.toHaveBeenCalled();
    resolve({ createSchemaMap });
    await vi.waitFor(() => expect(createSchemaMap).toHaveBeenCalledTimes(1));
    expect(createSchemaMap.mock.calls[0]?.[0]).toMatchObject({ loadNetwork: options.loadNetwork, setTimer: options.setTimer, clearTimer: options.clearTimer });
    expect(real.update).toHaveBeenCalledTimes(1);
    expect(real.update).toHaveBeenLastCalledWith(points, []);
    expect(real.select).toHaveBeenLastCalledWith({ kind: 'vehicle', id: 'v1' }, { fit: true });
    expect(real.follow).toHaveBeenLastCalledWith('v1');
    expect(real.setTheme).toHaveBeenLastCalledWith('dark');
    expect(real.setLocale).toHaveBeenLastCalledWith('en');
    expect(real.setModes).toHaveBeenLastCalledWith(new Set([0]));
    expect(real.setFeedState).toHaveBeenCalledTimes(1);
    expect(real.setFeedState).toHaveBeenLastCalledWith('down');
    expect(real.setStop).toHaveBeenCalledWith(null);
    expect(real.setOutline).toHaveBeenCalledWith(null);
    expect(real.setEmphasis).toHaveBeenCalledWith(null);
    expect(real.setClosuresVisible).toHaveBeenCalledWith(false);
    expect(real.setView).toHaveBeenCalledWith({ zoom: 15 });
    expect(real.setFitPadding).toHaveBeenCalledWith({ bottom: 300 });
    expect(real.resize).toHaveBeenCalledTimes(1);
    expect(real.fit).toHaveBeenCalledWith('city');
    expect(real.pause).toHaveBeenCalledTimes(1);
    expect(real.resume).not.toHaveBeenCalled();
    expect(handle.status?.()).toBe('ready');
    expect(handle.selection?.()).toBeNull(); // a real null must beat the buffered selection
    expect(handle.following?.()).toBeNull();
    expect(canceledStatus).not.toHaveBeenCalled();
    handle.resume();
    expect(real.resume).toHaveBeenCalledTimes(1);
    handle.destroy();
    handle.destroy();
    createSchemaMap.mock.calls[0]?.[0].onStatus?.('ready');
    expect(onStatus).not.toHaveBeenCalled();
    expect(real.destroy).toHaveBeenCalledTimes(1);
    handle.update([], []);
    expect(real.update).toHaveBeenCalledTimes(1);
    const failedStatus = vi.fn();
    const failed = createMapRenderer({ ...options, container: document.createElement('div'), onStatus: failedStatus }, { loadSchema: async () => { throw new Error('offline'); } });
    await vi.waitFor(() => expect(failed.status?.()).toBe('unavailable'));
    expect(failedStatus).toHaveBeenCalledWith('unavailable');
    failed.destroy();
  });
});
