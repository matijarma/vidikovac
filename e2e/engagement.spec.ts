// The optional page-engagement collector (app/src/engagement.ts) against the
// real local Worker: real tokens from /api/engagement/start, real events into
// MetricsDO, and the stored counters read back from the operator export.
//
// Playwright's Chromium reports navigator.webdriver, which the collector treats
// as automation and never counts. The "ordinary browser" contexts below hide
// that one flag, and present the Desktop Chrome or Pixel user agent (a headless
// user agent is automation to the Worker too); the last exclusion case keeps
// the flag to prove the default stays uncounted. Each counting case waits out
// the real ten-second minimum.
import { devices, expect, test, type APIRequestContext, type Browser, type BrowserContext, type Page, type Response } from '@playwright/test';
import {
  ENGAGEMENT_EVENT_PATH,
  ENGAGEMENT_START_PATH,
  ENGAGEMENT_TOKEN_TTL_MS,
  ENGAGEMENT_VISIBLE_MS,
  type EngagementStartResponse,
} from '../shared/engagement';
import { APP_URL, adminBypassToken, localContext, provisionKiosk, readDataToken, readPairing, unlockOnPhone } from './helpers';

type Device = 'Desktop Chrome' | 'Pixel 7';

async function browserContext(browser: Browser, device: Device, init?: () => void): Promise<BrowserContext> {
  const context = await localContext(browser, { ...devices[device], locale: 'hr-HR', timezoneId: 'Europe/Zagreb' });
  if (init) await context.addInitScript(init);
  return context;
}

/** An ordinary browser: the automation flag hidden, nothing else changed. */
function ordinary(browser: Browser, device: Device = 'Desktop Chrome', extra?: () => void): Promise<BrowserContext> {
  return browserContext(browser, device, () => {
    Object.defineProperty(Navigator.prototype, 'webdriver', { configurable: true, get: () => false });
  }).then(async (context) => {
    if (extra) await context.addInitScript(extra);
    return context;
  });
}

interface Seen { path: string; body: Record<string, unknown>; headers: Record<string, string>; page: string }

/** Every engagement request the page sends, with the address of the document that sent it. */
function watch(page: Page): Seen[] {
  const seen: Seen[] = [];
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (!url.pathname.startsWith('/api/engagement/')) return;
    seen.push({ path: url.pathname, body: request.postDataJSON() as Record<string, unknown>, headers: request.headers(), page: request.frame().url() });
  });
  return seen;
}

const isStart = (r: Response): boolean => new URL(r.url()).pathname === ENGAGEMENT_START_PATH;
const isEvent = (milestone: string) => (r: Response): boolean =>
  new URL(r.url()).pathname === ENGAGEMENT_EVENT_PATH && (r.request().postDataJSON() as { milestone?: string } | null)?.milestone === milestone;

/** Today's stored engagement counters, summed per `event|surface|cohort`, from the operator export (test bypass). */
async function counts(request: APIRequestContext): Promise<Map<string, number>> {
  const token = adminBypassToken();
  expect(token, 'E2E_ADMIN_BYPASS (env or .dev.vars)').toBeTruthy();
  const res = await request.get(`${APP_URL}/stats/data.json?days=1`, { headers: { 'x-e2e-admin-bypass': token! } });
  expect(res.status()).toBe(200);
  const json = (await res.json()) as { rows: { event: string; dim1: string; dim2: string; count: number }[] };
  const out = new Map<string, number>();
  for (const r of json.rows) {
    if (r.event !== 'page_visible' && r.event !== 'page_engaged') continue;
    const key = `${r.event}|${r.dim1}|${r.dim2}`;
    out.set(key, (out.get(key) ?? 0) + r.count);
  }
  return out;
}
const delta = (before: Map<string, number>, after: Map<string, number>, key: string): number => (after.get(key) ?? 0) - (before.get(key) ?? 0);

/** The claims of a token, read the way the Worker signed them (base64url JSON before the dot). */
function claims(token: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(token.split('.')[0]!, 'base64url').toString('utf8')) as Record<string, unknown>;
}

