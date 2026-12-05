// /stats, the private operations page, in a real browser. The page is
// server-rendered with no JavaScript, so the fixture tests load the HTML the
// real renderer makes for four evidence states (ops-stats-fixtures.ts) and
// check what a reader meets: the faults first, the keyboard path, phone and
// desktop layout without sideways scrolling, and an axe pass. Each state is
// also saved as a full-page screenshot, light and dark, phone and desktop, in
// OPS_STATS_SCREENS (default test-results/ops-stats). The last test reads the
// local Worker's own /stats through the test-only Access bypass.
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { adminBypassToken } from './helpers';
import { OPS_STATES, opsPage, type OpsState } from './ops-stats-fixtures';

const SCREENS = process.env.OPS_STATS_SCREENS ?? join('test-results', 'ops-stats');
const TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];
const VIEWPORTS = { phone: { width: 390, height: 844 }, desktop: { width: 1440, height: 900 } } as const;

async function open(page: Page, state: OpsState, viewport: keyof typeof VIEWPORTS, scheme: 'light' | 'dark' = 'light'): Promise<void> {
  await page.setViewportSize(VIEWPORTS[viewport]);
  await page.emulateMedia({ colorScheme: scheme });
  await page.setContent(opsPage(state), { waitUntil: 'load' });
}

async function overflow(page: Page): Promise<number> {
  return page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
}

/** The cards in page order, as (id, level). */
async function cards(page: Page): Promise<[string, string][]> {
  return page.locator('.check').evaluateAll((els) => els.map((el) => [el.id.replace('provjera-', ''), el.className.replace('check lvl-', '')] as [string, string]));
}

