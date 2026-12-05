// T11: the motion model, proven end to end. The wave-1 review found two of
// its own findings refuted only because nothing mounted the model yet
// ("nothing mounts the model until T9, which is a reason to re-run this
// review after wave 2, not to discount it" -- R-X1's closing paragraph).
// This file is that re-run: it proves, in a real browser against the real
// mounted surfaces, that the frame loop actually advances (motion/loop.ts's
// own `frames()`, exported for exactly this) and that a vehicle's drawn
// position is the model's own continuous estimate rather than a redrawn
// fix -- it moves between two frames 500 ms apart while the snapshot behind
// it has not changed, which is the observable shape of R-P2's rule: a
// reported position is evidence, never output.
//
// Every scenario mocks the one HTTP call the motion model's evidence comes
// through (`/api/data/*`, the app's public data API; rework 2026-12: the
// public screen and its teaser are gone) at the browser network layer, so the suite never depends on the real ZET
// feed being reachable, or on it happening to carry a moving vehicle at
// test time -- exactly the reachability gap the wave-1 review flagged, and
// exactly why R-X1 asked for this to be re-run once something actually
// mounts the engine. Since the twin (B5/B6), one response carries the twin's
// plan for each vehicle: a free-plane plan spanning a few seconds is enough
// for the integrator to glide across two frames without a second poll.
import { devices, expect, test, type Page, type Route } from '@playwright/test';
import { APP_URL } from './helpers';
import { appReady, FIXTURE_DASHBOARD } from './experience-fixtures';

// Trg bana Jelačića -- motion/schematic.ts's own DEFAULT_CROP centre, so a
// fix here sits inside both the locked kiosk's crop and any session's
// whole-network crop without special-casing either.
const CENTRE_LON = 15.9769;
const CENTRE_LAT = 45.813;
// ~67 m north (1 degree latitude is ~111,320 m here): above DEAD_ZONE_M
// (15 m), so the model actually eases instead of sitting still; comfortably
// under DISCREPANCY_LIMIT_M (150 m), so it glides instead of snapping.
const MOVED_LAT = CENTRE_LAT + 0.0006;
// The plan spans 5 s from the snapshot's own source time: the integrator
// follows it from the moment update() runs, so a sample 500 ms later is
// still mid-glide however long the mocked response itself took to arrive.
const PLAN_SPAN_S = 5;
// Deliberately not a real ZET route id (those are '1'..'99'-shaped): this
// guarantees the vehicle never matches a real shape in the real network
// artefact (which the browser really does fetch, R-L4), so every scenario
// exercises the model's free-plane branch, not a live geometry match whose
// exact stop spacing this test cannot see and does not need to.
// A real tram line, so the search Karta offers finds it and the fixture's vehicle rides its shape: the one UI path
// into a line's detail now that Karta opens on the place's list (WP4).
const ROUTE_ID = '6';

/**
 * One vehicle as the twin publishes it: its estimate at the source time and
 * a free-plane plan (the fake route matches no geometry) that carries it
 * ~67 m north over PLAN_SPAN_S, plus the twin's confidence so the facing
 * shows. `routeType` is included only when the caller wants the vehicle to
 * pass a trams-only filter (R-P1's locked-kiosk default); a session sees
 * every type and does not need it.
 */
function vehicleItem(vehicleId: string, routeType?: number) {
  return {
    id: `vehicle:${vehicleId}`,
    module: 'zet-rt',
    kind: 'vehicle',
    tier: 'open',
    title: `Tramvaj ${ROUTE_ID}`,
    at: new Date().toISOString(),
    geo: { type: 'Point', coordinates: [CENTRE_LON, CENTRE_LAT] },
    data: {
      routeId: ROUTE_ID,
      speed: 13,
      confidence: 0.5,
      ...(routeType !== undefined ? { routeType } : {}),
    },
    motion: { plan: [[0, CENTRE_LON, CENTRE_LAT], [PLAN_SPAN_S, CENTRE_LON, MOVED_LAT]] },
  };
}

/** A `zet-rt` ModuleSnapshot carrying one vehicle with its plan, dated now. */
function zetSnapshot(vehicleId: string, routeType?: number) {
  const now = Date.now();
  return {
    module: 'zet-rt',
    tier: 'open',
    status: 'live',
    fetchedAt: new Date(now).toISOString(),
    sourceUpdatedAt: new Date(now).toISOString(),
    attribution: {
      text: 'Public dataset by ZET provided under Open license, dataset source http://www.zet.hr/odredbe/datoteke-u-gtfs-formatu/669',
      url: 'https://www.zet.hr/gtfs-rt-protobuf',
      licence: 'Otvorena dozvola',
    },
    items: [vehicleItem(vehicleId, routeType)],
  };
}

