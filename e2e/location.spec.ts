import { test, expect, type Page } from '@playwright/test';
import { readFile, writeFile } from 'node:fs/promises';
import AxeBuilder from '@axe-core/playwright';
import { analyzeAtRest } from './axe-at-rest';
import { appReady, experienceSnapshots, installExperienceFixture } from './experience-fixtures';
import { cityEvents, installCityFixture } from './city-fixtures';
import { FIXTURE_NOW } from '../test/feed/fixture-contexts';
// Missing basemap tiles are deliberate: journeys remain deterministic and never call a production collector.

const KEY = 'kajima:location:v1';
const PRIVATE = { lon: 15.977456789, lat: 45.813456789 };
const UNLOCATED = 'Koncert bez koordinata';
const control = (page: Page) => page.locator('.ki-head [data-action=location]');
const dialog = (page: Page) => page.locator('dialog.location-sheet[open]');

async function open(page: Page, options: { light?: boolean; dark?: boolean; locale?: 'hr' | 'en'; ageingWeather?: 'present' | 'absent' } = {}) {
  const errors: string[] = [], consoleErrors: string[] = [], requests: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => { if (message.type() === 'error') consoleErrors.push(message.text()); });
  page.on('request', request => requests.push(`${request.url()} ${request.postData() ?? ''}`));
  await page.addInitScript(options => {
    localStorage.setItem('vidikovac-lagano', options.light ? '1' : '0');
    localStorage.setItem('vidikovac-theme', options.dark ? 'dark' : 'light');
    localStorage.setItem('vidikovac-locale', options.locale ?? 'hr');
    // The real browser sensor/permission path runs against the fixture's application clock.
    const watch = navigator.geolocation.watchPosition.bind(navigator.geolocation);
    navigator.geolocation.watchPosition = (success, failure, settings) => {
      document.documentElement.dataset.geoCalls = String(Number(document.documentElement.dataset.geoCalls ?? 0) + 1);
      return watch(position => { Object.defineProperty(position, 'timestamp', { value: Date.now() }); success(position); }, failure, settings);
    };
  }, options);
  const snapshots = await experienceSnapshots();
  cityEvents(snapshots.dogadanja);
  snapshots.dogadanja.items.unshift({ id: 'unlocated-current', module: 'dogadanja', tier: 'open', kind: 'event', title: UNLOCATED,
    at: new Date(FIXTURE_NOW.getTime() + 2 * 3_600_000).toISOString(), dateBasis: 'event', data: { source: 'kulturpunkt', venue: 'Gradska dvorana', precision: 'time' } });
  if (options.ageingWeather) {
    snapshots['dhmz-cap'].items = [{ id: 'expiring', module: 'dhmz-cap', tier: 'open', kind: 'warning', title: 'Kratko upozorenje', severity: 'moderate',
      at: new Date(FIXTURE_NOW.getTime() - 60_000).toISOString(), until: new Date(FIXTURE_NOW.getTime() + 60_000).toISOString(), data: { event: 'Vjetar' } }];
    snapshots['dhmz-now'].items = options.ageingWeather === 'absent' ? [] : snapshots['dhmz-now'].items.map(item => ({ ...item, at: FIXTURE_NOW.toISOString() }));
  }
  const fixture = await installExperienceFixture(page, snapshots);
  await installCityFixture(page);
  if (options.ageingWeather) await page.route('**/api/city/live', route => route.fulfill({ json: {
    schema: 1, generatedAt: FIXTURE_NOW.toISOString(), bikes: [], consultations: [],
    sources: [{ id: 'air', name: 'Air', url: 'https://example.test', licence: 'Open', status: 'live', count: 1, fetchedAt: FIXTURE_NOW.toISOString() }],
    air: [{ id: '155', name: 'Zagreb-1', lon: 15.97, lat: 45.81, index: 2, observedAt: new Date(FIXTURE_NOW.getTime() - 6 * 3600_000 + 60_000).toISOString() }],
  } }));
  await page.route('**/maps/**', route => route.fulfill({ status: 404, body: '' }));
  await page.goto('/'); await appReady(page);
  await expect(page.locator('#layer-grad-sada [data-testid=now-opportunities]')).toContainText(UNLOCATED);
  return {
    errors, requests,
    async evidence(name: string) {
      expect(errors).toEqual([]); expect(fixture.forbidden).toEqual([]);
      const evidence = test.info().outputPath(`${name}-network-console.json`);
      await writeFile(evidence, JSON.stringify({ requests, consoleErrors, errors }, null, 2));
      await test.info().attach(`${name}-network-console`, { path: evidence, contentType: 'application/json' });
      await page.screenshot({ path: test.info().outputPath(`${name}.png`), fullPage: true, animations: 'disabled' });
    },
  };
}
async function fixed(page: Page) {
  await control(page).click(); await dialog(page).locator('[data-location-action=fixed]').click();
  await dialog(page).locator('[data-location-field=lat]').fill(String(PRIVATE.lat));
  await dialog(page).locator('[data-location-field=lon]').fill(String(PRIVATE.lon));
  await dialog(page).locator('[data-location-field=label]').fill('Moja točka');
  await dialog(page).locator('button[type=submit]').click();
}
async function choice(page: Page) {
  return page.evaluate(key => JSON.parse(localStorage.getItem(key)!).choice, KEY);
}

