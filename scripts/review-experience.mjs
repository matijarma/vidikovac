#!/usr/bin/env node
// The owner's eyes before the owner's (rework 2026-12, plan W3 L14): screenshots of every public surface of the
// app at 360, 390, 430 and 1440 px, light and dark, with ?DEV on and off, over a running server with live data.
// A green suite is not evidence of looks; these images are for a person to look at, one by one.
//
//   node scripts/review-experience.mjs [--base <origin>] [--out <dir>] [--only <surface,...>]
//                                      [--widths 360,390,430,1440] [--themes light,dark] [--dev on,off]
//
//   --base   the server (default REVIEW_APP_URL, else the local e2e app port). Before T0 that is a local
//            `wrangler dev --local --var APP_ENV:test` with ZET_RT_URL pointing at scripts/replay-server.mjs
//            (never live ZET) and the other feeds live through FeedDO; after T0, production.
//   --out    where the images go (default review.local/rework/L14), named <surface>-<width>-<theme>-<dev|nodev>.png,
//            with records.json beside them: per image the status, overflow, header rows, the DEV mark, the
//            update icon's box, the map's my-location button, page errors and failed requests.
//   --only   a comma list of surface names (see SURFACES) to re-shoot after a fix.
//
// Data: every surface reads the server's own answers, except the `statistika-fx-*` pair, which installs the
// e2e fixtures (e2e/statistika-v2-fixtures.ts) for a report with completed days that a fresh local HistoryDO
// cannot have. `update` rewrites the local build's app/dist/sw.js for a moment (as e2e/pwa.spec.ts does) and
// puts it back; it runs only against a local server. Nothing here is a test: it never fails on a finding, it
// lists them in records.json and on stdout.
import { chromium } from 'playwright';
import { createServer } from 'vite';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { e2ePorts, localOrigin } from './e2e-ports.mjs';

const root = resolve(import.meta.dirname, '..');
const args = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : fallback;
};
const list = (value) => value.split(',').map((s) => s.trim()).filter(Boolean);

const base = arg('base', process.env.REVIEW_APP_URL ?? localOrigin(e2ePorts().app, '127.0.0.1')).replace(/\/$/, '');
const local = ['localhost', '127.0.0.1'].includes(new URL(base).hostname);
const output = resolve(arg('out', resolve(root, 'review.local/rework/L14')));
mkdirSync(output, { recursive: true });

/** The widths of the matrix and the height each is seen at: three phones (DPR 2, to judge type) and a desk. */
const WIDTHS = { 360: { height: 780, scale: 2 }, 390: { height: 844, scale: 2 }, 430: { height: 932, scale: 2 }, 1440: { height: 900, scale: 1 } };
const widths = list(arg('widths', '360,390,430,1440')).map(Number).filter((w) => w in WIDTHS);
const themes = list(arg('themes', 'light,dark')).filter((t) => t === 'light' || t === 'dark');
const devs = list(arg('dev', 'off,on')).filter((d) => d === 'on' || d === 'off');

/** The departures board's stop: the default place, Trg bana J. Jelačića (platform 106_1). */
const BOARD_STOP = '106_1';

/**
 * Every surface of W3.md's matrix. `path` is the address without ?DEV; `ready` waits for the surface's own
 * content; `after` does what the surface needs once loaded (open Još, scroll); `sw` allows the service worker.
 * @type {{ name: string, path: string, app?: boolean, ready?: (page: import('playwright').Page) => Promise<void>,
 *   after?: (page: import('playwright').Page) => Promise<void>, sw?: boolean, fixtures?: boolean, devOnly?: boolean,
 *   localOnly?: boolean, special?: 'offline' | 'update' }[]}
 */
