// @vitest-environment happy-dom
import '../../shared/kiosk/external-text';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { emptyCity } from '../../shared/city/types';
import { createLocationStore, type LocationStore } from '../../app/src/core/location-store';
import { createLocationSheet, locationControlMarkup, type LocationSheet } from '../../app/src/experience/location-sheet';
import { createDefaultI18n } from '../../app/src/i18n/create-default-i18n';
import { closeTopmostDialog } from '../../app/src/ui/dialog';

const point = { lon: 15.973456789, lat: 45.813456789 };
const stops = [{ id: '118_1', name: 'Frankopanska', lon: 15.9705, lat: 45.8117, routes: ['6'] }];
const city = { ...emptyCity(), places: [{ id: 'museum', name: 'Muzej grada', ...point, category: 'culture' as const, sourceId: 'culture', sourceRecord: 'museum' }], streets: [{ id: 'street', name: 'Ilica', settlement: 'Zagreb', settlementId: '1', description: 'Gradska ulica' }] };
const cleanup: (() => void)[] = [];
afterEach(() => { for (const dispose of cleanup.splice(0)) dispose(); document.body.replaceChildren(); vi.restoreAllMocks(); });
function setup(extra: Partial<Parameters<typeof createLocationSheet>[0]> = {}) {
  const store = createLocationStore();
  const sheet = createLocationSheet({ store, i18n: () => createDefaultI18n('hr'), stops: () => stops, city: () => city, ...extra });
  cleanup.push(() => { sheet.destroy(); store.destroy(); });
  return { store, sheet };
}
function click(sheet: LocationSheet, action: string) {
  const button = sheet.element.querySelector<HTMLButtonElement>(`[data-location-action="${action}"]`);
  expect(button, action).not.toBeNull(); button!.click();
}
function field(sheet: LocationSheet, name: string, value: string) {
  const input = sheet.element.querySelector<HTMLInputElement>(`[data-location-field="${name}"]`)!;
  expect(input, name).not.toBeNull(); input.value = value; input.dispatchEvent(new Event('input', { bubbles: true }));
  return input;
}
function submit(sheet: LocationSheet) {
  sheet.element.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
}

