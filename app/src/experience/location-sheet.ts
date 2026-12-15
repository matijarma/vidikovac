// One local, map-free editor. Draft search/coordinates never enter navigation or a request.
import { emptyCity, type CityState } from '../../../shared/city/types';
import { vetExternal } from '../../../shared/kiosk/external-text-boundary';
import { isLocationPoint, usableOrigin, type LocationPoint, type LocationSnapshot } from '../city/location';
import { searchCity, type CitySearchResult } from '../city/search';
import type { LocationPicker, ScreenStop } from '../core/contracts';
export type { LocationAccess, LocationPicker } from '../core/contracts';
import type { LocationStore } from '../core/location-store';
import type { I18n } from '../i18n/i18n';
import { createDialog } from '../ui/dialog';
import { escapeAttribute as a, escapeHtml as e } from '../ui/dom/escape';
import { iconMarkup } from '../ui/icons';

export interface LocationSheetOptions {
  store: LocationStore;
  i18n: () => I18n;
  stops?: () => readonly ScreenStop[];
  city?: () => CityState;
  /** Public catalogue requests only; never receives the query or draft point. */
  onNeedCatalogue?: () => void;
  /** Omit for lagano/map-free environments. Called only after explicit enter-pick. */
  onPickMap?: () => void;
  onPickChange?: () => void;
  now?: () => number;
}

export interface LocationSheet {
  readonly element: HTMLDialogElement;
  readonly picker: LocationPicker;
  open(): void;
  close(): void;
  /** Catalogue/locale changes may update labels/results without replacing draft inputs. */
  refresh(): void;
  /** Render-only clock seam: never replaces draft fields or search result nodes. */
  refreshStatus(): void;
  destroy(): void;
}

export function locationLabel(i18n: I18n, snapshot: LocationSnapshot, now: number): string {
  if (snapshot.choice.mode === 'none') return i18n.t('location.none');
  if (snapshot.choice.mode === 'fixed') return snapshot.choice.label?.trim()
    ? `${i18n.t('location.fixed')} · ${snapshot.choice.label.trim()}` : i18n.t('location.fixed');
  return i18n.t(usableOrigin(snapshot, now) ? 'location.device' : snapshot.device?.status === 'acquiring' ? 'location.acquiring' : 'location.unavailable');
}

export function locationControlMarkup(i18n: I18n, snapshot: LocationSnapshot, now: number): string {
  const label = locationLabel(i18n, snapshot, now);
  return `<button type="button" class="btn-quiet location-control" data-action="location" aria-label="${a(`${i18n.t('location.change')}: ${label}`)}">${iconMarkup('map-pin')}<span>${e(label)}</span></button>`;
}

