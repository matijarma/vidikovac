import { expect, test } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { FIXTURE_NOW } from '../test/feed/fixture-contexts';
import { experienceSnapshots, FIXTURE_DASHBOARD, installExperienceFixture } from './experience-fixtures';
import { APP_URL, provisionKiosk } from './helpers';
import { coincidentTramSnapshot, denseTramSnapshot, schemaSnapshot, TWO_TRAM_PATH_ROUTE, twoTramSnapshot } from './schema-fixtures';

test('the transport switch draws moving trams on the SVG diagram and restores the city map', async ({ page }) => {
  const snapshots = await experienceSnapshots();
  snapshots['zet-rt'] = schemaSnapshot(FIXTURE_NOW.getTime());
  await installExperienceFixture(page, snapshots);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(FIXTURE_DASHBOARD);
  await page.locator('[data-action=nav][data-layer=u-pokretu]:visible').first().click();
  // Every vehicle is drawn at once (WP4): no group to pick. The switch sits in the sheet's head [O-72], in reach at
  // every detent, so the phone lowers its sheet to the peek to leave the diagram the stage.
  if(test.info().project.name==='mobile'){
    for(let i=0;i<3&&await page.getByTestId('transport-workspace').getAttribute('data-sheet')!=='peek';i++)
      await page.locator('[data-action=toggle-sheet]').click();
  }
  const toggle = page.getByTestId('map-mode-toggle');
  await expect(toggle).toBeVisible();
  await expect(toggle).toHaveText('Shema');
  await toggle.click();
  await expect(toggle).toHaveAttribute('data-mode', 'schema');
  await expect(toggle).toHaveText('Karta');
  const canvas = page.getByTestId('schema-vehicles');
  await expect(canvas).toBeVisible();
  await expect(page.getByTestId('map-canvas')).toHaveAttribute('data-map-status', 'ready');
  // Geometry readiness is not feed readiness. The built app can load the
  // diagram before its HTTP fixture arrives; an empty renderer correctly
  // parks after eight unchanged frames. Measure only once evidence exists.
  await expect(page.locator('.schema-map [data-testid=vehicle-list] button')).toHaveCount(1);
  await page.clock.runFor(1000);
  const before = await canvas.evaluate(c => ({ frames: Number(c.dataset.frames ?? 0), pixels: (c as HTMLCanvasElement).toDataURL() }));
  await page.clock.runFor(1500);
  const after = await canvas.evaluate(c => ({ frames: Number(c.dataset.frames ?? 0), pixels: (c as HTMLCanvasElement).toDataURL() }));
  expect(after.frames).toBeGreaterThan(before.frames);
  expect(after.pixels).not.toBe(before.pixels);
  expect(await page.evaluate(() => localStorage.getItem('kajima:map-mode:v1'))).toBe('schema');
  await expect(page.locator('.transport-map .maplibregl-canvas')).toHaveCount(0);
  const diagram = page.getByTestId('schema-map');
  await expect(diagram).toHaveAttribute('data-labels', 'false');
  const rect = (await canvas.boundingBox())!;
  if (test.info().project.name === 'mobile') {
    // Two fingers through Chromium's actual touch pipeline, not synthetic
    // canvas handlers. Stay above the phone sheet.
    const cdp = await page.context().newCDPSession(page);
    const cx = rect.x + rect.width / 2, y = rect.y + 240;
    const pair = (radius: number) => [{ id: 0, x: cx - radius, y }, { id: 1, x: cx + radius, y }];
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: pair(18) });
    for (const radius of [35, 60, 90, 120, 145]) {
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: pair(radius) });
    }
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await cdp.detach();
  } else {
    await page.mouse.move(rect.x + rect.width / 2, rect.y + rect.height / 2);
    await page.mouse.wheel(0, -1000);
  }
  await expect(diagram).toHaveAttribute('data-labels', 'true');
  await canvas.focus();
  await page.keyboard.press('0');
  await expect(diagram).toHaveAttribute('data-labels', 'false');
  await canvas.focus();
  await page.keyboard.press('ArrowRight');
  await expect(page.getByTestId('transport-detail')).toContainText('6');
  await expect(page.locator('.schema-map [role=dialog]')).toHaveCount(0);
  await toggle.click();
  await expect(toggle).toHaveAttribute('data-mode', 'map');
  await expect(canvas).toHaveCount(0);
  await expect(page.locator('.transport-map .maplibregl-canvas')).toHaveCount(1);
  expect(errors).toEqual([]);
});

