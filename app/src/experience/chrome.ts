// The shell around the workspace: one status line for both surfaces (the
// wordmark and the weather chip, plus Još at the desk), the phone tab bar
// Sada · Karta · Još, and the banners row. Pure markup builders over a
// ShellState; the dashboard reconciles each region in place. The rail, the
// sidebar and the desk's six-domain bar are gone (plan D4, D10; companion
// WP4), and so is everything a session put here (rework 2026-12): the pill,
// "Podijeli grad", the safety shield, the closing card and the session's
// banners. One area of the status line is kept free for the offline mark and
// the update icon (ShellState.pwa).
import type { LayerId } from '../../../shared/layers';
import { devMarkSlot } from '../core/dev-mode';
import type { PwaView } from '../core/sw-client';
import { zagrebTime } from '../format';
import type { I18n } from '../i18n/i18n';
import { escapeAttribute, escapeHtml } from '../ui/dom/escape';
import { iconMarkup, type IconName } from '../ui/icons';
import type { WeatherStatus } from './weather-status';
import type { LocationSnapshot } from '../city/location';
import { locationControlMarkup } from './location-sheet';

export type Surface = 'phone' | 'desktop';
/** A phone tab: a domain, a shell surface and never a LayerId (D9). */
export type PhoneTab = { kind: 'layer'; layer: LayerId };
/** Sada · Karta, then Još [O-51]: Događanja is a Još row now, no longer a tab. */
export const PHONE_TABS: readonly PhoneTab[] = [{ kind: 'layer', layer: 'grad-sada' }, { kind: 'layer', layer: 'u-pokretu' }, { kind: 'layer', layer: 'statistika' }];
/** Još's destinations in the owner's order [O-60]: the week's agenda first, then Vrijeme and Grad. */
export const MORE_LAYERS: readonly LayerId[] = ['kultura', 'zrak-i-nebo', 'uprava-i-pravo'];

export const LAYER_ICONS: Record<LayerId, IconName> = {
  'grad-sada': 'home',
  'u-pokretu': 'tram-front',
  'zrak-i-nebo': 'cloud-sun',
  'uprava-i-pravo': 'landmark',
  kultura: 'calendar-days',
  statistika: 'chart-column',
};

export interface ShellState {
  layer: LayerId;
  directory: boolean;
  paused: boolean;
  loading: boolean;
  /** The header's weather chip (weather-status.ts); null without an observation, and the chip is left out. */
  weather: WeatherStatus | null;
  lastRefresh: number | null;
  mapFull: boolean;
  surface: Surface;
  /**
   * The status line's reserved area for the installable app (rework 2026-12, lane L10): markup keyed
   * `data-key="pwa"`, an icon-only control or mark with a 44 px target, no border and no new row. Absent, the area
   * holds no node and takes no width.
   */
  pwa?: string;
  location?: { snapshot: LocationSnapshot; now: number };
}

/**
 * The reserved area's content (lane L10): the offline mark and the update icon, both small and subtle (owner): icon
 * only, no border, no new row. Offline, a muted no-network glyph with the time of the data on screen (the words are
 * for readers and the tooltip). An update waiting, one 44 px icon button; the press applies it (core/sw-client.ts),
 * nothing else ever reloads the page. '' when there is neither, so the area takes no width.
 */
export function pwaMarkup(i18n: I18n, v: PwaView): string {
  if (!v.offline && !v.updateReady) return '';
  let inner = '';
  if (v.offline) {
    const time = v.dataAt !== null ? zagrebTime(v.dataAt) : '';
    const words = time ? i18n.t('pwa.offlineSince', { time }) : i18n.t('pwa.offline');
    inner += `<span class="ki-pwa-offline" data-testid="pwa-offline" title="${escapeAttribute(words)}">${iconMarkup('wifi-off')}${time ? `<span class="ki-pwa-age" aria-hidden="true">${escapeHtml(time)}</span>` : ''}<span class="visually-hidden">${escapeHtml(words)}</span></span>`;
  }
  if (v.updateReady) {
    const label = i18n.t('pwa.update');
    inner += `<button type="button" class="ki-pwa-update" data-action="pwa-update" data-testid="pwa-update" aria-label="${escapeAttribute(label)}" title="${escapeAttribute(label)}">${iconMarkup('refresh-cw')}</button>`;
  }
  return `<div class="ki-pwa" data-key="pwa">${inner}</div>`;
}