const SURFACES = [
  { name: 'sada', path: '/', app: true, ready: sadaReady },
  { name: 'sada-dolje', path: '/', app: true, ready: sadaReady, after: scrollToEnd },
  { name: 'karta', path: '/#layer=u-pokretu', app: true, ready: mapReady },
  { name: 'polasci', path: `/#layer=u-pokretu&kind=stop&id=${BOARD_STOP}`, app: true, ready: boardReady },
  { name: 'polasci-otvoreno', path: `/#layer=u-pokretu&kind=stop&id=${BOARD_STOP}`, app: true, ready: boardReady, after: openSheet },
  { name: 'jos', path: '/', app: true, ready: sadaReady, after: openDirectory },
  { name: 'jos-dolje', path: '/', app: true, ready: sadaReady, after: async (page) => { await openDirectory(page); await scrollToEnd(page); } },
  { name: 'kultura', path: '/#layer=kultura', app: true, ready: layerReady('kultura') },
  { name: 'zrak-i-nebo', path: '/#layer=zrak-i-nebo', app: true, ready: layerReady('zrak-i-nebo') },
  { name: 'uprava-i-pravo', path: '/#layer=uprava-i-pravo', app: true, ready: layerReady('uprava-i-pravo') },
  { name: 'statistika-razdoblje', path: '/statistika/', ready: statistikaReady },
  { name: 'statistika-sada', path: '/statistika/?prikaz=sada', ready: statistikaReady },
  { name: 'statistika-fx-razdoblje', path: '/statistika/', ready: statistikaReady, fixtures: true },
  { name: 'statistika-fx-sada', path: '/statistika/?prikaz=sada', ready: statistikaReady, fixtures: true },
  { name: 'statistika-fx-upotreba', path: '/statistika/', ready: statistikaReady, fixtures: true, after: scrollToUsage },
  { name: 'o-aplikaciji', path: '/o-aplikaciji/' },
  { name: 'prijava', path: '/prijava/' },
  { name: 'izvori', path: '/izvori/' },
  { name: 'privatnost', path: '/privatnost/' },
  { name: 'pristupacnost', path: '/pristupacnost/' },
  { name: 'offline', path: '/', app: true, sw: true, special: 'offline' },
  { name: 'update', path: '/', app: true, sw: true, special: 'update', localOnly: true },
  { name: 'dev', path: '/dev/', devOnly: true, ready: devGridReady },
];
const only = arg('only', '') ? new Set(list(arg('only', ''))) : null;
const surfaces = SURFACES.filter((s) => !only || only.has(s.name)).filter((s) => !s.localOnly || local);

/** Wait for finite animations (a crossfade, a sheet) to end, at most 3 s; an infinite one (a pulse, a shimmer) never does. */
const settle = (page) => page.evaluate(() => Promise.race([
  Promise.all(document.getAnimations()
    .filter((a) => Number.isFinite(a.effect?.getComputedTiming().endTime ?? Infinity))
    .map((a) => a.finished.catch(() => undefined))),
  new Promise((done) => setTimeout(done, 3_000)),
]));
const quiet = (page, ms = 15_000) => page.waitForFunction(() => document.querySelectorAll('[aria-busy=true]').length === 0, null, { timeout: ms }).catch(() => undefined);

async function appReady(page) {
  await page.getByTestId('status-line').waitFor({ timeout: 20_000 });
  await page.getByTestId('dash-view').waitFor({ timeout: 20_000 });
}
async function sadaReady(page) {
  await appReady(page);
  await page.getByTestId('sada-place').waitFor({ timeout: 20_000 });
  // The departures (or the block's own note) and the nearby list, then the band's map.
  await page.waitForFunction(() => document.querySelector('[data-testid=day-departures] li, .departures-note, [data-testid=departures-empty]') !== null, null, { timeout: 15_000 }).catch(() => undefined);
  await quiet(page);
  await page.waitForFunction(() => {
    const band = document.querySelector('[data-testid=sada-map-canvas]');
    return !band || ['ready', 'tiles-failed', 'unavailable'].includes(band.getAttribute('data-map-status') ?? '');
  }, null, { timeout: 20_000 }).catch(() => undefined);
}
async function mapReady(page) {
  await appReady(page);
  await page.locator('#layer-u-pokretu').waitFor({ timeout: 20_000 });
  await page.waitForFunction(() => ['ready', 'tiles-failed', 'unavailable'].includes(
    document.querySelector('[data-testid=map-canvas]')?.getAttribute('data-map-status') ?? ''), null, { timeout: 40_000 }).catch(() => undefined);
  // On a desk Sada stands beside the map: its list's reserved rows fill once their sources answer.
  await quiet(page);
  await page.waitForTimeout(1_500);
}
async function boardReady(page) {
  await mapReady(page);
  await page.locator('[data-testid=stop-board], [data-testid=stop-title]').first().waitFor({ timeout: 15_000 }).catch(() => undefined);
  await quiet(page);
}
function layerReady(layer) {
  return async (page) => {
    await appReady(page);
    await page.locator(`[data-testid=dash-view] .layer[data-layer="${layer}"]`).waitFor({ timeout: 20_000 });
    await quiet(page);
  };
}
/** The phone's sheet, raised to its full height by one tap on the chevron (a selection opens it half way, already
 *  aria-expanded); the desk shows the whole board without it. */
