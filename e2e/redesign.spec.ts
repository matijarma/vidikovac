import { expect, test, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { appReady, experienceSnapshots, FIXTURE_DASHBOARD, installExperienceFixture } from './experience-fixtures';
import { fulfillPublicMap } from '../scripts/review-maps.mjs';
import {installCityFixture,cityEvents} from './city-fixtures';

const tags = ['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa'];

/** Recorded source shapes at the fixture's clock, with the week's city event, the city API and the public basemap. */
async function feeds(page: Page) {
  const snapshots = await experienceSnapshots();
  cityEvents(snapshots.dogadanja);
  const app = await installExperienceFixture(page, snapshots);
  await installCityFixture(page);
  // The real local Worker need not carry a second regional PMTiles archive.
  await page.route('**/maps/**', route => fulfillPublicMap(route));
  return app;
}

async function axe(page: Page) {
  const result = await new AxeBuilder({ page }).withTags(tags).analyze();
  expect(result.violations.filter(v => v.impact === 'serious' || v.impact === 'critical').map(v => ({ id: v.id, targets: v.nodes.map(n => n.target) }))).toEqual([]);
}

async function noOverflow(page: Page) {
  const result = await page.evaluate(() => ({
    overflow: document.documentElement.scrollWidth - innerWidth,
    offenders: [...document.querySelectorAll<HTMLElement>('.ki *, main *')].filter(el => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.right > innerWidth + 1 && !el.closest('[hidden]');
    }).slice(0, 10).map(el => ({ tag: el.tagName, class: el.className, text: el.textContent?.slice(0, 60), width: el.getBoundingClientRect().width })),
  }));
  expect(result.overflow, JSON.stringify(result.offenders)).toBeLessThanOrEqual(1);
}

for (const scene of [
  { name: 'phone', width: 390, height: 844, theme: 'light', locale: 'hr', zoom: false },
  { name: 'small', width: 320, height: 568, theme: 'light', locale: 'hr', zoom: false },
  { name: 'landscape', width: 844, height: 390, theme: 'dark', locale: 'en', zoom: false },
  { name: 'tablet', width: 768, height: 1024, theme: 'light', locale: 'en', zoom: false },
  { name: 'desktop', width: 1440, height: 900, theme: 'dark', locale: 'hr', zoom: false },
  { name: 'text200', width: 390, height: 844, theme: 'dark', locale: 'en', zoom: true },
]) {
  test(`client: all five areas, ${scene.name}`, async ({ page }) => {
    await page.setViewportSize(scene);
    await page.addInitScript(({ theme, locale }) => {
      localStorage.setItem('vidikovac-theme', theme);
      localStorage.setItem('vidikovac-locale', locale);
    }, scene);
    const app = await feeds(page);
    await page.goto(FIXTURE_DASHBOARD);
    await appReady(page);
    await expect(page.locator('#layer-grad-sada')).toBeVisible();
    if (scene.zoom) await page.addStyleTag({ content: 'html { font-size: 200% !important; }' });
    // Sigurnost went with the rework (2026-12): the five areas are Sada, Karta and Još's three domains.
    for (const layer of ['grad-sada', 'u-pokretu', 'zrak-i-nebo', 'kultura', 'uprava-i-pravo']) {
      // A phone tab (Sada, Karta) or, at the desk, the wordmark's way home to Sada; the desk pair already shows
      // Karta beside Sada, so it needs no click; else Još and the domain's row.
      const shown = page.locator(`[data-testid=dash-view] .layer[data-layer="${layer}"]`);
      const direct = page.locator(`.ki-tab[data-layer="${layer}"]:visible, .ki-wordmark[data-layer="${layer}"]:visible`).first();
      if (await direct.count()) await direct.click();
      else if (!(await shown.count())) {
        await page.locator('[data-testid=tab-more]:visible, [data-testid=status-more]:visible').first().click();
        await page.getByTestId(`dir-${layer}`).click();
      }
      await expect(shown).toBeVisible();
      await page.waitForTimeout(180);
      await noOverflow(page);
      await axe(page);
      await page.screenshot({ path: `test-results/redesign/${scene.name}-${layer}.png` });
    }
    expect(app.forbidden).toEqual([]);
  });
}