/** The domain's one word, the same in the tab and the title: "Karta" for u-pokretu (layers.*). */
function layerLabel(i18n: I18n, layer: LayerId): string {
  return i18n.t(`layers.${layer}`);
}

/**
 * The status line: ONE builder paints keyed children by surface, so the DOM is
 * honest for axe and the target rule (CSS orders and sizes, never hides a
 * control that exists). Phone: wordmark · weather · the reserved area.
 * Desktop: wordmark · weather · spacer · the reserved area · Još, one row with
 * no clock and no domain bar (the desk is the phone, wider [O-56]: Karta
 * stands beside Sada on the page itself, so the header needs no way into it).
 * The weather chip stands while there is an observation (it opens Vrijeme).
 */
export function statusLineMarkup(i18n: I18n, s: ShellState): string {
  // In DEV the mark follows the wordmark, so the header reads "Kaj ima?dev" (core/dev-mode.ts, OD13).
  const wordmark = wordmarkMarkup(i18n, { href: '#layer=grad-sada', layer: 'grad-sada' }) + devMarkSlot();
  const weather = weatherChipMarkup(i18n, s);
  const pwa = s.pwa ?? '';
  const location = s.location ? `<div class="ki-location" data-key="location">${locationControlMarkup(i18n, s.location.snapshot, s.location.now)}</div>` : '';
  if (s.surface === 'phone') return `${wordmark}${weather}${location}${pwa}`;
  return `${wordmark}${weather}${location}<div class="ki-status-space" data-key="space"></div>${pwa}${statisticsLinkMarkup(i18n, s)}${moreButtonMarkup(i18n, s)}`;
}

/**
 * The weather chip (owner, 5 Oct 2026): the sky's glyph and the whole-degree temperature beside the wordmark (the
 * decimal is for the aria and the page: a 390 px row has no room for it), the one way into Vrijeme from the header.
 * Built from the shared weather group (weather-status.ts); '' without an observation: never a dash.
 */
export function weatherChipMarkup(i18n: I18n, s: ShellState): string {
  const w = s.weather;
  if (!w) return '';
  const current = s.layer === 'zrak-i-nebo' && !s.directory;
  const glyph = w.icon ? iconMarkup(w.icon, undefined, 'icon icon-sm') : '';
  return `<a class="ki-weather" data-key="weather" href="#layer=zrak-i-nebo" data-action="nav" data-layer="zrak-i-nebo" data-testid="status-weather" aria-label="${escapeAttribute(i18n.t('shell.weatherLabel', { weather: w.aria }))}" aria-current="${current ? 'page' : 'false'}"${w.stale ? ' data-stale="true"' : ''}>${glyph}<span class="tb-temp">${escapeHtml(w.tempShort)}</span></a>`;
}

/**
 * The wordmark, the one brand gesture: the question mark in the brand tone.
 * The status line points it at Sada (`layer`), the desk's one way home now
 * that the rail is gone (B.10); without a layer it links `href` as written.
 */
export function wordmarkMarkup(i18n: I18n, home: { href: string; layer?: LayerId } = { href: '/' }): string {
  const name = i18n.t('common.appName');
  const mark = name.endsWith('?');
  const stem = mark ? name.slice(0, -1) : name;
  const label = home.layer ? i18n.t('shell.wordmarkSada') : i18n.t('shell.wordmarkLabel');
  const nav = home.layer ? ` data-action="nav" data-layer="${home.layer}"` : '';
  return `<a class="ki-wordmark" data-key="wordmark" href="${escapeAttribute(home.href)}"${nav} aria-label="${escapeAttribute(label)}"><span class="ki-wordmark-text">${escapeHtml(stem)}${mark ? '<span class="ki-wordmark-mark">?</span>' : ''}</span></a>`;
}