test('schema preference loads directly without the transport map, and lightweight mode does not fetch it', async ({ page }) => {
  const snapshots = await experienceSnapshots();
  snapshots['zet-rt'] = schemaSnapshot(FIXTURE_NOW.getTime());
  await installExperienceFixture(page, snapshots);
  await page.addInitScript(() => localStorage.setItem('kajima:map-mode:v1', 'schema'));
  const requested: string[] = [];
  page.on('request', req => requested.push(req.url()));
  await page.goto(FIXTURE_DASHBOARD.replace('#', '#layer=u-pokretu&kind=route&id=6&'));
  await expect(page.getByTestId('schema-vehicles')).toBeVisible();
  if (test.info().project.name === 'mobile') expect(requested.some(u => /maplibre-(entry|gl-worker)/.test(u))).toBe(false);
  requested.length = 0;
  await page.goto(FIXTURE_DASHBOARD.replace('/d/', '/d/?lagano=1').replace('#', '#layer=u-pokretu&kind=route&id=6&'));
  await page.clock.runFor(3000);
  await expect(page.getByTestId('map-mode-toggle')).toBeHidden();
  await expect(page.getByTestId('schema-vehicles')).toHaveCount(0);
  expect(requested.some(u => /zet-schema\.json|schema-map-/.test(u))).toBe(false);
});

test('a kiosk keeps the schema setting through provisioning URL cleanup', async ({ page, request }) => {
  const requested: string[] = [];
  page.on('request', req => requested.push(req.url()));
  await page.route('**/api/teaser', route => route.fulfill({
    status: 200, contentType: 'application/json', body: JSON.stringify({ modules: [schemaSnapshot(Date.now())] }),
  }));
  const { kioskUrl } = await provisionKiosk(request, APP_URL, { stopId: '106_1' });
  const url = new URL(kioskUrl);
  url.searchParams.set('prikaz', 'shema');
  await page.goto(url.href);
  await expect(page.getByTestId('schema-vehicles')).toBeVisible();
  await expect(page.getByTestId('kiosk-map')).toHaveAttribute('data-map-status', 'ready');
  // A wall's schema is the whole network without zoom [O-72], and it names that network: the
  // artwork's own names at the walk-up tier, as many as the collision pass has room for
  // (terminals, then the stops the most lines call at). A handheld frames its stop and names it.
  await expect(page.getByTestId('schema-map')).toHaveAttribute('data-labels', 'true');
  await expect.poll(async () => Number(await page.getByTestId('schema-map').getAttribute('data-names'))).toBeGreaterThan(0);
  expect(new URL(page.url()).searchParams.get('prikaz')).toBe('shema');
  expect(new URL(page.url()).hash).toBe('');
  expect(requested.some(u => /maplibre-(entry|gl-worker)/.test(u))).toBe(false);
});

