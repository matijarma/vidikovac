import { expect, test, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { analyzeAtRest } from './axe-at-rest';
import { appReady, chooseFixtureStop, experienceSnapshots, FIXTURE_DASHBOARD, FIXTURE_STOP, fixtureUrl, installExperienceFixture } from './experience-fixtures';
import type { LayerId } from '../shared/layers';
import { FIXTURE_NOW } from '../test/feed/fixture-contexts';
import { DESKTOP_MIN_PX } from './lib';
import { outsidePhoneContent } from './geometry';

/** Every workspace the app keeps (rework 2026-12: the Sigurnost layer goes; DHMZ warnings and EMSC stay under Zrak i nebo). */
const LAYERS: LayerId[] = ['grad-sada', 'u-pokretu', 'zrak-i-nebo', 'uprava-i-pravo', 'kultura'];
/** The desk's pair (WP4 step 8): Sada's feed and Karta's map side by side, in this order. */
const DESK_PAIR: readonly LayerId[] = ['grad-sada', 'u-pokretu'];
/** Sada's rows at an explicitly chosen stop; the fixture's board gives them at FIXTURE_NOW. */
const SADA_DEPARTURES = '[data-testid=day-departures] > li.sada-departure';

/**
 * The phone's tab when the domain has one; otherwise the directory (Još in the
 * desk's status line, the tab bar's Još on the phone, D10), then the domain's
 * row or any other way in. A Sada tile also carries data-action=nav with a
 * selection, so the tab and the directory come first.
 */
async function openLayer(page: Page, layer: LayerId): Promise<void> {
  // The desk pair (WP4 chunk E) shows Sada and Karta side by side inside .ki-desk: either is already on the page.
  const shown = page.locator(`[data-testid="dash-view"] .layer[data-layer="${layer}"]`);
  const tab = page.locator(`.ki-tab[data-layer="${layer}"]:visible`).first();
  if (await tab.count()) {
    await tab.click();
  } else if (!(await shown.count())) {
    await page.locator('[data-testid="status-more"]:visible, [data-testid="tab-more"]:visible').first().click();
    await page.locator(`[data-testid="dir-${layer}"], [data-action="nav"][data-layer="${layer}"]:visible`).first().click();
  }
  await expect(shown).toBeVisible();
}

for (const viewport of [{ width: 390, height: 844 }, { width: 1440, height: 1000 }]) {
  test.describe(`Kaj ima? ${viewport.width}px`, () => {
    test.use({ viewport, locale: 'hr-HR' });

    test('every workspace is discoverable, not all of them as simultaneous columns, and the app asks nothing of a session', async ({ page }) => {
      const snapshots = await experienceSnapshots();
      const app = await installExperienceFixture(page, snapshots);
      await page.goto(FIXTURE_DASHBOARD);
      await appReady(page);
      await expect(page.getByTestId('now-rows').locator('[data-kind=event]').first()).toBeVisible();
      for (const layer of LAYERS) {
        await openLayer(page, layer);
        // The desk is the phone, wider (WP4 step 8): Sada or Karta opens the .ki-desk pair, Sada then Karta and
        // nothing else; every other domain, and every layer on the phone, is one workspace alone.
        if (viewport.width >= DESKTOP_MIN_PX && DESK_PAIR.includes(layer)) {
          const pair = page.locator('[data-testid="dash-view"] > .ki-desk > .layer');
          await expect.poll(() => pair.evaluateAll((els) => els.map((el) => el.getAttribute('data-layer'))), { message: `the desk pair holds Sada and Karta when ${layer} is open` })
            .toEqual([...DESK_PAIR]);
          await expect(page.locator('[data-testid="dash-view"] > .layer'), 'no workspace stands outside the pair').toHaveCount(0);
        } else {
          await expect(page.locator('[data-testid="dash-view"] > .layer'), `${layer} is the one workspace`).toHaveCount(1);
          await expect(page.locator('[data-testid="dash-view"] .ki-desk'), `no desk pair around ${layer}`).toHaveCount(0);
        }
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(viewport.width + 1);
        await expect(page.getByTestId('dash-view')).not.toContainText('[object Object]');
      }
      await expect(page.locator('canvas[data-testid="panorama"], [data-testid="meander-legend"]')).toHaveCount(0);
      // Nothing of a session is left in the shell (rework 2026-12), and no request went to a retired route.
      await expect(page.locator('[data-testid=session-label], [data-testid=share-city], [data-testid=safety-shortcut], [data-testid=session-ended]')).toHaveCount(0);
      expect(app.forbidden).toEqual([]);
    });

    test('Sada without an origin reads conditions then today’s programme, with no guessed boarding, time filters or date line', async ({ page }) => {
      const fixture = await installExperienceFixture(page, await experienceSnapshots());
      const boardingRequests: string[] = [];
      page.on('request', (request) => {
        if (new URL(request.url()).pathname === '/api/city/departures') boardingRequests.push(request.url());
      });
      await page.goto(FIXTURE_DASHBOARD);
      const sada = page.getByRole('region', { name: 'Sada', exact: true });
      await expect(page.getByRole('button', { name: 'Promijeni lokaciju: Cijeli grad' })).toBeVisible();
      const weather = sada.getByTestId('now-conditions').locator('[data-kind=weather]');
      await expect(weather).toContainText('DHMZ');
      await expect(weather.locator('time')).toHaveAttribute('datetime', /\d{4}-\d\d-\d\dT/);
      const today = sada.getByTestId('now-opportunities');
      await expect(today).toHaveAttribute('data-scope', 'city');
      await expect(today.getByTestId('now-rows').locator('[data-kind=event][data-source]').first().getByRole('link')).toBeVisible();
      await expect(today.getByRole('link', { name: 'Sva događanja' })).toBeVisible();
      const sections = sada.locator(':scope > [data-testid=now-conditions], :scope > [data-testid=now-opportunities]');
      expect(await sections.evaluateAll((els) => els.map((el) => el.getAttribute('data-testid')))).toEqual(['now-conditions', 'now-opportunities']);
      await expect(sada.locator('[data-testid=sada-place], [data-testid=sada-sentence], [data-testid=sada-map-band], [data-testid=nearby], [data-testid=day-departures]')).toHaveCount(0);
      await expect(sada.locator('[data-filter-key=tb-col], .day-clock, .day-date')).toHaveCount(0);
      await expect(page.getByTestId('dash-view')).not.toContainText(/Ovdje i sada|Što slijedi|Sada u gradu/);
      expect(boardingRequests, 'no request for a guessed boarding stop').toEqual([]);
      expect(fixture.forbidden, 'no request for a rotating sentence or a session').toEqual([]);
    });

    test('source outages never claim no warnings and retain usable navigation', async ({ page }) => {
      await installExperienceFixture(page, await experienceSnapshots('down'));
      await page.goto(FIXTURE_DASHBOARD);
      await appReady(page);
      // DHMZ's warnings live under Zrak i nebo (rework 2026-12: the Sigurnost layer goes).
      await openLayer(page, 'zrak-i-nebo');
      const surface = page.getByTestId('dash-view');
      await expect(surface).not.toContainText('Nema hitnih upozorenja');
      await expect(surface).not.toContainText('Nema upozorenja DHMZ-a za Zagreb.');
      await openLayer(page, 'kultura');
      await expect(page.getByTestId('dash-view')).toContainText(/nedostup|nepozn|ne odgovar|potvrđen/);
    });

    test('a stale expired warning never becomes a freshly confirmed all-clear', async ({ page }) => {
      const snapshots = await experienceSnapshots('empty');
      snapshots['dhmz-cap'].status = 'stale';
      snapshots['dhmz-cap'].items = [{
        id: 'expired-warning', module: 'dhmz-cap', kind: 'warning', tier: 'open',
        title: 'Ranije upozorenje', severity: 'moderate',
        at: new Date(FIXTURE_NOW.getTime() - 3_600_000).toISOString(),
        until: new Date(FIXTURE_NOW.getTime() - 60_000).toISOString(),
      }];
      await installExperienceFixture(page, snapshots);
      await page.goto(FIXTURE_DASHBOARD);
      await appReady(page);
      await openLayer(page, 'zrak-i-nebo');
      // With no warning in force Vrijeme folds the warnings section into "Više" (layers/zrak-i-nebo.ts); opened the way a
      // reader opens it, the section itself says its source is stale.
      await page.locator('[data-testid="dash-view"] details.wx-reference > summary').click();
      const warnings = page.locator('[data-testid="dash-view"] section:has(#wx-warnings-title)');
      await expect(warnings.locator('[data-status="stale"]:visible, .state[data-kind="stale"]:visible').first()).toBeVisible();
      await expect(page.getByTestId('dash-view')).not.toContainText('Nema hitnih upozorenja');
      await expect(page.getByTestId('dash-view')).not.toContainText('Nema upozorenja DHMZ-a za Zagreb.');
    });

    test('expanding the map changes its real size, keeps recovery visible, and retains the same canvas', async ({ page }) => {
      const phone = viewport.width < DESKTOP_MIN_PX;
      const fixture = await installExperienceFixture(page, await experienceSnapshots());
      await page.goto(FIXTURE_DASHBOARD);
      await openLayer(page, 'u-pokretu');
      const map = page.getByTestId('map-canvas');
      // Drawing: ready, or tiles-failed where the local server has no basemap tiles (the overlays still draw).
      await expect(map).toHaveAttribute('data-map-status', /^(ready|tiles-failed)$/, { timeout: 30_000 });
      const canvas = await map.locator('canvas').elementHandle();
      if (phone) {
        await page.locator('.t-sheet-toggle').click();
        await expect(page.getByTestId('transport-workspace')).toHaveAttribute('data-sheet', 'half');
      }
      // On the phone stage the canvas fills the stage and the sheet floats over its lower part, so the map a
      // person sees is the canvas above the sheet's top edge; on the desk the board column takes real width.
      const uncovered = async (): Promise<{ width: number; height: number; stage: number }> => {
        const box = (await map.boundingBox())!;
        const sheet = (await page.getByTestId('transport-sheet').boundingBox())!;
        return { width: box.width, height: Math.min(box.y + box.height, sheet.y) - box.y, stage: box.height };
      };
      const before = await uncovered();
      // The phone lowers its sheet to the peek (the full-map button went with the map menu, WP4); the desk's chevron
      // collapses the board into the page's map view.
      await page.locator('.t-sheet-toggle').click();
      if (phone) {
        await page.locator('.t-sheet-toggle').click();
        await expect(page.getByTestId('transport-workspace')).toHaveAttribute('data-sheet', 'peek');
      } else {
        await expect(page.locator('.ki')).toHaveAttribute('data-view', 'map');
      }
      if (phone) await expect.poll(async () => (await uncovered()).height).toBeGreaterThanOrEqual(before.height + 100);
      // The desk pair's board sits under the map (round 2, desktop F1): its map view folds the board to a strip, so
      // the map grows in height and keeps the column's width.
      else {
        await expect.poll(async () => (await uncovered()).height).toBeGreaterThan(before.height + 8);
        expect((await uncovered()).width).toBeGreaterThanOrEqual(before.width - 1);
      }
      expect(await canvas!.evaluate((el) => el === document.querySelector('[data-testid=map-canvas] canvas'))).toBe(true);
      // The shell stays: the status line with its wordmark above the map.
      await expect(page.getByTestId('status-line').locator('.ki-wordmark')).toBeVisible();
      expect(fixture.forbidden).toEqual([]);
    });
  });
}

test('phone overview fits the chosen stop’s departures into the first viewport and passes accessibility checks', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await chooseFixtureStop(page);
  await installExperienceFixture(page, await experienceSnapshots());
  await page.goto(FIXTURE_DASHBOARD);
  await expect(page.getByRole('heading', { name: FIXTURE_STOP.name, exact: true })).toBeVisible();
  const rows = page.locator(SADA_DEPARTURES);
  await expect(rows).toHaveCount(3);
  await expect.poll(() => outsidePhoneContent(rows), { message: 'all three departures fit above the tab bar without scrolling' }).toEqual([]);
  const results = await analyzeAtRest(page, () => new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze());
  expect(results.violations.filter((violation) => violation.impact === 'serious' || violation.impact === 'critical')).toEqual([]);
});