let sequence = 0;
export function createLocationSheet(options: LocationSheetOptions): LocationSheet {
  const id = `location-${++sequence}`;
  const dialog = createDialog({ titleId: `${id}-title`, title: options.i18n().t('location.title'), closeLabel: options.i18n().t('common.close'), className: 'dialog-sheet location-sheet' });
  const body = dialog.body;
  body.innerHTML = `<p class="city-meta" data-location-copy="privacy"></p>
    <div class="location-choices">${['none', 'fixed', 'device'].map(mode => `<button type="button" class="btn-ghost" data-location-action="${mode}" data-location-copy="${mode}"></button>`).join('')}</div>
    <p class="city-meta" role="status" data-location-status></p>
    <p class="city-meta" data-location-evidence hidden></p>
    <form class="location-fixed" hidden novalidate>
      <label for="${id}-search" data-location-copy="search"></label>
      <input id="${id}-search" type="search" autocomplete="off" spellcheck="false" maxlength="100" data-location-field="search">
      <ul class="location-results" data-location-results></ul>
      <p class="city-meta" data-location-copy="exactPoint"></p>
      <div class="location-coordinates">
        <label for="${id}-lat"><span data-location-copy="latitude"></span><input id="${id}-lat" type="text" inputmode="decimal" autocomplete="off" required data-location-field="lat"></label>
        <label for="${id}-lon"><span data-location-copy="longitude"></span><input id="${id}-lon" type="text" inputmode="decimal" autocomplete="off" required data-location-field="lon"></label>
      </div>
      <label for="${id}-label" data-location-copy="label"></label><input id="${id}-label" type="text" maxlength="120" autocomplete="off" data-location-field="label">
      <p id="${id}-error" class="location-error" role="alert" data-location-error></p>
      <button type="submit" class="btn btn-primary" data-location-copy="confirm"></button>
    </form>
    ${options.onPickMap ? '<button type="button" class="btn-ghost" data-location-action="pick-map" data-location-copy="pickMap"></button>' : ''}`;
  const form = body.querySelector<HTMLFormElement>('form')!;
  const field = (name: string) => body.querySelector<HTMLInputElement>(`[data-location-field="${name}"]`)!;
  const status = body.querySelector<HTMLElement>('[data-location-status]')!;
  const results = body.querySelector<HTMLElement>('[data-location-results]')!;
  const error = body.querySelector<HTMLElement>('[data-location-error]')!;
  let found: CitySearchResult[] = [];
  let stopId: string | undefined;
  let picking = false;
  let picked: LocationPoint | null = null;
  let disposed = false;

  const picker: LocationPicker = {
    get active() { return picking; },
    get point() { return picked; },
    choose(point) {
      if (!picking || disposed || !isLocationPoint(point)) return;
      picked = { lon: point.lon, lat: point.lat }; options.onPickChange?.();
    },
    confirm() {
      if (!picking || !picked || disposed) return;
      const point = picked; picking = false; picked = null;
      options.store.setFixed({ point }); options.onPickChange?.();
    },
    cancel() {
      if (!picking) return;
      picking = false; picked = null; options.onPickChange?.();
    },
  };

  function updateStatus(): void {
    if (disposed) return;
    const snapshot = options.store.snapshot();
    const now = options.now?.() ?? Date.now();
    const i18n = options.i18n();
    const label = locationLabel(i18n, snapshot, now);
    const evidence = body.querySelector<HTMLElement>('[data-location-evidence]')!;
    const fix = snapshot.choice.mode === 'device' ? snapshot.device?.fix : null;
    // Passive text stays available to AT without announcing every age-clock tick.
    const details = fix && Number.isFinite(fix.accuracy) && fix.accuracy >= 0 && Number.isFinite(fix.at) && now >= fix.at
      ? i18n.t('location.fixEvidence', {
        accuracy: new Intl.NumberFormat(i18n.getLocale(), { maximumFractionDigits: 1 }).format(fix.accuracy),
        seconds: new Intl.NumberFormat(i18n.getLocale(), { maximumFractionDigits: 0 }).format(Math.floor((now - fix.at) / 1000)),
      }) : '';
    if (evidence.textContent !== details) evidence.textContent = details;
    evidence.hidden = !details;
    if (status.textContent !== label) status.textContent = label;
    status.dataset.deviceStatus = snapshot.device?.status ?? '';
    const device = body.querySelector<HTMLButtonElement>('[data-location-action=device]')!;
    device.textContent = `${snapshot.choice.mode === 'device' && snapshot.device?.status === 'unavailable' ? `${options.i18n().t('status.retry')} · ` : ''}${options.i18n().t('location.device')}`;
    for (const button of body.querySelectorAll<HTMLButtonElement>('.location-choices button')) button.setAttribute('aria-pressed', String(button.dataset.locationAction === snapshot.choice.mode));
  }

  function search(): void {
    const city = options.city?.() ?? emptyCity();
    // Keep the actual platform point, not the grouped stop's averaged point.
    const stops = (options.stops?.() ?? []).map(stop => ({ ...stop, ids: [stop.id], routes: [...stop.routes] }));
    found = searchCity(field('search').value, [], stops, city.places, city.streets)
      .filter(result => vetExternal('name', result.name, 'row') !== null).slice(0, 10);
    const nodes = found.map((result, index) => {
      const item = document.createElement('li');
      const button = document.createElement('button'); button.type = 'button'; button.className = 'btn-quiet';
      button.dataset.locationAction = 'result'; button.dataset.locationIndex = String(index); button.textContent = result.name;
      item.append(button); return item;
    });
    results.replaceChildren(...nodes);
  }

  function refresh(): void {
    if (disposed) return;
    const i18n = options.i18n();
    dialog.element.querySelector('h2')!.textContent = i18n.t('location.title');
    dialog.element.querySelector('[data-dialog-close]')!.setAttribute('aria-label', i18n.t('common.close'));
    const copy: Record<string, string> = {
      privacy: i18n.t('location.privacy'), none: i18n.t('location.none'), fixed: i18n.t('location.fixed'), device: i18n.t('location.device'),
      search: i18n.t('location.search'), exactPoint: i18n.t('location.exactPoint'), latitude: i18n.t('location.latitude'), longitude: i18n.t('location.longitude'),
      label: i18n.t('location.label'), confirm: i18n.t('location.confirm'), pickMap: i18n.t('location.pickMap'),
    };
    for (const node of body.querySelectorAll<HTMLElement>('[data-location-copy]')) node.textContent = copy[node.dataset.locationCopy ?? ''] ?? '';
    updateStatus();
    if (dialog.isOpen() && !results.contains(document.activeElement)) search();
  }

  function onClick(event: MouseEvent): void {
    const button = event.target instanceof Element ? event.target.closest<HTMLButtonElement>('[data-location-action]') : null;
    if (!button || !body.contains(button)) return;
    switch (button.dataset.locationAction) {
      case 'none': options.store.setNone(); dialog.close(); break;
      case 'device': options.store.useDevice(); dialog.close(); break;
      case 'fixed': form.hidden = false; field('search').focus(); break;
      case 'pick-map':
        if (!options.onPickMap) break;
        picking = true; picked = null; dialog.close(); options.onPickMap(); options.onPickChange?.(); break;
      case 'result': {
        const result = found[Number(button.dataset.locationIndex)];
        if (!result) break;
        stopId = result.kind === 'stop' ? result.id : undefined;
        field('label').value = result.name;
        const point = result.kind !== 'route' && isLocationPoint(result.record) ? result.record : null;
        field('lat').value = point ? String(point.lat) : '';
        field('lon').value = point ? String(point.lon) : '';
        error.textContent = point ? '' : options.i18n().t('location.streetPoint');
        (point ? form.querySelector<HTMLButtonElement>('[type="submit"]')! : field('lat')).focus();
        break;
      }
    }
  }
  function onInput(event: Event): void {
    if (event.target === field('search')) search();
    if (event.target === field('lat') || event.target === field('lon')) stopId = undefined;
    error.textContent = '';
  }
  function onKeyDown(event: KeyboardEvent): void {
    if (event.target !== field('search') || event.key !== 'Enter' || event.isComposing) return;
    // Search is not confirmation of the previously selected point. Native Tab/Enter handles the result buttons.
    event.preventDefault(); results.querySelector<HTMLButtonElement>('button')?.focus();
  }
  function onSubmit(event: Event): void {
    event.preventDefault();
    const rawLat = field('lat').value.trim(), rawLon = field('lon').value.trim();
    const point = { lat: Number(rawLat), lon: Number(rawLon) };
    if (!rawLat || !rawLon || !isLocationPoint(point)) {
      error.textContent = options.i18n().t('location.invalidCoordinates');
      for (const name of ['lat', 'lon']) { field(name).setAttribute('aria-invalid', 'true'); field(name).setAttribute('aria-describedby', error.id); }
      field('lat').focus(); return;
    }
    const label = field('label').value.trim();
    options.store.setFixed({ point, ...(label ? { label } : {}), ...(stopId ? { stopId } : {}) });
    dialog.close();
  }
  body.addEventListener('click', onClick); body.addEventListener('input', onInput); body.addEventListener('keydown', onKeyDown); form.addEventListener('submit', onSubmit);
  const unsubscribe = options.store.subscribe(updateStatus);
  return {
    element: dialog.element, picker,
    open() {
      if (disposed) return;
      picker.cancel();
      const choice = options.store.snapshot().choice;
      stopId = choice.mode === 'fixed' ? choice.stopId : undefined;
      form.hidden = choice.mode !== 'fixed';
      field('search').value = ''; field('lat').value = choice.mode === 'fixed' ? String(choice.point.lat) : '';
      field('lon').value = choice.mode === 'fixed' ? String(choice.point.lon) : ''; field('label').value = choice.mode === 'fixed' ? choice.label ?? '' : '';
      error.textContent = ''; results.replaceChildren();
      for (const name of ['lat', 'lon']) { field(name).removeAttribute('aria-invalid'); field(name).removeAttribute('aria-describedby'); }
      refresh(); dialog.open(); options.onNeedCatalogue?.();
    },
    close: () => dialog.close(), refresh, refreshStatus: updateStatus,
    destroy() {
      disposed = true; picker.cancel(); unsubscribe(); dialog.close();
      body.removeEventListener('click', onClick); body.removeEventListener('input', onInput); body.removeEventListener('keydown', onKeyDown); form.removeEventListener('submit', onSubmit); dialog.destroy();
    },
  };
}
