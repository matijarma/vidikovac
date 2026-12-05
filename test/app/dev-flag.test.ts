// @vitest-environment happy-dom
// DEV after the rework (core/dev-mode.ts): the query flag alone. Nothing is remembered by the app and nothing is
// asked of the Worker; the page gets <html data-dev="1">, the engagement count leaves it alone, and the header keeps
// the "Kaj ima?dev" mark with its menu (decision OD13): Telefon, Računalo, Sve zajedno and the ×.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEV_FLAG, DEV_MARK_ID, DEV_STORAGE_KEY, devMarkSlot, hasDevFlag, readDevMode, showDev, turnDevOff, turnDevOn, withDevFlag, withoutDevFlag } from '../../app/src/core/dev-mode';
import { DEV_SURFACES } from '../../app/src/experience/dev-chip';
import { createDefaultI18n } from '../../app/src/i18n/create-default-i18n';

afterEach(() => {
  delete document.documentElement.dataset.dev;
  document.documentElement.style.removeProperty('scrollbar-width');
  vi.restoreAllMocks();
});

describe('the DEV flag', () => {
  it('is the bare query key, whatever its value, and case-sensitive', () => {
    expect(DEV_FLAG).toBe('DEV');
    for (const search of ['?DEV', '?DEV=1', '?lagano=1&DEV', '?DEV=0']) expect(hasDevFlag(search), search).toBe(true);
    for (const search of ['', '?dev', '?Dev=1', '?lagano=1']) expect(hasDevFlag(search), search).toBe(false);
  });

  it('is read from the query alone: a tab flag left in storage does not turn it on', () => {
    sessionStorage.setItem(DEV_STORAGE_KEY, '1');
    expect(readDevMode('')).toBe(false);
    expect(readDevMode('?DEV')).toBe(true);
    sessionStorage.removeItem(DEV_STORAGE_KEY);
  });

  it('keeps the fragment where it is when added or removed', () => {
    expect(withDevFlag('/#layer=kultura')).toBe('/?DEV#layer=kultura');
    expect(withDevFlag('/?lagano=1#layer=kultura')).toBe('/?lagano=1&DEV#layer=kultura');
    expect(withDevFlag('/?DEV#x')).toBe('/?DEV#x');
    expect(withoutDevFlag('/?lagano=1&DEV#layer=kultura')).toBe('/?lagano=1#layer=kultura');
    expect(withoutDevFlag('/?DEV')).toBe('/');
  });

  it('without words to give the mark, marks the page, mounts nothing, asks the Worker nothing and leaves no slot', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    expect(await showDev()).toBeNull();
    expect(document.documentElement.dataset.dev).toBe('1');
    expect(document.querySelector('[data-testid=dev], #dev-mark')).toBeNull();
    expect(devMarkSlot()).toBe('');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('keeps the "Kaj ima?dev" mark (OD13): it takes the header slot after the wordmark, and its menu is Telefon, Računalo and Sve zajedno', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const handle = showDev(createDefaultI18n('hr'), 'phone', { offHref: '/#layer=kultura' });
    // The slot exists from the call on, so the header drawn next leaves the mark its place.
    expect(devMarkSlot()).toBe(`<span data-persist-for="${DEV_MARK_ID}" hidden></span>`);
    document.body.innerHTML = `<header class="ki-head"><a data-key="wordmark">Kaj ima?</a>${devMarkSlot()}</header>`;
    const mark = (await handle)!;
    expect(mark.element.parentElement?.className).toBe('ki-head');
    expect(mark.element.previousElementSibling?.getAttribute('data-key')).toBe('wordmark');
    expect(mark.element.querySelector('[data-testid=dev-chip]')?.textContent).toBe('dev');
    const items = [...mark.element.querySelectorAll<HTMLAnchorElement>('[data-dev-surface]')];
    expect(items.map((a) => a.textContent)).toEqual(['Telefon', 'Računalo', 'Sve zajedno']);
    expect(items.map((a) => a.getAttribute('href'))).toEqual(['/?DEV', '/?DEV', '/dev/']);
    expect(items[0]!.getAttribute('aria-current')).toBe('page');
    expect(DEV_SURFACES.map((s) => s.id)).toEqual(['phone', 'desktop', 'all']);
    expect(mark.element.textContent).not.toMatch(/Zaslon|Hitno/);
    expect(mark.element.querySelector('[data-testid=dev-off]')?.getAttribute('href')).toBe('/#layer=kultura');
    expect(document.getElementById('dev-chip-style')).not.toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
    mark.destroy();
    document.body.innerHTML = '';
  });

  it('draws no mark inside a frame of the /dev/ grid', async () => {
    const top = Object.getOwnPropertyDescriptor(window, 'top');
    Object.defineProperty(window, 'top', { configurable: true, get: () => ({}) });
    try {
      expect(await showDev(createDefaultI18n('hr'), 'desktop')).toBeNull();
      expect(document.querySelector('#dev-mark')).toBeNull();
    } finally {
      if (top) Object.defineProperty(window, 'top', top);
    }
  });

  it('the × forgets the tab flag', () => {
    const store = new Map<string, string>([[DEV_STORAGE_KEY, '1']]);
    turnDevOff({ getItem: (k) => store.get(k) ?? null, setItem: (k, v) => { store.set(k, v); }, removeItem: (k) => { store.delete(k); } });
    expect(store.has(DEV_STORAGE_KEY)).toBe(false);
    expect(() => turnDevOff({ getItem: () => null, setItem: () => {}, removeItem: () => { throw new Error('denied'); } })).not.toThrow();
  });

  it('the /dev/ grid can still mark its tab for the engagement count', () => {
    const store = new Map<string, string>();
    turnDevOn({ getItem: (k) => store.get(k) ?? null, setItem: (k, v) => { store.set(k, v); }, removeItem: (k) => { store.delete(k); } });
    expect(store.get(DEV_STORAGE_KEY)).toBe('1');
    expect(() => turnDevOn({ getItem: () => null, setItem: () => { throw new Error('denied'); }, removeItem: () => {} })).not.toThrow();
  });
});
