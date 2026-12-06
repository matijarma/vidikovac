// /statistika/ v2, the public transit report, against fixture answers
// (statistika-v2-fixtures.ts: kernel-made passenger-wait summaries, contract-
// shaped catalogue, rows, today so far and departures). Scenarios: ready,
// collecting, the first day of measurement (status card, today first, no empty
// tables), unavailable, insufficient, incompatible epochs, no private
// identifiers, rapid filter changes answered in reverse order, keyboard submit
// on a desk and through the phone's filter summary, the sticky desk column,
// today's refresh and stale state, phone and lagano, expired forecasts and
// timetable labels, the framed view inside /prijava/, and the local Worker end
// to end (its real catalogue, report, today, next-departures and usage routes,
// no fixtures). With SV_SCREENS_DIR set, a block writes fixture review
// screenshots there (phone, desk, wall; light, dark); SV_TODAY_SCREENS_DIR
// does the same for the today states; with SV_LOCAL_SCREENS_DIR set, another
// writes them against the local Worker.
import AxeBuilder from '@axe-core/playwright';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { devices, expect, test, type Page, type Route } from '@playwright/test';
import { publicArrivalsProblems } from '../shared/statistika-v2';
import {
  COLLECTING_SINCE_MS,
  DAY_ONE_SINCE_MS,
  DEFAULT_PLATFORM,
  FIXTURE_TODAY,
  READY_SINCE_MS,
  arrivalsFixture,
  catalogueFixture,
  reportFixture,
  todayFixture,
  usageV2Fixture,
  type ArrivalsShape,
  type CatalogueShape,
  type FixtureQuery,
  type ReportShape,
  type TodayOptions,
  type TodayShape,
} from './statistika-v2-fixtures';

interface Serve {
  catalogue?: CatalogueShape | 'fail' | (() => CatalogueShape | 'fail');
  report?: ReportShape | 'fail' | ((q: FixtureQuery) => ReportShape);
  /** Milliseconds to hold a report answer, per query (reverse-order scenario). */
  reportDelay?: (q: FixtureQuery) => number;
  arrivals?: ArrivalsShape | 'fail' | (() => ArrivalsShape | 'fail');
  /** Today so far; 'fail' answers 404, as a Worker without the route would. */
  today?: TodayShape | 'fail' | (() => TodayShape | 'fail');
  /** Default: the observation start that matches the report shape. */
  todayOptions?: Omit<TodayOptions, 'now' | 'q'>;
  usage?: 'sparse' | 'empty' | 'busy';
  /** The day the engagement cap stopped counting: the fixtures' today, or a day of the window. */
  usagePausedDay?: string;
}

/** The first observation each report fixture implies, so today's view and the report tell one story. */
const SINCE_FOR: Partial<Record<ReportShape, number>> = { collecting: COLLECTING_SINCE_MS, insufficient: COLLECTING_SINCE_MS, 'day-one': DAY_ONE_SINCE_MS };
/** 17:30 in Zagreb on the fixtures' today: a fixed clock for every test that reads today's figures. */
const FIXTURE_EVENING = Date.parse(`${FIXTURE_TODAY}T16:30:00Z`);

interface Served {
  calls: string[];
}

function queryOf(url: URL): FixtureQuery {
  const p = url.searchParams;
  return {
    days: Number(p.get('days')) as FixtureQuery['days'],
    day: p.get('day') as FixtureQuery['day'],
    band: p.get('band') as FixtureQuery['band'],
    platform: p.get('platform')!,
    route: p.get('route')!,
    direction: Number(p.get('direction')) as 0 | 1,
    proxy: p.get('proxy') as FixtureQuery['proxy'],
    crossing: p.get('crossing'),
  };
}

const json = (route: Route, body: unknown, status = 200): Promise<void> => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

async function serve(page: Page, opts: Serve = {}): Promise<Served> {
  const calls: string[] = [];
  await page.route((u) => u.pathname === '/api/statistika/v2/catalogue', async (route) => {
    calls.push('catalogue');
    const shape = typeof opts.catalogue === 'function' ? opts.catalogue() : (opts.catalogue ?? 'ready');
    if (shape === 'fail') return json(route, { error: 'unavailable' }, 503);
    return json(route, catalogueFixture(shape));
  });
  await page.route((u) => u.pathname === '/api/statistika/v2', async (route) => {
    const url = new URL(route.request().url());
    const q = queryOf(url);
    calls.push(`report:${url.search}`);
    const shape = typeof opts.report === 'function' ? opts.report(q) : (opts.report ?? 'ready');
    const delay = opts.reportDelay?.(q) ?? 0;
    if (delay > 0) await new Promise((r) => setTimeout(r, delay));
    if (shape === 'fail') return json(route, { error: 'unavailable' }, 503).catch(() => undefined);
    return json(route, reportFixture(shape, q)).catch(() => undefined);
  });
  await page.route((u) => u.pathname === '/api/statistika/v2/today', async (route) => {
    const url = new URL(route.request().url());
    calls.push(`today:${url.search}`);
    const shape = typeof opts.today === 'function' ? opts.today() : (opts.today ?? 'ready');
    if (shape === 'fail') return json(route, { error: 'not-found' }, 404).catch(() => undefined);
    const now = await page.evaluate(() => Date.now());
    const q = queryOf(url);
    const since = typeof opts.report === 'string' && opts.report !== 'fail' ? SINCE_FOR[opts.report] : undefined;
    return json(route, todayFixture(shape, { now, observedSinceMs: since ?? READY_SINCE_MS, ...opts.todayOptions, q })).catch(() => undefined);
  });
  await page.route((u) => u.pathname === '/api/city/arrivals', async (route) => {
    calls.push('arrivals');
    const shape = typeof opts.arrivals === 'function' ? opts.arrivals() : (opts.arrivals ?? 'ready');
    if (shape === 'fail') return json(route, { error: 'unavailable' }, 503);
    const now = await page.evaluate(() => Date.now());
    return json(route, arrivalsFixture(shape, now));
  });
  await page.route((u) => u.pathname === '/api/statistika', async (route) => {
    // The page no longer reads the system report; a request here is a regression.
    calls.push('usage-v1');
    return json(route, { error: 'not-found' }, 404);
  });
  await page.route((u) => u.pathname === '/api/statistika/v2/usage', async (route) => {
    calls.push('usage-v2');
    return json(route, { ...usageV2Fixture(opts.usage ?? 'sparse'), pausedDay: opts.usagePausedDay ?? null });
  });
  return { calls };
}

