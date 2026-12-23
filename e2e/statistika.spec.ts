// /statistika/ on fixture files the real fold made (statistika-fixtures.ts): what a reader sees on a phone and a desk,
// in both schemes and languages, by keyboard, at 200 % text, lightweight, framed, and with files missing.
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { analyzeAtRest } from './axe-at-rest';
import { readFileSync } from 'node:fs';
import { appFixture, codeFixture, crossingsFixture, modelFixture, nowFixture, pageFixture } from './statistika-fixtures';

const MODEL = modelFixture(JSON.parse(readFileSync('app/public/data/zet-network.json', 'utf8')));

const PHONE = { width: 390, height: 844 }, DESK = { width: 1280, height: 900 };
interface Files { page?: unknown; now?: unknown }
async function open(page: Page, { query = '', files = {} as Files, size = PHONE } = {}): Promise<string[]> {
  const asked: string[] = [], answer = (body: unknown) => (body === null ? { status: 404, json: { error: 'not-found' } } : { json: body });
  await page.route('**/api/**', (route) => {
    const { pathname } = new URL(route.request().url());
    asked.push(pathname);
    if (pathname === '/api/statistika') return route.fulfill(answer(files.page === undefined ? pageFixture() : files.page));
    if (pathname === '/api/statistika/sada') return route.fulfill(answer(files.now === undefined ? nowFixture : files.now));
    if (pathname === '/api/statistika/aplikacija') return route.fulfill({ json: appFixture() });
    if (pathname === '/api/statistika/krizanja') return route.fulfill({ json: crossingsFixture });
    if (pathname === '/api/statistika/model') return route.fulfill({ json: MODEL });
    return route.fulfill({ status: 503, json: { error: 'unavailable' } });
  });
  await page.route('**/data/code.json', (route) => route.fulfill({ json: codeFixture }));
  await page.setViewportSize(size);
  await page.goto(`/statistika/${query}`);
  await expect(page.locator('[data-gs=lead]')).not.toHaveText('Učitavam…');
  return asked;
}
const overflow = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - innerWidth);

for (const [name, size] of [['phone', PHONE], ['desk', DESK]] as const) for (const colorScheme of ['light', 'dark'] as const) {
  test(`${name}, ${colorScheme}: every finding, nothing wider than the screen, no axe violation`, async ({ page }) => {
    await page.emulateMedia({ colorScheme, reducedMotion: 'reduce' });
    await open(page, { size });
    for (const id of ['grad', 'kako', 'posjeti', 'kod']) await expect(page.locator(`#${id} h2`), id).toBeVisible();
    for (const id of ['tocnost', 'krizanja', 'krizanje', 'centar', 'brzina', 'ritam', 'linije', 'stajalista', 'dani', 'signal', 'put', 'pogreska', 'ucenje', 'pracenje', 'izvori', 'sam', 'otvaranja', 'repozitorij', 'podaci']) await expect(page.locator(`#${id} h3`), id).toBeVisible();
    await expect(page.locator('#brzina .gs-stretch').first()).toBeAttached();
    await page.locator('details').evaluateAll((all) => { for (const d of all) (d as HTMLDetailsElement).open = true; });
    expect(await overflow(page)).toBe(0);
    const { violations } = await analyzeAtRest(page, () => new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']).analyze());
    expect(violations.map((v) => `${v.id}: ${v.nodes.slice(0, 3).map((n) => n.target.join(' ')).join(', ')}`)).toEqual([]);
  });
}

test('by keyboard: a figure reads out its columns, a line shows its days', async ({ page }) => {
  await open(page, { size: DESK });
  const plot = page.locator('#tocnost .gs-plot').first();
  await plot.locator('svg').focus();
  await page.keyboard.press('ArrowRight');
  await expect(plot.locator('.gs-tip')).toBeVisible();
  const before = await plot.locator('.gs-tip').innerText();
  await page.keyboard.press('ArrowRight');
  await expect(plot.locator('.gs-tip')).not.toHaveText(before);
  await page.locator('.gs-lines button', { hasText: '6' }).first().focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('.gs-line-detail h4')).toContainText('Linija 6');
  const watch = page.locator('#pracenje .gs-plot');
  await watch.locator('svg').focus();
  for (const key of ['ArrowRight', 'ArrowDown', 'ArrowRight']) await page.keyboard.press(key);
  await expect(watch.locator('.gs-tip')).toContainText('novih stanja');
});