for (const [name, width, height, light, locale] of [
  ['phone-none', 390, 844, false, 'hr'], ['desk-none', 1440, 900, false, 'en'], ['lagano-none', 390, 844, true, 'hr'],
] as const) test(`${name}: useful city-wide content and accessible context without GPS`, async ({ page }) => {
  await page.setViewportSize({ width, height });
  const app = await open(page, { light, locale, dark: name === 'desk-none' });
  await expect(page.locator('#layer-title-grad-sada')).toHaveText(locale === 'hr' ? 'Sada' : 'Now');
  await expect(page.locator('[data-testid=sada-place], [data-testid=sada-sentence], [data-testid=sada-map-band], [data-testid=day-departures]')).toHaveCount(0);
  await expect(control(page)).toContainText(locale === 'hr' ? 'Cijeli grad' : 'City-wide');
  expect(await page.locator('html').getAttribute('data-geo-calls')).toBeNull();
  if (light) { expect(await page.locator('canvas').count()).toBe(0); expect(app.requests.some(url => /maplibre|zet-network|zet-shema|\.woff2/.test(url))).toBe(false); }
  await app.evidence(name);
  await control(page).click(); await expect(dialog(page)).toBeVisible();
  for (const mode of ['none', 'fixed', 'device']) await expect(dialog(page).locator(`[data-location-action=${mode}]`)).toBeVisible();
  await page.keyboard.press('Escape'); await expect(dialog(page)).toHaveCount(0); await expect(control(page)).toBeFocused();
  await page.addStyleTag({ content: 'html { font-size: 200% !important; }' });
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
  await control(page).click(); await dialog(page).locator('[data-location-action=fixed]').click();
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
  const primary = dialog(page).locator('button[type=submit]');
  const colors = await primary.evaluate(button => {
    const reference = document.createElement('span'); reference.style.backgroundColor = 'var(--tone-action-brand)'; document.body.append(reference);
    const expected = getComputedStyle(reference).backgroundColor; reference.remove();
    return { actual: getComputedStyle(button).backgroundColor, expected, height: button.getBoundingClientRect().height };
  });
  expect(colors.actual).toBe(colors.expected); expect(colors.height).toBeGreaterThanOrEqual(48);
  const violations = (await analyzeAtRest(page, () => new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa']).analyze())).violations;
  expect(violations.filter(v => v.impact === 'critical' || v.impact === 'serious').map(v => ({ id: v.id, targets: v.nodes.map(n => n.target) }))).toEqual([]);
  await app.evidence(`${name}-zoom-dialog`);
});

for (const observation of ['present', 'absent'] as const) test(`paused Weather ages warnings and air with observation ${observation} without source requests`, async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const app = await open(page, { light: true, ageingWeather: observation });
  await page.getByTestId('tab-more').click(); await page.getByTestId('dir-zrak-i-nebo').click();
  await expect(page.getByTestId('warning-row')).toHaveCount(1);
  await page.locator('.wx-reference > summary').click();
  const air = page.locator('.city-condition [data-selection*="air-155"]');
  await expect(air).toContainText('Prihvatljiva');
  await page.getByTestId('tab-more').click(); await page.getByTestId('dir-refresh').click();
  await page.getByTestId('dir-zrak-i-nebo').click();
  await expect(page.getByTestId('paused-banner')).toBeVisible();
  const count = () => app.requests.filter(url => /\/api\/(?:data|city)\//.test(url)).length;
  const before = count();
  await page.clock.fastForward(120_001);
  await expect(page.getByTestId('warning-row')).toHaveCount(0);
  await expect(air).toContainText('Trenutačno stanje nije potvrđeno');
  expect(count()).toBe(before);
  await app.evidence(`paused-weather-${observation}`);
});

test('device evidence ages without fetching or replacing a focused search result and coordinate draft', async ({ page, context }) => {
  await context.grantPermissions(['geolocation']); await context.setGeolocation({ longitude: PRIVATE.lon, latitude: PRIVATE.lat, accuracy: 10 });
  await page.setViewportSize({ width: 390, height: 844 }); const app = await open(page, { light: true, locale: 'en' });
  await control(page).click(); await dialog(page).locator('[data-location-action=device]').click();
  await expect(control(page)).toHaveAccessibleName('Change location: Device location');
  await page.getByTestId('tab-more').click(); await page.getByTestId('dir-refresh').click();
  await control(page).click();
  const evidence = dialog(page).locator('[data-location-evidence]');
  await expect(evidence).toContainText('Accuracy: 10 m');
  await dialog(page).locator('[data-location-action=fixed]').click();
  const search = dialog(page).locator('[data-location-field=search]'); await search.fill('Gavella');
  const lat = dialog(page).locator('[data-location-field=lat]'); await lat.fill('45.1234567');
  await lat.evaluate((input: HTMLInputElement) => input.setSelectionRange(3, 6));
  const count = () => app.requests.filter(url => /\/api\/(?:data|city)\//.test(url)).length;
  const before = count();
  await page.clock.fastForward(30_001);
  await expect(evidence).toContainText(/Observation age: 3\d s/);
  await expect(lat).toBeFocused(); await expect(lat).toHaveValue('45.1234567');
  expect(await lat.evaluate((input: HTMLInputElement) => [input.selectionStart, input.selectionEnd])).toEqual([3, 6]);
  const result = dialog(page).locator('[data-location-action=result]').first(); await result.focus(); const node = await result.elementHandle();
  await page.clock.fastForward(30_001);
  await expect(result).toBeFocused(); expect(await result.evaluate((current, original) => current === original, node)).toBe(true);
  await expect(search).toHaveValue('Gavella');
  await page.clock.fastForward(61_000);
  await expect(dialog(page).locator('[data-location-status]')).toHaveText('Device location unavailable');
  await expect(evidence).toContainText('Accuracy: 10 m');
  expect(count()).toBe(before); expect(await choice(page)).toEqual({ mode: 'device' });
  await app.evidence('device-evidence-aged');
});

test('fixed point: exact local coordinates, useful boarding, bookmarks and clear without leakage', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 }); const app = await open(page, { light: true });
  await fixed(page);
  expect(await choice(page)).toEqual({ mode: 'fixed', point: PRIVATE, label: 'Moja točka' });
  await expect(page.locator('[data-testid=day-departures] .sada-departure').first()).toBeVisible();
  await expect(page.locator('.sada-departures-title')).toContainText(/Trg|Kaptol|Zrinjevac/);
  await expect(page.locator('#layer-title-grad-sada')).toHaveText('Sada');
  await app.evidence('fixed-board');
  await control(page).click();
  await dialog(page).locator('[data-location-field=search]').pressSequentially('Gavella', { delay: 40 });
  await dialog(page).locator('[data-location-field=search]').press('Enter');
  await expect(dialog(page)).toBeVisible(); // search Enter must not confirm the old prefilled point
  await page.keyboard.press('Escape');
  await page.locator('.ki-tab[data-layer=u-pokretu]').click();
  await page.getByTestId('transport-search').fill('Gavella');
  await page.locator('[data-action=select-place][data-id=culture-browser]').click();
  await expect(page.getByTestId('city-detail')).toContainText(/\d+ m/);
  await page.locator('[data-action=city-save]').click();
  expect(await choice(page)).toEqual({ mode: 'fixed', point: PRIVATE, label: 'Moja točka' });
  await page.locator('.ki-tab[data-action=directory]').click();
  await expect(control(page)).toContainText('Moja točka');
  await page.locator('[data-testid=saved-section] a[data-action=nav]').click();
  expect(await choice(page)).toEqual({ mode: 'fixed', point: PRIVATE, label: 'Moja točka' });
  await page.getByTestId('city-detail').getByRole('button', { name: /Večer u Gavelli/ }).click();
  await page.evaluate(() => Object.defineProperty(navigator, 'share', { configurable: true, value: async (data: ShareData) => { document.documentElement.dataset.testShared = JSON.stringify(data); } }));
  await page.locator('[data-action=share-item]').click();
  await expect(page.locator('html')).toHaveAttribute('data-test-shared', /https:\/\/www.gavella.hr\//);
  const shared = await page.locator('html').getAttribute('data-test-shared');
  expect(JSON.parse(shared!)).toEqual({ title: 'Večer u Gavelli', url: 'https://www.gavella.hr/' });
  const downloading = page.waitForEvent('download'); await page.locator('[data-action=ics-item]').click();
  const download = await downloading; const calendar = await readFile((await download.path())!, 'utf8');
  for (const value of [String(PRIVATE.lat), String(PRIVATE.lon), 'Moja točka']) { expect(shared).not.toContain(value); expect(calendar).not.toContain(value); }
  expect(page.url()).not.toContain(String(PRIVATE.lat)); expect(page.url()).not.toContain(String(PRIVATE.lon));
  expect(app.requests.some(url => url.includes(String(PRIVATE.lon)) || url.includes(String(PRIVATE.lat)) || url.includes('Gavella'))).toBe(false);
  await app.evidence('fixed-point');
  await control(page).click(); await dialog(page).locator('[data-location-action=none]').click();
  await page.locator('.ki-tab[data-layer=grad-sada]').click();
  await expect(page.getByTestId('now-opportunities')).toContainText(UNLOCATED);
  await expect(page.getByTestId('day-departures')).toHaveCount(0); expect(await choice(page)).toEqual({ mode: 'none' });
  await app.evidence('fixed-cleared');
});

test('saved stops and lines open explicitly within two actions without setting an origin', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 }); const app = await open(page, { light: true });
  await page.locator('.ki-tab[data-layer=u-pokretu]').click();
  const search = page.getByTestId('transport-search'); await search.fill('Jelačića');
  await page.locator('[data-action=select-stop]').filter({ hasText: 'Trg bana J. Jelačića' }).first().click();
  await expect(page.getByTestId('stop-arrivals')).toBeVisible();
  await page.locator('[data-action=save][data-kind=stop]').click();
  expect(await choice(page)).toEqual({ mode: 'none' });
  await page.locator('.ki-tab[data-action=directory]').click();
  await page.locator('[data-testid=saved-section] a[href*="kind=stop"]').click();
  await expect(page.getByTestId('stop-arrivals')).toBeVisible();
  expect(await choice(page)).toEqual({ mode: 'none' });
  await search.fill('6'); await page.locator('[data-action=select-route][data-id="6"]').click();
  await page.locator('[data-action=save][data-kind=route]').click();
  await page.locator('.ki-tab[data-action=directory]').click();
  await page.locator('[data-testid=saved-section] a[href*="kind=route"]').click();
  await expect(page.locator('[data-testid=transport-detail]')).toContainText('6');
  expect(await choice(page)).toEqual({ mode: 'none' });
  await page.locator('.ki-tab[data-layer=grad-sada]').click();
  await expect(page.getByTestId('day-departures')).toHaveCount(0);
  await app.evidence('saved-without-origin');
});

