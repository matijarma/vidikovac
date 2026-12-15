// The frame refits to every box it is laid out in (lane p-map; the owner, 24
// Sep: toggling fullscreen on a desktop browser left part of Zagreb off the
// map). A viewport change stands in for fullscreen here -- headless Chromium
// has no window chrome to leave -- and sends the same resize the workspace's
// stage observer answers. At 1280 x 800, at 1920 x 1080 and back at
// 1280 x 800, the desktop pair keeps the stops around the chosen fixed point
// inside the Karta's canvas. The
// wall's own refits (the placed frame and the whole-city window) went with the
// public screen (rework 2026-12).
//
// Each position is projected from the map's own camera (data-center,
// data-zoom) onto its own box, in Web Mercator's 512 px tiles as MapLibre
// draws them. Local only: the feed is the recorded fixture, the basemap
// tiles answer "no tile".
import { expect, test, type Locator } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { isolateLocalNetwork } from './helpers';
import { appReady, chooseFixtureStop, experienceSnapshots, FIXTURE_DASHBOARD, FIXTURE_STOP, installExperienceFixture } from './experience-fixtures';
import { installCityFixture } from './city-fixtures';
import { departuresBoard, lastRunSnapshot, serviceDays } from './departures-fixture';
import { PHONE_PROBES } from './inventory';
import { routeTiles, sceneClock } from './accept/support';
import { FIXTURE_NOW } from '../test/feed/fixture-contexts';
import { inFrame } from '../app/src/map/frame';
import type { ScreenStop } from '../shared/stop-ref';

const root = resolve(import.meta.dirname, '..');
const STOPS = JSON.parse(readFileSync(resolve(root, 'app/public/data/stops.json'), 'utf8')) as ScreenStop[];
/** The 1 km frame at Trg, sampled within its inner 950 m as before (50 m of label rounding). */
const PROBE_RADIUS_M = 950;
const SMALL = { width: 1280, height: 800 };
const LARGE = { width: 1920, height: 1080 };
/** How long a refit may take after the viewport changes: the settle, a repaint, the jump. */
const REFIT_MS = 10_000;

interface Camera { lon: number; lat: number; zoom: number; width: number; height: number }

async function cameraOf(map: Locator): Promise<Camera | null> {
  return map.evaluate((el) => {
    const d = (el as HTMLElement).dataset;
    const [lon, lat] = (d.center ?? '').split(',').map(Number);
    const zoom = Number(d.zoom);
    return Number.isFinite(lon) && Number.isFinite(lat) && Number.isFinite(zoom) && el.clientWidth > 0
      ? { lon: lon!, lat: lat!, zoom, width: el.clientWidth, height: el.clientHeight } : null;
  });
}

/** A point on the canvas, in CSS px from its top left corner. */
function project(camera: Camera, point: { lon: number; lat: number }): { x: number; y: number } {
  const world = 512 * 2 ** camera.zoom;
  const x = (lon: number): number => ((lon + 180) / 360) * world;
  const y = (lat: number): number => ((1 - Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360)) / Math.PI) / 2) * world;
  return { x: camera.width / 2 + x(point.lon) - x(camera.lon), y: camera.height / 2 + y(point.lat) - y(camera.lat) };
}

/** The points of `points` that do not lie inside the canvas (a pixel's rounding of data-zoom allowed). */
function outside(camera: Camera, points: readonly { id: string; lon: number; lat: number }[]): string[] {
  return points.filter((p) => {
    const at = project(camera, p);
    return at.x < -2 || at.y < -2 || at.x > camera.width + 2 || at.y > camera.height + 2;
  }).map((p) => `${p.id} at ${Math.round(project(camera, p).x)},${Math.round(project(camera, p).y)} of ${camera.width}x${camera.height} (z${camera.zoom})`);
}

/** Polls until the camera is centred on the fixed stop, with every expected point inside the canvas. */
async function inside(map: Locator, points: readonly ScreenStop[], label: string, zoomFits: (zoom: number) => boolean): Promise<Camera> {
  await expect.poll(async () => {
    const camera = await cameraOf(map);
    if (!camera) return ['no camera yet'];
    if (Math.abs(camera.lon - FIXTURE_STOP.lon) > 1e-5 || Math.abs(camera.lat - FIXTURE_STOP.lat) > 1e-5) return [`camera not centred on the stop: ${camera.lon},${camera.lat}`];
    if (!zoomFits(camera.zoom)) return [`camera has not refitted: z${camera.zoom}`];
    return outside(camera, points);
  }, { timeout: REFIT_MS, message: `${label}: fixed-stop frame refits with every point inside the canvas` }).toEqual([]);
  return (await cameraOf(map))!;
}

test('the desktop pair keeps the Karta’s frame inside its canvas at 1280×800, 1920×1080 and back', async ({ page }) => {
  await page.setViewportSize(SMALL);
  await isolateLocalNetwork(page.context());
  const snapshots = await experienceSnapshots();
  const app = await installExperienceFixture(page, snapshots);
  const clock = sceneClock(FIXTURE_NOW.getTime());
  const vehicles = snapshots['zet-rt']?.items ?? [];
  const days = serviceDays(FIXTURE_NOW.getTime());
  await installCityFixture(page, FIXTURE_NOW.getTime(), {
    departures: (stopId) => departuresBoard({ now: clock.now(), stopId, vehicles }),
    lastRun: (stopId) => lastRunSnapshot(stopId, days),
  });
  await routeTiles(page);
  await chooseFixtureStop(page);
  await page.goto(FIXTURE_DASHBOARD);
  await appReady(page);
  const map = page.locator(`${PHONE_PROBES.desktopKarta} ${PHONE_PROBES.mapCanvas}`).first();
  await expect(map).toHaveAttribute('data-map-status', /^(ready|tiles-failed)$/, { timeout: 30_000 });
  const stops = STOPS.filter((stop) => inFrame(stop, { ...FIXTURE_STOP, radiusM: PROBE_RADIUS_M }));
  expect(stops.some((stop) => stop.name !== FIXTURE_STOP.name)).toBe(true);
  const small = await inside(map, stops, 'desk 1280x800', () => true);
  await page.setViewportSize(LARGE);
  const large = await inside(map, stops, 'desk 1920x1080', (zoom) => zoom > small.zoom);
  await page.setViewportSize(SMALL);
  await inside(map, stops, 'desk 1280x800 again', (zoom) => zoom < large.zoom);
  expect(app.forbidden).toEqual([]);
});
