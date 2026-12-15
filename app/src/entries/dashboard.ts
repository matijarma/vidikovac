// Page entry for /, the app (rework 2026-12: what /d/ was, without codes or sessions). With the theme module in
// <head> these are the page's only two scripts, both external. It mounts the dashboard on the real core
// stores at once and wires the exports
// (clipboard, share sheet, calendar, GeoJSON, print) with the source line travelling in every one of them.
import type { FeedItem, ModuleSnapshot } from '../../../worker/feed/schema';
import { fetchData } from '../api';
import { bootPage } from '../boot';
import { readDevMode, showDev } from '../core/dev-mode';
import { createMapModeStore } from '../core/map-mode-store';
import { startServiceWorker } from '../core/sw-client';
import { mountDashboard } from '../dashboard';
import { engage } from '../engagement-hooks';
import { canExportCalendarItem, copyWithAttribution, geojsonFile, icsFile, icsForItem, itemExportText, printAct, shareLink } from '../export';
import { fillAttribution } from '../attribution';
import { createMapRenderer } from '../map/renderers';
import { repaintOn } from '../ui/canvas';
import { downloadFile } from '../ui/dom/download';
import { detectLagano, markLagano } from '../ui/lagano';
import '../ui/tokens.css';
import '../ui/base.css';
import '../ui/signage.css';
import '../ui/toast.css';
import '../ui/panel.css';
import '../ui/layers.css';
import '../ui/overview.css';
import '../ui/city.css';
import '../ui/dashboard.css';
import '../ui/dialog.css';
import '../ui/print.css';
import '../motion/schematic.css';
import '../ui/map.css';

const { i18n, theme, toasts } = bootPage({ page: 'dashboard' });
const root = document.querySelector<HTMLElement>('#dash')!;
// The fragment belongs to public navigation. A normal skip activation moves only
// focus/scroll; leave modified clicks to the browser (including opening a new tab).
document.querySelector<HTMLAnchorElement>('a[href="#ki-main"]')?.addEventListener('click', event => {
  if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  const main = root.querySelector<HTMLElement>('#ki-main');
  if (!main) return;
  event.preventDefault();
  main.focus({ preventScroll: true });
  main.scrollIntoView();
});
// DEV (core/dev-mode.ts): the query flag alone; the same app with the "Kaj ima?dev" mark (OD13), never counted.
const dev = readDevMode(location.search);
if (dev) void showDev(i18n, globalThis.matchMedia?.('(min-width: 60rem)').matches ? 'desktop' : 'phone');
// The optional engagement count (engagement-hooks.ts): the app's surface, from the first moment, outside DEV.
else engage({ surface: 'dashboard' });

// Collapsed on screen, complete on paper: native printing (including Ctrl+P)
// must retain attribution and licence text, not only the disclosure heading.
let printDetails: HTMLDetailsElement[] = [];
window.addEventListener('beforeprint', () => {
  printDetails = [...document.querySelectorAll<HTMLDetailsElement>('details.provenance:not([open])')];
  for (const details of printDetails) details.open = true;
});
window.addEventListener('afterprint', () => {
  for (const details of printDetails) details.open = false;
  printDetails = [];
});

function safeLocalStorage(): Storage | undefined {
  try { return window.localStorage; } catch { return undefined; }
}

// A WebGL context is the cheapest real probe for an old or weak GPU, which
// deviceMemory and prefers-reduced-data both miss on their own.
function canWebgl(): boolean {
  try {
    const canvas = document.createElement('canvas');
    return Boolean(canvas.getContext('webgl') ?? canvas.getContext('experimental-webgl'));
  } catch { return false; }
}

// Decided once, here, and passed down as a dependency exactly like reducedMotion.
const lightweight = detectLagano({
  search: location.search,
  storage: safeLocalStorage(),
  navigator: { deviceMemory: (navigator as Navigator & { deviceMemory?: number }).deviceMemory },
  matchMedia: (query) => globalThis.matchMedia(query),
  canWebgl,
});
markLagano(document.documentElement, lightweight);
// Shared with the dashboard so even an in-tab choice without writable storage
// can suppress a still-pending idle prefetch.
const mapMode = createMapModeStore({ storage: safeLocalStorage() });
// The one Manrope family never reaches the lightweight graph: a dynamic import
// makes Vite emit fonts.css as its own chunk, loaded only on the modern path.
if (!lightweight) void import('../ui/fonts.css');

