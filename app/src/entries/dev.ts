// Page entry for /dev/, the owner's review grid: the app at / with ?DEV, on the phone at 390 x 844
// and at the desk at 1440 x 900, side by side, each drawn at its own size and scaled to its cell
// (ui/dev.css fits them to the window). The frames carry ?DEV themselves; the grid's own header carries the DEV
// mark ("Kaj ima?dev", OD13), whose × leaves for /.
import { bootPage } from '../boot';
import { devMarkSlot, showDev, turnDevOn } from '../core/dev-mode';
import { escapeAttribute, escapeHtml } from '../ui/dom/escape';
import '../ui/tokens.css';
import '../ui/base.css';
import '../ui/dev.css';

/** In reading order: the phone, then the desk. */
const FRAMES = [
  { id: 'phone', src: '/?DEV', width: 390, height: 844 },
  { id: 'desktop', src: '/?DEV', width: 1440, height: 900 },
] as const;
type FrameId = (typeof FRAMES)[number]['id'];

const { i18n } = bootPage({ page: 'dev' });
try { turnDevOn(window.sessionStorage); } catch { /* storage disabled: the frames carry ?DEV all the same */ }
void showDev(i18n, 'all', { offHref: '/' });

// The frames' aspect ratios, which ui/dev.css turns into the row's height and the two columns.
const ratio = (id: FrameId): string => {
  const frame = FRAMES.find((f) => f.id === id)!;
  return (frame.width / frame.height).toFixed(4);
};
// The labels are catalogue words, looked up by literal key so the catalogue's reader test sees each.
const LABELS: Record<FrameId, string> = { phone: i18n.t('dev.phone'), desktop: i18n.t('dev.desktop') };
const name = i18n.t('common.appName');
const stem = name.endsWith('?') ? name.slice(0, -1) : name;
const head = document.createElement('header');
head.className = 'dev-head';
head.dataset.testid = 'dev-head';
head.innerHTML = `<a class="dev-brand" href="/">${escapeHtml(stem)}${name.endsWith('?') ? '<span class="dev-brand-mark">?</span>' : ''}</a>${devMarkSlot()}`;
document.body.prepend(head);

const root = document.querySelector<HTMLElement>('#dev-grid')!;
root.innerHTML = `<h1 class="visually-hidden">${escapeHtml(i18n.t('dev.all'))}</h1>`
  + `<div class="dev-cells" data-testid="dev-cells" style="--rp: ${ratio('phone')}; --rd: ${ratio('desktop')}">`
  + FRAMES.map((frame) => `<figure class="dev-cell" data-testid="dev-cell" data-surface="${frame.id}" style="--w: ${frame.width}; --h: ${frame.height}">`
    + `<figcaption>${escapeHtml(LABELS[frame.id])} · ${frame.width} × ${frame.height}</figcaption>`
    + `<div class="dev-frame-box"><iframe src="${escapeAttribute(frame.src)}" title="${escapeAttribute(LABELS[frame.id])}" width="${frame.width}" height="${frame.height}" data-testid="dev-frame" data-surface="${frame.id}"></iframe></div>`
    + `</figure>`).join('')
  + `</div>`;

// Each frame is scaled to its cell's width; the cell's aspect ratio gives the height.
const fit = (box: HTMLElement): void => {
  const width = Number(box.parentElement?.style.getPropertyValue('--w')) || 1;
  box.style.setProperty('--scale', String(box.clientWidth / width));
};
const boxes = [...root.querySelectorAll<HTMLElement>('.dev-frame-box')];
const observer = typeof ResizeObserver === 'function' ? new ResizeObserver((entries) => { for (const entry of entries) fit(entry.target as HTMLElement); }) : null;
for (const box of boxes) { fit(box); observer?.observe(box); }
if (!observer) window.addEventListener('resize', () => boxes.forEach(fit));
