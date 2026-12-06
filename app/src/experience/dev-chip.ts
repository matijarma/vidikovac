// DEV mode's mark (owner, 30 Sep 2026; kept by decision OD13 of the December 2026 rework). On a page in DEV the
// header's wordmark gets a suffix, so it reads "Kaj ima?dev", and a tiny × after it turns DEV off; the suffix opens
// a menu: Telefon (the app in a phone-sized window at a desk), Računalo and Sve zajedno (the /dev/ grid). Loaded
// only in DEV, as its own chunk (core/dev-mode.ts showDev imports it), so no ordinary visit carries it. The mark
// takes the place the header leaves after the wordmark (core/dev-mode.ts devMarkSlot), now or once that header is
// drawn, and floats at the top until then or on a page without one. The menu opens by itself (a <details>); the
// script adds the ×'s clean exit, Telefon's window at a desk, and Escape or a press elsewhere to close the menu.
import { DEV_MARK_ID, turnDevOff, withoutDevFlag } from '../core/dev-mode';
import type { I18n } from '../i18n/i18n';

export type DevSurface = 'phone' | 'desktop' | 'all';

/**
 * The menu in the owner's order: Telefon, Računalo, Sve zajedno. Telefon and Računalo are the same page, /, which
 * lays itself out by the window it is in: at a desk Telefon opens in a phone-sized window of its own (`window`).
 */
export const DEV_SURFACES: ReadonlyArray<{ id: DevSurface; href: string; window?: { width: number; height: number } }> = [
  { id: 'phone', href: '/?DEV', window: { width: 390, height: 844 } },
  { id: 'desktop', href: '/?DEV' },
  { id: 'all', href: '/dev/' },
];

/** The mark's words: the dev.* group of app/src/i18n/{hr,en}.json. */
export interface DevLabels {
  chip: string;
  menu: string;
  off: string;
  phone: string;
  desktop: string;
  all: string;
}

export function devLabels(i18n: I18n): DevLabels {
  return {
    chip: i18n.t('dev.chip'),
    menu: i18n.t('dev.menu'),
    off: i18n.t('dev.off'),
    phone: i18n.t('dev.phone'),
    desktop: i18n.t('dev.desktop'),
    all: i18n.t('dev.all'),
  };
}

