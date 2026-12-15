// The installable app (rework 2026-12, plan W2 L10; review focus 3): the manifest and its icons, the app opening
// offline with the last live data marked stale, the first open with no worker cache and no network, and an update
// that waits for a press. playwright.config.ts blocks service workers for every other spec; this one allows them
// and answers the feeds on the context, which in Chromium also sees the worker's own requests.
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import type { ModuleId } from '../worker/feed/schema';
import type { DepartureBoard } from '../shared/city/types';
import { appReady, experienceSnapshots, FIXTURE_STOP, wallDepartures } from './experience-fixtures';
import { FIXTURE_NOW } from '../test/feed/fixture-contexts';

test.use({ serviceWorkers: 'allow', viewport: { width: 390, height: 844 } });

/** The feeds and the place's departures, on the context: the page's requests and the worker's alike. A route answers
 *  even while the context is offline, so `network.down` makes them fail the way an offline phone's requests do. */
async function answerFeeds(context: BrowserContext): Promise<{ down: boolean }> {
  const network = { down: false };
  const snapshots = await experienceSnapshots('ready');
  await context.route('**/api/data/**', (route) => {
    if (network.down) return route.abort('internetdisconnected');
    const id = new URL(route.request().url()).pathname.split('/').at(-1) as ModuleId;
    const snapshot = snapshots[id];
    return route.fulfill({ status: snapshot ? 200 : 404, contentType: 'application/json', body: JSON.stringify(snapshot ?? { error: 'not-found' }) });
  });
  await context.route((url) => url.pathname === '/api/city/departures', (route) => {
    if (network.down) return route.abort('internetdisconnected');
    const url = new URL(route.request().url());
    const operator: DepartureBoard['operator'] = url.searchParams.get('operator') === 'hz' ? 'hz' : 'zet';
    // The page's clock is FIXTURE_NOW plus the real time since it was installed: a board at the real FIXTURE_NOW
    // plus a margin keeps its rows due for the length of the spec.
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(wallDepartures(FIXTURE_NOW.getTime() + 60_000, url.searchParams.get('stop') ?? '', operator)) });
  });
  return network;
}

/** Resolves once a service worker controls the page (the first install claims it, sw.ts activate). */
async function controlled(page: Page): Promise<void> {
  await page.evaluate(async () => {
    await navigator.serviceWorker.ready;
    if (navigator.serviceWorker.controller) return;
    await new Promise<void>((resolve) => navigator.serviceWorker.addEventListener('controllerchange', () => resolve(), { once: true }));
  });
}

/** The page has something on it: the status line, the tab bar and words in the workspace. Never a blank page. */
async function notBlank(page: Page): Promise<void> {
  await expect(page.getByTestId('status-line').locator('.ki-wordmark')).toBeVisible();
  await expect(page.locator('.ki-tabbar')).toBeVisible();
  const words = await page.getByTestId('dash-view').innerText();
  expect(words.trim().length).toBeGreaterThan(20);
}

