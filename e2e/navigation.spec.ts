import { devices, expect, test, type Page } from '@playwright/test';
import { writeFile } from 'node:fs/promises';
import { appReady, experienceSnapshots, installExperienceFixture } from './experience-fixtures';
import { installCityFixture } from './city-fixtures';

const external = 'https://nav-previous.test/from';
const rootHint = (page: Page) => page.getByTestId('root-back-hint');
const position = (page: Page) => page.evaluate(() => history.state?.kajimaNavigation?.position as number | undefined);
const back = (page: Page) => page.goBack({ waitUntil: 'commit' });
const forward = (page: Page) => page.goForward({ waitUntil: 'commit' });
const karta = (page: Page) => page.locator('.ki-tab[data-layer=u-pokretu]');
const mobileMore = (page: Page) => page.getByTestId('tab-more');
const locationButton = (page: Page) => page.locator('.ki-head [data-action=location]');
const dialog = (page: Page) => page.locator('dialog.location-sheet[open]');

test.use({ channel: 'chromium', launchOptions: { ignoreDefaultArgs: ['--disable-back-forward-cache'] } });

async function fixture(page: Page, baseURL: string, options: { predecessor?: boolean; url?: string; locale?: 'hr' | 'en' } = {}) {
  const errors: string[] = [], requests: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => requests.push(request.url()));
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.href === external) return route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Previous page</title>Previous page' });
    return url.origin === new URL(baseURL).origin ? route.continue() : route.abort();
  });
  const installed = await installExperienceFixture(page, await experienceSnapshots());
  await installCityFixture(page);
  await page.route('**/maps/**', route => route.fulfill({ status: 404, body: '' }));
  await page.addInitScript(({ origin, locale }) => {
    if (location.origin !== origin) return;
    localStorage.setItem('vidikovac-locale', locale);
    addEventListener('pageshow', event => { document.documentElement.dataset.navPersisted = String(event.persisted); });
  }, { origin: new URL(baseURL).origin, locale: options.locale ?? 'hr' });
  if (options.predecessor) { await page.goto(external); await page.goto(options.url ?? '/'); }
  else {
    const url = new URL(options.url ?? '/', baseURL);
    await Promise.all([page.waitForURL(next => next.origin === url.origin, { waitUntil: 'commit' }),
      page.evaluate(next => location.replace(next), url.href)]);
  }
  await appReady(page);
  const cdp = await page.context().newCDPSession(page);
  return {
    async entries() { return cdp.send('Page.getNavigationHistory'); },
    async evidence(name: string) {
      expect(errors).toEqual([]);
      expect(installed.forbidden).toEqual([]);
      await writeFile(test.info().outputPath(`${name}.json`), JSON.stringify({ requests, errors }, null, 2));
      await page.screenshot({ path: test.info().outputPath(`${name}.png`), animations: 'disabled' });
    },
  };
}

async function selectRoute(page: Page, id: string) {
  const search = page.getByTestId('transport-search');
  await search.fill(id);
  await page.locator(`[role=option][data-action=select-route][data-id="${id}"]`).click();
  await expect(page).toHaveURL(new RegExp(`kind=route&id=${id}$`));
}