async function openSheet(page) {
  const toggle = page.locator('[data-action=toggle-sheet]:visible').first();
  if ((page.viewportSize()?.width ?? 0) < 1000 && await toggle.count()) await toggle.click();
  await page.waitForTimeout(600);
}
async function openDirectory(page) {
  await page.locator('[data-testid=tab-more]:visible, [data-testid=status-more]:visible').first().click();
  await page.locator('#layer-directory').waitFor({ timeout: 10_000 });
  await page.waitForTimeout(400);
}
async function statistikaReady(page) {
  await page.waitForLoadState('load');
  await quiet(page, 20_000);
  await page.waitForTimeout(1_000);
}
async function scrollToUsage(page) {
  await page.locator('#koristenje').evaluate((el) => el.scrollIntoView({ block: 'start' })).catch(() => undefined);
  await page.locator('#koristenje tr:has-text("Ostalo")').first().evaluate((el) => el.scrollIntoView({ block: 'center' }), null, { timeout: 5_000 }).catch(() => undefined);
  await page.waitForTimeout(300);
}
async function devGridReady(page) {
  await page.getByTestId('dev-grid').waitFor();
  await page.waitForTimeout(12_000);
}
/** Scroll the page and every scrolling box in the workspace to its end. */
async function scrollToEnd(page) {
  await page.evaluate(() => {
    window.scrollTo(0, document.documentElement.scrollHeight);
    for (const el of document.querySelectorAll('[data-testid=dash-view], [data-testid=dash-view] *')) {
      const style = getComputedStyle(el);
      if (/(auto|scroll)/.test(style.overflowY) && el.scrollHeight > el.clientHeight + 4) el.scrollTop = el.scrollHeight;
    }
  });
  await page.waitForTimeout(500);
}

/** What a person would notice without looking closely: the facts records.json keeps per image. */
async function facts(page) {
  return page.evaluate(() => {
    const box = (el) => { if (!el) return null; const r = el.getBoundingClientRect(); return r.width || r.height ? { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) } : null; };
    const head = document.querySelector('[data-testid=status-line]');
    // One row: every visible child of the header sits within one line box (tops within half the tallest).
    let headerRows = null;
    if (head) {
      const kids = [...head.children].map((c) => c.getBoundingClientRect()).filter((r) => r.width > 0 && r.height > 0);
      if (kids.length) {
        const tall = Math.max(...kids.map((r) => r.height));
        const centres = kids.map((r) => r.top + r.height / 2).sort((a, b) => a - b);
        headerRows = 1 + centres.slice(1).filter((c, i) => c - centres[i] > tall / 2).length;
      }
    }
    const dev = document.querySelector('[data-testid=dev]');
    const update = document.querySelector('[data-testid=pwa-update]');
    const locate = document.querySelector('.maplibregl-ctrl-geolocate');
    return {
      lang: document.documentElement.lang,
      overflow: document.documentElement.scrollWidth - innerWidth,
      header: box(head), headerRows,
      dev: dev ? { box: box(dev), text: dev.textContent.replace(/\s+/g, ' ').trim(),
        menu: [...dev.querySelectorAll('.dev-menu a')].map((a) => a.textContent.trim()) } : null,
      update: update ? { box: box(update), border: getComputedStyle(update).borderStyle, text: update.textContent.trim() } : null,
      offline: document.querySelector('[data-testid=pwa-offline]')?.textContent.replace(/\s+/g, ' ').trim() ?? null,
      locate: locate ? { box: box(locate), disabled: locate.disabled, hidden: getComputedStyle(locate).display === 'none' || getComputedStyle(locate).visibility === 'hidden' } : null,
      mapStatus: document.querySelector('[data-testid=map-canvas]')?.getAttribute('data-map-status') ?? null,
      departures: document.querySelectorAll('[data-testid=day-departures] li').length,
    };
  });
}

