import { readFileSync, readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import config from '../../vite.config';

const read = (path: string): string => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');
const DEVIATION =
  'Odstupanje: vremensko ograničenje sesije. Prikaz nadzorne ploče traje najviše 10 minuta po skeniranju i ne može se produljiti, isključiti ni prilagoditi (WCAG 2.2, kriterij uspješnosti 2.2.1 Prilagodljivo vrijeme).';

describe('vite multi-page inputs', () => {
  it('builds every page of the product', () => {
    const input = (config as { build?: { rollupOptions?: { input?: Record<string, string> } } }).build!.rollupOptions!.input!;
    expect(Object.keys(input).sort()).toEqual(['d', 'dev', 'index', 'izvori', 'kiosk', 'prijava', 'pristupacnost', 'privatnost', 's', 'snimka', 'statistika'].sort());
    for (const path of Object.values(input)) expect(path.endsWith('index.html')).toBe(true);
  });
  it('injects the source list into /izvori at build time', () => {
    const plugins = (config as { plugins?: { name: string; transformIndexHtml?: unknown }[] }).plugins ?? [];
    const plugin = plugins.find((p) => p.name === 'vidikovac-izvori')!;
    expect(plugin).toBeDefined();
    const handler = (plugin.transformIndexHtml as { handler: (html: string, ctx: { path: string }) => string }).handler;
    const html = handler('<main><!--IZVORI--></main>', { path: '/izvori/index.html' });
    expect(html).toContain('<article class="izvor"');
    expect(html).not.toContain('<!--IZVORI-->');
    expect(handler('<main><!--IZVORI--></main>', { path: '/index.html' })).toContain('<!--IZVORI-->');
  });
});

describe('static pages', () => {
  it('the landing communicates the working service, keeps public routes, and separates captures from data', () => {
    const html = read('app/index.html');
    expect(html).not.toContain('Prototip u izgradnji');
    expect(html).not.toContain('bit će otvoren');
    expect(html).not.toContain('Plaća se pažnjom');
    expect(html).toContain('Nitko ništa ne plaća, ni novcem ni pažnjom');
    expect(html).toContain('bez koda i bez ograničenja trajanja');
    for (const href of ['/hitno', '/s/', '/kiosk/', '/izvori/', '/open/', '/privatnost/', '/pristupacnost/', '/prijava/', '/statistika/']) {
      expect(html, href).toContain(`href="${href}"`);
    }
    expect(html).toContain('href="/src/ui/tokens.css"');
    expect(html).not.toContain('<style>');
    expect((html.match(/<h1\b/g) ?? []).length).toBe(1);
    expect(html).toContain('Kaj ima?');
    expect(html).not.toContain('Vidikovac');
    expect(html).not.toMatch(/<canvas|panorama|meander|SL\. \d/);
    expect(html).toContain('data-testid="live-strip"');
    expect(html).toContain('data-live="weather"');
    expect(html).toContain('data-live="safety"');
    expect(html).toContain('Podaci na snimkama nisu trenutačno stanje.');
    expect(html).toContain('id="health"');
    expect(html).not.toMatch(/<script(?![^>]*\bsrc=)/);
    expect(html).toContain('src="/src/entries/landing.ts"');
    expect(html).not.toContain('/src/health.ts');
  });
  it('landing style is local, responsive, and progressively enhances a complete story', () => {
    const css = read('app/src/ui/landing.css');
    expect(css).toContain('.ld-page');
    expect(css).toContain("data-story-motion='1'");
    expect(css).toContain('prefers-reduced-motion');
    expect(css).toContain('position: sticky');
    expect(css).toContain('@media (min-width: 48rem)');
    expect(css).toContain('@media (hover: hover)');
    expect(css).toContain('@media (hover: none)');
    expect(css).not.toContain('background-clip: text');
    expect(css).not.toContain('backdrop-filter');
    expect(css).not.toContain('!important');
  });
  it('landing boots the shared locale/theme system and never provisions or redeems', () => {
    const entry = read('app/src/entries/landing.ts');
    expect(entry).toContain("import { bootPage } from '../boot';");
    expect(entry).toContain("page: 'landing'");
    expect(entry).not.toContain('createThemeController(');
    expect(entry).toContain("import '../ui/signage.css';");
    expect(entry).not.toContain('/api/screens');
    expect(entry).not.toContain('/api/scan');
    expect(entry).not.toContain('mountDashboard');
    expect(entry).toContain('if (!lightweight)');
  });
  it('/izvori carries the placeholder and no inline script', () => {
    const html = read('app/izvori/index.html');
    expect(html).toContain('<!--IZVORI-->');
    expect(html).not.toMatch(/<script(?![^>]*\bsrc=)/);
  });
  it('every prose page has a skip link, the accent wordmark, one h1 and the shared six-link footer, the current page marked', () => {
    for (const [path, current] of [
      ['app/izvori/index.html', '/izvori/'],
      ['app/privatnost/index.html', '/privatnost/'],
      ['app/pristupacnost/index.html', '/pristupacnost/'],
    ] as const) {
      const html = read(path);
      expect(html, path).not.toContain('<style>');
      expect(html, path).not.toMatch(/<script(?![^>]*\bsrc=)/);
      expect((html.match(/<h1\b/g) ?? []).length, path).toBe(1);
      const skip = html.match(/<a class="skip-link" href="#([\w-]+)">([^<]+)<\/a>/);
      expect(skip, path).toBeTruthy();
      expect(html, path).toContain(`id="${skip![1]}"`);
      expect(html, path).toContain('Kaj ima<span class="mark">?</span>');
      for (const href of ['/hitno', '/s/', '/izvori/', '/open/', '/privatnost/', '/pristupacnost/']) {
        expect(html, `${path} ${href}`).toContain(`href="${href}"`);
      }
      expect(html, path).toContain(`href="${current}" aria-current="page"`);
      expect(html, path).not.toContain('data-testid="lang-slot"');
      expect(html, path).toContain('<html lang="hr">');
      // D-F19: the chrome sits outside main, as on / and /statistika: the wordmark in the banner, the six links in the contentinfo.
      const [head, rest] = html.split('<main class="page">');
      expect(rest, path).toBeDefined();
      expect(head, path).toMatch(/<header class="page-head">\s*<p class="page-nav"><a class="page-brand" href="\/">/);
      const [inMain, after] = rest!.split('</main>');
      expect(inMain, path).not.toContain('aria-label="Stranice"');
      expect(inMain, path).toMatch(/<h1\b/);
      expect(after, path).toMatch(/^\s*<footer class="page-foot">\s*<nav class="page-nav" aria-label="Stranice">/);
    }
  });
  it('/statistika is a prose-family page: skip link, wordmark, one h1, the six-link footer, a GET form in search, method prose that stands without JS', () => {
    const html = read('app/statistika/index.html');
    expect(html).toContain('<html lang="hr">');
    expect(html).not.toContain('<style>');
    expect(html).not.toMatch(/<script(?![^>]*\bsrc=)/);
    expect((html.match(/<h1\b/g) ?? []).length).toBe(1);
    expect(html).toContain('<a class="skip-link" href="#sadrzaj">');
    expect(html).toContain('id="sadrzaj"');
    expect(html).toContain('Kaj ima<span class="mark">?</span>');
    expect(html).toContain('<link rel="stylesheet" href="/src/ui/tokens.css">');
    expect(html).toContain('src="/src/entries/statistika.ts"');
    for (const href of ['/hitno', '/s/', '/izvori/', '/open/', '/privatnost/', '/pristupacnost/']) expect(html, href).toContain(`href="${href}"`);
    // The filters are one native GET form inside <search>, submitted explicitly.
    const search = html.split('<search')[1]!.split('</search>')[0]!;
    expect(search).toMatch(/<form [^>]*method="get"[^>]*action="\/statistika\/"/);
    expect(search).toContain('<button class="btn btn-primary sv-submit" type="submit">');
    for (const name of ['platform', 'route', 'direction', 'band']) expect(search, name).toMatch(new RegExp(`<label for="sv-${name}">`));
    // The method and the counting rule are static: they read without the numbers.
    expect(html).toContain('Kako mjerimo');
    expect(html).toContain('Pravilo praga: nijedan broj manji od 10');
    expect(html).toContain('<noscript>');
    // Links to the v1 page's sections still land somewhere on this one.
    for (const id of ['ukratko', 'kako-brojimo', 'koristenje', 'za-grad', 'izvori', 'tramvaji', 'otvoreno']) expect(html, id).toContain(`id="${id}"`);
    // Counting what is shown here would be a counter the privacy page does not list: the page makes no beacon call
    // and reads only its own report, the catalogue, the next departures and the v1 usage totals.
    const code = ['app/src/entries/statistika.ts', ...readdirSync(new URL('../../app/src/statistika/', import.meta.url)).filter((f) => f.startsWith('v2-')).map((f) => `app/src/statistika/${f}`)].map(read).join('\n');
    expect(code).not.toMatch(/sendBeacon|\/api\/(?!statistika|city\/arrivals)/);
  });
  it('/snimka follows /statistika: skip link, wordmark, one h1, the six-link footer, the five chips and seven sections, prose and sources that stand without JS', () => {
    const html = read('app/snimka/index.html');
    expect(html).toContain('<html lang="hr">');
    expect(html).not.toContain('<style>');
    expect(html).not.toMatch(/<script(?![^>]*\bsrc=)/);
    expect((html.match(/<h1\b/g) ?? []).length).toBe(1);
    expect(html).toContain('<a class="skip-link" href="#sadrzaj">');
    expect(html).toContain('id="sadrzaj"');
    expect(html).toContain('Kaj ima<span class="mark">?</span>');
    for (const href of ['/src/ui/tokens.css', '/src/ui/base.css', '/src/ui/statistika.css', '/src/ui/snimka.css', '/src/ui/snimka-stage.css', '/src/ui/snimka-panels.css', '/src/ui/snimka-voices.css', '/src/ui/snimka-report.css']) {
      expect(html, href).toContain(`<link rel="stylesheet" href="${href}">`);
    }
    expect(html).toContain('src="/src/entries/theme-init.ts"');
    expect(html).toContain('src="/src/entries/snimka.ts"');
    for (const href of ['/hitno', '/s/', '/izvori/', '/open/', '/privatnost/', '/pristupacnost/', '/statistika/', '/prijava/']) expect(html, href).toContain(`href="${href}"`);
    expect(html).toContain('<noscript>');
    // v3 (V3-20): five chips in the bar, in order; the hero has none. Seven sections in reading order.
    const chips = ['snimka', 'pokazuje', 'zaslon', 'tijek', 'podaci'];
    const nav = html.slice(html.indexOf('data-st="sections"'), html.indexOf('</nav>'));
    expect([...nav.matchAll(/href="#([a-z]+)"/g)].map((m) => m[1])).toEqual(chips);
    const sections = ['ukratko', 'snimka', 'pokazuje', 'danas', 'zaslon', 'tijek', 'podaci'];
    for (const id of sections) expect(html, id).toMatch(new RegExp(`<section id="${id}"`));
    expect(sections.map((id) => html.indexOf(`<section id="${id}"`))).toEqual([...sections.map((id) => html.indexOf(`<section id="${id}"`))].sort((a, b) => a - b));
    // The v2 section ids stay as hidden anchors where their content now lives, so shared links still land.
    for (const id of ['brojke', 'zamjene', 'vidjelo', 'otvoreno', 'izvori']) expect(html, id).toContain(`<span id="${id}" hidden></span>`);
    const within = (anchor: string, section: string, next: string): void => {
      const at = html.indexOf(`<span id="${anchor}" hidden>`);
      expect(at, anchor).toBeGreaterThan(html.indexOf(`<section id="${section}"`));
      expect(at, anchor).toBeLessThan(html.indexOf(`<section id="${next}"`));
    };
    within('brojke', 'pokazuje', 'danas');
    within('vidjelo', 'pokazuje', 'danas');
    within('zamjene', 'pokazuje', 'danas');
    expect(html.indexOf('<span id="otvoreno" hidden>')).toBeGreaterThan(html.indexOf('<section id="podaci"'));
    expect(html.indexOf('<span id="izvori" hidden>')).toBeGreaterThan(html.indexOf('<span id="otvoreno" hidden>'));
    // The four question chips, their hidden links and the "Za koga" line are gone (V3-19); one instruction line instead.
    expect(html).not.toContain('data-sn="questions"');
    expect(html).not.toMatch(/data-sn-q=/);
    expect(html).not.toContain('narration.forWhom');
    expect(html).toContain('data-sn="how-to" data-sn-text="narration.howTo"');
    // The stage: a visually hidden heading and one mount; the instrument composes itself inside it.
    expect(html).toMatch(/<h2 id="snimka-h" class="visually-hidden" data-sn-text="stage.title">/);
    // The slots the scripts fill, each busy until its lane draws into it.
    for (const mount of ['stage', 'brojke', 'screen', 'strip', 'alternatives', 'reckoning', 'open', 'live']) expect(html, mount).toContain(`data-sn-mount="${mount}" aria-busy="true"`);
    const pokazuje = html.slice(html.indexOf('<section id="pokazuje"'), html.indexOf('<section id="danas"'));
    expect(['brojke', 'reckoning', 'alternatives'].map((m) => pokazuje.indexOf(`data-sn-mount="${m}"`))).toEqual([...['brojke', 'reckoning', 'alternatives'].map((m) => pokazuje.indexOf(`data-sn-mount="${m}"`))].sort((a, b) => a - b).filter((i) => i >= 0));
    for (const kpi of ['kpi-silent', 'kpi-bikes', 'kpi-return']) expect(pokazuje, kpi).toContain(`data-sn="${kpi}"`);
    for (const kpi of ['kpi-peak', 'kpi-alerts']) expect(html, kpi).not.toContain(`data-sn="${kpi}"`);
    expect(html.slice(html.indexOf('<section id="danas"'), html.indexOf('<section id="zaslon"'))).toContain('data-sn-mount="live"');
    const podaci = html.slice(html.indexOf('<section id="podaci"'));
    expect(podaci.indexOf('data-sn-mount="open"')).toBeLessThan(podaci.indexOf('data-sn-text="sources.title"'));
    expect(podaci).toContain('data-sn="attribution" aria-busy="true"');
    // The page calls no live API except the one read of /api/teaser in live.ts (decision S-10), and never references the map library statically.
    const entry = read('app/src/entries/snimka.ts');
    expect(entry).not.toMatch(/sendBeacon|\/api\/(?!snimka)/);
    expect(entry).not.toMatch(/maplibre|city-map|zet-network\.json/);
    const dir = new URL('../../app/src/snimka/', import.meta.url);
    for (const file of readdirSync(dir).filter((f) => f.endsWith('.ts')).sort()) {
      const source = read(`app/src/snimka/${file}`);
      if (file === 'live.ts') {
        expect(source, file).not.toMatch(/sendBeacon|\/api\/(?!snimka|teaser)/);
      } else {
        expect(source, file).not.toMatch(/sendBeacon|\/api\/(?!snimka)/);
      }
    }
  });
  it('/privatnost lists the ten privacy points and no inline script', () => {
    const html = read('app/privatnost/index.html');
    for (let i = 1; i <= 10; i += 1) expect(html).toContain(`id="tocka-${i}"`);
    expect(html).toContain('Voditelj obrade je Aning Film d.o.o.');
    expect(html).toContain('evaluation (aktivnosti privremenih zaslona');
    expect(html).toContain('U aplikaciji ne pohranjujemo IP adresu, korisnički agent ni trajni identifikator posjetitelja.');
    expect(html).not.toContain('tile.openstreetmap.org');
    expect(html).toContain('učitavaju se s iste domene');
    expect(html).toContain('Zaslon i telefon smiju biti na istom Wi-Fiju.');
    expect(html).not.toContain('Cloudflare Access');
    expect(html).toContain('Stvaranje zaslona je javno, bez prijave.');
    expect(html).toContain('sažetak mrežne adrese');
    expect(html).toContain('nema prijave ni autentikacijskog kolačića');
    expect(html).toContain('Izvorni kod prototipa javan je od 15. rujna 2026.');
    expect(html).toContain('token za nastavak sesije, token kojim ta sesija dohvaća podatke');
    expect(html).toContain('U localStorage ostaju tema, jezik, lagani prikaz, spremljene linije, stajališta i mjesta te prekidači isticanja u aplikaciji');
    expect(html).toContain('Tekst pretrage i filtri ostaju u sessionStorage');
    expect(html).toContain('pri izričitom prikazivanju šalje se samo odabrani javni pogled');
    expect(html).toContain('zaokruženi na 5, a ćelije s manje od 10 presavijene u „ostalo“');
    expect(html).not.toMatch(/<script(?![^>]*\bsrc=)/);
  });
  it('/pristupacnost carries the deviation clause verbatim from the spec', () => {
    const html = read('app/pristupacnost/index.html');
    expect(html).toContain(DEVIATION);
    expect(html).toContain('Sigurnosni sloj /hitno radi javno, bez skeniranja i bez ograničenja trajanja');
    expect(html).toContain('Posljednji otvoreni sloj čuva se lokalno u kartici i vraća pri sljedećem skeniranju.');
    expect(html).not.toContain('kvaliteta zraka');
    expect(html).not.toContain('izvorni kod objavljen');
    expect(html).not.toMatch(/<script(?![^>]*\bsrc=)/);
  });
});
