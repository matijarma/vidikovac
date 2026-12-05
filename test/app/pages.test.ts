import { readFileSync, readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import config from '../../vite.config';
import { SITE } from '../../shared/site';
import { PAGE_LINKS, renderOpenIndex } from '../../worker/open/index-page';
import { staticPageSurface } from '../../app/src/engagement-hooks';

const read = (path: string): string => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');

/** The shared page nav ("Stranice") of a page: each link's href, its label and whether it is the current page. */
function pageNav(html: string): { href: string; label: string; current: boolean }[] {
  const nav = /<nav class="page-nav" aria-label="Stranice">([\s\S]*?)<\/nav>/.exec(html)?.[1];
  if (nav === undefined) throw new Error('no page nav');
  return [...nav.matchAll(/<a href="([^"]+)"( aria-current="page")?>([^<]+)<\/a>/g)].map((m) => ({ href: m[1]!, label: m[3]!, current: Boolean(m[2]) }));
}
/** Every page with the shared nav, and the page it marks as current (null: none of the seven). */
const NAV_PAGES = [
  ['app/o-aplikaciji/index.html', '/o-aplikaciji/'],
  ['app/izvori/index.html', '/izvori/'],
  ['app/privatnost/index.html', '/privatnost/'],
  ['app/pristupacnost/index.html', '/pristupacnost/'],
  ['app/statistika/index.html', '/statistika/'],
  ['app/snimka/index.html', null],
] as const;

describe('vite multi-page inputs', () => {
  it('builds every page of the product', () => {
    const input = (config as { build?: { rollupOptions?: { input?: Record<string, string> } } }).build!.rollupOptions!.input!;
    expect(Object.keys(input).sort()).toEqual(['dev', 'index', 'izvori', 'o-aplikaciji', 'prijava', 'pristupacnost', 'privatnost', 'snimka', 'statistika'].sort());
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
  it('/ is the app (rework 2026-12): the shell\'s mount, its entry and a skip link, with nothing of a session or /hitno', () => {
    const html = read('app/index.html');
    expect(html).toContain('<div id="dash"></div>');
    expect(html).toContain('<a class="skip-link" href="#ki-main"');
    expect(html).toContain('<script type="module" src="/src/entries/dashboard.ts"></script>');
    expect(html).toContain('<script type="module" src="/src/entries/theme-init.ts"></script>');
    expect(html).not.toMatch(/<script(?![^>]*\bsrc=)/);
    expect(html).not.toMatch(/hitno|Deset minuta|deset minuta|sesij|kod|landing/i);
    expect(html).toContain('<noscript><p class="page">Za ovaj prikaz potreban je JavaScript. Više o aplikaciji: <a href="/o-aplikaciji/">/o-aplikaciji/</a>.</p></noscript>');
    expect(html).not.toContain('noindex');
    expect(html).not.toContain('Vidikovac');
  });
  it('/izvori carries the placeholder and no inline script', () => {
    const html = read('app/izvori/index.html');
    expect(html).toContain('<!--IZVORI-->');
    expect(html).not.toMatch(/<script(?![^>]*\bsrc=)/);
  });
  it('every prose page has a skip link, the accent wordmark, one h1 and the shared seven-link footer, the current page marked', () => {
    for (const [path, current] of [
      ['app/o-aplikaciji/index.html', '/o-aplikaciji/'],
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
      expect(html, path).toContain(`href="${current}" aria-current="page"`);
      expect(html, path).not.toContain('data-testid="lang-slot"');
      expect(html, path).toContain('<html lang="hr">');
      // D-F19: the chrome sits outside main, as on / and /statistika: the wordmark in the banner, the seven links in the contentinfo.
      const [head, rest] = html.split('<main class="page">');
      expect(rest, path).toBeDefined();
      expect(head, path).toMatch(/<header class="page-head">\s*<p class="page-nav"><a class="page-brand" href="\/">/);
      const [inMain, after] = rest!.split('</main>');
      expect(inMain, path).not.toContain('aria-label="Stranice"');
      expect(inMain, path).toMatch(/<h1\b/);
      expect(after, path).toMatch(/^\s*<footer class="page-foot">\s*<nav class="page-nav" aria-label="Stranice">/);
    }
  });
  it('/statistika is a prose-family page: skip link, wordmark, one h1, the shared footer, a GET form in search, method prose that stands without JS', () => {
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
  it('/snimka follows /statistika: skip link, wordmark, one h1, the shared footer, the five chips and seven sections, prose and sources that stand without JS', () => {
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
    for (const href of ['/statistika/', '/prijava/']) expect(html, href).toContain(`href="${href}"`);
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
    // The page calls no live API except the one read of /api/data/zet-rt in live.ts (decision S-10), and never references the map library statically.
    const entry = read('app/src/entries/snimka.ts');
    expect(entry).not.toMatch(/sendBeacon|\/api\/(?!snimka)/);
    expect(entry).not.toMatch(/maplibre|city-map|zet-network\.json/);
    const dir = new URL('../../app/src/snimka/', import.meta.url);
    for (const file of readdirSync(dir).filter((f) => f.endsWith('.ts')).sort()) {
      const source = read(`app/src/snimka/${file}`);
      if (file === 'live.ts') {
        expect(source, file).not.toMatch(/sendBeacon|\/api\/(?!snimka|data\/zet-rt)|\/api\/teaser/);
      } else {
        expect(source, file).not.toMatch(/sendBeacon|\/api\/(?!snimka)/);
      }
    }
  });
  // Rework 2026-12: the privacy and accessibility pages are rewritten short for a personally run app without screens or sessions.
  it('/privatnost is short: what stays on the device, what reaches the server, Cloudflare, logs, the operator and the contact', () => {
    const html = read('app/privatnost/index.html');
    const points = [...html.matchAll(/<li id="tocka-(\d+)">/g)].map((m) => Number(m[1]));
    expect(points).toEqual([1, 2, 3, 4, 5, 6]);
    for (const text of [
      'Spremljene linije, stajališta i mjesta',
      'ne šalje se poslužitelju',
      'Cloudflare',
      'page_visible',
      'page_engaged',
      'bez identifikatora',
      'Do Not Track',
      'Global Privacy Control',
      'najviše 3 dana',
      `Voditelj obrade je ${SITE.operator}`,
      `href="${SITE.contactUrl}"`,
      'učitavaju se s iste domene',
    ]) expect(html, text).toContain(text);
    expect(html).not.toContain('tile.openstreetmap.org');
    expect(html).not.toMatch(/Aning|kontakt@|zaslon|sesij|skenir|kamer|Grad Zagreb dobiva|grad\.csv|session_start|hitno/i);
    expect(html).not.toMatch(/<script(?![^>]*\bsrc=)/);
  });
  it('/pristupacnost names the operator and the contact and declares no session deviation', () => {
    const html = read('app/pristupacnost/index.html');
    expect(html).toContain(`${SITE.operator} razvija i održava Kaj ima?`);
    expect(html).toContain(`href="${SITE.contactUrl}"`);
    expect(html).toContain('WCAG 2.2, razina AA');
    expect(html).not.toMatch(/2\.2\.1|10 minuta|Odstupanje: vremensko|Aning|kontakt@|javn\w* zaslon|sesij|skenir|QR|hitno|15 dana/i);
    expect(html).not.toMatch(/<script(?![^>]*\bsrc=)/);
  });
  // The about page replaces the landing page: the seven sections of the definition's /o-aplikaciji/ row, in order, plain.
  it('/o-aplikaciji has the seven sections in order, links what is inside and takes contact through GitHub Issues only', () => {
    const html = read('app/o-aplikaciji/index.html');
    expect(html).toContain('<html lang="hr">');
    const ids = [...html.matchAll(/<section id="([\w-]+)"/g)].map((m) => m[1]);
    expect(ids).toEqual(['sto-je', 'tko', 'nastanak', 'sadrzaj-aplikacije', 'privatnost', 'kod', 'kontakt']);
    expect((html.match(/<section\b/g) ?? []).length).toBe(7);
    const section = (id: string) => html.slice(html.indexOf(`<section id="${id}"`), html.indexOf('</section>', html.indexOf(`<section id="${id}"`)));
    expect(section('tko')).toContain(SITE.operator);
    expect(section('nastanak')).toContain('4. prosinca 2026.');
    expect(section('nastanak')).toContain('href="/prijava/"');
    for (const href of ['/izvori/', '/statistika/', '/open/', '/snimka/']) expect(section('sadrzaj-aplikacije'), href).toContain(`href="${href}"`);
    expect(section('privatnost')).toContain('href="/privatnost/"');
    expect(section('kod')).toContain(`href="${SITE.repo}"`);
    expect(section('kod')).toContain('AGPL-3.0-or-later');
    expect(section('kontakt')).toContain(`href="${SITE.contactUrl}"`);
    expect(html).not.toMatch(/mailto:|@[a-z]+\.[a-z]/i);
    expect(html).toContain('src="/src/entries/static.ts"');
    expect(staticPageSurface('/o-aplikaciji/')).toBe('about');
  });
});

describe('the shared page nav (rework 2026-12)', () => {
  it('PAGE_LINKS is the seven pages, with no /hitno and no /s/', () => {
    expect(PAGE_LINKS.map(([href]) => href)).toEqual(['/', '/o-aplikaciji/', '/statistika/', '/izvori/', '/open/', '/privatnost/', '/pristupacnost/']);
  });
  it.each(NAV_PAGES)('%s carries the same seven links as /open/, in order, the current page marked', (path, current) => {
    const nav = pageNav(read(path));
    expect(nav.map(({ href, label }) => [href, label])).toEqual(PAGE_LINKS.map(([href, label]) => [href, label]));
    expect(nav.filter((l) => l.current).map((l) => l.href)).toEqual(current ? [current] : []);
  });
  it('/open/ renders the same seven links', () => {
    const nav = pageNav(renderOpenIndex(SITE.origin, new Date('2026-12-05T12:00:00Z')).replace('<nav aria-label="Stranice"><ul class="foot-links">', '<nav class="page-nav" aria-label="Stranice">').replace(/<\/?li>/g, ''));
    expect(nav.map(({ href, label }) => [href, label])).toEqual(PAGE_LINKS.map(([href, label]) => [href, label]));
  });
});

describe('no page tells the old story (rework 2026-12)', () => {
  // /prijava/ and /snimka/ are records of their time and keep their wording; every other page tells the new truth.
  const FORBIDDEN = /aningfilm|kontakt@|\/hitno|\/s\/|sesij|skenir|javni zaslon/i;
  const pages = [
    'app/index.html', 'app/dev/index.html', 'app/o-aplikaciji/index.html', 'app/izvori/index.html', 'app/privatnost/index.html',
    'app/pristupacnost/index.html', 'app/statistika/index.html',
  ];
  it.each(pages)('%s', (path) => {
    expect(read(path)).not.toMatch(FORBIDDEN);
  });
  it('/open/, and the wording of the /izvori/ render', () => {
    expect(renderOpenIndex(SITE.origin, new Date('2026-12-05T12:00:00Z'))).not.toMatch(FORBIDDEN);
    // The processing note (izvori.json "obrada") and the source rows are lane L8's; this lane owns the page's own wording.
    expect(read('app/src/izvori-render.ts')).not.toMatch(/javn\w* zaslon|—/);
  });
});
