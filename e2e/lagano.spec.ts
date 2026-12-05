// F2: the lightweight promise, in a real browser (R-F3, R-L2, R-L4).
//
// docs/prijava/prijedlog-projekta.md §1.10 files a measurable lightweight mode;
// test/app/budget.test.ts measures its build graph. This spec watches the wire
// and the page of the app at / with `?lagano=1` (rework 2026-12: the public
// screen it once watched is gone), the way an old phone or a donated laptop
// would load it, at a phone's width and a desk's:
//
//   - no request for a font file or the fonts stylesheet, and no @font-face
//     that names a file (R-F3: the system stack is the typography; the local()
//     metric fallbacks in tokens.css download nothing);
//   - no request for the network artefact (R-L4);
//   - no <canvas> anywhere (R-L2);
//   - Sada still names its place and lists its departures, and Karta is a list
//     with the one search field, never a map;
//   - nothing is asked of a session, a teaser or a sentence route.
import { expect, test, type Page } from '@playwright/test';
import { appReady, experienceSnapshots, fixtureUrl, installExperienceFixture } from './experience-fixtures';

const FONT_REQUEST = /\.(woff2?|ttf|otf)(\?|$)|\/assets\/fonts-/;
const NETWORK_ARTEFACT = /zet-network\.json/;

/** Every request the page makes, by URL, from before the first navigation. */
function watchRequests(page: Page): string[] {
  const urls: string[] = [];
  page.on('request', (request) => urls.push(request.url()));
  return urls;
}

for (const viewport of [{ width: 390, height: 844 }, { width: 1440, height: 900 }]) {
  test(`the lightweight app at ${viewport.width} px (?lagano=1): no webfont, no network artefact, no canvas, and Sada and Karta still answer`, async ({ page }) => {
    await page.setViewportSize(viewport);
    const urls = watchRequests(page);
    const app = await installExperienceFixture(page, await experienceSnapshots());
    await page.goto(fixtureUrl('lagano=1'));
    await appReady(page);
    await expect(page.locator('html')).toHaveAttribute('data-lagano', '1');
    await expect(page.getByTestId('sada-place')).toHaveText('Trg bana J. Jelačića');
    await expect(page.getByTestId('day-departures')).not.toHaveAttribute('aria-busy', 'true');
    await expect(page.locator('[data-testid=day-departures] > li.sada-departure').first()).toBeVisible();

    // Karta: the phone's tab, or the desk's own half of the page; a list and its search, never a map.
    const tab = page.locator('.ki-tab[data-layer=u-pokretu]:visible');
    if (await tab.count()) await tab.first().click();
    await expect(page.getByTestId('transport-search')).toBeVisible();
    await expect(page.getByTestId('map-canvas')).toHaveCount(0);
    await page.waitForTimeout(1_000);

    expect(await page.locator('canvas').count(), 'no <canvas> anywhere on the lightweight path').toBe(0);
    expect(urls.filter((url) => FONT_REQUEST.test(url)), 'no font file and no fonts stylesheet').toEqual([]);
    const fontFaces = await page.evaluate(() => [...document.styleSheets].flatMap((sheet) => {
      try { return [...sheet.cssRules].filter((rule) => rule instanceof CSSFontFaceRule).map((rule) => rule.cssText); } catch { return []; }
    }));
    // tokens.css declares metric-matched local() fallbacks ("Manrope Fallback"); no face may name a file to fetch.
    expect(fontFaces.filter((rule) => /url\(/.test(rule)), 'no @font-face with a font file to download').toEqual([]);
    expect(urls.filter((url) => NETWORK_ARTEFACT.test(url)), 'no request for the network artefact').toEqual([]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
    expect(app.forbidden).toEqual([]);
  });
}