/** The statistika fixtures of e2e/statistika-v2.spec.ts's `serve`, ready shapes, on the page. */
async function installStatistikaFixtures(page, fx) {
  const json = (route, body, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) }).catch(() => undefined);
  const query = (url) => {
    const p = url.searchParams;
    return { days: Number(p.get('days')), day: p.get('day'), band: p.get('band'), platform: p.get('platform'), route: p.get('route'),
      direction: Number(p.get('direction')), proxy: p.get('proxy'), crossing: p.get('crossing') };
  };
  await page.route((u) => u.pathname === '/api/statistika/v2/catalogue', (route) => json(route, fx.catalogueFixture('ready')));
  await page.route((u) => u.pathname === '/api/statistika/v2', (route) => json(route, fx.reportFixture('ready', query(new URL(route.request().url())))));
  await page.route((u) => u.pathname === '/api/statistika/v2/today', async (route) => {
    const now = await page.evaluate(() => Date.now());
    return json(route, fx.todayFixture('ready', { now, observedSinceMs: fx.READY_SINCE_MS, q: query(new URL(route.request().url())) }));
  });
  await page.route((u) => u.pathname === '/api/city/arrivals', async (route) => json(route, fx.arrivalsFixture('ready', await page.evaluate(() => Date.now()))));
  await page.route((u) => u.pathname === '/api/statistika/v2/usage', (route) => json(route, { ...fx.usageV2Fixture('sparse'), pausedDay: null }));
}

/** Resolves once a service worker controls the page (e2e/pwa.spec.ts controlled). */
async function controlled(page) {
  await page.evaluate(async () => {
    await navigator.serviceWorker.ready;
    if (navigator.serviceWorker.controller) return;
    await new Promise((done) => navigator.serviceWorker.addEventListener('controllerchange', () => done(), { once: true }));
  });
}

async function shootSpecial(page, context, surface, url) {
  await page.goto(url);
  await sadaReady(page);
  await controlled(page);
  await page.reload();
  await sadaReady(page);
  if (surface.special === 'offline') {
    await context.setOffline(true);
    await page.reload().catch(() => undefined);
    await appReady(page);
    await page.waitForTimeout(3_000);
    return;
  }
  // update: the next build is this one under another build id; the browser fetches it past every route.
  const file = resolve(root, 'app/dist/sw.js');
  const original = readFileSync(file, 'utf8');
  const id = /build ([0-9a-f]{12})/.exec(original)?.[1];
  if (!id) throw new Error('app/dist/sw.js has no build id');
  writeFileSync(file, original.replaceAll(id, 'a14000000001'));
  try {
    await page.waitForFunction(() => fetch('/sw.js', { cache: 'no-store' }).then((r) => r.text()).then((t) => t.includes('build a14000000001')), null, { timeout: 20_000, polling: 500 });
    await page.evaluate(async () => { await (await navigator.serviceWorker.getRegistration()).update(); });
    await page.getByTestId('pwa-update').waitFor({ timeout: 20_000 });
    await page.waitForTimeout(800);
  } finally {
    writeFileSync(file, original);
  }
}

const loader = surfaces.some((s) => s.fixtures) ? await createServer({
  configFile: false, root, appType: 'custom', cacheDir: resolve(root, 'review.local/ssr-cache'),
  server: { middlewareMode: true, hmr: false, watch: null },
}) : null;
const statistikaFx = loader ? await loader.ssrLoadModule('/e2e/statistika-v2-fixtures.ts') : null;