test('the diagram paints compact trams, names that give way and come back, and terminal chips', async ({ page }) => {
  const snapshots = await experienceSnapshots();
  // Both trams on the diagram: the placer puts a tram on the schema line its
  // own route names (shared/motion/schema.ts), so the pair reports the path's
  // own line rather than the city map's two different numbers.
  snapshots['zet-rt'] = twoTramSnapshot(FIXTURE_NOW.getTime(), [TWO_TRAM_PATH_ROUTE, TWO_TRAM_PATH_ROUTE]);
  await installExperienceFixture(page, snapshots);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(() => localStorage.setItem('kajima:map-mode:v1', 'schema'));
  await page.goto(FIXTURE_DASHBOARD.replace('#', '#layer=u-pokretu&'));
  const canvas = page.getByTestId('schema-vehicles');
  const diagram = page.getByTestId('schema-map');
  await expect(canvas).toBeVisible();
  await expect(page.locator('.schema-map [data-testid=vehicle-list] button')).toHaveCount(2);
  await page.clock.runFor(1000);

  // At the whole-network fit the diagram is below the scale a name can be
  // read at, so nothing is lettered: F4's pass draws none rather than all.
  await expect(diagram).toHaveAttribute('data-labels', 'false');
  await expect(diagram).toHaveAttribute('data-names', '0');
  await expect(diagram).toHaveAttribute('data-chips', '0');

  // Past the threshold, and on the pair: picking the line and then one of its
  // trams in the sheet centres the diagram on that tram at no less than the
  // scale a name is readable at (schema-map.ts fit('selection')), so the
  // zooms below keep both marks under the middle of the canvas.
  await page.getByTestId('transport-search').fill(TWO_TRAM_PATH_ROUTE);
  await page.locator(`[data-action=select-route][data-id="${TWO_TRAM_PATH_ROUTE}"]`).first().click();
  await page.locator('[data-testid=route-vehicles] button').first().click();
  await page.clock.runFor(200);
  await expect(diagram).toHaveAttribute('data-labels', 'true');
  const near = await count(page, 'names');
  expect(near, 'names begin at LABEL_MIN_PX_PER_UNIT').toBeGreaterThan(0);
  expect(await count(page, 'chips'), 'a terminal in frame ends in numbered chips').toBeGreaterThan(0);

  await expect(diagram).toHaveAttribute('data-marker-style', 'compact');
  await expect(diagram).toHaveAttribute('data-markers', '2');
  await expect(diagram).not.toHaveAttribute('data-pills');

  // Deeper in, the pass lets more names through: one skipped for want of room
  // comes back on zoom-in, which is the whole point of F4's collision pass
  // replacing the old all-or-nothing threshold.
  await canvas.focus();
  for (let i = 0; i < 5; i++) await page.keyboard.press('+');
  await page.clock.runFor(200);
  // Polled: the zoom steps repaint the static layer on their own schedule,
  // and the count is only settled once the last of them has been painted.
  await expect.poll(() => count(page, 'names'), { timeout: 15_000 }).toBeGreaterThan(near);
  await expect(diagram).toHaveAttribute('data-markers', '2');
  expect(errors).toEqual([]);
});

/** One of the schema's counted attributes as a number. */
async function count(page: import('@playwright/test').Page, name: 'names' | 'chips'): Promise<number> {
  return Number((await page.getByTestId('schema-map').getAttribute(`data-${name}`)) ?? '-1');
}

test('dense schema keeps all 180 vehicles at full-network fit', async ({ page }) => {
  const snapshots = await experienceSnapshots();
  snapshots['zet-rt'] = denseTramSnapshot(FIXTURE_NOW.getTime());
  expect(snapshots['zet-rt'].items).toHaveLength(180);
  await installExperienceFixture(page, snapshots);
  await page.addInitScript(() => localStorage.setItem('kajima:map-mode:v1', 'schema'));
  await page.goto(FIXTURE_DASHBOARD.replace('#', '#layer=u-pokretu&'));
  const diagram = page.getByTestId('schema-map');
  await expect(diagram).toHaveAttribute('data-markers', '180');
  await expect(diagram.locator('[data-testid=vehicle-list] button')).toHaveCount(180);
  const pixels = await page.getByTestId('schema-vehicles').evaluate((canvas: HTMLCanvasElement) => {
    const data = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height).data;
    let ink = 0;
    for (let i = 3; i < data.length; i += 4) if (data[i]) ink++;
    return ink;
  });
  expect(pixels).toBeGreaterThan(180 * 10);
  await page.getByTestId('schema-vehicles').focus();
  await page.keyboard.press('ArrowRight');
  await expect(page.getByTestId('transport-detail')).toBeVisible();
});