test('the bar follows the chapter being read and leads to each', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await open(page);
  for (const [name, id] of [['Kako radi', 'kako'], ['Posjeti', 'posjeti'], ['Grad', 'grad']]) {
    await page.locator('[data-gs=nav] a', { hasText: name }).click();
    await expect(page.locator(`#${id} h2`)).toBeInViewport();
    await expect(page.locator('[data-gs=nav] a[aria-current]')).toHaveText(name);
  }
});

test('the moving trams can be stopped, and stand still by themselves for who asks for less motion', async ({ page }) => {
  await open(page);
  await page.getByRole('button', { name: 'Zaustavi tramvaje' }).click();
  await expect(page.getByRole('button', { name: 'Pokreni tramvaje' })).toBeVisible();
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.reload();
  await expect(page.locator('#sada .gs-live-map')).toBeVisible();
  await expect(page.locator('.gs-pause')).toHaveCount(0);
});

test('a stop that stands out opens in the search', async ({ page }) => {
  await open(page);
  await page.locator('.gs-rank button').first().click();
  await expect(page.locator('#gs-stop')).toHaveValue(/Jela/);
  await expect(page.locator('.gs-stop li')).toHaveCount(2);
});

test('a stop: found without accents, its two platforms told apart by where the trams go', async ({ page }) => {
  await open(page);
  await page.locator('#gs-stop').fill('jelacica');
  await expect(page.locator('.gs-stop li')).toHaveCount(2);
  await expect(page.locator('.gs-stop li').nth(0)).toContainText('Zrinjevac');
  await expect(page.locator('.gs-stop li').nth(1)).toContainText('Frankopanska');
});

test('English stays chosen after a reload', async ({ page }) => {
  await open(page);
  await page.locator('[data-gs=lang]').click();
  await expect(page.locator('html')).toHaveAttribute('lang', 'en');
  await page.reload();
  await expect(page.locator('#linije h3')).toHaveText('Line 11 is late most often');
});

test('at 200 % text nothing is cut off and the bars keep their width', async ({ page }) => {
  await open(page);
  await page.addStyleTag({ content: 'html { font-size: 200%; }' });
  await expect.poll(() => overflow(page)).toBe(0);
  expect(await page.locator('.gs-lines .gs-range').first().evaluate((e) => e.getBoundingClientRect().width)).toBeGreaterThan(200);
});

test('?lagano=1 loads no network, map or fonts', async ({ page }) => {
  const files: string[] = [];
  page.on('request', (r) => files.push(new URL(r.url()).pathname));
  const asked = await open(page, { query: '?lagano=1' });
  await expect(page.locator('#krizanja h3')).toBeVisible();
  await expect(page.locator('#signal')).toBeHidden();
  await expect(page.locator('#brzina')).toBeHidden();
  await expect(page.locator('#krizanja .gs-map')).toHaveCount(0);
  expect(files.filter((f) => /zet-network|zet-schema|maplibre|\.woff2/.test(f))).toEqual([]);
  expect(asked.filter((a) => a !== '/api/engagement' && !a.startsWith('/api/statistika') && a !== '/api/data/zet-rt' && a !== '/api/city/live')).toEqual([]);
});