test.describe('phone Back', () => {
  const { defaultBrowserType: _browser, ...phone } = devices['Pixel 7'];
  test.use(phone);

  test('keyboard skip preserves root/detail history and unmarked fragments recover on the next intent', async ({ page, baseURL }) => {
    const app = await fixture(page, baseURL!, { predecessor: true, url: '/?lagano=1' });
    const skip = page.locator('.skip-link');
    const activateSkip = async () => {
      const before = await app.entries(), url = page.url();
      await skip.focus(); await page.keyboard.press('Enter');
      await expect(page.locator('#ki-main')).toBeFocused();
      expect(page.url()).toBe(url);
      expect((await app.entries()).entries).toEqual(before.entries);
    };
    await activateSkip();
    await locationButton(page).click(); await expect(dialog(page)).toBeVisible(); await page.keyboard.press('Escape');
    await karta(page).click(); await selectRoute(page, '6');
    await activateSkip(); await expect(page.getByTestId('route-title')).toBeVisible();
    await locationButton(page).click(); await expect(dialog(page)).toBeVisible(); await page.keyboard.press('Escape');
    await back(page); await expect.poll(() => position(page)).toBe(1);
    await forward(page); await expect(page.getByTestId('route-title')).toBeVisible();
    await mobileMore(page).click(); await expect(page).not.toHaveURL(/kind=route/);
    // A native fragment entry has no app history marker. popstate itself must not push.
    const before = await app.entries();
    await page.evaluate(() => { location.hash = 'layer=u-pokretu'; });
    await expect(page).toHaveURL(/layer=u-pokretu$/);
    await expect(page.getByTestId('transport-search')).toBeVisible();
    expect((await app.entries()).entries).toHaveLength(before.currentIndex + 2);
    await locationButton(page).click(); await expect(dialog(page)).toBeVisible(); await page.keyboard.press('Escape');
    await selectRoute(page, '6');
    await back(page); await expect(page).toHaveURL(/layer=u-pokretu$/);
    await forward(page); await expect(page.getByTestId('route-title')).toBeVisible();
    expect((await app.entries()).entries.filter(entry => entry.url.endsWith('#layer=grad-sada'))).toHaveLength(3); // original guard/root + recovered root
    await app.evidence('skip-and-unmarked-history');
  });

  test('route stops drill, independent routes replace, and Back restores the private search origin', async ({ page, baseURL }) => {
    const app = await fixture(page, baseURL!, { predecessor: true, url: '/?lagano=1' });
    await karta(page).click();
    const search = page.getByTestId('transport-search');
    await search.fill('6');
    await search.focus();
    await search.press('ArrowDown');
    await search.press('Enter');
    await expect(page).toHaveURL(/kind=route&id=6$/);
    const route = page.getByTestId('route-title');
    await expect(route).toBeFocused();
    const origin = page.getByTestId('route-stops').getByRole('button').first();
    await expect(origin).toBeVisible();
    await origin.click();
    await expect(page.getByTestId('stop-board')).toBeVisible();
    const depth = (await app.entries()).entries.length;
    await page.locator('#t-clear-selection').click();
    await expect(route).toBeVisible();
    await expect(origin).toBeFocused();
    expect((await app.entries()).entries).toHaveLength(depth);
    await forward(page);
    await expect(page.getByTestId('stop-board')).toBeVisible();
    await back(page);
    await expect(route).toBeVisible();
    await selectRoute(page, '109');
    await back(page);
    await expect(search).toHaveValue('6');
    await expect(search).toBeFocused();
    await expect(page).not.toHaveURL(/kind=|query=|city-scroll/);
    await search.press('Escape');
    await back(page);
    await expect.poll(() => position(page)).toBe(0);
    await page.evaluate(() => scrollTo(0, 600));
    await expect.poll(() => page.evaluate(() => scrollY)).toBeGreaterThan(400);
    await back(page);
    await expect(rootHint(page)).toHaveText('Pritisni još jednom za izlaz.');
    await expect(rootHint(page)).toBeInViewport();
    await expect.poll(() => position(page)).toBe(-1);
    await app.evidence('phone-root-guard');
    await back(page);
    await expect(page).toHaveURL(external);
    await forward(page);
    await expect.poll(() => position(page)).toBe(0);
    await expect(rootHint(page)).toHaveCount(0);
    await forward(page);
    await expect.poll(() => position(page)).toBe(1);
    expect((await app.entries()).entries.filter(entry => entry.url.endsWith('#layer=grad-sada'))).toHaveLength(2);
  });

  test('direct link and reload seed one guard; expiry rearms; rapid Back never traps Forward', async ({ page, baseURL }) => {
    const app = await fixture(page, baseURL!, { predecessor: true, locale: 'en', url: '/?lagano=1#layer=u-pokretu&kind=route&id=6' });
    await expect(page.getByTestId('route-title')).toBeVisible();
    const entries = (await app.entries()).entries.map(entry => entry.url);
    await page.reload();
    await expect(page.getByTestId('route-title')).toBeVisible();
    expect((await app.entries()).entries.map(entry => entry.url)).toEqual(entries);
    await back(page); await expect.poll(() => position(page)).toBe(1);
    await back(page); await expect.poll(() => position(page)).toBe(0);
    await back(page);
    await expect(rootHint(page)).toHaveText('Press back again to leave.');
    await page.clock.fastForward(2001);
    await expect(rootHint(page)).toHaveCount(0);
    await expect.poll(() => position(page)).toBe(0);
    // Queue another native traversal as the first pop is delivered, without a timeout-based race.
    await page.evaluate(() => addEventListener('popstate', () => history.back(), { once: true }));
    await back(page);
    await expect(page).toHaveURL(external);
    await forward(page);
    await expect.poll(() => position(page)).toBe(0);
    await expect(rootHint(page)).toHaveCount(0);
    await expect(page.locator('html')).toHaveAttribute('data-nav-persisted', 'true');
    await forward(page); await expect.poll(() => position(page)).toBe(1);
    await forward(page); await expect(page.getByTestId('route-title')).toBeVisible();
    expect((await app.entries()).entries.map(entry => entry.url)).toEqual(entries);
    await app.evidence('phone-forward-direct-link');
    await page.evaluate(() => new Promise<void>(resolve => {
      addEventListener('popstate', () => resolve(), { once: true });
      document.querySelector<HTMLElement>('.ki-tab[data-layer=u-pokretu]')!.click();
      document.querySelector<HTMLElement>('.ki-tab[data-layer=grad-sada]')!.click();
    }));
    await expect.poll(() => position(page)).toBe(0);

  });

  test('fresh visit has no predecessor for the second Back; Chromium does not simulate Android exit', async ({ page, baseURL }) => {
    const app = await fixture(page, baseURL!);
    await locationButton(page).focus();
    await expect.poll(() => position(page)).toBe(0);
    expect((await app.entries()).entries).toHaveLength(2);
    await back(page); await expect(rootHint(page)).toBeVisible();
    expect((await app.entries()).currentIndex).toBe(0);
    await page.clock.runFor(300);
    expect(await back(page)).toBeNull();
    expect((await app.entries()).currentIndex).toBe(0);
    await expect(rootHint(page)).toBeVisible();
    await page.clock.fastForward(2000);
    await expect.poll(() => position(page)).toBe(0);
    await expect(rootHint(page)).toHaveCount(0);
  });

  test('dismisses the prepared location dialog, search and point picker before navigation', async ({ page, baseURL }) => {
    const app = await fixture(page, baseURL!, { predecessor: true });
    await back(page); await expect(rootHint(page)).toBeVisible();
    await locationButton(page).click();
    await expect(dialog(page)).toBeVisible();
    await expect(rootHint(page)).toHaveCount(0);
    await expect.poll(() => position(page)).toBe(0);
    await page.keyboard.press('Escape');
    await expect(dialog(page)).toHaveCount(0);
    await expect(locationButton(page)).toBeFocused();
    await expect.poll(() => position(page)).toBe(0);
    await locationButton(page).click();
    await dialog(page).locator('[data-dialog-close]').click();
    await expect.poll(() => position(page)).toBe(0);
    await locationButton(page).click();
    await expect(dialog(page)).toBeVisible();
    await back(page);
    await expect(dialog(page)).toHaveCount(0);
    await expect.poll(() => position(page)).toBe(0);
    await expect(rootHint(page)).toHaveCount(0);

    await karta(page).click();
    const search = page.getByTestId('transport-search');
    await search.fill('Jelačić');
    await expect(page.getByTestId('transport-results')).toBeVisible();
    await back(page);
    await expect(search).toHaveValue('');
    await expect.poll(() => position(page)).toBe(1);
    await locationButton(page).click();
    await dialog(page).locator('[data-location-action=pick-map]').click();
    await expect(page.getByTestId('location-pick')).toBeVisible();
    await back(page);
    await expect(page.getByTestId('location-pick')).toHaveCount(0);
    await expect.poll(() => position(page)).toBe(1);
    await expect(locationButton(page)).toContainText('Cijeli grad');
    expect((await app.entries()).entries.filter(entry => entry.url.endsWith('#layer=grad-sada'))).toHaveLength(2);
    await app.evidence('phone-dismissed-picker');
  });
});

