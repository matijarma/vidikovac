// Browser-test fixtures only. The shipped app has no demo route or fake grant.
// Real parser snapshots are supplied through Playwright's request mocks so UI
// state tests are deterministic and never depend on upstream availability. The
// app at / needs no code and opens no socket (rework 2026-12): the page asks
// the public HTTP routes, and these answer them.
import type { Page } from '@playwright/test';
import type { ModuleId, ModuleSnapshot } from '../worker/feed/schema';
import { MODULE_IDS, MODULES } from '../worker/feed/registry';
import type { ScreenStop } from '../shared/stop-ref';
import { FIXTURE_CONTEXTS, FIXTURE_NOW } from '../test/feed/fixture-contexts';
import type { DepartureBoard } from '../shared/city/types';

export type FixtureState = 'ready' | 'empty' | 'down' | 'stale';

/** The fixtures' boarding stop, not the app's default location. */
export const FIXTURE_STOP: ScreenStop = {
  id: '106_1', name: 'Trg bana J. Jelačića', lon: 15.97726, lat: 45.81286,
  routes: ['6', '11', '12', '13', '14', '17'], district: 'gornji-grad-medvescak',
};

/** Explicitly choose the fixture stop before opening the app in tests that need boarding or a fixed map origin. */
export async function chooseFixtureStop(page: Page): Promise<void> {
  await page.addInitScript((stop) => localStorage.setItem('kajima:location:v1', JSON.stringify({
    version: 1, migrationComplete: true,
    choice: { mode: 'fixed', point: { lon: stop.lon, lat: stop.lat }, label: stop.name, stopId: stop.id },
  })), FIXTURE_STOP);
}
/** The on-duty pharmacy nearest FIXTURE_STOP as worker/hitno/ljekarne.ts writes it: its label and its address, either of which the footer may print. */
export const FIXTURE_PHARMACY_ADDRESSES: readonly string[] = Object.freeze(['Trg bana J. Jelačića 3', 'Trg bana Josipa Jelačića 3']);

export async function experienceSnapshots(state: FixtureState = 'ready'): Promise<Record<ModuleId, ModuleSnapshot>> {
  const result = {} as Record<ModuleId, ModuleSnapshot>;
  await Promise.all(MODULE_IDS.map(async (id) => {
    const parsed = await MODULES[id].fetcher(FIXTURE_CONTEXTS[id]);
    const snapshot: ModuleSnapshot = {
      ...parsed, status: state === 'down' ? 'down' : state === 'stale' ? 'stale' : 'live',
      ...(state === 'stale' ? { staleSince: FIXTURE_NOW.toISOString() } : {}),
      items: state === 'down' || state === 'empty' ? [] : parsed.items,
    };
    // Fixture vehicle reports were captured earlier than FIXTURE_NOW. Give all
    // test reports this test clock, without modifying any production source.
    if (id === 'zet-rt') {
      snapshot.sourceUpdatedAt = FIXTURE_NOW.toISOString();
      snapshot.items = snapshot.items.map((item) => item.id.startsWith('vehicle:')
        ? { ...item, at: FIXTURE_NOW.toISOString() } : item);
    }
    if (snapshot.sources) snapshot.sources = Object.fromEntries(Object.entries(snapshot.sources).map(([key, value]) => [
      key, {
        ...value,
        status: snapshot.status,
        ...(state === 'empty' || state === 'down' ? { itemCount: 0, ...(state === 'empty' ? { totalItems: 0 } : {}) } : {}),
      },
    ]));
    result[id] = snapshot;
  }));
  return result;
}

/** The wall's own requests beside the teaser (WP1): the place's departures and the header sentences. */
export interface WallFixtureOptions {
  /** The page's clock as the board should read it; the real clock when omitted. Pass the fake
   *  clock's instant (plus whatever the spec has fast-forwarded) when `page.clock` is installed. */
  now?: () => number;
}

/** Departures on the wall fixture's board: one every five minutes, so six fill the next half hour. */
export const WALL_BOARD_ROWS = 6;
const WALL_SLOT_MS = 300_000;
/** A plausible terminus per line of FIXTURE_STOP. Fixture data, not interface copy. */
const WALL_HEADSIGNS: Readonly<Record<string, string>> = { '6': 'Sopot', '11': 'Dubec', '12': 'Dubrava', '13': 'Žitnjak', '14': 'Zapruđe', '17': 'Borongaj' };

