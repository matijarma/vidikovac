// /statistika/: the public transit report (v2). The page's prose and its form
// are static HTML; app/src/statistika/v2-page.ts reads the catalogue, the
// selected report or the next departures, and draws them. State lives in the
// address (prikaz, days, day, band, mode, platform, route, direction, proxy,
// crossing), so a link shows exactly what its sender saw. ?ugradeno=1 is the
// framed view /prijava/ opens in a dialog: no page chrome, and every link that
// would leave the page opens a new tab instead of navigating the frame.
import { detectLagano, markLagano } from '../ui/lagano';
import { createThemeController } from '../ui/theme';
import { startStatistikaPage } from '../statistika/v2-page';
import '../ui/page.css';
import '../ui/print.css';
import '../ui/statistika-v2.css';

function safeLocalStorage(): Storage | undefined {
  try { return window.localStorage; } catch { return undefined; }
}

const lightweight = detectLagano({
  search: location.search,
  storage: safeLocalStorage(),
  navigator: { deviceMemory: (navigator as Navigator & { deviceMemory?: number }).deviceMemory },
  matchMedia: (query) => globalThis.matchMedia(query),
  // No map library here: the only drawing is HTML, so no GPU probe.
  canWebgl: () => true,
});
markLagano(document.documentElement, lightweight);
createThemeController();
if (!lightweight) void import('../ui/fonts.css');

const embedded = new URLSearchParams(location.search).get('ugradeno') === '1';
if (embedded) {
  document.documentElement.dataset.embed = '1';
  for (const a of document.querySelectorAll<HTMLAnchorElement>('a[href]')) {
    const href = a.getAttribute('href') ?? '';
    if (href.startsWith('#') || href.startsWith('?')) continue;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
  }
}

// Page-engagement seam (lane I2). The optional, once-per-document anonymous
// engagement hook is started here and nowhere else on this page, for surface
// 'statistika', and never in the framed view inside /prijava/:
//   import { startEngagement } from '../engagement';
//   if (!embedded) startEngagement({ surface: 'statistika' });
// This lane implements no tracking: no selected stop, line or filter is ever
// counted, and nothing here sends a request of its own.

startStatistikaPage();
