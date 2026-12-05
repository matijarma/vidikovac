// @vitest-environment happy-dom
// DEV after the rework (core/dev-mode.ts): the query flag alone. Nothing is remembered by the app, nothing is asked
// of the Worker and no mark is mounted; the page gets <html data-dev="1"> and the engagement count leaves it alone.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEV_FLAG, DEV_STORAGE_KEY, devMarkSlot, hasDevFlag, readDevMode, showDev, turnDevOn, withDevFlag, withoutDevFlag } from '../../app/src/core/dev-mode';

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

  it('marks the page and mounts nothing, asks the Worker nothing, and leaves no slot in a header', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    expect(await showDev()).toBeNull();
    expect(document.documentElement.dataset.dev).toBe('1');
    expect(document.querySelector('[data-testid=dev], #dev-mark')).toBeNull();
    expect(devMarkSlot()).toBe('');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('the /dev/ grid can still mark its tab for the engagement count', () => {
    const store = new Map<string, string>();
    turnDevOn({ getItem: (k) => store.get(k) ?? null, setItem: (k, v) => { store.set(k, v); }, removeItem: (k) => { store.delete(k); } });
    expect(store.get(DEV_STORAGE_KEY)).toBe('1');
    expect(() => turnDevOn({ getItem: () => null, setItem: () => { throw new Error('denied'); }, removeItem: () => {} })).not.toThrow();
  });
});