/** Desktop: Još opens the directory of the MORE domains (D10). Current while the directory is open. */
export function moreButtonMarkup(i18n: I18n, s: ShellState): string {
  const current = s.directory;
  return `<button type="button" class="ki-more" data-key="more" data-action="directory" data-testid="status-more" aria-expanded="${s.directory ? 'true' : 'false'}" aria-current="${current ? 'page' : 'false'}">${iconMarkup('ellipsis')}<span>${escapeHtml(i18n.t('nav.more'))}</span></button>`;
}

/** A phone tab: the layer's link, current while its layer is on screen. */
function layerTab(i18n: I18n, s: ShellState, layer: LayerId): string {
  const current = s.layer === layer && !s.directory;
  return `<li><a class="ki-tab" href="#layer=${layer}" data-action="nav" data-layer="${layer}" aria-current="${current ? 'page' : 'false'}">${iconMarkup(LAYER_ICONS[layer])}<span class="ki-nav-label">${escapeHtml(layerLabel(i18n, layer))}</span></a></li>`;
}

/** Desktop: the statistics beside Još; Sada and Karta already share the desk. */
export function statisticsLinkMarkup(i18n: I18n, s: ShellState): string {
  const current = s.layer === 'statistika' && !s.directory;
  return `<a class="ki-more" data-key="statistics" href="#layer=statistika" data-action="nav" data-layer="statistika" data-testid="status-statistics" aria-current="${current ? 'page' : 'false'}">${iconMarkup('chart-column')}<span>${escapeHtml(layerLabel(i18n, 'statistika'))}</span></a>`;
}

/** The phone tab bar: Sada, Karta, Statistika and Još, which names the open extra domain. Nothing at the desk. */
export function tabbarMarkup(i18n: I18n, s: ShellState): string {
  if (s.surface === 'desktop') return '';
  const inMore = MORE_LAYERS.includes(s.layer);
  const showsLayer = inMore && !s.directory;
  const moreCurrent = s.directory || inMore;
  const moreLabel = showsLayer ? layerLabel(i18n, s.layer) : i18n.t('nav.more');
  const tabs = PHONE_TABS.map((tab) => layerTab(i18n, s, tab.layer)).join('');
  return `<ul class="ki-tabs" role="list">${tabs}<li><button type="button" class="ki-tab" data-action="directory" data-testid="tab-more" aria-current="${moreCurrent ? 'page' : 'false'}" aria-expanded="${s.directory ? 'true' : 'false'}">${iconMarkup(showsLayer ? LAYER_ICONS[s.layer] : 'ellipsis')}<span class="ki-nav-label">${escapeHtml(moreLabel)}</span></button></li></ul>`;
}

/**
 * The banners row, in flow: only the paused banner is left (Još's refresh switch off), with the time of the last
 * refresh and the way to resume. Nothing here overlays the workspace. A source that stopped answering is no banner
 * (owner, 5 Oct 2026): each section's status badge and the grey clocks say it where it applies (experience/status.ts).
 */
export function bannersMarkup(i18n: I18n, s: ShellState): string {
  if (!s.paused) return '';
  const time = s.lastRefresh !== null ? zagrebTime(s.lastRefresh) : '';
  return `<div class="banner banner-quiet" role="status" data-key="paused" data-testid="paused-banner"><p class="banner-text">${escapeHtml(i18n.t('shell.paused', { time }))}</p><button type="button" class="btn-ghost" data-action="resume">${iconMarkup('play')}<span>${escapeHtml(i18n.t('shell.resumeRefresh'))}</span></button></div>`;
}