test.describe('the installable app', () => {
  test('the manifest is valid: name, start URL, scope, standalone and its three icons', async ({ page, request }) => {
    const response = await request.get('/manifest.webmanifest');
    expect(response.ok()).toBe(true);
    const manifest = await response.json() as { id: string; name: string; short_name: string; lang: string; start_url: string; scope: string; display: string; theme_color: string; background_color: string; icons: { src: string; sizes: string; type: string; purpose?: string }[] };
    expect(manifest).toMatchObject({ id: '/', name: 'Kaj ima?', short_name: 'Kaj ima?', lang: 'hr', start_url: '/', scope: '/', display: 'standalone' });
    expect(manifest.theme_color).toMatch(/^#[0-9a-f]{6}$/);
    expect(manifest.background_color).toMatch(/^#[0-9a-f]{6}$/);
    const want = [['192x192', 'any'], ['512x512', 'any'], ['512x512', 'maskable']];
    for (const [sizes, purpose] of want) {
      const icon = manifest.icons.find((i) => i.sizes === sizes && (i.purpose ?? 'any') === purpose);
      expect(icon, `${sizes} ${purpose}`).toBeTruthy();
      const png = await request.get(icon!.src);
      expect(png.ok()).toBe(true);
      expect(png.headers()['content-type']).toContain('image/png');
      // The PNG's own IHDR width and height are the size the manifest promises.
      const body = await png.body();
      const [w, h] = sizes!.split('x').map(Number);
      expect([body.readUInt32BE(16), body.readUInt32BE(20)]).toEqual([w, h]);
    }
    const touch = await request.get('/icons/apple-touch-180.png');
    expect(touch.ok()).toBe(true);

    await page.goto('/');
    await expect(page.locator('link[rel="manifest"]')).toHaveAttribute('href', '/manifest.webmanifest');
    await expect(page.locator('link[rel="apple-touch-icon"]')).toHaveAttribute('href', '/icons/apple-touch-180.png');
    await expect(page.locator('meta[name="theme-color"][media="(prefers-color-scheme: light)"]')).toHaveCount(1);
    await expect(page.locator('meta[name="theme-color"][media="(prefers-color-scheme: dark)"]')).toHaveCount(1);
    const sw = await request.get('/sw.js');
    expect(sw.ok()).toBe(true);
    expect(sw.headers()['cache-control']).toBe('no-cache');
    expect(await sw.text()).toMatch(/^\/\/ Kaj ima\? service worker, build [0-9a-f]{12}\n/);
  });

  test('offline after a visit: the shell opens from the cache and Sada shows the last live data, marked stale', async ({ page, context }) => {
    // Cached boarding is meaningful only for a location the person actually chose.
    await page.addInitScript(stop => localStorage.setItem('kajima:location:v1', JSON.stringify({ version: 1, migrationComplete: true, choice: { mode: 'fixed', point: { lon: stop.lon, lat: stop.lat }, label: stop.name, stopId: stop.id } })), FIXTURE_STOP);
    const network = await answerFeeds(context);
    await page.clock.install({ time: FIXTURE_NOW.getTime() });
    await page.goto('/');
    await appReady(page);
    await controlled(page);
    // A visit under the worker's control, so every answer the page reads passes through it and is kept.
    await page.reload();
    await appReady(page);
    await expect(page.getByTestId('dash-view')).toContainText(FIXTURE_STOP.name);
    await expect(page.getByTestId('pwa-offline')).toHaveCount(0);

    await context.setOffline(true);
    network.down = true;
    await page.reload();
    await appReady(page);
    await notBlank(page);
    await expect(page.getByTestId('dash-view')).toContainText(FIXTURE_STOP.name);
    // The status line marks offline without claiming one age for all cached answers.
    const mark = page.getByTestId('pwa-offline');
    await expect(mark).toBeVisible();
    await expect(mark.locator('.ki-pwa-age')).toHaveCount(0);
    // The departures are the last board heard, from the worker's cache.
    await expect(page.locator('[data-testid=day-departures] > li.sada-departure').first()).toBeVisible();
    // The data on screen is the cached copy, marked stale where the page marks staleness: the weather chip.
    await expect(page.getByTestId('status-weather')).toHaveAttribute('data-stale', 'true');
    await page.screenshot({ path: test.info().outputPath('offline-after-visit.png') });
  });

  test('offline at the first open, with no worker cache: the shell and an offline message, never a blank page', async ({ page, context }) => {
    // The page itself came through (as it must, to run at all); nothing after it does.
    await context.route((url) => url.pathname.startsWith('/api/') || url.pathname.startsWith('/data/'), (route) => route.abort('internetdisconnected'));
    await page.goto('/');
    await context.setOffline(true);
    await appReady(page);
    await notBlank(page);
    await expect(page.getByTestId('pwa-offline')).toBeVisible();
    await expect(page.getByTestId('pwa-offline')).toContainText('Bez veze s mrežom');
    // None mode cannot invent a boarding stop, even when source requests fail.
    await expect(page.getByTestId('day-departures')).toHaveCount(0);
    await expect(page.getByTestId('now-warning-status')).toContainText('nisu dostupni');
    await expect(page.getByTestId('now-opportunities')).toContainText('trenutačno nije dostupan');
    await page.screenshot({ path: test.info().outputPath('offline-first-open.png') });
  });

  test('a slow first open preserves an explicitly chosen stop without inventing live departures', async ({ page, context }) => {
    await page.addInitScript(stop => localStorage.setItem('kajima:location:v1', JSON.stringify({ version: 1, migrationComplete: true, choice: { mode: 'fixed', point: { lon: stop.lon, lat: stop.lat }, label: stop.name, stopId: stop.id } })), FIXTURE_STOP);
    // Static stop identity can arrive even when every live/board API request fails.
    await context.route((url) => url.pathname.startsWith('/api/'), (route) => route.abort('timedout'));
    await page.goto('/');
    await appReady(page);
    await notBlank(page);
    await expect(page.getByTestId('dash-view').getByRole('heading', { name: FIXTURE_STOP.name, exact: true })).toBeVisible();
    await expect(page.getByTestId('day-departures')).toBeVisible();
    await expect(page.getByTestId('day-departures')).not.toHaveAttribute('aria-busy', 'true');
    await expect(page.locator('[data-testid=day-departures] > li.sada-departure')).toHaveCount(0);
    await expect(page.getByTestId('now-warning-status')).toContainText('nisu dostupni');
    await page.screenshot({ path: test.info().outputPath('slow-first-open.png') });
  });

  test('a new build waits: the update icon appears, nothing reloads until it is pressed', async ({ page, context }) => {
    test.skip(Boolean(process.env.E2E_NO_WEBSERVER), 'rewrites the local build\'s /sw.js');
    await answerFeeds(context);
    await page.goto('/');
    await appReady(page);
    await controlled(page);
    const first = await page.evaluate(() => (navigator.serviceWorker.controller as ServiceWorker).scriptURL);
    expect(first).toMatch(/\/sw\.js$/);

    // The next build: the same worker under another build id, as a deploy would serve it. The browser fetches the
    // worker's script itself, past every Playwright route, so the local server's file is what changes (and is put
    // back after the test).
    const file = resolve(process.cwd(), 'app/dist/sw.js');
    const original = readFileSync(file, 'utf8');
    const id = /build ([0-9a-f]{12})/.exec(original)![1]!;
    writeFileSync(file, original.replaceAll(id, 'e2e000000001'));
    try {
      await page.evaluate(() => { (window as unknown as { kept: boolean }).kept = true; });
      // The local server serves the new file after a moment, and the browser's own request is the one that counts:
      // the update check asks once the browser has been answered with the new build.
      await expect.poll(() => page.evaluate(() => fetch('/sw.js', { cache: 'no-store' }).then((r) => r.text())), { timeout: 15_000 }).toContain('build e2e000000001');
      await page.evaluate(async () => { await (await navigator.serviceWorker.getRegistration())!.update(); });
      await updateWaits(page);
    } finally {
      writeFileSync(file, original);
    }
  });
});

/** The update is waiting: the icon is there, small and subtle, and the page has not reloaded; then the press. */
async function updateWaits(page: Page): Promise<void> {
  const update = page.getByTestId('pwa-update');
  await expect(update).toBeVisible();
  await expect(update).toHaveAttribute('aria-label', 'Učitaj novu inačicu aplikacije');
  // Icon only, a 44 px target, no border.
  const box = (await update.boundingBox())!;
  expect(box.width).toBeGreaterThanOrEqual(44);
  expect(box.height).toBeGreaterThanOrEqual(44);
  expect(await update.evaluate((el) => getComputedStyle(el).borderStyle)).toBe('none');
  expect((await update.innerText()).trim()).toBe('');
  // No new row: the update icon sits in the status line, which keeps its one-row height.
  const head = (await page.getByTestId('status-line').boundingBox())!;
  expect(box.y).toBeGreaterThanOrEqual(head.y);
  expect(box.y + box.height).toBeLessThanOrEqual(head.y + head.height + 0.5);

  // Waiting is all it does: the page stays the same page.
  await page.waitForTimeout(2_000);
  expect(await page.evaluate(() => (window as unknown as { kept?: boolean }).kept)).toBe(true);
  await page.screenshot({ path: test.info().outputPath('update-waiting.png') });

  // The press: the new worker takes over and the page reloads once, under it.
  await Promise.all([page.waitForEvent('load'), update.click()]);
  await appReady(page);
  expect(await page.evaluate(() => (window as unknown as { kept?: boolean }).kept)).toBeUndefined();
  await expect(page.getByTestId('pwa-update')).toHaveCount(0);
  const build = await page.evaluate(async () => (await caches.keys()).filter((name) => name.startsWith('kajima-shell-')));
  expect(build).toEqual(['kajima-shell-e2e000000001']);
}