test('text zoom keeps the chosen stop, its departures and today’s programme without horizontal overflow', async ({ page }) => {
  const width = 1440;
  await page.setViewportSize({ width, height: 1000 });
  await chooseFixtureStop(page);
  await installExperienceFixture(page, await experienceSnapshots());
  await page.goto(FIXTURE_DASHBOARD);
  const sada = page.getByRole('region', { name: 'Sada', exact: true });
  for (const zoom of [100, 125, 200]) {
    await page.addStyleTag({ content: `html { font-size: ${zoom}% !important; }` });
    await expect(sada.getByRole('heading', { name: FIXTURE_STOP.name, exact: true })).toBeVisible();
    await expect(sada.locator(SADA_DEPARTURES).first()).toBeVisible();
    await expect(sada.getByTestId('now-rows').locator('[data-kind=event]').first()).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width + 1);
  }
});

test('without WebGL the transport search still opens a real stop and its routes', async ({ page }) => {
  // An exception in the page is the failure itself, not a silent no-op: the Sada band's half-built MapLibre v6 map
  // (no WebGL2) once threw from its teardown inside every render after Karta opened, so Enter on a stop did nothing.
  // Console errors ride along in the messages (a local server answers some city sources 503), never as the verdict.
  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];
  page.on('pageerror', (error) => { pageErrors.push(error.stack ?? String(error)); });
  page.on('console', (message) => { if (message.type() === 'error') consoleErrors.push(message.text()); });
  const uncaught = (step: string): string => `no uncaught error ${step}; console errors: ${consoleErrors.join(' | ') || 'none'}`;
  await page.setViewportSize({ width: 390, height: 844 });
  await page.addInitScript(() => {
    const original = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, type: string, ...args: unknown[]) {
      if (['webgl', 'webgl2', 'experimental-webgl'].includes(type)) return null;
      return Reflect.apply(original, this, [type, ...args]);
    } as typeof original;
  });
  await installExperienceFixture(page, await experienceSnapshots());
  // Explicit full mode exercises the in-workspace fallback. Automatic mode
  // would correctly choose the separate lightweight route list instead.
  await page.goto(fixtureUrl('lagano=0'));
  await openLayer(page, 'u-pokretu');
  await expect(page.getByTestId('map-canvas')).toHaveAttribute('data-map-status', 'unavailable', { timeout: 30_000 });
  await expect(page.getByTestId('map-status')).toContainText('Pretraga, linije i stajališta rade i bez karte.');
  expect(pageErrors, uncaught('opening Karta without WebGL')).toEqual([]);
  await page.getByTestId('transport-search').fill('Jela');
  const options = page.getByTestId('transport-results').getByRole('option');
  await expect(options.first()).toBeVisible();
  // One field over routes, stops, places and streets (WP4): the street stories of the Jelačić streets rank before the
  // stops here, so the keyboard walks down to the first stop and takes it, the way a person would.
  const stopIndex = await options.evaluateAll((els) => els.findIndex((el) => el.getAttribute('data-action') === 'select-stop'));
  expect(stopIndex, 'a stop is among the results').toBeGreaterThanOrEqual(0);
  for (let i = 0; i <= stopIndex; i++) await page.getByTestId('transport-search').press('ArrowDown');
  await page.getByTestId('transport-search').press('Enter');
  expect(pageErrors, uncaught('from the search to the stop')).toEqual([]);
  await expect(page.getByTestId('stop-title')).toContainText('Jela');
  await expect(page.getByTestId('stop-routes').locator('button').first()).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  expect(pageErrors, uncaught('on the stop')).toEqual([]);
});

