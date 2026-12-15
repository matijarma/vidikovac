import { expect, test, type Locator } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import type { ModuleSnapshot } from '../worker/feed/schema';
import { FIXTURE_NOW } from '../test/feed/fixture-contexts';
import { appReady, experienceSnapshots, fixtureUrl, installExperienceFixture } from './experience-fixtures';
import {
  coincidentTramSnapshot, denseTramSnapshot, HRELIC_RUN_SECONDS, HRELIC_STOPS, hrelicExtensionFixture,
  schemaSnapshot, TWO_TRAM_PATH_ROUTE, twoTramSnapshot,
} from './schema-fixtures';

test('the transport switch draws moving trams on the SVG diagram and restores the city map', async ({ page }) => {
  const snapshots = await experienceSnapshots();
  snapshots['zet-rt'] = schemaSnapshot(FIXTURE_NOW.getTime());
  const app = await installExperienceFixture(page, snapshots);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(fixtureUrl());
  await appReady(page);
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
  expect(app.forbidden).toEqual([]);
});

test('schema preference loads directly without the transport map, and lightweight mode does not fetch it', async ({ page }) => {
  const snapshots = await experienceSnapshots();
  snapshots['zet-rt'] = schemaSnapshot(FIXTURE_NOW.getTime());
  await installExperienceFixture(page, snapshots);
  await page.addInitScript(() => localStorage.setItem('kajima:map-mode:v1', 'schema'));
  const requested: string[] = [];
  page.on('request', req => requested.push(req.url()));
  await page.goto(fixtureUrl('', 'layer=u-pokretu&kind=route&id=6'));
  await expect(page.getByTestId('schema-vehicles')).toBeVisible();
  if (test.info().project.name === 'mobile') expect(requested.some(u => /maplibre-(entry|gl-worker)/.test(u))).toBe(false);
  requested.length = 0;
  await page.goto(fixtureUrl('lagano=1', 'layer=u-pokretu&kind=route&id=6'));
  await page.clock.runFor(3000);
  await expect(page.getByTestId('map-mode-toggle')).toBeHidden();
  await expect(page.getByTestId('schema-vehicles')).toHaveCount(0);
  expect(requested.some(u => /zet-schema\.json|schema-map-/.test(u))).toBe(false);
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
  await page.goto(fixtureUrl('', 'layer=u-pokretu'));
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
  await page.goto(fixtureUrl('', 'layer=u-pokretu'));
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

for (const route of ['8', '35'] as const) for (const outbound of [true, false]) {
  test(`line ${route} moves ${outbound ? 'towards' : 'away from'} Kamenarka on the Hrelić extension`, async ({ page }) => {
    const fixture = hrelicExtensionFixture(route, outbound);
    expect(fixture.night).toBe(route === '35');
    const app = await installExperienceFixture(page, await experienceSnapshots());
    // Stamp at first receipt, not before app startup. Return the same dated
    // plan on subsequent polls so a refresh cannot move the tram backwards.
    let extension: ModuleSnapshot | undefined;
    await page.route('**/api/data/zet-rt', (request) => request.fulfill({ json: extension ??= fixture.snapshot(app.now()) }));
    await page.addInitScript(() => localStorage.setItem('kajima:map-mode:v1', 'schema'));
    await page.goto(fixtureUrl('', 'layer=u-pokretu'));
    const diagram = page.getByTestId('schema-map');
    const canvas = page.getByTestId('schema-vehicles');
    const rails = page.getByTestId('schema-routes');
    await expect(diagram).toHaveAttribute('data-markers', '1');
    await expect(diagram).toHaveAttribute('data-labels', 'false');
    const vehicleList = diagram.getByTestId('vehicle-list');
    const accessibleTram = vehicleList.locator(`button[data-vehicle="vehicle:hrelic-${route}"]`);
    await expect(accessibleTram).toContainText(`smjer ${fixture.headsign}`);
    if (route === '35' && outbound) await expect(vehicleList.getByRole('button', { includeHidden: true })).toHaveCount(1);

    // Exactly one moving mark. Measure its actual ink, not frame counts or
    // image changes that could be caused by fading a stationary marker.
    const before = await singleMarkCentre(canvas);
    await page.clock.runFor(8_000);
    const after = await singleMarkCentre(canvas);
    const advance = (after.x - before.x) * fixture.course.x + (after.y - before.y) * fixture.course.y;
    expect(advance, 'the tram advances along the extension in its own direction').toBeGreaterThan(1);

    await canvas.focus();
    await page.keyboard.press('ArrowRight');
    const title = page.getByTestId('vehicle-title');
    await expect(title.locator('[data-kind=tram]')).toHaveText(route);
    await expect(diagram).toHaveAttribute('data-markers', '1');
    await expect(accessibleTram).toHaveAttribute('aria-pressed', 'true');
    await expect(title.locator('[data-kind=bus]')).toHaveCount(0);
    await expect(page.getByTestId('vehicle-direction')).toHaveText(`Smjer ${fixture.headsign}`);
    if (!outbound) return;

    await expect(page.getByTestId('vehicle-next-stop')).toContainText('Kamenarka');
    const arrivedAt = Date.parse(extension!.sourceUpdatedAt!) + (HRELIC_RUN_SECONDS + 4) * 1000;
    await page.clock.runFor(Math.max(200, arrivedAt - await page.evaluate(() => Date.now())));

    await page.getByTestId('transport-search').fill(route === '8' ? 'Hrelić' : route);
    await page.getByTestId('transport-results').locator(`[data-action=select-route][data-id="${route}"]`).click();
    const routeTitle = page.getByTestId('route-title');
    await expect(routeTitle.locator('[data-kind=tram]')).toHaveText(route);
    await expect(routeTitle).toContainText(route === '8' ? /Mihaljevac\s*[-–]\s*Hrelić/ : /Kvaternikov trg\s*[-–]\s*Hrelić/);
    const focus = page.getByTestId('line-focus');
    // The device's default is line focus on. Measure the paint change when
    // switching back on from the all-lines state, with the route still selected.
    await expect(focus).toHaveAttribute('aria-checked', 'true');
    await focus.click();
    await expect(focus).toHaveAttribute('aria-checked', 'false');
    const allLines = await rails.evaluate((c: HTMLCanvasElement) => c.toDataURL());
    await focus.click();
    await expect(focus).toHaveAttribute('aria-checked', 'true');
    await expect.poll(() => rails.evaluate((c: HTMLCanvasElement) => c.toDataURL())).not.toBe(allLines);

    await page.getByTestId('toggle-stops').click();
    const stops = page.getByTestId('route-stops');
    const names = await stops.getByRole('button').allTextContents();
    const extensionNames = [...new Set(names.map((name) => name.trim()).filter((name) => HRELIC_STOPS.some((s) => s === name)))];
    if (extensionNames[0] === 'Kamenarka') extensionNames.reverse();
    expect(extensionNames).toEqual([...HRELIC_STOPS]);
    await collectCanvasText(rails);
    await stops.getByRole('button', { name: /\bKamenarka$/ }).first().click();
    await expect(page.getByTestId('stop-title')).toHaveText('Kamenarka');
    // Fit the actual stop, not the vehicle: a tram still clamped at Zapruđe
    // must fail the proximity check even if the canvas draws it somewhere.
    await page.getByTestId('transport-detail').locator('[data-action=fit-selection]').click();
    await expect(diagram).toHaveAttribute('data-labels', 'true');
    await expect(diagram).toHaveAttribute('data-markers', '1');
    const isTerminal = ({ text }: { text: string }): boolean => /\bKamenarka\b/i.test(text);
    await expect.poll(async () => (await visibleCanvasText(rails)).some(isTerminal), {
      message: 'Kamenarka is painted inside the uncovered map',
    }).toBe(true);
    const mark = await singleMarkCentre(canvas);
    const words = await visibleCanvasText(rails);
    const terminal = words.find(isTerminal)!;
    expect(words.some(({ text, x, y }) => /Hrelić/i.test(text) && Math.abs(x - terminal.x) < 50
      && Math.abs(y - terminal.y) < 40), 'Hrelić is the destination branding at Kamenarka').toBe(true);
    expect(Math.abs(terminal.x - mark.x), 'the vehicle arrives at the terminal, not Zapruđe').toBeLessThan(30);
    expect(terminal.y - mark.y).toBeGreaterThan(0);
    expect(terminal.y - mark.y).toBeLessThan(55);
    for (const short of ['8', '35']) {
      expect(words.some(({ text, x, y }) => text === short && Math.abs(x - terminal.x) < 50
        && y > terminal.y && y - terminal.y < 65), `number ${short} is printed at the Kamenarka terminal`).toBe(true);
    }
    if (route === '35') {
      await page.getByTestId('transport-search').fill('101');
      await page.getByTestId('transport-results').locator('[data-action=select-route][data-id="101"]').click();
      const bus = page.getByTestId('route-vehicles').locator('button[data-id="vehicle:hrelic-bus"]');
      await expect(bus.locator('[data-kind=bus]')).toHaveText('101');
      await expect(bus.locator('[data-kind=tram]')).toHaveCount(0);
    }
    expect(app.forbidden).toEqual([]);
  });
}

/** Centre of the single painted mark, in CSS pixels. */
async function singleMarkCentre(canvas: Locator): Promise<{ x: number; y: number }> {
  return canvas.evaluate((c: HTMLCanvasElement) => {
    const rgba = c.getContext('2d')!.getImageData(0, 0, c.width, c.height).data;
    let sx = 0, sy = 0, weight = 0;
    for (let i = 3; i < rgba.length; i += 4) {
      const alpha = rgba[i]!;
      if (!alpha) continue;
      const pixel = (i - 3) / 4;
      sx += (pixel % c.width) * alpha;
      sy += Math.floor(pixel / c.width) * alpha;
      weight += alpha;
    }
    if (!weight) throw new Error('The extension vehicle layer has no painted mark');
    const rect = c.getBoundingClientRect();
    return { x: sx / weight * rect.width / c.width, y: sy / weight * rect.height / c.height };
  });
}

type TextCanvas = HTMLCanvasElement & { testText: { text: string; x: number; y: number }[] };

/** Observe text passed to the real canvas on its next paint; no app test hooks. */
async function collectCanvasText(canvas: Locator): Promise<void> {
  await canvas.evaluate((c: TextCanvas) => {
    const ctx = c.getContext('2d')!;
    const fillText = ctx.fillText.bind(ctx), clearRect = ctx.clearRect.bind(ctx);
    c.testText = [];
    ctx.clearRect = (...args) => { c.testText.length = 0; clearRect(...args); };
    ctx.fillText = (text, x, y, maxWidth) => {
      c.testText.push({ text, x, y });
      if (maxWidth === undefined) fillText(text, x, y);
      else fillText(text, x, y, maxWidth);
    };
  });
}

function visibleCanvasText(canvas: Locator): Promise<TextCanvas['testText']> {
  return canvas.evaluate((c: TextCanvas) => {
    const rect = c.getBoundingClientRect();
    const covered = parseFloat((c.closest<HTMLElement>('.schema-map')?.style.getPropertyValue('--schema-bottom-pad') || '0'));
    return c.testText.map(({ text, x, y }) => ({ text, x: x * rect.width / c.width, y: y * rect.height / c.height }))
      .filter(({ x, y }) => x > 0 && x < rect.width && y > 0 && y < rect.height - covered);
  });
}

for (const fallback of [false, true]) test(`overlapping trams open a dismissible chooser at maximum zoom (${fallback ? 'fallback' : 'native'})`, async ({ page }) => {
  const snapshots = await experienceSnapshots();
  snapshots['zet-rt'] = coincidentTramSnapshot(FIXTURE_NOW.getTime());
  await installExperienceFixture(page, snapshots);
  if (fallback) await page.addInitScript(() => { Reflect.deleteProperty(HTMLElement.prototype, 'popover'); });
  await page.addInitScript(() => localStorage.setItem('kajima:map-mode:v1', 'schema'));
  await page.goto(fixtureUrl('', 'layer=u-pokretu'));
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
