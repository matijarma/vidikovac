// The statistics page as a section of the app: its own skeleton in place of app/statistika/index.html, no header, no
// language switch and no footer, because the app has them.
import '../ui/statistika-page.css';
import { h } from './dom';
import { CHAPTER_PARTS, startPage } from './page';

export function skeleton(): Node[] {
  const chapters = Object.entries(CHAPTER_PARTS);
  return [
    h('section', { id: 'sada', class: 'gs-hero gs-bound', 'aria-labelledby': 'sada-h' }, h('div', { class: 'gs-hero-text' }, h('h2', { id: 'sada-h', class: 'gs-title', 'data-gs': 'h' }), h('div', { 'data-gs': 'counts' }), h('p', { class: 'gs-lead', 'data-gs': 'lead' }), h('p', null, h('button', { type: 'button', class: 'btn-ghost', 'data-gs': 'again', hidden: true })))),
    h('nav', { class: 'gs-bar', 'data-gs': 'nav' }, h('div', { class: 'gs-bound' }, ...chapters.map(([id]) => h('a', { href: `#${id}`, hidden: true })))),
    ...chapters.map(([id, parts], i) => h('section', { id, class: `gs-chapter${i % 2 ? ' gs-chapter-tint' : ''}`, 'aria-labelledby': `${id}-h`, tabindex: -1, hidden: true },
      h('header', { class: 'gs-chapter-head gs-bound' }, h('h2', { id: `${id}-h` }), i === 0 ? h('div', { 'data-gs': 'totals' }) : null, h('nav', { class: 'gs-index' })), ...parts.map((part) => h('section', { id: part, class: 'gs-part gs-bound', 'aria-labelledby': `${part}-h`, hidden: true })))),
  ];
}

export function mountInApp(host: HTMLElement, o: { lightweight: boolean; reducedMotion: boolean; lang: 'hr' | 'en' }): (lang: 'hr' | 'en') => void {
  host.replaceChildren(...skeleton());
  // The app's own address is its hash: a link inside the page only scrolls.
  host.addEventListener('click', (event) => {
    const link = (event.target as Element).closest<HTMLAnchorElement>('a[href^="#"]'), to = link && host.querySelector<HTMLElement>(link.getAttribute('href')!);
    if (!to) return;
    event.preventDefault();
    event.stopPropagation();
    to.scrollIntoView({ behavior: o.reducedMotion ? 'auto' : 'smooth' });
    if (to.tabIndex === -1) to.focus({ preventScroll: true });
  });
  return startPage(host, { ...o, inApp: true, onLang: () => undefined });
}