test('desk: 50 event peers remain bounded, Back and Forward restore detail, and rapid tabs keep the Sada parent', async ({ page, baseURL }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const app = await fixture(page, baseURL!, { predecessor: true, url: '/?lagano=1#layer=kultura' });
  const options = page.locator('[data-testid=event-row] [data-action=select]');
  await expect(options.nth(1)).toBeVisible();
  let previous = page.url();
  for (let i = 0; i < 50; i++) {
    await options.nth(i % 2).click();
    await expect(page).not.toHaveURL(previous);
    previous = page.url();
  }
  const live = (await app.entries()).entries.map(entry => entry.url).filter(url => url !== 'about:blank');
  expect(live).toHaveLength(4); // external, Sada, agenda, active peer; no desktop guard
  await back(page);
  await expect(page).toHaveURL(/layer=kultura$/);
  await forward(page);
  await expect(page).toHaveURL(previous);
  await page.getByTestId('status-more').click();
  await expect(page.getByTestId('status-more')).toHaveAttribute('aria-expanded', 'true');
  await page.getByTestId('dir-uprava-i-pravo').click();
  await expect(page).toHaveURL(/layer=uprava-i-pravo$/);
  await back(page);
  await expect(page).toHaveURL(/layer=grad-sada$/);
  await forward(page);
  await expect(page).toHaveURL(/layer=uprava-i-pravo$/);
  expect((await app.entries()).entries.filter(entry => entry.url !== 'about:blank')).toHaveLength(3);
  await app.evidence('desk-tab-branch');
});
