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
//   - Sada names the explicitly chosen boarding stop and its departures, and Karta is a list
//     with the one search field, never a map;
//   - nothing is asked of a session, a teaser or a sentence route.
import { expect, test, type Page } from '@playwright/test';
import { appReady, experienceSnapshots, FIXTURE_STOP, fixtureUrl, installExperienceFixture } from './experience-fixtures';

const FONT_REQUEST = /\.(woff2?|ttf|otf)(\?|$)|\/assets\/fonts-/;
const NETWORK_ARTEFACT = /zet-network\.json/;
const ROUTE_STOPS = /\/data\/zet-route-stops\.json/;
const MAP_ASSET = /maplibre|zet-schema|\.pmtiles(?:\?|$)/i;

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
    // Boarding needs an explicit origin; a fresh none-mode visit is covered by location.spec.ts.
    await page.addInitScript(stop => localStorage.setItem('kajima:location:v1', JSON.stringify({ version: 1, migrationComplete: true, choice: { mode: 'fixed', point: { lon: stop.lon, lat: stop.lat }, label: stop.name, stopId: stop.id } })), FIXTURE_STOP);
    await page.goto(fixtureUrl('lagano=1'));
    await appReady(page);
    await expect(page.locator('html')).toHaveAttribute('data-lagano', '1');
    await expect(page.getByTestId('sada-place')).toHaveCount(0);
    await expect(page.getByTestId('dash-view').getByRole('heading', { name: FIXTURE_STOP.name, exact: true })).toBeVisible();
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

test('lagano opens ordered tram and bus stops and a stop board without a map', async ({ page }) => {
  const urls = watchRequests(page);
  await installExperienceFixture(page, await experienceSnapshots(), {
    departures: (stopId, operator, now) => ({
      stopId, operator, stopName: 'Črnomerec', status: 'live', generatedAt: new Date(now).toISOString(),
      departures: [{ operator, tripId: 'fixture-trip', routeId: '6', routeName: '6', headsign: 'Sopot', at: new Date(now + 300_000).toISOString() }],
    }),
  });
  await page.goto(fixtureUrl('lagano=1'));
  await appReady(page);
  const tab = page.locator('.ki-tab[data-layer=u-pokretu]:visible');
  if (await tab.count()) await tab.first().click();
  const search = page.getByTestId('transport-search');
  await expect(search).toBeVisible();
  expect(urls.some((url) => ROUTE_STOPS.test(url))).toBe(false);
  const rows = page.getByTestId('route-stops').getByRole('button');
  for (const [line, second] of [['6', 'Sveti Duh'], ['109', 'Pliva']]) {
    await search.fill(line);
    await page.locator(`[role=option][data-action=select-route][data-id="${line}"]`).click();
    await expect(rows.nth(0)).toHaveText('Črnomerec');
    await expect(rows.nth(1)).toHaveText(second);
  }
  await rows.first().click();
  await expect(page.getByTestId('stop-title')).toHaveText('Črnomerec');
  await expect(page.getByTestId('arrival-rows')).toContainText('Sopot');
  expect(urls.filter((url) => ROUTE_STOPS.test(url))).toHaveLength(1);
  expect(urls.filter((url) => FONT_REQUEST.test(url) || NETWORK_ARTEFACT.test(url) || MAP_ASSET.test(url))).toEqual([]);
  await expect(page.locator('canvas')).toHaveCount(0);
});