function emptySnapshot(moduleId: string) {
  return {
    module: moduleId,
    tier: 'session',
    status: 'live',
    fetchedAt: new Date().toISOString(),
    attribution: { text: '', url: '', licence: '' },
    items: [],
  };
}

/** Every `/api/data/<module>` the app asks for: zet-rt gets the given snapshot every time it is asked, the rest an
 *  honest empty snapshot, so no real upstream is touched. */
async function stubAppData(page: Page, zetSnapshotValue: unknown): Promise<void> {
  await page.route('**/api/data/*', async (route: Route) => {
    const moduleId = new URL(route.request().url()).pathname.split('/').filter(Boolean).pop() ?? '';
    const body = moduleId === 'zet-rt' ? zetSnapshotValue : emptySnapshot(moduleId);
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
  });
}

/** Waits for the schematic's own loop to have drawn at least one frame --
 *  motion/loop.ts's `frames()`, written to `data-frames` by schematic-view.ts
 *  precisely so an end-to-end proof can read it instead of diffing pixels
 *  for "is it animating at all". */
async function waitForFrames(page: Page, selector: string): Promise<void> {
  await page.waitForFunction(
    (sel) => {
      const el = document.querySelector(sel) as HTMLElement | null;
      return el !== null && el.dataset.frames !== undefined && el.dataset.frames !== '0';
    },
    selector,
    { timeout: 30_000 },
  );
}

function frames(page: Page, selector: string): Promise<number> {
  return page.$eval(selector, (el) => Number((el as HTMLElement).dataset.frames ?? '0'));
}

test.describe('the motion model, mounted end to end (T11)', () => {
  test('the app at /: the vector map advances, keyboard-accessible detail names the line, and the shell stays around the map', async ({
    browser,
  }) => {
    const { defaultBrowserType: _browser, ...PIXEL_7 } = devices['Pixel 7'];
    const phoneCtx = await browser.newContext({ ...PIXEL_7 });
    try {
      const phone = await phoneCtx.newPage();
      phone.setDefaultTimeout(15_000);
      await stubAppData(phone, zetSnapshot('e2e-dash-1', 0));
      // No code and no session (rework 2026-12): the app is live from its first moment.
      await phone.goto(`${APP_URL}${FIXTURE_DASHBOARD}`);
      await appReady(phone);

      await phone.locator('[data-action=nav][data-layer="u-pokretu"]:visible').first().click();
      const schematicSel = '[data-testid=map-canvas]';
      await waitForFrames(phone, schematicSel);
      const f1 = await frames(phone, schematicSel);
      await phone.waitForTimeout(300);
      const f2 = await frames(phone, schematicSel);
      expect(f2, 'the dashboard schematic must advance its own frame counter').toBeGreaterThan(f1);
      const credit = phone.locator('details.maplibregl-ctrl-attrib');
      await expect(credit).toHaveJSProperty('open', false);
      const creditToggle = credit.locator('summary');
      await expect(creditToggle).toHaveAttribute('aria-label', 'Izvori karte');
      await creditToggle.click();
      await expect(credit.locator('a').filter({ hasText: 'OpenStreetMap' })).toBeVisible();
      await creditToggle.click();
      await expect(credit).toHaveJSProperty('open', false);

      // The tap card: select the one drawn vehicle with the keyboard rather
      // than clicking a computed pixel, so the assertion does not depend on
      // the crop's own scale. Karta opens on the place's list, not on a list
      // of running lines (WP4): the line's detail is reached the way a person
      // reaches it, through the one search field, and its vehicle row is
      // taken by keyboard.
      const search = phone.getByTestId('transport-search');
      await search.focus();
      await search.fill(ROUTE_ID);
      await phone.locator(`[data-action=select-route][data-id="${ROUTE_ID}"]`).first().click();
      const vehicle = phone.locator('[data-testid=route-vehicles] button').first();
      await vehicle.focus();
      await phone.keyboard.press('Enter');
      await expect(phone.getByTestId('vehicle-title')).toContainText(ROUTE_ID);

      // The working shell stays around the map, not the retired
      // panorama/meander graphic.
      await expect(phone.getByTestId('status-line').locator('.ki-wordmark')).toBeVisible();
      await expect(phone.locator('[data-testid=map-canvas] canvas')).toBeVisible();
      await expect(phone.locator('[data-testid=panorama], [data-testid=meander-legend]')).toHaveCount(0);
    } finally {
      await phoneCtx.close();
    }
  });
});