test.describe('/stats operations page (fixtures)', () => {
  test.beforeAll(() => mkdirSync(SCREENS, { recursive: true }));

  test('backoff: the acquisition fault leads, with its deadline and the hours it emptied', async ({ page }) => {
    await open(page, 'backoff', 'desktop');
    expect(await page.title()).toBe('Kvar (3) · Kaj ima? · Stanje i statistika');
    expect((await cards(page)).slice(0, 3)).toEqual([['acquisition', 'fault'], ['freshness', 'fault'], ['gaps', 'fault']]);
    const first = page.locator('.check').first();
    await expect(first.locator('h3')).toHaveText(/Dohvat ZET-ovih podataka\s*✕\s*Kvar/);
    await expect(first.locator('.headline')).toHaveText('Zadnji uspješan dohvat bio je prije 2 h 23 min.');
    await expect(first.locator('.facts')).toContainText('ZET traži pauzu do');
    await expect(first.locator('.action')).toContainText('HTTP 429');
    await expect(first.locator('.evidence')).toHaveText('Dokaz: očitanje blizanca · danas 14:20:00 (upravo)');
    await expect(page.locator('#provjera-gaps .headline')).toHaveText('U zadnjem punom satu (13 h) nije prihvaćen nijedan novi okvir.');
    await expect(page.locator('table.hours td.h-zero')).toHaveCount(6); // 2-4 h yesterday, 11-13 h today
    await expect(page.locator('table.hours tbody tr').first().locator('td.h-provisional')).toHaveCount(1);
  });

  test('converging: a deploy still reaching the objects is a warning, not a fault', async ({ page }) => {
    await open(page, 'converging', 'desktop');
    expect(await page.title()).toBe('Pozor (2) · Kaj ima? · Stanje i statistika');
    expect((await cards(page)).slice(0, 2)).toEqual([['release', 'warn'], ['deployment', 'warn']]);
    await expect(page.locator('#provjera-deployment .headline')).toContainText('to traje do 6 min nakon objave');
    await expect(page.locator('#provjera-deployment .facts')).toContainText('još radi sa starijim izdanjem (9f8e7d6c)');
  });

  test('missing maintenance: absent evidence is "nije dostupno", never U redu, and the timetable faults lead', async ({ page }) => {
    await open(page, 'missing-maintenance', 'desktop');
    const all = await cards(page);
    expect(all.slice(0, 2)).toEqual([['joins', 'fault'], ['departures', 'fault']]);
    for (const id of ['release', 'maintenance', 'learning']) expect(all).toContainEqual([id, 'unknown']);
    await expect(page.locator('#provjera-maintenance .headline')).toHaveText('Automatsko održavanje voznog reda još se nije javilo.');
    await expect(page.locator('#provjera-joins .headline')).toHaveText('Samo 0 od 236 vožnji ima par u voznom redu modela (0 %).');
    await expect(page.locator('#provjera-departures .headline')).toContainText('Polasci su istekli 2. 10. 2026.');
    // Legacy days carry no HTTP status: their 429 column says unknown, not 0.
    await expect(page.getByRole('region', { name: 'Promatranje po danu' }).getByText('nepoznato').first()).toBeVisible();
  });

  test('ok: every check passes and the facts wait one click away', async ({ page }) => {
    await open(page, 'ok', 'desktop');
    expect(await page.title()).toBe('Kaj ima? · Stanje i statistika');
    expect((await cards(page)).every(([, level]) => level === 'ok')).toBe(true);
    await expect(page.locator('.first')).toHaveText('Nijedna provjera nije u kvaru ni na upozorenju.');
    const details = page.locator('#provjera-acquisition details');
    await expect(details).not.toHaveAttribute('open', '');
    await details.locator('summary').focus();
    await page.keyboard.press('Enter');
    await expect(details).toHaveAttribute('open', '');
    await expect(details.locator('.facts')).toContainText('Zadnji uspješan dohvat');
  });

  test('the keyboard path: skip link, period, exports, then the cards that need attention', async ({ page }) => {
    await open(page, 'backoff', 'desktop');
    await page.keyboard.press('Tab');
    await expect(page.getByRole('link', { name: 'Preskoči na sadržaj' })).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(page.getByRole('link', { name: '7 d' })).toBeFocused();
    await page.keyboard.press('Shift+Tab');
    await page.keyboard.press('Enter');
    await expect(page.locator('main')).toBeFocused();
    await page.keyboard.press('Tab');
    const firstFault = page.locator('.first a').first();
    await expect(firstFault).toBeFocused();
    await expect(firstFault).toHaveText('Dohvat ZET-ovih podataka');
    await page.keyboard.press('Enter');
    expect(await page.evaluate(() => location.hash)).toBe('#provjera-acquisition');
    // A wide table scrolls by keyboard: its region is a tab stop with a name.
    const region = page.getByRole('region', { name: 'Promatranje po danu' });
    await region.focus();
    await expect(region).toBeFocused();
  });

  for (const state of OPS_STATES) {
    test(`${state}: phone and desktop, light and dark, without sideways scrolling; axe clean`, async ({ page }) => {
      for (const viewport of ['phone', 'desktop'] as const) {
        for (const scheme of ['light', 'dark'] as const) {
          await open(page, state, viewport, scheme);
          expect(await overflow(page), `${state} ${viewport} ${scheme} scrolls sideways`).toBeLessThanOrEqual(0);
          await page.screenshot({ path: join(SCREENS, `${state}-${viewport}-${scheme}.png`), fullPage: true });
          await page.screenshot({ path: join(SCREENS, `${state}-${viewport}-${scheme}-top.png`) });
          if (scheme === 'light' || viewport === 'desktop') {
            const results = await new AxeBuilder({ page }).withTags(TAGS).analyze();
            expect(results.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).slice(0, 3).join(', ')}`)).toEqual([]);
          }
        }
      }
    });
  }
});

test.describe('/stats on the local Worker', () => {
  test('answers with the status section, every card judged from what the local objects said', async ({ page }) => {
    const token = adminBypassToken();
    test.skip(!token, 'no E2E_ADMIN_BYPASS (env or .dev.vars)');
    await page.setExtraHTTPHeaders({ 'x-e2e-admin-bypass': token! });
    await page.setViewportSize(VIEWPORTS.desktop);
    const response = await page.goto('/stats?days=7');
    expect(response?.status()).toBe(200);
    await expect(page.getByRole('heading', { level: 2, name: 'Stanje sustava' })).toBeVisible();
    await expect(page.locator('.check')).toHaveCount(10);
    // The health answer is read in process: the deployment card judges real DO identities, not "nije pročitano".
    await expect(page.locator('#provjera-deployment .headline')).not.toHaveText('Stanje objave nije pročitano.');
    expect(await overflow(page)).toBeLessThanOrEqual(0);
    // Rework L9: MetricsDO renders the page (on a fresh local store, the empty-window notice); the session, screen,
    // /hitno and City-dataset blocks are gone either way.
    await expect(page.locator('main')).not.toContainText(/sesij|zaslon|hitno|grad\.csv/i);
    expect((await page.request.get('/stats/grad.csv?days=7', { headers: { 'x-e2e-admin-bypass': token! } })).status()).toBe(404);
    await page.screenshot({ path: join(SCREENS, 'local-worker-desktop.png'), fullPage: true });
  });
});