function esc(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/**
 * The mark, its menu and the ×. `current` marks the surface the page is (aria-current); `offHref` is the page itself
 * without the flag, where the × goes. Each target holds its word in a line of the wordmark's own size (.dev-line), so
 * the smaller word sits on the wordmark's baseline.
 */
export function devChipMarkup(labels: DevLabels, options: { current: DevSurface | null; offHref: string }): string {
  const items = DEV_SURFACES.map((surface) => {
    const current = surface.id === options.current ? ' aria-current="page"' : '';
    const size = surface.window ? ` data-dev-window="${surface.window.width}x${surface.window.height}"` : '';
    return `<li><a href="${esc(surface.href)}" data-dev-surface="${surface.id}"${size}${current}>${esc(labels[surface.id])}</a></li>`;
  }).join('')
    // The way out, for a header too narrow for the × beside the suffix (shown only there).
    + `<li class="dev-menu-off"><a href="${esc(options.offHref)}" data-testid="dev-off-menu" data-dev-off>${esc(labels.off)}</a></li>`;
  return `<nav class="dev" id="${DEV_MARK_ID}" data-testid="dev" aria-label="${esc(labels.menu)}">`
    + `<details class="dev-details"><summary class="dev-chip" data-testid="dev-chip"><span class="dev-line"><span class="dev-word">${esc(labels.chip)}</span></span></summary>`
    + `<ul class="dev-menu" data-testid="dev-menu">${items}</ul></details>`
    + `<a class="dev-off" data-testid="dev-off" data-dev-off href="${esc(options.offHref)}" aria-label="${esc(labels.off)}" title="${esc(labels.off)}"><span class="dev-line" aria-hidden="true"><span class="dev-x">×</span></span></a>`
    + `</nav>`;
}

/**
 * The mark's stylesheet, on the app's tokens. It takes no layout height and moves nothing in a header.
 *
 * Joined to a wordmark: the suffix "dev" in the muted tier, a quarter smaller than the wordmark (never under the
 * 13 px type floor), with no space before it, and the tiny × after it. --dev-strut is the wordmark's font size where
 * it stands, so each target's line box is the wordmark's own and the small word shares its baseline; the targets are
 * 44 px squares centred in a header row at least that tall. The app's header (.ki-head, a grid of named areas,
 * ui/dashboard.css) gives the mark its own area `dev` right after the wordmark, pulled back over the column gap; the
 * area is empty and 0 wide outside DEV. Under 16rem of header the × steps back and its place is the menu's last row:
 * the wordmark, the mark with its × and the weather chip take about 14.5rem, so a 320 to 430 px phone keeps the ×
 * in the header (the old 23rem served a header that also held share and session), and 200 % text still folds it.
 * The /dev/ grid's header takes it inline. The menu opens under the suffix, above the page.
 *
 * Floating (before the header is drawn): a small pill fixed at the top centre, over the page and out of its flow.
 */
export const DEV_CHIP_CSS = `
.dev{--dev-surface:var(--tone-surface-2);--dev-menu-bg:var(--tone-surface-1);--dev-ink:var(--tone-text-muted);--dev-ink-strong:var(--tone-text-primary);--dev-stroke:var(--tone-stroke);--dev-focus:var(--tone-focus-ring);--dev-size:max(13px,calc(var(--dev-strut,1rem) * .75));position:relative;z-index:99;display:inline-flex;align-items:center;flex:none;box-sizing:border-box;min-inline-size:0;margin:0;padding:0;color:var(--dev-ink);vertical-align:baseline}
.dev-details{position:static;display:block;margin:0;padding:0;border:0}
.dev-chip,.dev-off{position:relative;display:flex;align-items:center;justify-content:flex-start;box-sizing:border-box;min-block-size:44px;min-inline-size:44px;margin:0;padding:0;border:0;border-radius:8px;background:none;color:inherit;text-decoration:none;cursor:pointer;-webkit-tap-highlight-color:transparent}
.dev-chip{list-style:none}
.dev-chip::-webkit-details-marker{display:none}
.dev-chip::marker{content:''}
.dev-line{display:block;font-size:var(--dev-strut,1rem);line-height:inherit;white-space:nowrap}
.dev-word{font-size:var(--dev-size);font-weight:600;letter-spacing:0}
.dev-x{font-size:var(--dev-size);font-weight:500}
.dev-off{padding-inline-start:.25em}
.dev-details[open]>.dev-chip,.dev-chip:hover,.dev-off:hover{color:var(--dev-ink-strong)}
.dev-menu{position:absolute;inset-block-start:calc(100% - 4px);inset-inline-start:0;box-sizing:border-box;inline-size:max-content;min-inline-size:12rem;margin:0;padding:4px;list-style:none;border:1px solid var(--dev-stroke);border-radius:12px;background:var(--dev-menu-bg);box-shadow:0 8px 24px rgba(0,0,0,.18);font-family:system-ui,-apple-system,'Segoe UI',Roboto,sans-serif;letter-spacing:0;text-align:start}
.dev-menu li{margin:0;padding:0}
.dev-menu .dev-menu-off{display:none;margin-block-start:4px;padding-block-start:4px;border-block-start:1px solid var(--dev-stroke)}
.dev-menu a{display:flex;align-items:center;min-block-size:44px;padding:0 12px;border-radius:8px;color:var(--dev-ink-strong);font-size:15px;font-weight:500;line-height:1.2;text-decoration:none}
.dev-menu a:hover{background:var(--dev-surface)}
.dev-menu a[aria-current='page']{font-weight:700}
.dev a:focus-visible,.dev summary:focus-visible{outline:2px solid var(--dev-focus);outline-offset:-2px}
.ki-head>.dev{grid-area:dev;justify-self:start;margin-inline-start:calc(-1 * var(--sp-1,4px));--dev-strut:var(--type-body,1rem)}
@media (min-width:60rem){.ki-head>.dev{margin-inline-start:calc(-1 * var(--sp-3,12px));--dev-strut:var(--type-title,1.5rem)}}
@container header (max-width:16rem){.ki-head>.dev .dev-off{display:none}.ki-head>.dev .dev-menu-off{display:block}}
.dev-head>.dev{--dev-strut:var(--type-title,1.5rem)}
body>.dev{position:fixed;inset-block-start:0;inset-inline-start:50%;transform:translateX(-50%);--dev-strut:13px;font-family:system-ui,-apple-system,'Segoe UI',Roboto,sans-serif;line-height:1}
body>.dev::before{content:'';position:absolute;inset:8px 0;z-index:-1;border:1px solid var(--dev-stroke);border-radius:999px;background:var(--dev-surface);pointer-events:none}
body>.dev .dev-chip{padding-inline-start:14px}
body>.dev .dev-word{letter-spacing:.08em;font-variant-caps:all-small-caps}
body>.dev .dev-off{justify-content:center;padding-inline:0 4px}
body>.dev .dev-menu{inset-inline-start:50%;transform:translateX(-50%)}
`;

export interface DevChipOptions {
  i18n: I18n;
  /** The surface this page is, marked in the menu. */
  current: DevSurface | null;
  doc?: Document;
  /** Where the × goes; by default this page without the flag. */
  offHref?: string;
}

export interface DevChipHandle {
  element: HTMLElement;
  destroy(): void;
}

function storage(read: () => Storage): Storage | null {
  try { return read(); } catch { return null; }
}

export function mountDevChip(options: DevChipOptions): DevChipHandle {
  const doc = options.doc ?? document;
  const win = doc.defaultView ?? window;
  if (!doc.getElementById('dev-chip-style')) {
    const style = doc.createElement('style');
    style.id = 'dev-chip-style';
    style.textContent = DEV_CHIP_CSS;
    doc.head.appendChild(style);
  }
  const offHref = options.offHref ?? withoutDevFlag(`${win.location.pathname}${win.location.search}${win.location.hash}`);
  const host = doc.createElement('div');
  host.innerHTML = devChipMarkup(devLabels(options.i18n), { current: options.current, offHref });
  const element = host.firstElementChild as HTMLElement;
  // The header's place for the mark, when there is one: the app's reconciler keeps the live mark in its place by id
  // from then on (ui/dom/reconcile.ts, data-persist-for).
  const settle = (): void => {
    const slot = doc.querySelector(`[data-persist-for="${DEV_MARK_ID}"]`);
    if (slot) slot.replaceWith(element);
    else if (!element.isConnected) doc.body.prepend(element);
  };
  settle();
  const observer = typeof win.MutationObserver === 'function' ? new win.MutationObserver(settle) : null;
  observer?.observe(doc.body, { childList: true, subtree: true });
  const details = element.querySelector<HTMLDetailsElement>('details')!;
  const summary = element.querySelector<HTMLElement>('summary')!;

  const onClick = (event: MouseEvent): void => {
    const target = event.target instanceof Element ? event.target : null;
    if (target?.closest('[data-dev-off]')) {
      event.preventDefault();
      turnDevOff(storage(() => win.sessionStorage));
      win.location.replace(offHref);
      return;
    }
    // Telefon at a desk: / in a window the size of a phone, so the phone's layout shows. A blocked window, or a
    // narrow screen, follows the link instead.
    const link = target?.closest<HTMLAnchorElement>('a[data-dev-window]');
    if (!link || !win.matchMedia?.('(min-width: 60rem)').matches) return;
    const [width, height] = (link.dataset.devWindow ?? '').split('x');
    const opened = win.open(link.href, 'kajima-dev-phone', `popup,width=${width},height=${height}`);
    if (opened) {
      event.preventDefault();
      details.open = false;
    }
  };
  const onKey = (event: KeyboardEvent): void => {
    if (event.key !== 'Escape' || !details.open) return;
    details.open = false;
    summary.focus();
  };
  const onPointer = (event: PointerEvent): void => {
    if (details.open && !(event.target instanceof Node && element.contains(event.target))) details.open = false;
  };
  element.addEventListener('click', onClick);
  doc.addEventListener('keydown', onKey);
  doc.addEventListener('pointerdown', onPointer);
  return {
    element,
    destroy() {
      observer?.disconnect();
      element.removeEventListener('click', onClick);
      doc.removeEventListener('keydown', onKey);
      doc.removeEventListener('pointerdown', onPointer);
      element.remove();
    },
  };
}