/**
 * FIXTURE_STOP's ZET board at `now`: WALL_BOARD_ROWS timetable departures on a
 * five-minute grid, the first at least a minute ahead and the last within 31
 * minutes. The trip ids are the grid slots, so a board fetched a minute later
 * names the same trips and the wall's rows keep their nodes. No trip id is a
 * tracked vehicle's, so every row is a grey timetable time. Any other stop
 * answers an empty live board, so a sibling platform never doubles a row.
 */
export function wallDepartures(now: number, stopId: string = FIXTURE_STOP.id, operator: DepartureBoard['operator'] = 'zet'): DepartureBoard {
  const base = { operator, stopId, status: 'live' as const, generatedAt: new Date(now).toISOString() };
  if (operator !== 'zet' || stopId !== FIXTURE_STOP.id) return { ...base, stopName: stopId, departures: [] };
  const first = Math.floor(now / WALL_SLOT_MS) + 1;
  const departures = Array.from({ length: WALL_BOARD_ROWS }, (_, i) => {
    const slot = first + i;
    const routeId = FIXTURE_STOP.routes[slot % FIXTURE_STOP.routes.length]!;
    return {
      operator, tripId: `wall-fixture-${slot}`, routeId, routeName: routeId,
      headsign: WALL_HEADSIGNS[routeId] ?? 'Črnomerec', at: new Date(slot * WALL_SLOT_MS + 60_000).toISOString(),
    };
  });
  return { ...base, stopName: FIXTURE_STOP.name, departures };
}

/**
 * Stubs the two requests the wall makes besides the teaser: `/api/city/departures`
 * answers wallDepartures at the page's clock, `/api/kiosk/sentences` answers no
 * model sentence, so the header shows the deterministic templates and no run
 * ever reaches Workers AI. Call it after installCityFixture when a spec uses
 * both: the route registered last answers.
 */
export async function installWallFixture(page: Page, options: WallFixtureOptions = {}): Promise<void> {
  const now = options.now ?? Date.now;
  await page.route((url) => url.pathname === '/api/city/departures', (route) => {
    const url = new URL(route.request().url());
    const operator = url.searchParams.get('operator') === 'hz' ? 'hz' : 'zet';
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(wallDepartures(now(), url.searchParams.get('stop') ?? '', operator)) });
  });
  await page.route((url) => url.pathname === '/api/kiosk/sentences', (route) => route.fulfill({
    status: 200, contentType: 'application/json', headers: { 'cache-control': 'private, no-store' },
    body: JSON.stringify({ generatedAt: new Date(now()).toISOString(), sentences: [] }),
  }));
}

/** What the fixture saw of the page: the feed modules it asked for, and any request to a route the app must not call. */
export interface FixtureApp {
  /** Every module id the page asked /api/data/ for, in order. */
  requests: string[];
  /** Requests to the retired session, teaser and sentence routes (/api/scan, /api/teaser, /api/kiosk/, /ws/): always empty. */
  forbidden: string[];
  /** The page's clock as the Node side knows it: FIXTURE_NOW plus the real time since the clock was installed (a spec that jumps the page's clock adds the jump itself). */
  now(): number;
}

/** A departures board for a stop at the page's time (the shape of worker/city/schedules.ts departuresFrom). */
export type FixtureDepartures = (stopId: string, operator: DepartureBoard['operator'], now: number) => DepartureBoard;

/** What the page's departures requests answer. */
export interface FixtureOptions {
  /**
   * What /api/city/departures answers, at the page's clock (FixtureApp.now): wallDepartures by default, so Sada's
   * departures block and a stop's sheet always have their rows at FIXTURE_NOW (a timetable row always exists, WP4
   * step 2) instead of a board the local server computes for the real clock. False leaves the request to the
   * server. A route a spec registers later (installCityFixture, installWallFixture) answers first, as Playwright's
   * last route does.
   */
  departures?: false | FixtureDepartures;
}