test('framed: no page chrome, links leave in a new tab', async ({ page }) => {
  await open(page, { query: '?ugradeno=1' });
  await expect(page.locator('.gs-brand')).toBeHidden();
  await expect(page.locator('.gs-foot')).toBeHidden();
  const [popup] = await Promise.all([page.waitForEvent('popup'), page.locator('#podaci a').first().click()]);
  expect(popup.url()).toContain('/api/statistika');
});

test('without its file the page says so and tries again when asked', async ({ page }) => {
  await open(page, { files: { page: null } });
  await expect(page.locator('#sada')).toContainText('Podaci se trenutačno ne mogu učitati.');
  await expect(page.locator('#tocnost')).toBeHidden();
  await page.route('**/api/statistika', (route) => route.fulfill({ json: pageFixture() }));
  await page.locator('[data-gs=again]').click();
  await expect(page.locator('#tocnost h3')).toBeVisible();
});

test('fewer than seven whole days: the days, no findings', async ({ page }) => {
  await open(page, { files: { page: pageFixture(5) } });
  await expect(page.locator('#sam h3')).toBeVisible();
  for (const id of ['tocnost', 'krizanja', 'ritam', 'linije', 'stajalista']) await expect(page.locator(`#${id}`), id).toBeHidden();
});

test('the recorded ride: runs, stops at its moments, and moves by keyboard', async ({ page }) => {
  await open(page);
  const ride = page.locator('.gs-ride'), slider = ride.locator('input[type=range]'), at = async (): Promise<number> => Number(await slider.inputValue());
  await expect(ride.locator('h4').first()).toHaveText('Stiže javljanje');
  const before = await at();
  await ride.getByRole('button', { name: 'Pokreni vožnju' }).click();
  await expect.poll(at).toBeGreaterThan(before + 5);
  await ride.getByRole('button', { name: 'Zaustavi vožnju' }).click();
  await ride.getByRole('button', { name: 'Netko je ispred' }).click();
  await expect(ride.locator('dd').nth(3)).toContainText('m ispred');
  await ride.getByRole('button', { name: 'Zaustavi vožnju' }).click();
  const paused = await at();
  await slider.focus();
  for (let i = 0; i < 3; i++) await page.keyboard.press('ArrowRight');
  expect(await at()).toBe(paused + 3);
  await ride.getByRole('button', { name: 'Samo javljanja' }).click();
  await expect(ride.locator('h4').first()).toHaveText('Samo javljanja');
});

test('for who asks for less motion the ride moves only when told to', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await open(page);
  const ride = page.locator('.gs-ride'), slider = ride.locator('input[type=range]');
  await ride.getByRole('button', { name: 'Stoji na stajalištu' }).click();
  const chosen = await slider.inputValue();
  await page.waitForTimeout(800);
  expect(await slider.inputValue()).toBe(chosen);
});

test('every tram through the centre: a line singled out, a tram read out by keyboard', async ({ page }) => {
  await open(page);
  const section = page.locator('#centar'), said = section.locator('.gs-centre-said');
  await section.getByRole('button', { name: 'Istakni liniju 17' }).click();
  await expect(said).toContainText('Linija 17: 23 prolaska.');
  await expect(section.locator('.gs-centre-tram[data-strong]')).toHaveCount(23);
  await section.locator('.gs-centre').focus();
  await page.keyboard.press('ArrowRight');
  await expect(said).toContainText('km/h sa stajanjima');
  await page.keyboard.press('Escape');
  await expect(said).toContainText('Linija 17: 23 prolaska.');
});

test('one crossing: who waits, by side, hour and line', async ({ page }) => {
  await open(page);
  const section = page.locator('#krizanje');
  await expect(section.locator('h3')).toContainText('najdulje čeka tko dolazi s jugozapada');
  await expect(section.locator('.gs-junction')).toHaveAttribute('aria-label', /sa sjevera[^:]*: 29–73 s/);
  await section.getByRole('img', { name: /Prosječno čekanje po satu/ }).focus();
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowRight');
  await expect(section.locator('.gs-tip')).toContainText('s');
});