for (const fallback of [false, true]) test(`overlapping trams open a dismissible chooser at maximum zoom (${fallback ? 'fallback' : 'native'})`, async ({ page }) => {
  const snapshots = await experienceSnapshots();
  snapshots['zet-rt'] = coincidentTramSnapshot(FIXTURE_NOW.getTime());
  await installExperienceFixture(page, snapshots);
  if (fallback) await page.addInitScript(() => { Reflect.deleteProperty(HTMLElement.prototype, 'popover'); });
  await page.addInitScript(() => localStorage.setItem('kajima:map-mode:v1', 'schema'));
  await page.goto(FIXTURE_DASHBOARD.replace('#', '#layer=u-pokretu&'));
  const canvas = page.getByTestId('schema-vehicles'), diagram = page.getByTestId('schema-map');
  await expect(diagram).toHaveAttribute('data-markers', '2');
  if (test.info().project.name === 'mobile') {
    for (let i = 0; i < 3 && await page.getByTestId('transport-workspace').getAttribute('data-sheet') !== 'peek'; i++)
      await page.locator('[data-action=toggle-sheet]').click();
  }
  // The route sheet fits its chosen tram into the uncovered map area.
  await page.getByTestId('transport-search').fill(TWO_TRAM_PATH_ROUTE);
  await page.locator(`[data-action=select-route][data-id="${TWO_TRAM_PATH_ROUTE}"]`).first().click();
  await page.locator('[data-testid=route-vehicles] button').first().click();
  await expect(page.getByTestId('transport-detail')).toContainText('6');
  await canvas.focus();
  for (let i = 0; i < 10; i++) await page.keyboard.press('+');
  await page.clock.runFor(200);
  // Locate painted pixels on the vehicle layer itself, without a production
  // test hook or using the larger static stop symbols beneath it.
  const point = await canvas.evaluate((c: HTMLCanvasElement) => {
    const ctx = c.getContext('2d')!, pixels = ctx.getImageData(0, 0, c.width, c.height).data;
    let sx = 0, sy = 0, n = 0;
    for (let y = 0; y < c.height; y++) for (let x = 0; x < c.width; x++) if (pixels[(y * c.width + x) * 4 + 3]) { sx += x; sy += y; n++; }
    const rect = c.getBoundingClientRect();
    return { x: rect.x + sx / n * rect.width / c.width, y: rect.y + sy / n * rect.height / c.height };
  });
  await page.mouse.click(point.x, point.y);
  const chooser = page.getByTestId('schema-chooser');
  await expect(chooser).toBeVisible();
  await expect(page.locator('body > [data-testid=schema-chooser]')).toHaveCount(1);
  await expect(chooser.locator('button[data-vehicle]')).toHaveCount(2);
  await expect(chooser.locator('button[data-vehicle]').first()).toBeFocused();
  // A real dashboard poll reparents the map. It must neither dismiss this
  // choice nor move focus out of it while the reader decides.
  await page.clock.runFor(31_000);
  await expect(chooser).toBeVisible();
  await expect(chooser.locator('button[data-vehicle]').first()).toBeFocused();
  const audit = await new AxeBuilder({ page }).include('[data-testid=schema-chooser]').withTags(['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa']).analyze();
  expect(audit.violations).toEqual([]);
  await page.screenshot({ path: test.info().outputPath('schema-chooser.png') });
  await page.keyboard.press('Escape');
  await expect(chooser).toBeHidden();
  await expect(canvas).toBeFocused();
  await expect(page.getByTestId('transport-detail')).toContainText('6');
  await page.clock.runFor(400);
  await page.mouse.click(point.x, point.y);
  await chooser.locator('button[data-vehicle]').last().click();
  await expect(chooser).toBeHidden();
  await expect(page.getByTestId('transport-detail')).toContainText('6');
});
