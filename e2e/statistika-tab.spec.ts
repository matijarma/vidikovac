import { AxeBuilder } from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import { analyzeAtRest } from './axe-at-rest';
import { appFixture, codeFixture, nowFixture, pageFixture } from './statistika-fixtures';

const PHONE = { width: 390, height: 844 }, DESK = { width: 1280, height: 860 };
test.beforeEach(async ({ page }) => {
  await page.route('**/api/statistika**', (route) => {
    const { pathname } = new URL(route.request().url()), body = { '/api/statistika': pageFixture(), '/api/statistika/aplikacija': appFixture(), '/api/statistika/sada': nowFixture }[pathname];
    return body ? route.fulfill({ json: body }) : route.fulfill({ status: 404, json: { error: 'not-found' } });
  });
  await page.route('**/data/code.json', (route) => route.fulfill({ json: codeFixture }));
});

for (const [name, viewport] of [['phone', PHONE], ['desk', DESK]] as const) test(`${name}: Statistika is a tab of the app, loaded when first opened and kept`, async ({ page }) => {
  await page.setViewportSize(viewport);
  const asked: string[] = [];
  page.on('request', (r) => asked.push(new URL(r.url()).pathname));
  await page.goto('/');
  const tab = page.locator('a[data-layer=statistika]:visible').first();
  await expect(tab).toBeVisible();
  expect(asked.filter((path) => path.startsWith('/api/statistika'))).toEqual([]);
  if (name === 'phone') expect((await page.locator('.ki-tabs .ki-tab').allTextContents()).map((t) => t.trim())).toEqual(['Sada', 'Karta', 'Statistika', 'Još']);
  await tab.click();
  await expect(page.locator('#gs-in-app #tocnost h3')).toBeVisible();
  await expect(tab).toHaveAttribute('aria-current', 'page');
  await expect(page).toHaveTitle('Kaj ima? · Statistika');
  expect(await page.locator('h1').count()).toBe(1);
  // A link inside the page scrolls; the app's address stays.
  await page.locator('#gs-in-app .gs-bar a', { hasText: 'Kako radi' }).click();
  await expect(page.locator('#gs-in-app #kako h2')).toBeInViewport();
  expect(new URL(page.url()).hash).toBe('#layer=statistika');
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
  // Away and back: the same element, nothing asked for again.
  await page.locator('#gs-stop').fill('Jelaci');
  const before = asked.filter((path) => path === '/api/statistika').length;
  await page.locator(name === 'phone' ? '.ki-tab[data-layer=grad-sada]' : '.ki-wordmark').first().click();
  await expect(page.locator('#gs-in-app')).toHaveCount(0);
  await page.locator('a[data-layer=statistika]:visible').first().click();
  await expect(page.locator('#gs-stop')).toHaveValue('Jelaci');
  expect(asked.filter((path) => path === '/api/statistika')).toHaveLength(before);
  const { violations } = await analyzeAtRest(page, () => new AxeBuilder({ page }).include('#gs-in-app').withTags(['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa']).analyze());
  expect(violations.map((v) => `${v.id}: ${v.nodes[0].target}`)).toEqual([]);
});