export async function installExperienceFixture(
  page: Page,
  snapshots: Record<ModuleId, ModuleSnapshot>,
  options: FixtureOptions = {},
): Promise<FixtureApp> {
  const now = FIXTURE_NOW.getTime();
  await page.clock.install({ time: now });
  const installedAt = Date.now();
  const pageNow = (): number => now + (Date.now() - installedAt);
  const requests: string[] = [];
  const forbidden: string[] = [];
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (/^\/(?:api\/(?:scan|teaser|kiosk\/|dev\/)|ws\/)/.test(url.pathname)) forbidden.push(`${request.method()} ${url.pathname}`);
  });
  page.on('websocket', (socket) => { forbidden.push(`WS ${new URL(socket.url()).pathname}`); });
  await page.route('**/api/data/**', async (route) => {
    const request = route.request();
    const id = new URL(request.url()).pathname.split('/').at(-1) as ModuleId;
    requests.push(id);
    // The data API is public: a request that carries a credential is one the app must not make.
    if (request.headers().authorization) forbidden.push(`authorization ${id}`);
    const snapshot = snapshots[id];
    await route.fulfill({
      status: snapshot ? 200 : 404, contentType: 'application/json',
      body: JSON.stringify(snapshot ?? { error: 'not-found' }),
    });
  });
  const departures = options.departures ?? ((stopId: string, operator: DepartureBoard['operator'], at: number) => wallDepartures(at, stopId, operator));
  if (departures) await page.route((url) => url.pathname === '/api/city/departures', (route) => {
    const url = new URL(route.request().url());
    const operator = url.searchParams.get('operator') === 'hz' ? 'hz' : 'zet';
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(departures(url.searchParams.get('stop') ?? '', operator, pageNow())) });
  });
  return { requests, forbidden, now: pageNow };
}

/** The app at / (rework 2026-12): no room, no ticket, nothing in the fragment. */
export const FIXTURE_DASHBOARD = '/';

/** The app with a query (`lagano=1`) and a fragment (`layer=u-pokretu&kind=route&id=6`), each optional. */
export function fixtureUrl(query = '', hash = ''): string {
  return `${FIXTURE_DASHBOARD}${query ? `?${query}` : ''}${hash ? `#${hash}` : ''}`;
}

/** Options of installKioskFeedFixture. */
export interface KioskFeedFixtureOptions {
  /** The instant the feed is stamped for: the page's fake clock (`page.clock.install({ time: now })`) in the wall scenes; the real clock when omitted. Drives both the shift of every recorded time and the teaser's `generatedAt`. */
  now?: number;
}

/** Deterministic feed content with a real clock (or the scene's `now`). No pairing/socket mocks:
 * use with a real local screen for presentation and display-state tests.
 * Resolves to the shifted snapshots, so a spec can read the zet-rt vehicles it serves
 * (e2e/departures-fixture.ts departuresBoard takes its tracked trip ids from them). */
export async function installKioskFeedFixture(page: Page, state: FixtureState = 'ready', options: KioskFeedFixtureOptions = {}): Promise<Record<ModuleId, ModuleSnapshot>> {
  const snapshots = await experienceSnapshots(state);
  const now = options.now ?? Date.now();
  const delta = now - FIXTURE_NOW.getTime();
  const shift = (value: string | undefined) => value ? new Date(Date.parse(value) + delta).toISOString() : undefined;
  for (const snapshot of Object.values(snapshots)) {
    snapshot.fetchedAt = shift(snapshot.fetchedAt)!;
    snapshot.sourceUpdatedAt = shift(snapshot.sourceUpdatedAt);
    snapshot.validUntil = shift(snapshot.validUntil);
    snapshot.items = snapshot.items.map(item => ({ ...item, at: shift(item.at), until: shift(item.until) }));
  }
  await page.route('**/api/data/**', route => {
    const id = new URL(route.request().url()).pathname.split('/').at(-1) as ModuleId;
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(snapshots[id]) });
  });
  return snapshots;
}

/**
 * The app has mounted and drawn its first view: the shell, its status line with the wordmark, and the workspace.
 * What a spec waited for as "the session joined" before the rework; the app is live from its first moment now.
 */
export async function appReady(page: Page): Promise<void> {
  await page.getByTestId('status-line').locator('.ki-wordmark').waitFor({ state: 'visible' });
  await page.getByTestId('dash-view').locator('section.layer').first().waitFor({ state: 'attached' });
}