test.describe('anonymous page engagement against the local Worker', () => {
  test('a public page: one memory-only token, then one qualified and one interacted opening, each stored once', async ({ browser, request }) => {
    const before = await counts(request);
    const context = await ordinary(browser);
    try {
      const page = await context.newPage();
      const seen = watch(page);
      const started = page.waitForResponse(isStart);
      const collector = page.waitForRequest((r) => /\/assets\/engagement-(?!hooks)/.test(new URL(r.url()).pathname));
      await page.goto('/privatnost/?dani=7#tocka-4');
      // The collector arrives after the page, from this origin.
      expect(new URL((await collector).url()).origin).toBe(APP_URL);
      const start = await started;
      const startedAt = Date.now();
      expect(start.status()).toBe(200);
      const answer = (await start.json()) as EngagementStartResponse;
      expect(answer.notBefore - answer.serverNow).toBe(ENGAGEMENT_VISIBLE_MS);
      expect(answer.expiresAt - answer.serverNow).toBe(ENGAGEMENT_TOKEN_TTL_MS);
      expect(claims(answer.token)).toMatchObject({ surface: 'privacy', cohort: 'public' });
      expect(Object.keys(claims(answer.token)).sort()).toEqual(['cohort', 'expiresAt', 'issuedAt', 'nonce', 'notBefore', 'surface']);
      expect(start.request().postDataJSON()).toEqual({ surface: 'privacy' });
      const startHeaders = await start.request().allHeaders();
      expect(startHeaders.origin).toBe(APP_URL);
      expect(startHeaders.referer).toBeUndefined();
      expect(startHeaders.authorization).toBeUndefined();

      const visible = await page.waitForResponse(isEvent('visible'), { timeout: 30_000 });
      expect(Date.now() - startedAt).toBeGreaterThanOrEqual(ENGAGEMENT_VISIBLE_MS - 500);
      expect(visible.status()).toBe(204);
      expect(visible.request().postDataJSON()).toEqual({ token: answer.token, milestone: 'visible' });
      const engaged = page.waitForResponse(isEvent('engaged'));
      await page.locator('h1').click();
      expect((await engaged).status()).toBe(204);
      // Exactly start, visible, engaged: further activations ask for nothing more.
      await page.locator('h1').click();
      await page.keyboard.press('a');
      await page.waitForTimeout(1_000);
      expect(seen.map((s) => [s.path, s.body.milestone ?? s.body.surface])).toEqual([
        [ENGAGEMENT_START_PATH, 'privacy'],
        [ENGAGEMENT_EVENT_PATH, 'visible'],
        [ENGAGEMENT_EVENT_PATH, 'engaged'],
      ]);

      // The server's replay protection: the same token and milestone again is answered alike and never counted twice.
      const replay = await page.evaluate(async ({ path, token }) => {
        const res = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token, milestone: 'engaged' }) });
        return res.status;
      }, { path: ENGAGEMENT_EVENT_PATH, token: answer.token });
      expect(replay).toBe(204);
      const after = await counts(request);
      expect(delta(before, after, 'page_visible|privacy|public')).toBe(1);
      expect(delta(before, after, 'page_engaged|privacy|public')).toBe(1);

      // Nothing from the address rides along; nothing is kept in the browser.
      for (const s of seen) expect(JSON.stringify(s.body)).not.toMatch(/dani|tocka/);
      const kept = await page.evaluate(() => ({ local: JSON.stringify({ ...localStorage }), session: JSON.stringify({ ...sessionStorage }), cookie: document.cookie }));
      expect(`${kept.local}${kept.session}${kept.cookie}`).not.toContain(answer.token.split('.')[0]!);
      expect(kept.cookie).toBe('');

      // A reload is a new document with its own token.
      const restarted = page.waitForResponse(isStart);
      await page.reload();
      const second = (await (await restarted).json()) as EngagementStartResponse;
      expect(second.token).not.toBe(answer.token);
    } finally {
      await context.close();
    }
  });

  test('zero-JavaScript pages, an embedded copy, DEV, Do Not Track, GPC and an automated browser ask for nothing', async ({ browser }) => {
    const cases: { name: string; path: string; context: () => Promise<BrowserContext>; zeroJs?: boolean }[] = [
      { name: '/hitno', path: '/hitno', context: () => ordinary(browser), zeroJs: true },
      { name: '/open/', path: '/open/', context: () => ordinary(browser), zeroJs: true },
      { name: 'the embedded statistics', path: '/statistika/?ugradeno=1', context: () => ordinary(browser) },
      { name: 'DEV', path: '/privatnost/?DEV', context: () => ordinary(browser) },
      { name: 'Do Not Track', path: '/privatnost/', context: () => ordinary(browser, 'Desktop Chrome', () => { Object.defineProperty(Navigator.prototype, 'doNotTrack', { configurable: true, get: () => '1' }); }) },
      { name: 'Global Privacy Control', path: '/privatnost/', context: () => ordinary(browser, 'Desktop Chrome', () => { Object.defineProperty(Navigator.prototype, 'globalPrivacyControl', { configurable: true, get: () => true }); }) },
      { name: 'an automated browser (Playwright as it is)', path: '/privatnost/', context: () => browserContext(browser, 'Desktop Chrome') },
    ];
    for (const c of cases) {
      const context = await c.context();
      try {
        const page = await context.newPage();
        const seen = watch(page);
        await page.goto(c.path);
        if (c.zeroJs) expect(await page.locator('script').count(), c.name).toBe(0);
        // A real click (a trusted activation) on the heading, never on a link.
        const heading = page.locator('h1').first();
        if (await heading.isVisible()) await heading.click({ position: { x: 1, y: 1 } });
        else await page.mouse.click(1, 1);
        await page.waitForTimeout(2_500);
        expect(seen, c.name).toEqual([]);
      } finally {
        await context.close();
      }
    }
  });

  test('the kiosk wizard counts only once somebody uses it', async ({ browser, request }) => {
    const before = await counts(request);
    const context = await ordinary(browser);
    try {
      const page = await context.newPage();
      await page.setViewportSize({ width: 1366, height: 768 });
      const seen = watch(page);
      await page.goto('/kiosk/');
      await expect(page.getByTestId('kiosk-setup')).toBeVisible();
      // A wizard on a screen nobody touches is not a visitor.
      await page.waitForTimeout(3_000);
      expect(seen).toEqual([]);
      // The optional collector retries transient failures while the kiosk's
      // cold preview is loading; judge the successful token and stored count.
      const started = page.waitForResponse(r => isStart(r) && r.status() === 200, { timeout: 60_000 });
      const engaged = page.waitForResponse(isEvent('engaged'), { timeout: 60_000 });
      await page.getByTestId('setup-preview').click();
      const start = await started;
      expect(start.status()).toBe(200);
      expect(start.request().postDataJSON()).toEqual({ surface: 'kiosk-setup' });
      expect((await engaged).status()).toBe(204);
      const after = await counts(request);
      expect(delta(before, after, 'page_visible|kiosk-setup|public')).toBe(1);
      expect(delta(before, after, 'page_engaged|kiosk-setup|public')).toBe(1);
    } finally {
      await context.close();
    }
  });

  test('a live session counts under its own cohort with its data token, the running screen never, the code hop not at all', async ({ browser, request }) => {
    const before = await counts(request);
    const kioskContext = await ordinary(browser);
    const phoneContext = await ordinary(browser, 'Pixel 7');
    try {
      const { kioskUrl } = await provisionKiosk(request, APP_URL);
      const kiosk = await kioskContext.newPage();
      await kiosk.setViewportSize({ width: 1920, height: 1080 });
      const kioskSeen = watch(kiosk);
      // The collector's own chunk (not the small hooks module every page carries).
      const collectorLoads: string[] = [];
      kiosk.on('request', (r) => { const path = new URL(r.url()).pathname; if (/\/assets\/engagement-(?!hooks)/.test(path)) collectorLoads.push(path); });
      await kiosk.goto(kioskUrl);
      const { scanUrl } = await readPairing(kiosk, APP_URL);
      const phone = await phoneContext.newPage();
      const phoneSeen = watch(phone);
      const started = phone.waitForResponse(isStart, { timeout: 60_000 });
      await unlockOnPhone(phone, scanUrl, '10 minuta');
      const start = await started;
      expect(start.status()).toBe(200);
      expect(start.request().postDataJSON()).toEqual({ surface: 'dashboard' });
      const dataToken = await readDataToken(phone);
      expect(dataToken).toBeTruthy();
      expect((await start.request().allHeaders()).authorization).toBe(`Bearer ${dataToken}`);
      const answer = (await start.json()) as EngagementStartResponse;
      // The token names the cohort only: no room, no screen, no data token.
      expect(claims(answer.token)).toMatchObject({ surface: 'dashboard', cohort: 'session-venue' });
      expect(JSON.stringify(claims(answer.token))).not.toContain(dataToken!);
      const visible = await phone.waitForResponse(isEvent('visible'), { timeout: 30_000 });
      expect(visible.status()).toBe(204);
      expect((await visible.request().allHeaders()).authorization).toBeUndefined();
      const after = await counts(request);
      expect(delta(before, after, 'page_visible|dashboard|session-venue')).toBe(1);
      // The code page handed over to /d/ without a collector of its own; the running screen asked for nothing.
      expect(phoneSeen.filter((s) => s.path === ENGAGEMENT_START_PATH).map((s) => [s.body.surface, new URL(s.page).pathname])).toEqual([['dashboard', '/d/']]);
      expect(kioskSeen).toEqual([]);
      expect(collectorLoads, 'a running screen never even loads the collector').toEqual([]);
    } finally {
      await phoneContext.close();
      await kioskContext.close();
    }
  });
});