const browser = await chromium.launch({ headless: true });
const records = [];
const findings = [];
try {
  for (const surface of surfaces) {
    for (const width of widths) for (const theme of themes) for (const dev of (surface.devOnly ? ['on'] : devs)) {
      const { height, scale } = WIDTHS[width];
      const context = await browser.newContext({
        viewport: { width, height }, deviceScaleFactor: scale, colorScheme: theme, locale: 'hr-HR', timezoneId: 'Europe/Zagreb',
        serviceWorkers: surface.sw ? 'allow' : 'block', hasTouch: width < 1000, isMobile: false,
      });
      const page = await context.newPage();
      const errors = [];
      const failed = [];
      page.on('pageerror', (error) => errors.push(error.message));
      page.on('response', (r) => { if (r.status() >= 400 && !surface.special) failed.push(`${r.status()} ${new URL(r.url()).pathname}`); });
      if (surface.fixtures) await installStatistikaFixtures(page, statistikaFx);
      const [path, hash = ''] = surface.path.split('#');
      const url = `${base}${path}${dev === 'on' && !surface.devOnly ? (path.includes('?') ? '&DEV' : '?DEV') : ''}${hash ? `#${hash}` : ''}`;
      const file = `${surface.name}-${width}-${theme}-${dev === 'on' ? 'dev' : 'nodev'}.png`;
      let status = 0;
      try {
        if (surface.special) {
          await shootSpecial(page, context, surface, url);
          status = 200;
        } else {
          const response = await page.goto(url);
          status = response ? response.status() : 0;
          if (surface.ready) await surface.ready(page); else await statistikaReady(page);
          if (surface.after) await surface.after(page);
        }
        await settle(page);
        await page.waitForTimeout(250);
        await page.screenshot({ path: resolve(output, file), fullPage: false });
        const f = await facts(page);
        const record = { surface: surface.name, width, theme, dev, file, url, status, ...f, errors, failed: [...new Set(failed)] };
        records.push(record);
        const problems = [];
        if (status !== 200) problems.push(`status ${status}`);
        if (f.overflow > 1) problems.push(`overflow ${f.overflow}px`);
        if (f.headerRows !== null && f.headerRows > 1) problems.push(`header ${f.headerRows} rows`);
        if (surface.app && f.lang !== 'hr') problems.push(`lang ${f.lang}`);
        if (dev === 'on' && surface.app && !f.dev) problems.push('no DEV mark');
        if (surface.name === 'karta' && (!f.locate || f.locate.hidden)) problems.push('no my-location button');
        if (surface.special === 'update' && (!f.update || f.update.box?.w < 44 || f.update.box?.h < 44 || f.update.border !== 'none')) problems.push(`update icon ${JSON.stringify(f.update)}`);
        if (errors.length) problems.push(`page errors: ${errors.join(' | ').slice(0, 200)}`);
        if (problems.length) findings.push({ file, problems });
        console.log(`${file}: ${problems.length ? problems.join('; ') : 'ok'}${f.departures ? ` (departures ${f.departures})` : ''}`);
      } catch (error) {
        await page.screenshot({ path: resolve(output, file), fullPage: false }).catch(() => undefined);
        findings.push({ file, problems: [`failed: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}`] });
        console.log(`${file}: FAILED ${error instanceof Error ? error.message.split('\n')[0] : error}`);
      } finally {
        await context.close();
      }
    }
  }
} finally {
  await browser.close();
  await loader?.close();
  const previous = (() => { try { return JSON.parse(readFileSync(resolve(output, 'records.json'), 'utf8')); } catch { return { records: [] }; } })();
  const shot = new Set(records.map((r) => r.file));
  writeFileSync(resolve(output, 'records.json'), JSON.stringify({
    base, at: new Date().toISOString(),
    records: [...previous.records.filter((r) => !shot.has(r.file)), ...records].sort((a, b) => a.file.localeCompare(b.file)),
    findings,
  }, null, 1));
  console.log(`${records.length} images in ${output}; ${findings.length} with automatic findings`);
}