test('denied device mode stays selected while city answers remain useful', async ({ page, context }) => {
  await context.grantPermissions([]); await page.setViewportSize({ width: 390, height: 844 });
  const app = await open(page);
  await control(page).click(); await dialog(page).locator('[data-location-action=device]').click();
  await expect(control(page)).toContainText('Lokacija uređaja nije dostupna');
  expect(await choice(page)).toEqual({ mode: 'device' });
  await expect(page.getByTestId('now-opportunities')).toContainText(UNLOCATED);
  await expect(page.getByTestId('day-departures')).toHaveCount(0);
  await app.evidence('device-unavailable');
});

test('valid device fixes update the marker, not a manually panned camera; expiry removes proximity', async ({ page, context }) => {
  await context.grantPermissions(['geolocation']); await context.setGeolocation({ longitude: PRIVATE.lon, latitude: PRIVATE.lat, accuracy: 15 });
  await page.setViewportSize({ width: 390, height: 844 }); const app = await open(page);
  expect(await page.locator('html').getAttribute('data-geo-calls')).toBeNull();
  await control(page).click(); await dialog(page).locator('[data-location-action=device]').click();
  await expect(control(page)).toHaveAccessibleName('Promijeni lokaciju: Lokacija uređaja');
  expect(await choice(page)).toEqual({ mode: 'device' });
  await expect(page.locator('[data-testid=day-departures] .sada-departure').first()).toBeVisible();
  await page.locator('.ki-tab[data-layer=u-pokretu]').click();
  const map = page.getByTestId('map-canvas');
  await expect(map).toHaveAttribute('data-origin-mode', 'device');
  await expect(map).toHaveAttribute('data-map-status', /ready|tiles-failed/);
  const box = (await map.boundingBox())!;
  await page.mouse.move(box.x + box.width * .5, box.y + 80); await page.mouse.down(); await page.mouse.move(box.x + box.width * .7, box.y + 100, { steps: 8 }); await page.mouse.up();
  await page.waitForTimeout(600); const center = await map.getAttribute('data-center');
  await context.setGeolocation({ longitude: 15.989876543, latitude: 45.819876543, accuracy: 15 }); await page.waitForTimeout(500);
  await expect(map).toHaveAttribute('data-center', center!);
  expect(await choice(page)).toEqual({ mode: 'device' });
  await app.evidence('device-valid-map');
  await page.clock.fastForward(120_001);
  await expect(map).toHaveAttribute('data-origin-mode', 'none');
  await expect(control(page)).toContainText('nije dostupna');
  await page.locator('.ki-tab[data-layer=grad-sada]').click();
  await expect(page.getByTestId('now-opportunities')).toContainText(UNLOCATED);
  await expect(page.getByTestId('day-departures')).toHaveCount(0);
  expect(await choice(page)).toEqual({ mode: 'device' });
  await app.evidence('device-expired');
});

