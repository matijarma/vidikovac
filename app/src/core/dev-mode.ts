// DEV mode (owner, 30 Sep 2026; rework 2026-12): the owner's review flag. The flag is the bare query key DEV on /
// and on the /dev/ grid's frames (`?DEV`, `&DEV`, `?DEV=1`; case-sensitive). It is read from the query alone: the
// app opens the same with or without it, needs no code, asks the Worker for nothing and opens no session. A page in
// DEV gets <html data-dev="1"> and is never counted (engagement.ts excludes it by the same flag, the mark and the
// tab flag below). In-app navigation only changes the fragment, so the query, and DEV with it, stays for the visit.

import type { DevChipHandle, DevSurface } from '../experience/dev-chip';
import type { I18n } from '../i18n/i18n';

export const DEV_FLAG = 'DEV';
/** sessionStorage: '1' in a tab the /dev/ grid turned DEV on in; engagement.ts reads it, the app does not. */
export const DEV_STORAGE_KEY = 'kajima:dev';

type StorageLike = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

/** Whether the query names DEV: the key alone decides, whatever its value. */
export function hasDevFlag(search: string): boolean {
  return new URLSearchParams(search).has(DEV_FLAG);
}

/** DEV for this page: the flag in its query, and nothing else. */
export function readDevMode(search: string): boolean {
  return hasDevFlag(search);
}

/** Marks the tab as DEV for the engagement count (the /dev/ grid calls this itself); never read by the app. */
export function turnDevOn(storage: StorageLike | null | undefined): void {
  try { storage?.setItem(DEV_STORAGE_KEY, '1'); } catch { /* the query still carries it */ }
}

function split(url: string): { base: string; query: string; hash: string } {
  const at = url.indexOf('#');
  const head = at === -1 ? url : url.slice(0, at);
  const hash = at === -1 ? '' : url.slice(at);
  const q = head.indexOf('?');
  return { base: q === -1 ? head : head.slice(0, q), query: q === -1 ? '' : head.slice(q + 1), hash };
}

function isDevPair(pair: string): boolean {
  const key = pair.split('=')[0] ?? '';
  try { return decodeURIComponent(key) === DEV_FLAG; } catch { return key === DEV_FLAG; }
}

/** The same URL with the bare DEV key in its query (once), the fragment left where it was. */
export function withDevFlag(url: string): string {
  const { base, query, hash } = split(url);
  const pairs = query ? query.split('&').filter(Boolean) : [];
  if (pairs.some(isDevPair)) return url;
  return `${base}?${[...pairs, DEV_FLAG].join('&')}${hash}`;
}

/** The same URL without DEV in its query. */
export function withoutDevFlag(url: string): string {
  const { base, query, hash } = split(url);
  const kept = (query ? query.split('&').filter(Boolean) : []).filter((pair) => !isDevPair(pair));
  return `${base}${kept.length ? `?${kept.join('&')}` : ''}${hash}`;
}

/** Whether this page is shown inside another page (the /dev/ grid). */
export function isFramed(win: Window = window): boolean {
  try { return win.self !== win.top; } catch { return true; }
}

/** <html data-dev="1">; a page framed by /dev/ also draws no scrollbar (it still scrolls), so the grid's cells show the page alone. */
export function markDev(root: HTMLElement, framed: boolean): void {
  root.dataset.dev = '1';
  if (framed) root.style.setProperty('scrollbar-width', 'none');
}

export const DEV_MARK_ID = 'dev-mark';

/** Set by showDev when this page draws the mark, so a header that carries the wordmark leaves the mark its place. */
let markSlot = false;

/**
 * Where a header puts the DEV mark (decision OD13): right after its wordmark, so the header reads "Kaj ima?dev". ''
 * unless this page shows the mark. A hidden placeholder that the mark replaces when it mounts (experience/dev-chip.ts)
 * and that the app's reconciler fills with the live mark on every later paint.
 */
export function devMarkSlot(): string {
  return markSlot ? `<span data-persist-for="${DEV_MARK_ID}" hidden></span>` : '';
}

/** The ×: the tab forgets the /dev/ grid's flag; the page then reloads without ?DEV. */
export function turnDevOff(storage: StorageLike | null | undefined): void {
  try { storage?.removeItem(DEV_STORAGE_KEY); } catch { /* storage disabled */ }
}

/**
 * A page in DEV: <html data-dev> (markDev), and, unless the page is a frame of the /dev/ grid or has no words to
 * give it, the mark: experience/dev-chip.ts, imported here so only a page in DEV loads that chunk. Resolves to the
 * mounted mark, or null where none is drawn. Asks the Worker for nothing.
 */
export function showDev(i18n?: I18n, current: DevSurface | null = null, options: { doc?: Document; offHref?: string } = {}): Promise<DevChipHandle | null> {
  const doc = options.doc ?? document;
  const framed = isFramed(doc.defaultView ?? window);
  markDev(doc.documentElement, framed);
  if (framed || !i18n) return Promise.resolve(null);
  markSlot = true;
  return import('../experience/dev-chip').then(({ mountDevChip }) => mountDevChip({ i18n, current, doc, ...(options.offHref ? { offHref: options.offHref } : {}) }));
}