async function horizontalOverflow(page: Page): Promise<number> {
  return page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
}

const figure = (page: Page) => page.locator('[data-sv="answer"] .sv-figure');

test.describe('/statistika/ v2', () => {
  test('ready: the selected question answered first, the address resolved, every table drawn', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const served = await serve(page);
    await page.goto('/statistika/');
    await expect(figure(page)).toHaveText(/3–4\s*min/);
    await expect(page.locator('[data-sv="selection"]')).toHaveText('Trg bana J. Jelačića (peron 2) · linija 6, smjer Sopot · dolazak na stajalište');
    await expect(page.locator('[data-sv="period"]')).toHaveText('29. 8. – 26. 11. 2026. · 90 završenih dana (izmjereno 14) · svi dani, dnevno 06–22 h');
    // Today's block sits below the headline once an estimate exists; there is no status card.
    await expect(page.locator('[data-sv="today"] h3')).toHaveText('Danas do sada');
    const figureBox = (await figure(page).boundingBox())!;
    expect((await page.locator('[data-sv="today"]').boundingBox())!.y).toBeGreaterThan(figureBox.y);
    await expect(page.locator('[data-sv="status"]')).toHaveCount(0);
    expect(served.calls.filter((c) => c.startsWith('today:'))).toEqual([`today:?platform=${DEFAULT_PLATFORM}&route=6&direction=1&proxy=arrival&mode=tram`]);
    await expect(page).toHaveURL(new RegExp(`platform=${DEFAULT_PLATFORM}.*route=6.*direction=1.*proxy=arrival.*days=90.*day=all.*band=day.*mode=tram`));
    await expect(page.locator('input[name="days"][value="90"]')).toBeChecked();
    await expect(page.locator('#detalji')).toBeVisible();
    await expect(page.locator('tr[data-kind="crossing-wait"]')).toHaveCount(4);
    await expect(page.locator('tr[data-kind="terminal"]')).toHaveCount(2);
    // The map: the network artefact's lines, the catalogue's points, numbered as in the crossing table.
    await page.locator('#detalji').scrollIntoViewIfNeeded();
    await expect(page.locator('[data-sv="map"] .sv-map-line').first()).toBeAttached();
    await expect(page.locator('[data-sv="map"] .sv-map-platform')).toHaveCount(1);
    await expect(page.locator('[data-sv="map"] .sv-map-crossing')).toHaveCount(3);
    await expect(page.locator('a[data-sv-json="report"]')).toHaveAttribute('href', /^\/api\/statistika\/v2\?days=90&day=all&band=day&platform=p-jelacic-istok&route=6&direction=1&proxy=arrival&mode=tram$/);
    // The timetable fallback is not needed while a measured answer stands.
    await expect(page.locator('[data-sv="now-compact"]')).toHaveCount(0);
    expect(served.calls.filter((c) => c === 'arrivals')).toHaveLength(0);
    // The usage disclosure loads when it comes near: public openings per page, suppression as words, nothing else.
    await page.locator('#koristenje').scrollIntoViewIfNeeded();
    await expect(page.locator('tr[data-usage="all"] td').first()).toHaveText(String(usageV2Fixture('sparse').cohorts[0]!.qualified.total));
    await expect(page.locator('tr[data-usage="surface-accessibility"] td').first()).toHaveText('nema objavljivog broja');
    await expect(page.locator('#koristenje')).not.toContainText(/sesij|zaslon|Grad Zagreb/i);
    await expect(page.locator('[data-usage-paused]')).toHaveCount(0);
    expect(served.calls).toContain('usage-v2');
    expect(served.calls).not.toContain('usage-v1');
    // The published dwell and crossing value says which statistic it is.
    await expect(page.locator('.sv-table-crossings thead')).toContainText('Medijan');
  });

  test('usage: when the daily cap stopped counting today, one plain line says so above the table', async ({ page }) => {
    await serve(page, { report: 'ready', usagePausedDay: FIXTURE_TODAY });
    await page.goto('/statistika/');
    await page.locator('#koristenje').scrollIntoViewIfNeeded();
    await expect(page.locator('[data-usage-paused]')).toHaveText(/^Brojanje je danas zaustavljeno/);
    await expect(page.locator('tr[data-usage="all"]')).toBeVisible();
  });

  test('collecting: one status card says since when, how many days are measured, when an estimate can come, and the timetable meanwhile', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.clock.setFixedTime(FIXTURE_EVENING);
    await serve(page, { report: 'collecting', arrivals: 'timetable' });
    await page.goto('/statistika/');
    await expect(figure(page)).toHaveText('Mjerenje u tijeku');
    await expect(page.locator('input[name="days"][value="90"]')).toBeChecked();
    await expect(page.locator('[data-sv="status-since"]')).toHaveText('Mjerimo od 25. 11. 2026. u 06:00.');
    await expect(page.locator('[data-sv="status-days"]')).toHaveText('Izmjerena 2 od 90 dana razdoblja.');
    await expect(page.locator('[data-sv="status-estimate"]')).toHaveText('Prve procjene čekanja najranije 28. 11. 2026. Procjena traži najmanje tri dana mjerenja i 30 provjerenih razmaka između vozila.');
    await expect(page.locator('[data-sv="answer"]')).toContainText('32 od 1.440 sati');
    // The report has dwell and crossing rows but no terminal ones: one line says so, no empty table.
    await expect(page.locator('[data-sv="details-missing"]')).toHaveText('Za ovaj izbor još nema podataka o stajanju na okretištima.');
    const compact = page.locator('[data-sv="now-compact"]');
    await expect(compact.locator('.sv-arrival')).toHaveCount(3);
    await expect(compact.locator('.sv-arrival[data-kind="timetable"]')).toHaveCount(3);
    await expect(compact).not.toContainText(/za \d+ min/);
    expect(await horizontalOverflow(page)).toBe(0);
  });

  test('day one on a phone: the filter summary and today\'s block in the first viewport, then one status card, and no empty tables', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.clock.setFixedTime(FIXTURE_EVENING);
    await serve(page, { report: 'day-one', arrivals: 'timetable' });
    await page.goto('/statistika/');
    const summary = page.locator('.sv-summary');
    await expect(page.locator('[data-sv="summary"]')).toHaveText('Trg bana J. Jelačića (peron 2) · 6 · Sopot · 90 dana');
    await expect(summary).toBeInViewport({ ratio: 1 });
    expect((await summary.boundingBox())!.height).toBeGreaterThanOrEqual(47.5);
    await expect(page.locator('details[data-sv="filters"]')).not.toHaveAttribute('open', '');
    await expect(page.locator('select[name="platform"]')).toBeHidden();
    // Today first in the card: its heading and its lead line are on the first screen.
    const today = page.locator('[data-sv="today"]');
    await expect(today).toHaveAttribute('data-state', 'ready');
    await expect(today.locator('h3')).toBeInViewport({ ratio: 1 });
    await expect(today.locator('[data-sv="today-lead"]')).toBeInViewport({ ratio: 1 });
    await expect(today.locator('[data-sv="today-lead"]')).toHaveText(/^Od početka mjerenja u 13:42: \d+ prolazaka tramvaja\./);
    expect((await today.boundingBox())!.y).toBeLessThan((await figure(page).boundingBox())!.y);
    // One status card in place of the old stub and the empty tables.
    await expect(figure(page)).toHaveText('Mjerenje je tek počelo');
    await expect(page.locator('[data-sv="status-since"]')).toHaveText('Mjerimo od 27. 11. 2026. u 13:42.');
    await expect(page.locator('[data-sv="status-days"]')).toHaveText('Izmjereno 0 od 90 dana razdoblja. Izvještaj obuhvaća samo završene dane.');
    await expect(page.locator('[data-sv="status-estimate"]')).toHaveText('Prve procjene čekanja najranije 30. 11. 2026. Procjena traži najmanje tri dana mjerenja i 30 provjerenih razmaka između vozila.');
    await expect(page.locator('[data-sv="status-tables"]')).toContainText('Nakon prvog dana mjerenja (27. 11. 2026.)');
    await expect(page.locator('[data-sv="answer"]')).not.toContainText('Prikupljeno');
    await expect(page.locator('#detalji')).toBeHidden();
    await expect(page.locator('[data-sv="map"]')).toHaveCount(0);
    // The timetable still answers "when is the next one".
    await expect(page.locator('[data-sv="now-compact"] .sv-arrival')).toHaveCount(3);
    expect(await horizontalOverflow(page)).toBe(0);
    const results = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']).analyze();
    expect(results.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical').map((v) => v.id)).toEqual([]);
  });

  test('keyboard on a phone: through the filter summary into the form, and back to the answer after submitting', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await serve(page);
    await page.goto('/statistika/');
    await expect(figure(page)).toHaveText(/3–4\s*min/);
    await page.locator('[data-sv="views"] a[data-view="sada"]').focus();
    await page.keyboard.press('Tab');
    const summary = page.locator('.sv-summary');
    await expect(summary).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.locator('details[data-sv="filters"]')).toHaveAttribute('open', '');
    await page.keyboard.press('Tab');
    await expect(page.locator('select[name="platform"]')).toBeFocused();
    await page.keyboard.press('Tab');
    await page.keyboard.press('Tab');
    await page.keyboard.press('Tab');
    await expect(page.locator('input[name="days"][value="90"]')).toBeFocused();
    await page.keyboard.press('ArrowLeft');
    await expect(page.locator('input[name="days"][value="30"]')).toBeChecked();
    // Day class, band, crossing, then the button.
    for (let i = 0; i < 4; i++) await page.keyboard.press('Tab');
    await expect(page.locator('.sv-submit')).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/days=30/);
    await expect(page.locator('details[data-sv="filters"]')).not.toHaveAttribute('open', '');
    await expect(page.locator('#sv-answer-h')).toBeFocused();
    await expect(page.locator('[data-sv="summary"]')).toHaveText('Trg bana J. Jelačića (peron 2) · 6 · Sopot · 30 dana');
    // Space opens it again: the summary is a native control.
    await summary.focus();
    await page.keyboard.press(' ');
    await expect(page.locator('details[data-sv="filters"]')).toHaveAttribute('open', '');
  });

  test('desk: the filters are the sticky column beside the answer, always open; "Promijeni" focuses their first control', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await serve(page);
    await page.goto('/statistika/');
    await expect(figure(page)).toHaveText(/3–4\s*min/);
    await expect(page.locator('details[data-sv="filters"]')).toHaveAttribute('open', '');
    await expect(page.locator('.sv-summary')).toBeHidden();
    const form = (await page.locator('.sv-search').boundingBox())!;
    const answer = (await page.locator('[data-sv="answer"]').boundingBox())!;
    expect(form.x).toBeGreaterThan(answer.x + answer.width);
    expect(Math.abs(form.y - answer.y)).toBeLessThan(2);
    // Sticky within the answer's row: it follows the reader while the answer is the longer of the two.
    await expect(page.locator('.sv-search')).toHaveCSS('position', 'sticky');
    await expect(page.locator('.sv-search')).toHaveCSS('top', '16px');
    await page.locator('a.sv-change').click();
    await expect(page.locator('select[name="platform"]')).toBeFocused();
    expect(await horizontalOverflow(page)).toBe(0);
  });

  test('today refreshes every minute while the page is visible, and an answer it cannot refresh turns stale, never current', async ({ page }) => {
    await page.clock.install({ time: FIXTURE_EVENING });
    await page.setViewportSize({ width: 1440, height: 900 });
    let calls = 0;
    const served = await serve(page, { report: 'day-one', today: () => (calls++ === 0 ? 'ready' : 'fail') });
    await page.goto('/statistika/');
    const today = page.locator('[data-sv="today"]');
    await expect(today).toHaveAttribute('data-state', 'ready');
    await expect(today.locator('[data-sv="today-fresh"]')).toContainText('osvježava se svake minute');
    await page.clock.runFor(61_000);
    await expect.poll(() => served.calls.filter((c) => c.startsWith('today:')).length).toBe(2);
    // The failed refresh keeps the figures; past three minutes they are marked as not fresh.
    await expect(today).toHaveAttribute('data-state', 'ready');
    await page.clock.runFor(3 * 61_000);
    await expect(today.locator('[data-sv="today-stale"]')).toContainText('više nisu svježi');
    await expect(today.locator('[data-sv="today-stale"]')).toContainText('Poslužitelj još ne nudi ove podatke.');
    await expect(today.locator('[data-sv="today-lead"]')).toBeVisible();
    await expect(today.locator('[data-sv="today-fresh"]')).toHaveCount(0);
  });

  test('a Worker without the today route: the period answer stands, today says it is not available and offers a retry', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await serve(page, { today: 'fail' });
    await page.goto('/statistika/');
    await expect(figure(page)).toHaveText(/3–4\s*min/);
    const today = page.locator('[data-sv="today"]');
    await expect(today).toHaveAttribute('data-state', 'error');
    await expect(today).toContainText('Današnji podaci trenutačno nisu dostupni. Poslužitelj još ne nudi ove podatke.');
    await expect(today.locator('[data-sv-action="retry-today"]')).toBeVisible();
  });

  test('vehicle data that stopped: today keeps its figures under a notice and never claims to be current', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.clock.setFixedTime(FIXTURE_EVENING);
    await serve(page, { report: 'day-one', today: 'late' });
    await page.goto('/statistika/');
    const today = page.locator('[data-sv="today"]');
    await expect(today).toHaveAttribute('data-state', 'stale');
    await expect(today.locator('[data-sv="today-stale"]')).toHaveText('Podaci o vozilima kasne: zadnji su stigli u 17:05. Brojevi ispod vrijede do tog trenutka.');
    await expect(today.locator('[data-sv="today-fresh"]')).toHaveCount(0);
  });

  test('insufficient: no headline number, the reasons in words, the raw bounds beneath', async ({ page }) => {
    await serve(page, { report: 'insufficient' });
    await page.goto('/statistika/');
    await expect(figure(page)).toHaveText('Još nema procjene');
    await expect(page.locator('.sv-reasons')).toContainText('premalo dana mjerenja (treba najmanje 3)');
    await expect(page.locator('[data-sv="raw-bounds"]')).toContainText('od 0 do 4 min');
  });

  test('incompatible epochs stay apart, lettered, never averaged', async ({ page }) => {
    await serve(page, { report: 'epochs' });
    await page.goto('/statistika/');
    await expect(figure(page)).toHaveText(/3–4\s*min/);
    await expect(page.locator('.sv-epochs li')).toHaveCount(4);
    await expect(page.locator('tr[data-epoch]')).toHaveCount(2);
    await expect(page.locator('tr[data-kind="crossing-wait"]')).toHaveCount(5);
    await expect(page.locator('tr[data-kind="crossing-wait"]', { hasText: 'iz Savske, sa sjevera' })).toHaveCount(2);
  });

  test('a failed catalogue offers a retry; an unavailable report says so and keeps the timetable fallback', async ({ page }) => {
    let failCatalogue = true;
    await serve(page, { catalogue: () => (failCatalogue ? 'fail' : 'ready'), report: 'unavailable', arrivals: 'timetable' });
    await page.goto('/statistika/');
    await expect(page.locator('[data-sv="answer"] .state')).toContainText('greškom 503');
    await expect(page.locator('[data-sv="selection"]')).toHaveText('Popis stajališta nije dostupan.');
    failCatalogue = false;
    await page.locator('[data-sv-action="retry-catalogue"]').click();
    await expect(figure(page)).toHaveText('Izvještaj nije dostupan');
    await expect(page.locator('[data-sv="answer"]')).toContainText('spremište mjerenja trenutačno se ne može pročitati');
    await expect(page.locator('[data-sv="now-compact"] .sv-arrival')).toHaveCount(3);
  });

  test('rapid filter changes answered in reverse order: the newest wins', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const served = await serve(page, { reportDelay: (q) => (q.days === 7 ? 1500 : q.days === 30 ? 200 : 0) });
    await page.goto('/statistika/');
    await expect(figure(page)).toHaveText(/3–4\s*min/);
    await page.locator('label.sv-radio', { hasText: '7 dana' }).click();
    await page.locator('.sv-submit').click();
    await page.locator('label.sv-radio', { hasText: '30 dana' }).click();
    await page.locator('.sv-submit').click();
    await expect(page.locator('[data-sv="period"]')).toContainText('30 završenih dana');
    await page.waitForTimeout(1800);
    await expect(page.locator('[data-sv="period"]')).toContainText('30 završenih dana');
    await expect(page).toHaveURL(/days=30/);
    expect(served.calls.filter((c) => c.startsWith('report:')).map((c) => new URLSearchParams(c.slice(7)).get('days'))).toEqual(['90', '7', '30']);
  });

  test('keyboard only: change the period and submit, focus lands on the answer', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await serve(page);
    await page.goto('/statistika/');
    await expect(figure(page)).toHaveText(/3–4\s*min/);
    await page.locator('input[name="day"][value="all"]').focus();
    await page.keyboard.press('ArrowRight');
    await expect(page.locator('input[name="day"][value="weekday"]')).toBeChecked();
    await page.locator('select[name="band"]').focus();
    await page.keyboard.press('ArrowDown');
    await page.locator('.sv-submit').focus();
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/day=weekday.*band=all/);
    await expect(page.locator('[data-sv="period"]')).toContainText('samo radni dani, cijeli dan 00–24 h');
    await expect(page.locator('#sv-answer-h')).toBeFocused();
  });

  test('changing the platform rebuilds its lines and offers the passage choice only where both cohorts exist', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await serve(page);
    await page.goto('/statistika/');
    await expect(figure(page)).toHaveText(/3–4\s*min/);
    await expect(page.locator('[data-sv="proxy-field"]')).toBeHidden();
    await page.locator('select[name="platform"]').selectOption('p-dubrava');
    await expect(page.locator('select[name="route"] option')).toHaveText(['12 · Ljubljanica – Dubrava']);
    await expect(page.locator('[data-sv="proxy-field"]')).toBeVisible();
    await expect(page.locator('select[name="proxy"] option')).toHaveText(['polazak s početnog stajališta', 'dolazak na stajalište']);
    // Nothing is fetched until the reader submits.
    await expect(page).toHaveURL(new RegExp(`platform=${DEFAULT_PLATFORM}`));
    await page.locator('select[name="proxy"]').selectOption('arrival');
    await page.locator('.sv-submit').click();
    await expect(page).toHaveURL(/platform=p-dubrava.*proxy=arrival/);
    await expect(page.locator('select[name="platform"] option', { hasText: 'dolazni peron' })).toHaveCount(0);
  });

  test('Sada: countdown only for qualified fresh forecasts, labelled sources, no private identifiers', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await serve(page);
    await page.goto('/statistika/?prikaz=sada');
    const rows = page.locator('[data-sv="answer"] .sv-arrival');
    await expect(rows).toHaveCount(4);
    await expect(rows.nth(0)).toHaveAttribute('data-kind', 'countdown');
    await expect(rows.nth(0)).toContainText(/za [23] min/);
    await expect(rows.nth(0)).toContainText('prema ZET-u');
    await expect(rows.nth(2)).toHaveAttribute('data-kind', 'unqualified');
    await expect(rows.nth(3)).toHaveAttribute('data-kind', 'timetable');
    await expect(rows.nth(3)).not.toContainText(/za \d+ min/);
    await expect(rows.nth(3)).toContainText('vozni red');
    expect(await page.content()).not.toContain('SECRET');
    await expect(page.locator('#detalji')).toBeHidden();
  });

  test('Sada: an expired forecast is never drawn as current after failed refreshes', async ({ page }) => {
    await page.clock.install();
    await page.setViewportSize({ width: 1440, height: 900 });
    let calls = 0;
    await serve(page, { arrivals: () => (calls++ === 0 ? 'expiring' : 'fail') });
    await page.goto('/statistika/?prikaz=sada');
    await expect(page.locator('.sv-arrival[data-kind="countdown"]')).toHaveCount(2);
    await page.clock.runFor(125_000);
    await expect(page.locator('.sv-arrival[data-kind="countdown"]')).toHaveCount(0);
    await expect(page.locator('.sv-arrival[data-kind="expired"]').first()).toContainText('procjena je istekla');
    await expect(page.locator('[data-sv="stale"]')).toBeVisible();
    await expect(page.locator('[data-sv="answer"]')).not.toContainText(/za \d+ min/);
  });

  test('Sada: the timetable-only answer says so and counts nothing down', async ({ page }) => {
    await serve(page, { arrivals: 'timetable' });
    await page.goto('/statistika/?prikaz=sada');
    await expect(page.locator('[data-sv="timetable-only"]')).toContainText('vremena su iz voznog reda');
    await expect(page.locator('.sv-arrival[data-kind="timetable"]')).toHaveCount(3);
    await expect(page.locator('.sv-live')).toHaveCount(0);
  });

  test('the view switch, back and forward follow the address', async ({ page }) => {
    await serve(page);
    await page.goto('/statistika/');
    await expect(figure(page)).toHaveText(/3–4\s*min/);
    await page.locator('[data-sv="views"] a[data-view="sada"]').click();
    await expect(page.locator('#sv-answer-h')).toHaveText('Sljedeći dolasci');
    await expect(page).toHaveURL(/prikaz=sada/);
    await page.goBack();
    await expect(page.locator('#sv-answer-h')).toHaveText('Prosječno čekanje u izmjerenom razdoblju');
    await expect(page.locator('[data-sv="views"] a[data-view="razdoblje"]')).toHaveAttribute('aria-current', 'true');
    await page.goForward();
    await expect(page.locator('#sv-answer-h')).toHaveText('Sljedeći dolasci');
  });

  for (const width of [350, 1440]) {
    test(`reflows at ${width} px, and at 200 % text, without a sideways scroll`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await serve(page, { report: 'epochs' });
      await page.goto('/statistika/');
      await expect(page.locator('tr[data-kind="crossing-wait"]')).toHaveCount(5);
      expect(await horizontalOverflow(page)).toBe(0);
      await page.addStyleTag({ content: 'html { font-size: 200% !important; }' });
      await page.setViewportSize({ width: Math.max(width, 640), height: 900 });
      expect(await horizontalOverflow(page)).toBe(0);
    });
  }

  test('the framed view drops the chrome and sends leaving links to a new tab', async ({ page }) => {
    await serve(page);
    await page.goto('/statistika/?ugradeno=1');
    await expect(figure(page)).toHaveText(/3–4\s*min/);
    await expect(page.locator('.sv-top')).toBeHidden();
    await expect(page.locator('.sv-foot')).toBeHidden();
    await expect(page.locator('a[href="/privatnost/#tocka-4"]')).toHaveAttribute('target', '_blank');
    await expect(page.locator('[data-sv="views"] a[data-view="sada"]')).not.toHaveAttribute('target', '_blank');
    await expect(page).toHaveURL(/ugradeno=1/);
  });

  for (const scheme of ['light', 'dark'] as const) {
    for (const [width, shape] of [[390, 'insufficient'], [1440, 'epochs']] as const) {
      test(`axe: no serious or critical violation, ${scheme}, ${width} px, ${shape}`, async ({ page }) => {
        await page.setViewportSize({ width, height: 900 });
        await page.emulateMedia({ colorScheme: scheme });
        await serve(page, { report: shape });
        await page.goto('/statistika/');
        await expect(page.locator('tr[data-kind="crossing-wait"]').first()).toBeVisible();
        await page.locator('#koristenje').scrollIntoViewIfNeeded();
        await expect(page.locator('tr[data-usage="all"]')).toBeVisible();
        const results = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']).analyze();
        const blocking = results.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
        expect(blocking.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`)).toEqual([]);
      });
    }
  }
});

// A phone's viewport, touch and pixel ratio, inside the desk project (a browser type cannot change per group).
const { defaultBrowserType: _browser, ...PIXEL_7 } = devices['Pixel 7'];
test.describe('/statistika/ v2 on a phone, lightweight', () => {
  test.use(PIXEL_7);
  test('lagano: no webfont, every fact and control, 48 px targets, no sideways scroll', async ({ page }) => {
    await serve(page, { report: 'collecting', arrivals: 'ready' });
    const fonts: string[] = [];
    page.on('request', (r) => {
      if (r.resourceType() === 'font' || r.url().includes('zet-network.json')) fonts.push(r.url());
    });
    await page.goto('/statistika/?lagano=1');
    await expect(page.locator('html')).toHaveAttribute('data-lagano', '1');
    await expect(figure(page)).toHaveText('Mjerenje u tijeku');
    await expect(page.locator('input[name="days"][value="90"]')).toBeChecked();
    await expect(page.locator('[data-sv="now-compact"] .sv-arrival')).toHaveCount(3);
    await expect(page).toHaveURL(/lagano=1/);
    // Today's block is plain text in lagano too.
    await expect(page.locator('[data-sv="today"] h3')).toHaveText('Danas do sada');
    // On a phone the form opens from its summary.
    expect((await page.locator('.sv-summary').boundingBox())!.height).toBeGreaterThanOrEqual(47.5);
    await page.locator('.sv-summary').tap();
    for (const sel of ['select[name="platform"]', 'select[name="route"]', 'select[name="direction"]', 'select[name="band"]', '.sv-submit', '[data-sv="views"] a[data-view="sada"]', 'label.sv-radio >> nth=0']) {
      const box = await page.locator(sel).boundingBox();
      expect(box?.height, sel).toBeGreaterThanOrEqual(47.5);
    }
    expect(fonts).toEqual([]);
    // No map and no network artefact on the light path; the tables carry everything.
    await expect(page.locator('#detalji')).toBeAttached();
    await expect(page.locator('[data-sv="map"]')).toHaveCount(0);
    expect(await horizontalOverflow(page)).toBe(0);
  });
});

test.describe('/prijava/ opens the statistics in a dialog', () => {
  test('the status-line link opens a framed /statistika/ and closes back to itself', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await serve(page);
    await page.goto('/prijava/');
    const link = page.getByTestId('prijava-stats');
    await expect(link).toHaveAttribute('href', '/statistika/');
    await link.click();
    const dialog = page.getByTestId('prijava-stats-dialog');
    await expect(dialog).toBeVisible();
    await expect(page.getByTestId('prijava-stats-close')).toBeFocused();
    const frame = page.frameLocator('[data-testid="prijava-stats-frame"]');
    await expect(frame.locator('[data-sv="answer"] .sv-figure')).toHaveText(/3–4\s*min/);
    await expect(frame.locator('[data-sv="period"]')).toContainText('90 završenih dana');
    await expect(frame.locator('.sv-top')).toBeHidden();
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await expect(link).toBeFocused();
  });
});

/** Every /api/ answer the page received from the local Worker, by path and query. */
function recordApi(page: Page): { url: string; status: number }[] {
  const seen: { url: string; status: number }[] = [];
  page.on('response', (r) => {
    const u = new URL(r.url());
    if (u.pathname.startsWith('/api/')) seen.push({ url: u.pathname + u.search, status: r.status() });
  });
  return seen;
}

test('end to end: the Worker serves the page frameable by its own origin, and every request the page makes is one its routes accept', async ({ page, request }) => {
  const html = await request.get('/statistika/');
  expect(html.status()).toBe(200);
  expect(html.headers()['x-frame-options']).toBe('SAMEORIGIN');
  const csp = html.headers()['content-security-policy'];
  if (csp !== undefined) {
    expect(csp).toContain("frame-ancestors 'self'");
    expect(csp).not.toContain("frame-ancestors 'none'");
  }
  const seen = recordApi(page);
  await page.goto('/statistika/');
  await expect(page.locator('h1')).toHaveText('Koliko se čeka na stajalištu?');
  // The real catalogue resolves a real selection, and the real report answers it.
  await expect(page.locator('[data-sv="selection"]')).not.toHaveText(/Učitavam|nije dostupan/);
  await expect(page.locator('[data-sv="answer"] .sv-figure')).toBeVisible();
  await page.locator('#koristenje').scrollIntoViewIfNeeded();
  await expect(page.locator('tr[data-usage="all"]')).toBeVisible();
  await expect(page.locator('tr[data-usage="surface-statistika"]')).toBeVisible();
  // Another period and band, submitted: the page's names and values pass the Worker's validation.
  await page.locator('label.sv-radio', { hasText: '30 dana' }).click();
  await page.locator('select[name="band"]').selectOption('night');
  await page.locator('.sv-submit').click();
  await expect(page.locator('[data-sv="period"]')).toContainText('30 završenih dana');
  // "Sada" reads the real next-departures route: rows, or a typed state that says why there are none.
  await page.locator('[data-sv="views"] a[data-view="sada"]').click();
  await expect(page.locator('[data-sv="answer"] .sv-arrival, [data-sv="answer"] .state').first()).toBeVisible();
  await expect(page.locator('[data-sv="answer"]')).not.toContainText('Poslužitelj još ne nudi ove podatke.');
  // Before promotion nothing counts down.
  await expect(page.locator('[data-sv="answer"] .sv-arrival[data-kind="countdown"]')).toHaveCount(0);
  const arrivals = await request.get(seen.find((r) => r.url.startsWith('/api/city/arrivals'))!.url);
  const body = await arrivals.json();
  expect(publicArrivalsProblems(body)).toEqual([]);
  expect(body.rows.every((r: { minutes: number | null }) => r.minutes === null)).toBe(true);
  const report = seen.filter((r) => r.url.startsWith('/api/statistika/v2?'));
  expect(report.length).toBeGreaterThanOrEqual(2);
  for (const r of seen) if (!r.url.startsWith('/api/engagement/')) expect([200, 304], r.url).toContain(r.status);
  expect(seen.map((r) => r.url.split('?')[0])).toEqual(expect.arrayContaining(['/api/statistika/v2/catalogue', '/api/statistika/v2', '/api/statistika/v2/today', '/api/statistika/v2/usage']));
});

test('Sada against the local Worker: the launch selection by default, the real route\'s rows or state, no countdown before promotion', async ({ page }) => {
  const seen = recordApi(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/statistika/?prikaz=sada');
  // No selection in the address: the first frozen launch selection, Trg bana J. Jelačića towards Borongaj on line 17.
  await expect(page).toHaveURL(/platform=106_1.*route=17.*direction=0/);
  await expect(page.locator('[data-sv="selection"]')).toContainText('linija 17');
  await expect(page.locator('[data-sv="answer"] .sv-arrival, [data-sv="answer"] .state').first()).toBeVisible();
  await expect(page.locator('[data-sv="answer"] .sv-live')).toHaveCount(0);
  const calls = seen.filter((r) => r.url.startsWith('/api/city/arrivals'));
  expect(calls.length).toBeGreaterThan(0);
  expect(calls[0]!.url).toBe('/api/city/arrivals?platform=106_1&route=17&direction=0');
  for (const r of calls) expect(r.status).toBe(200);
  expect(await horizontalOverflow(page)).toBe(0);
});

// ---- screenshots against the local Worker (only with SV_LOCAL_SCREENS_DIR) ----------------------------
// No route is mocked: the real catalogue, the real report over the local TwinDO's history, the real usage
// routes. Seed a few hours of history first to see the first-days state (see the lane's report).
const LOCAL_SCREENS = process.env.SV_LOCAL_SCREENS_DIR;
test.describe('local Worker screenshots', () => {
  test.skip(!LOCAL_SCREENS, 'set SV_LOCAL_SCREENS_DIR to write screenshots against the local Worker');
  const sizes = { phone: { width: 390, height: 844 }, desktop: { width: 1440, height: 900 } } as const;
  const views = [{ name: 'razdoblje', path: '/statistika/' }, { name: 'sada', path: '/statistika/?prikaz=sada' }] as const;
  for (const view of views) {
    for (const [size, viewport] of Object.entries(sizes)) {
      for (const scheme of ['light', 'dark'] as const) {
        test(`local ${view.name} ${size} ${scheme}`, async ({ page }) => {
          mkdirSync(LOCAL_SCREENS!, { recursive: true });
          const errors: string[] = [];
          page.on('pageerror', (e) => errors.push(String(e)));
          await page.setViewportSize(viewport);
          await page.emulateMedia({ colorScheme: scheme, reducedMotion: 'reduce' });
          await page.goto(view.path);
          if (view.name === 'sada') await expect(page.locator('[data-sv="answer"] .sv-arrival, [data-sv="answer"] .state').first()).toBeVisible();
          else await expect(page.locator('[data-sv="answer"] .sv-figure')).toBeVisible();
          if (await page.locator('#detalji').isVisible()) {
            await page.locator('#detalji').scrollIntoViewIfNeeded();
            if (await page.locator('[data-sv="map"]').count()) await expect(page.locator('[data-sv="map"] .sv-map-platform')).toBeVisible();
          }
          await page.locator('#koristenje').scrollIntoViewIfNeeded();
          await expect(page.locator('tr[data-usage="all"]')).toBeVisible();
          await page.evaluate(() => window.scrollTo(0, 0));
          await page.waitForTimeout(300);
          await page.screenshot({ path: join(LOCAL_SCREENS!, `${view.name}-${size}-${scheme}.png`) });
          await page.screenshot({ path: join(LOCAL_SCREENS!, `${view.name}-${size}-${scheme}-full.png`), fullPage: true });
          expect(await horizontalOverflow(page)).toBe(0);
          expect(errors).toEqual([]);
        });
      }
    }
  }
});

// ---- review screenshots (only with SV_SCREENS_DIR) ----------------------------------------------------
const SCREENS = process.env.SV_SCREENS_DIR;
test.describe('review screenshots', () => {
  test.skip(!SCREENS, 'set SV_SCREENS_DIR to write review screenshots');
  const sizes = { phone: { width: 390, height: 844 }, desk: { width: 1440, height: 900 }, wall: { width: 1920, height: 1080 } } as const;
  const states: { name: string; path: string; serve: Serve; ready: (p: Page) => Promise<void> }[] = [
    { name: 'ready', path: '/statistika/', serve: { report: 'ready' }, ready: async (p) => { await expect(figure(p)).toHaveText(/3–4\s*min/); } },
    { name: 'collecting', path: '/statistika/', serve: { report: 'collecting', arrivals: 'timetable' }, ready: async (p) => { await expect(p.locator('[data-sv="now-compact"] .sv-arrival').first()).toBeVisible(); } },
    { name: 'insufficient', path: '/statistika/', serve: { report: 'insufficient' }, ready: async (p) => { await expect(p.locator('[data-sv="now-compact"] .sv-arrival').first()).toBeVisible(); } },
    { name: 'epochs', path: '/statistika/', serve: { report: 'epochs' }, ready: async (p) => { await expect(p.locator('tr[data-epoch]').first()).toBeVisible(); } },
    { name: 'sada', path: '/statistika/?prikaz=sada', serve: {}, ready: async (p) => { await expect(p.locator('.sv-arrival').first()).toBeVisible(); } },
    { name: 'embedded', path: '/statistika/?ugradeno=1', serve: {}, ready: async (p) => { await expect(figure(p)).toHaveText(/3–4\s*min/); } },
  ];
  for (const state of states) {
    for (const [size, viewport] of Object.entries(sizes)) {
      for (const scheme of ['light', 'dark'] as const) {
        if (state.name === 'embedded' && size !== 'desk') continue;
        test(`${state.name} ${size} ${scheme}`, async ({ page }) => {
          mkdirSync(SCREENS!, { recursive: true });
          await page.setViewportSize(viewport);
          await page.emulateMedia({ colorScheme: scheme, reducedMotion: 'reduce' });
          await serve(page, state.serve);
          await page.goto(state.path);
          await state.ready(page);
          // Pass the details on the way down, as a reader does, so the lazy map draws before the full-page shot.
          if (await page.locator('#detalji').isVisible()) {
            await page.locator('#detalji').scrollIntoViewIfNeeded();
            await expect(page.locator('[data-sv="map"] .sv-map-platform')).toBeVisible();
          }
          await page.locator('#koristenje').scrollIntoViewIfNeeded();
          await expect(page.locator('tr[data-usage="all"]')).toBeVisible();
          await page.evaluate(() => window.scrollTo(0, 0));
          await page.screenshot({ path: join(SCREENS!, `${state.name}-${size}-${scheme}.png`) });
          await page.screenshot({ path: join(SCREENS!, `${state.name}-${size}-${scheme}-full.png`), fullPage: true });
        });
      }
    }
  }
});

// ---- today review screenshots (only with SV_TODAY_SCREENS_DIR) ------------------------------------------
// The first day of measurement (day one), a ready period with today below it, vehicle data that stopped,
// and Sada; phone and desk, light and dark, on a fixed clock (17:30 in Zagreb on the fixtures' today).
const TODAY_SCREENS = process.env.SV_TODAY_SCREENS_DIR;
test.describe('today review screenshots', () => {
  test.skip(!TODAY_SCREENS, 'set SV_TODAY_SCREENS_DIR to write the today review screenshots');
  const sizes = { phone: { width: 390, height: 844 }, desktop: { width: 1440, height: 900 } } as const;
  const states: { name: string; path: string; serve: Serve; ready: (p: Page) => Promise<void> }[] = [
    { name: 'collecting-with-today', path: '/statistika/', serve: { report: 'day-one', arrivals: 'timetable' }, ready: async (p) => { await expect(p.locator('[data-sv="today"]')).toHaveAttribute('data-state', 'ready'); await expect(p.locator('[data-sv="now-compact"] .sv-arrival').first()).toBeVisible(); } },
    { name: 'ready-with-today', path: '/statistika/', serve: { report: 'ready' }, ready: async (p) => { await expect(p.locator('[data-sv="today"]')).toHaveAttribute('data-state', 'ready'); } },
    { name: 'today-stale', path: '/statistika/', serve: { report: 'day-one', today: 'late', arrivals: 'timetable' }, ready: async (p) => { await expect(p.locator('[data-sv="today"]')).toHaveAttribute('data-state', 'stale'); } },
    { name: 'sada', path: '/statistika/?prikaz=sada', serve: {}, ready: async (p) => { await expect(p.locator('.sv-arrival').first()).toBeVisible(); } },
  ];
  for (const state of states) {
    for (const [size, viewport] of Object.entries(sizes)) {
      for (const scheme of ['light', 'dark'] as const) {
        test(`${state.name} ${size} ${scheme}`, async ({ page }) => {
          mkdirSync(TODAY_SCREENS!, { recursive: true });
          const errors: string[] = [];
          page.on('pageerror', (e) => errors.push(String(e)));
          await page.clock.setFixedTime(FIXTURE_EVENING);
          await page.setViewportSize(viewport);
          await page.emulateMedia({ colorScheme: scheme, reducedMotion: 'reduce' });
          await serve(page, state.serve);
          await page.goto(state.path);
          await state.ready(page);
          if (await page.locator('#detalji').isVisible()) {
            await page.locator('#detalji').scrollIntoViewIfNeeded();
            if (await page.locator('[data-sv="map"]').count()) await expect(page.locator('[data-sv="map"] .sv-map-platform')).toBeVisible();
          }
          await page.locator('#koristenje').scrollIntoViewIfNeeded();
          await expect(page.locator('tr[data-usage="all"]')).toBeVisible();
          await page.evaluate(() => window.scrollTo(0, 0));
          await page.waitForTimeout(200);
          await page.screenshot({ path: join(TODAY_SCREENS!, `${state.name}-${size}-${scheme}.png`) });
          await page.screenshot({ path: join(TODAY_SCREENS!, `${state.name}-${size}-${scheme}-full.png`), fullPage: true });
          if (size === 'phone' && state.path === '/statistika/') {
            await page.locator('.sv-summary').click();
            await page.screenshot({ path: join(TODAY_SCREENS!, `${state.name}-${size}-${scheme}-filters-open.png`) });
          }
          expect(await horizontalOverflow(page)).toBe(0);
          expect(errors).toEqual([]);
        });
      }
    }
  }
});

// ---- usage review screenshots (only with SV_USAGE_SCREENS_DIR) -------------------------------------------
// Rework L9: the usage section, loaded, at the four review widths, light and dark, ?DEV off and on, in both
// views; the fixtures' busy openings, with the cap reached today so the paused line shows. One shot of the
// section and one of the page, named <surface>-<width>-<light|dark>-<dev|nodev>.png.
const USAGE_SCREENS = process.env.SV_USAGE_SCREENS_DIR;
test.describe('usage review screenshots', () => {
  test.skip(!USAGE_SCREENS, 'set SV_USAGE_SCREENS_DIR to write the usage review screenshots');
  const views = [{ name: 'razdoblje', path: '/statistika/' }, { name: 'sada', path: '/statistika/?prikaz=sada' }] as const;
  for (const view of views) {
    for (const width of [360, 390, 430, 1440] as const) {
      for (const scheme of ['light', 'dark'] as const) {
        for (const dev of [false, true]) {
          test(`usage ${view.name} ${width} ${scheme} ${dev ? 'dev' : 'nodev'}`, async ({ page }) => {
            mkdirSync(USAGE_SCREENS!, { recursive: true });
            await page.setViewportSize({ width, height: width === 1440 ? 900 : 844 });
            await page.emulateMedia({ colorScheme: scheme, reducedMotion: 'reduce' });
            await serve(page, { report: 'ready', usage: 'busy', usagePausedDay: FIXTURE_TODAY });
            await page.goto(`${view.path}${dev ? (view.path.includes('?') ? '&DEV' : '?DEV') : ''}`);
            // Everything above the section first, so nothing shifts it between measuring and capturing.
            await expect(page.locator('[data-sv="answer"] .sv-figure, [data-sv="answer"] .sv-arrival').first()).toBeVisible();
            await page.waitForLoadState('networkidle');
            await page.locator('#koristenje').scrollIntoViewIfNeeded();
            await expect(page.locator('tr[data-usage="all"]')).toBeVisible();
            await expect(page.locator('[data-usage-paused]')).toBeVisible();
            expect(await horizontalOverflow(page)).toBe(0);
            const name = `statistika-${view.name}-usage-${width}-${scheme}-${dev ? 'dev' : 'nodev'}`;
            await page.locator('#koristenje').screenshot({ path: join(USAGE_SCREENS!, `${name}.png`) });
            await page.screenshot({ path: join(USAGE_SCREENS!, `${name}-page.png`), fullPage: true });
          });
        }
      }
    }
  }
});