test('incoming GPS fixes preserve a fixed-point draft, sequential search typing, caret and focus', async ({ page, context }) => {
  await context.grantPermissions(['geolocation']); await context.setGeolocation({ longitude: PRIVATE.lon, latitude: PRIVATE.lat, accuracy: 15 });
  await page.setViewportSize({ width: 390, height: 844 }); const app = await open(page, { light: true });
  await control(page).click(); await dialog(page).locator('[data-location-action=device]').click();
  await expect(control(page)).toHaveAccessibleName('Promijeni lokaciju: Lokacija uređaja');
  await control(page).click(); await dialog(page).locator('[data-location-action=fixed]').click();
  const search = dialog(page).locator('[data-location-field=search]');
  await search.pressSequentially('Gav', { delay: 70 });
  const node = await search.elementHandle();
  await context.setGeolocation({ longitude: 15.978, latitude: 45.813, accuracy: 15 }); await page.waitForTimeout(400);
  await expect(search).toBeFocused(); await expect(search).toHaveValue('Gav');
  expect(await search.evaluate((current, original) => current === original, node)).toBe(true);
  await search.pressSequentially('ella', { delay: 70 }); await expect(search).toHaveValue('Gavella');
  await expect(dialog(page).locator('[data-location-action=result]').first()).toContainText('Gavella');
  const lat = dialog(page).locator('[data-location-field=lat]'); await lat.pressSequentially('45.1234567', { delay: 40 });
  await lat.evaluate((input: HTMLInputElement) => { input.focus(); input.setSelectionRange(3, 3); });
  await context.setGeolocation({ longitude: 15.979, latitude: 45.814, accuracy: 15 }); await page.waitForTimeout(400);
  await expect(lat).toHaveValue('45.1234567'); await expect(lat).toBeFocused();
  expect(await lat.evaluate((input: HTMLInputElement) => input.selectionStart)).toBe(3);
  await expect(search).toHaveValue('Gavella'); expect(await choice(page)).toEqual({ mode: 'device' });
  await app.evidence('device-during-draft');
});

test('map picking is explicit enter, choose, confirm or cancel and does not become a public selection', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 }); const app = await open(page);
  const enter = async () => { await control(page).click(); await dialog(page).locator('[data-location-action=pick-map]').click(); await expect(page.getByTestId('location-pick')).toBeVisible(); };
  await enter();
  const map = page.getByTestId('map-canvas'); await expect(map).toHaveAttribute('data-map-status', /ready|tiles-failed/);
  await map.click({ position: { x: 100, y: 100 } });
  await expect(page.locator('[data-action=confirm-location-pick]')).toBeEnabled();
  expect(await choice(page)).toEqual({ mode: 'none' });
  await page.locator('[data-action=cancel-location-pick]').click(); expect(await choice(page)).toEqual({ mode: 'none' });
  await enter(); await map.click({ position: { x: 130, y: 110 } });
  await page.locator('[data-action=confirm-location-pick]').click();
  expect((await choice(page)).mode).toBe('fixed');
  expect(page.url()).not.toMatch(/kind=|longitude|latitude|lon=|lat=/);
  await expect(map).toHaveAttribute('data-origin-mode', 'fixed');
  await app.evidence('map-picked');
});
