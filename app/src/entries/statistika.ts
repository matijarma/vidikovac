// /statistika/ (app/src/statistika/page.ts). ?ugradeno=1 is the framed view /prijava/ opens in a dialog: no page
// chrome, and every link that would leave the page opens a new tab instead of navigating the frame.
import { bootLocale, catalogueLocale, storeLocale } from '../i18n/create-default-i18n';
import { engage } from '../engagement-hooks';
import { startPage } from '../statistika/page';
import { detectLagano, markLagano } from '../ui/lagano';
import { createThemeController } from '../ui/theme';
import '../ui/signage.css';
import '../ui/print.css';
import '../ui/statistika-page.css';

function safeLocalStorage(): Storage | undefined {
  try { return window.localStorage; } catch { return undefined; }
}

const lightweight = detectLagano({
  search: location.search,
  storage: safeLocalStorage(),
  navigator: { deviceMemory: (navigator as Navigator & { deviceMemory?: number }).deviceMemory },
  matchMedia: (query) => globalThis.matchMedia(query),
  canWebgl: () => true, // nothing here draws with it
});
markLagano(document.documentElement, lightweight);
createThemeController();
if (!lightweight) void import('../ui/fonts.css');

if (new URLSearchParams(location.search).get('ugradeno') === '1') {
  document.documentElement.dataset.embed = '1';
  document.addEventListener('click', (event) => {
    const link = (event.target as Element).closest<HTMLAnchorElement>('a[href]');
    if (!link || link.getAttribute('href')!.startsWith('#')) return;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
  }, true);
}

// The anonymous, once-per-document count of openings (app/src/engagement.ts): never what was looked at on the page.
engage({ surface: 'statistika' });

startPage(document.querySelector<HTMLElement>('main')!, {
  lightweight,
  reducedMotion: globalThis.matchMedia('(prefers-reduced-motion: reduce)').matches,
  lang: catalogueLocale(bootLocale()),
  onLang: (lang) => storeLocale(lang),
});
