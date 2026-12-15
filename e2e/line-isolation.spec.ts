import { expect, test, type Page } from '@playwright/test';
import { experienceSnapshots, installExperienceFixture, appReady } from './experience-fixtures';
import { installCityFixture, installEmptyBasemap, cityEvents, WALL_BIKES } from './city-fixtures';
import { FIXTURE_NOW } from '../test/feed/fixture-contexts';

async function peek(page: Page, phone: boolean): Promise<void> {
  if (!phone) return;
  for (let i = 0; i < 3 && await page.getByTestId('transport-workspace').getAttribute('data-sheet') !== 'peek'; i++) {
    await page.locator('[data-action=toggle-sheet]').click();
  }
}
async function toggleFocus(page: Page, phone: boolean, on: boolean): Promise<void> {
  const toggle = page.getByTestId('line-focus');
  if (phone) for (let i = 0; i < 3 && !await toggle.isVisible(); i++) await page.locator('[data-action=toggle-sheet]').click();
  if (await toggle.getAttribute('aria-checked') !== String(on)) await toggle.click();
  await expect(toggle).toHaveAttribute('aria-checked', String(on));
  await peek(page, phone);
}
async function bikeCount(page: Page): Promise<number> {
  const census = await page.getByTestId('map-canvas').getAttribute('data-bajs') ?? '';
  return [...census.matchAll(/(?:counted|zero|blank|far):(\d+)/g)].reduce((sum, match) => sum + Number(match[1]), 0);
}
async function capture(page: Page, name: string): Promise<void> {
  await page.screenshot({ path: test.info().outputPath(`${name}.png`), animations: 'disabled' });
}

for (const width of [390, 1440]) for (const route of ['6', '150']) {
  test(`line ${route} isolation at ${width}px hides city clutter and restores preferences`, async ({ page }) => {
    const phone = width === 390;
    await page.setViewportSize({ width, height: phone ? 844 : 1000 });
    await page.emulateMedia({ colorScheme: 'light' });
    await page.addInitScript(() => {
      localStorage.setItem('kajima:bike-lanes:v1', 'always');
      localStorage.setItem('kajima:location:v1', JSON.stringify({
        version: 1, migrationComplete: true,
        choice: { mode: 'fixed', point: { lon: 15.972, lat: 45.814 }, label: 'Odabrana točka' },
      }));
    });
    const snapshots = await experienceSnapshots();
    cityEvents(snapshots.dogadanja);
    const app = await installExperienceFixture(page, snapshots);
    await installCityFixture(page, FIXTURE_NOW.getTime(), { bikes: WALL_BIKES });
    // Isolation belongs to rendered overlays, not the availability of a remote basemap.
    await installEmptyBasemap(page);
    await page.goto('/#layer=u-pokretu');
    await appReady(page);
    const map = page.getByTestId('map-canvas');
    await expect(map).toHaveAttribute('data-map-status', 'ready', { timeout: 30_000 });
    await page.getByTestId('transport-search').fill(route);
    await page.locator(`[data-action=select-route][data-id="${route}"]`).first().click();
    await toggleFocus(page, phone, false);
    // Frame against the settled desktop detail column, not its pre-detail height,
    // so the bus terminus and BAJS fixtures are actually inside the observed map.
    if (!phone) await page.locator('[data-action=fit-selection]').click();
    await expect.poll(() => bikeCount(page), { timeout: 30_000 }).toBeGreaterThan(0);
    await capture(page, 'city-before-focus');
    const saved = await page.evaluate(() => ({
      bikes: localStorage.getItem('kajima:bike-lanes:v1'), location: localStorage.getItem('kajima:location:v1'),
    }));

    await toggleFocus(page, phone, true);
    await expect.poll(() => bikeCount(page)).toBe(0);
    await expect(map).toHaveAttribute('data-origin-mode', 'fixed');
    await expect(map).toHaveAttribute('data-markers', '0');
    await capture(page, 'isolated-light');

    if (!phone) {
      // With route focus there are no live marks or city places to pick at this
      // empty edge of the map. The history-backed route detail stays open.
      await map.locator('.maplibregl-canvas').click({ position: { x: 28, y: 28 } });
      await expect(page.getByTestId('route-title')).toContainText(route);
      await expect.poll(() => bikeCount(page)).toBe(0);
    }

    await page.emulateMedia({ colorScheme: 'dark' });
    await expect(page.locator('html')).toHaveAttribute('data-theme-resolved', 'dark');
    await expect.poll(() => bikeCount(page)).toBe(0);
    const requests = app.requests.length;
    await page.clock.fastForward(61_000);
    await expect.poll(() => app.requests.length).toBeGreaterThan(requests);
    await expect.poll(() => bikeCount(page)).toBe(0);
    await expect(map).toHaveAttribute('data-origin-mode', 'fixed');
    await capture(page, 'isolated-dark-refreshed');

    await page.getByTestId('map-mode-toggle').click();
    await expect(page.getByTestId('schema-map')).toBeVisible();
    await page.getByTestId('map-mode-toggle').click();
    await expect(map).toHaveAttribute('data-map-status', 'ready', { timeout: 30_000 });
    await expect.poll(() => bikeCount(page)).toBe(0);
    await expect(map).toHaveAttribute('data-origin-mode', 'fixed');
    await toggleFocus(page, phone, false);
    await expect.poll(() => bikeCount(page)).toBeGreaterThan(0);
    expect(await page.evaluate(() => ({
      bikes: localStorage.getItem('kajima:bike-lanes:v1'), location: localStorage.getItem('kajima:location:v1'),
    }))).toEqual(saved);
    expect(app.forbidden).toEqual([]);
    await capture(page, 'city-restored-dark');
  });
}