// Installable and offline (lane L10): /sw.js registers after the load event; the status line shows the offline mark and,
// when a newer build waits, the update icon, which is the only thing that ever reloads the page.
const pwa = startServiceWorker();

const reducedMotion = globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
const snapshots = new Map<string, ModuleSnapshot>();
/** The toast's close button, said in the page's language at the moment the toast appears. */
const dismissLabel = (): string => i18n.t('common.dismiss');
const toast = (key: string, variant: 'info' | 'success' | 'danger' = 'success'): void => {
  toasts.push({ message: i18n.t(key), variant, dismissLabel: dismissLabel() });
};
const filled = (snapshot: ModuleSnapshot, item?: FeedItem) => ({ ...snapshot.attribution, text: fillAttribution(snapshot.attribution, snapshot, item ?? snapshot.items[0]) });
const shared = (outcome: 'shared' | 'copied' | 'failed'): void => {
  toast(outcome === 'shared' ? 'export.shared' : outcome === 'copied' ? 'export.shareCopied' : 'export.shareFailed', outcome === 'failed' ? 'danger' : 'success');
};

mountDashboard(root, {
  i18n,
  theme,
  reducedMotion,
  lightweight,
  onRepaint: repaintOn(theme),
  mapFactory: createMapRenderer,
  mapMode,
  geolocation: navigator.geolocation,
  permissions: navigator.permissions,
  location,
  history,
  matchMedia: (query) => globalThis.matchMedia(query),
  pwa,
  fetchData: async (module, options) => {
    const snapshot = await fetchData(module, undefined, options);
    snapshots.set(module, snapshot);
    return snapshot;
  },
  onSaveLimit: (message) => { toasts.push({ message, variant: 'info', dismissLabel: dismissLabel() }); },
  onCopy: (text, attribution) => {
    void copyWithAttribution(text, attribution).then((ok) => toast(ok ? 'export.copied' : 'export.copyFailed', ok ? 'success' : 'danger'));
  },
  onShare: (url, title) => { void shareLink(url, title).then(shared); },
  onItemCopy: (item, snapshot) => {
    void copyWithAttribution(itemExportText(item), filled(snapshot, item)).then((ok) => toast(ok ? 'export.copied' : 'export.copyFailed', ok ? 'success' : 'danger'));
  },
  onItemShare: (item) => {
    if (item.link) void shareLink(item.link, item.title).then(shared);
  },
  onItemExport: (kind, item, snapshot) => {
    if (kind === 'print') { printAct(); return; }
    if (kind === 'ics') {
      const ics = canExportCalendarItem(item) ? icsForItem(item, filled(snapshot, item), { snapshot }) : null;
      if (!ics) { toast('events.noCalendar', 'info'); return; }
      void downloadFile(new File([ics], 'kaj-ima.ics', { type: 'text/calendar;charset=utf-8' })).then(() => toast('export.downloaded'));
      return;
    }
    void downloadFile(geojsonFile(snapshot)).then(() => toast('export.downloaded'));
  },
  onExport: (kind, module) => {
    if (kind === 'print') { printAct(); return; }
    const snapshot = snapshots.get(module);
    if (!snapshot) { toast('export.nothingToExport', 'info'); return; }
    void downloadFile(kind === 'ics' ? icsFile(snapshot.items, snapshot.attribution, snapshot) : geojsonFile(snapshot)).then(() => toast('export.downloaded'));
  },
});
// Karta's map library (278 kB gzipped, seconds of script on a slow phone) only when Karta is likely: a pointer
// over or down on anything that opens it (its tab, Sada's map band, a row that opens on the map), or one of them
// focused, and only while the geographic renderer is the device's choice. Sada's band loads it itself once Sada
// has settled (layers/grad-sada.ts), and the desk's Karta, beside Sada, at once; nothing fetches it on the first
// idle moment, in front of the first answer.
if (!lightweight) {
  const INTENT = ['pointerover', 'pointerdown', 'focusin'] as const;
  const onIntent = (event: Event): void => {
    if (!(event.target instanceof Element) || !event.target.closest('[data-layer="u-pokretu"]')) return;
    if (mapMode.snapshot() !== 'map') return;
    for (const type of INTENT) root.removeEventListener(type, onIntent, true);
    void import('../map/maplibre-entry');
  };
  for (const type of INTENT) root.addEventListener(type, onIntent, { capture: true, passive: true });
}