describe('map-free location controller', () => {
  it('opens the native modal with three choices and no geolocation request', () => {
    const watchPosition = vi.fn();
    const store = createLocationStore({ geolocation: { watchPosition, clearWatch: vi.fn() } });
    cleanup.push(() => store.destroy());
    const { sheet } = setup({ store });
    const opener = document.createElement('button'); document.body.append(opener); opener.focus();
    sheet.open();
    expect(sheet.element.open).toBe(true);
    expect(sheet.element.getAttribute('aria-labelledby')).toBeTruthy();
    for (const action of ['none', 'fixed', 'device']) expect(sheet.element.querySelector(`[data-location-action="${action}"]`)).not.toBeNull();
    expect(watchPosition).not.toHaveBeenCalled();
    closeTopmostDialog();
    expect(sheet.element.open).toBe(false);
    expect(document.activeElement).toBe(opener);
  });

  it('commits exact coordinates only on submit and clears them explicitly', () => {
    const { store, sheet } = setup(); sheet.open(); click(sheet, 'fixed');
    field(sheet, 'lat', String(point.lat)); field(sheet, 'lon', String(point.lon)); field(sheet, 'label', 'Moj kut');
    expect(store.snapshot().choice).toEqual({ mode: 'none' });
    submit(sheet);
    expect(store.snapshot().choice).toEqual({ mode: 'fixed', point, label: 'Moj kut' });
    expect(sheet.element.open).toBe(false);
    sheet.open(); click(sheet, 'none');
    expect(store.snapshot().choice).toEqual({ mode: 'none' });
  });

  it.each([['', '15'], ['91', '15'], ['45', '181'], ['45', ''], ['text', '15']])('refuses invalid coordinates %s/%s without changing choice', (lat, lon) => {
    const { store, sheet } = setup(); store.setFixed({ point }); sheet.open(); click(sheet, 'fixed');
    field(sheet, 'lat', lat); field(sheet, 'lon', lon); submit(sheet);
    expect(store.snapshot().choice).toEqual({ mode: 'fixed', point });
    expect(sheet.element.open).toBe(true);
    expect(sheet.element.querySelector('[data-location-error]')?.textContent).not.toBe('');
  });

  it('searches locally and commits a chosen stop without turning a search into selection', () => {
    const fetcher = vi.spyOn(globalThis, 'fetch');
    const { store, sheet } = setup(); sheet.open(); click(sheet, 'fixed');
    const before = location.href; field(sheet, 'search', 'Frankopanska');
    expect(store.snapshot().choice).toEqual({ mode: 'none' });
    click(sheet, 'result');
    expect(store.snapshot().choice).toEqual({ mode: 'none' });
    submit(sheet);
    expect(store.snapshot().choice).toEqual({ mode: 'fixed', point: { lon: 15.9705, lat: 45.8117 }, label: 'Frankopanska', stopId: '118_1' });
    expect(location.href).toBe(before); expect(fetcher).not.toHaveBeenCalled();
  });

  it('Enter in local search does not submit a prefilled fixed-point form', () => {
    const { store, sheet } = setup(); store.setFixed({ point }); sheet.open();
    const search = field(sheet, 'search', 'Muzej'); search.focus();
    const enter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }); search.dispatchEvent(enter);
    expect(enter.defaultPrevented).toBe(true);
    expect(sheet.element.open).toBe(true);
    expect(document.activeElement).toBe(sheet.element.querySelector('[data-location-action=result]'));
    expect(store.snapshot().choice).toEqual({ mode: 'fixed', point });
  });

  it('uses a place’s exact point and never assigns a made-up point to an unlocated street', () => {
    const { store, sheet } = setup(); sheet.open(); click(sheet, 'fixed'); field(sheet, 'search', 'Muzej'); click(sheet, 'result'); submit(sheet);
    expect(store.snapshot().choice).toEqual({ mode: 'fixed', point, label: 'Muzej grada' });
    sheet.open(); click(sheet, 'fixed'); field(sheet, 'search', 'Ilica'); click(sheet, 'result'); submit(sheet);
    expect(store.snapshot().choice).toEqual({ mode: 'fixed', point, label: 'Muzej grada' });
    expect(sheet.element.querySelector<HTMLInputElement>('[data-location-field="label"]')?.value).toBe('Ilica');
    field(sheet, 'lat', '45.81'); field(sheet, 'lon', '15.97'); submit(sheet);
    expect(store.snapshot().choice).toEqual({ mode: 'fixed', point: { lon: 15.97, lat: 45.81 }, label: 'Ilica' });
  });

  it('drops an old stop ID when the user edits the selected stop’s coordinates', () => {
    const { store, sheet } = setup(); sheet.open(); click(sheet, 'fixed'); field(sheet, 'search', 'Frankopanska'); click(sheet, 'result');
    field(sheet, 'lon', '15.96'); submit(sheet);
    expect(store.snapshot().choice).toEqual({ mode: 'fixed', point: { lon: 15.96, lat: 45.8117 }, label: 'Frankopanska' });
  });

  it('keeps permission acquisition behind the explicit device action and retains unavailable mode', () => {
    let fail: PositionErrorCallback | undefined;
    const watchPosition = vi.fn((_success: PositionCallback, error?: PositionErrorCallback | null) => { fail = error ?? undefined; return 1; });
    const store: LocationStore = createLocationStore({ geolocation: { watchPosition, clearWatch: vi.fn() } });
    cleanup.push(() => store.destroy());
    const { sheet } = setup({ store }); sheet.open();
    expect(watchPosition).not.toHaveBeenCalled(); click(sheet, 'device');
    expect(watchPosition).toHaveBeenCalledTimes(1);
    fail!({ code: 1, message: 'denied', PERMISSION_DENIED: 1, POSITION_UNAVAILABLE: 2, TIMEOUT: 3 });
    sheet.open(); expect(store.snapshot().choice).toEqual({ mode: 'device' });
    expect(sheet.element.querySelector('[data-location-status]')?.getAttribute('data-device-status')).toBe('unavailable');
    expect(sheet.element.querySelector('[data-location-action=device]')?.textContent).toContain('Pokušaj ponovno');
  });

  it('keeps map-point picking separate until confirm, with cancel leaving location untouched', () => {
    const onPickMap = vi.fn(); const onPickChange = vi.fn();
    const { store, sheet } = setup({ onPickMap, onPickChange }); sheet.open(); click(sheet, 'pick-map');
    expect(sheet.picker.active).toBe(true); expect(onPickMap).toHaveBeenCalledTimes(1);
    sheet.picker.choose(point); expect(store.snapshot().choice).toEqual({ mode: 'none' });
    sheet.picker.cancel(); expect(sheet.picker.active).toBe(false); expect(store.snapshot().choice).toEqual({ mode: 'none' });
    sheet.open(); click(sheet, 'pick-map'); sheet.picker.choose(point); sheet.picker.confirm();
    expect(store.snapshot().choice).toEqual({ mode: 'fixed', point }); expect(sheet.picker.active).toBe(false);
    expect(onPickChange).toHaveBeenCalled();
  });

  it.each(['hr', 'en'] as const)('shows fix accuracy/age in %s without live tick announcements or resetting drafts/focus', locale => {
    let now = 1_000_000;
    let success!: PositionCallback;
    const store = createLocationStore({ now: () => now, geolocation: { watchPosition: callback => { success = callback; return 1; }, clearWatch: vi.fn() } });
    cleanup.push(() => store.destroy());
    const { sheet } = setup({ store, now: () => now, i18n: () => createDefaultI18n(locale) });
    store.useDevice();
    const fix = (accuracy: number, at = now) => success({ coords: { longitude: point.lon, latitude: point.lat, accuracy }, timestamp: at } as GeolocationPosition);
    fix(10); sheet.open();
    const evidence = () => sheet.element.querySelector<HTMLElement>('[data-location-evidence]');
    expect(evidence()?.textContent).toBe(locale === 'hr' ? 'Točnost: 10 m · Starost mjerenja: 0 s' : 'Accuracy: 10 m · Observation age: 0 s');
    expect(evidence()?.closest('[role=status], [aria-live=polite], [aria-live=assertive]')).toBeNull();
    click(sheet, 'fixed');
    const search = field(sheet, 'search', 'Frankopanska');
    const lat = field(sheet, 'lat', '45.1234567'); lat.focus(); lat.setSelectionRange(3, 6);
    now += 30_000; sheet.refresh();
    expect(evidence()?.textContent).toContain('30 s');
    expect(lat.value).toBe('45.1234567'); expect(document.activeElement).toBe(lat);
    expect([lat.selectionStart, lat.selectionEnd]).toEqual([3, 6]); expect(search.value).toBe('Frankopanska');
    const result = sheet.element.querySelector<HTMLButtonElement>('[data-location-action=result]')!; result.focus();
    fix(250, now - 119_000); sheet.refresh();
    expect(evidence()?.textContent).toContain('250 m'); expect(evidence()?.textContent).toContain('119 s');
    expect(document.activeElement).toBe(result); expect(result.isConnected).toBe(true);
    const status = () => sheet.element.querySelector('[data-location-status]')?.textContent;
    expect(status()).toBe(createDefaultI18n(locale).t('location.device'));
    now += 1000; sheet.refresh();
    expect(status()).toBe(createDefaultI18n(locale).t('location.unavailable'));
    expect(evidence()?.textContent).toContain('120 s');
    fix(251); sheet.refresh();
    expect(status()).toBe(createDefaultI18n(locale).t('location.unavailable'));
    expect(evidence()?.textContent).toContain('251 m');
    sheet.close(); sheet.open(); click(sheet, 'fixed');
    expect(sheet.element.querySelector<HTMLInputElement>('[data-location-field=lat]')?.value).toBe('');
    store.setNone(); expect(evidence()?.textContent).toBe('');
  });

  it('does not reset an unfinished coordinate draft when device state changes', () => {
    const { store, sheet } = setup(); sheet.open(); click(sheet, 'fixed'); const lat = field(sheet, 'lat', '45.1234567'); lat.focus();
    store.useDevice();
    expect(lat.value).toBe('45.1234567'); expect(document.activeElement).toBe(lat);
  });

  it('renders a compact button without putting private coordinates into attributes or navigation', () => {
    const html = locationControlMarkup(createDefaultI18n('en'), { choice: { mode: 'fixed', point }, device: null }, Date.now());
    const root = document.createElement('div'); root.innerHTML = html;
    expect(root.querySelector('button[data-action="location"]')).not.toBeNull();
    expect(html).not.toContain(String(point.lon)); expect(html).not.toContain(String(point.lat));
    expect(root.querySelector('a')).toBeNull();
  });
});