test('printing selected civic metadata retains provenance even when its disclosure was closed', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'dark' });
  await installExperienceFixture(page, await experienceSnapshots());
  await page.goto(FIXTURE_DASHBOARD);
  await openLayer(page, 'uprava-i-pravo');
  await page.getByTestId('act-row').first().locator('button').click();
  await expect(page.getByTestId('civic-detail')).toBeVisible();
  const provenance = page.locator('details.provenance');
  expect(await provenance.getAttribute('open')).toBeNull();
  await page.evaluate(() => window.dispatchEvent(new Event('beforeprint')));
  await page.emulateMedia({ media: 'print', colorScheme: 'dark' });
  await expect(provenance.locator('li').first()).toBeVisible();
  await expect(page.locator('.ws-primary')).toBeHidden();
  await expect(page.getByTestId('civic-detail')).toBeVisible();
  expect(await page.getByTestId('civic-detail').evaluate((el) => getComputedStyle(el).color)).toBe('rgb(0, 0, 0)');
  expect(await page.getByTestId('civic-detail').locator('.kicker').evaluate((el) => getComputedStyle(el).color)).toBe('rgb(0, 0, 0)');
  await page.evaluate(() => window.dispatchEvent(new Event('afterprint')));
  expect(await provenance.getAttribute('open')).toBeNull();
});
