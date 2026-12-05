// The optional page-engagement collector (app/src/engagement.ts) against the
// real local Worker: real tokens from /api/engagement/start, real events into
// MetricsDO, and the stored counters read back from the operator export.
//
// The contract since the December 2026 rework (worker/routes/engagement.ts):
// one `public` cohort; the app at / counts as `dashboard` with no credential at
// all; `about` is /o-aplikaciji/; the retired surfaces (landing, code-entry,
// kiosk-setup) are refused with 400; tokens are signed under ENGAGEMENT_SECRET.
//
// Playwright's Chromium reports navigator.webdriver, which the collector treats
// as automation and never counts. The "ordinary browser" contexts below hide
// that one flag, and present the Desktop Chrome or Pixel user agent (a headless
// user agent is automation to the Worker too); the last exclusion case keeps
// the flag to prove the default stays uncounted. Each counting case waits out
// the real ten-second minimum.
import { createHmac } from 'node:crypto';
import { devices, expect, test, type APIRequestContext, type Browser, type BrowserContext, type Page, type Response } from '@playwright/test';
import {
  ENGAGEMENT_EVENT_PATH,
  ENGAGEMENT_START_PATH,
  ENGAGEMENT_TOKEN_TTL_MS,
  ENGAGEMENT_VISIBLE_MS,
  type EngagementStartResponse,
} from '../shared/engagement';
import { APP_URL, adminBypassToken, devVar, localContext } from './helpers';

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

/** Whether `secret` signed the token: HMAC-SHA256 under the key derived from it for the domain 'engagement-v1'
 *  (worker/engagement.ts signEngagementToken and ENGAGEMENT_SIGNING_DOMAIN). */
function signedWith(token: string, secret: string): boolean {
  const [payload, mac] = token.split('.');
  const key = createHmac('sha256', secret).update('engagement-v1').digest();
  return createHmac('sha256', key).update(payload!).digest('base64url') === mac;
}

/** The local Worker's ENGAGEMENT_SECRET (.dev.vars); undefined against a hosted target, whose secret stays there. */
function engagementSecret(): string | undefined {
  const secret = devVar('ENGAGEMENT_SECRET');
  if (!process.env.E2E_APP_URL) expect(secret, 'ENGAGEMENT_SECRET (env or .dev.vars, from .dev.vars.example)').toBeTruthy();
  return process.env.E2E_APP_URL ? undefined : secret;
}

/** POST /api/engagement/start from the page, as the collector sends it; the status and the body, if any. */
function askStart(page: Page, body: unknown, headers: Record<string, string> = {}): Promise<{ status: number; json: unknown }> {
  return page.evaluate(async ({ path, body, headers }) => {
    const res = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
    const text = await res.text();
    return { status: res.status, json: text ? JSON.parse(text) as unknown : null };
  }, { path: ENGAGEMENT_START_PATH, body, headers });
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

  test('a zero-JavaScript page, an embedded copy, DEV, Do Not Track, GPC and an automated browser ask for nothing', async ({ browser }) => {
    test.setTimeout(240_000); // eight documents, the /dev/ grid with two frames of the app among them
    const cases: { name: string; path: string; context: () => Promise<BrowserContext>; zeroJs?: boolean }[] = [
      { name: '/open/', path: '/open/', context: () => ordinary(browser), zeroJs: true },
      { name: 'the embedded statistics', path: '/statistika/?ugradeno=1', context: () => ordinary(browser) },
      { name: 'DEV on the app', path: '/?DEV', context: () => ordinary(browser, 'Pixel 7') },
      { name: 'DEV on a page', path: '/privatnost/?DEV', context: () => ordinary(browser) },
      { name: 'the /dev/ grid and its two frames of /?DEV', path: '/dev/', context: () => ordinary(browser) },
      { name: 'Do Not Track', path: '/', context: () => ordinary(browser, 'Desktop Chrome', () => { Object.defineProperty(Navigator.prototype, 'doNotTrack', { configurable: true, get: () => '1' }); }) },
      { name: 'Global Privacy Control', path: '/privatnost/', context: () => ordinary(browser, 'Desktop Chrome', () => { Object.defineProperty(Navigator.prototype, 'globalPrivacyControl', { configurable: true, get: () => true }); }) },
      { name: 'an automated browser (Playwright as it is)', path: '/', context: () => browserContext(browser, 'Desktop Chrome') },
    ];
    for (const c of cases) {
      const context = await c.context();
      try {
        const page = await context.newPage();
        const seen = watch(page);
        await page.goto(c.path);
        if (c.zeroJs) expect(await page.locator('script').count(), c.name).toBe(0);
        // A trusted activation that moves nothing: a key press (keydown is one of the collector's activation events),
        // so no click lands on a link, a map or a visually hidden heading.
        await page.keyboard.press('Shift');
        await page.waitForTimeout(2_500);
        expect(seen, c.name).toEqual([]);
      } finally {
        await context.close();
      }
    }
  });

  test('the app at /: one dashboard token under the public cohort with no credential, and the visit counts once', async ({ browser, request }) => {
    const before = await counts(request);
    const secret = engagementSecret();
    const context = await ordinary(browser, 'Pixel 7');
    try {
      const page = await context.newPage();
      const seen = watch(page);
      const started = page.waitForResponse(isStart, { timeout: 60_000 });
      await page.goto('/');
      const start = await started;
      expect(start.status()).toBe(200);
      expect(start.request().postDataJSON()).toEqual({ surface: 'dashboard' });
      // No code, no session, no data token: nothing rides along but the surface.
      expect((await start.request().allHeaders()).authorization).toBeUndefined();
      const answer = (await start.json()) as EngagementStartResponse;
      expect(claims(answer.token)).toMatchObject({ surface: 'dashboard', cohort: 'public' });
      expect(Object.keys(claims(answer.token)).sort()).toEqual(['cohort', 'expiresAt', 'issuedAt', 'nonce', 'notBefore', 'surface']);
      if (secret) {
        expect(signedWith(answer.token, secret), 'the token is signed under ENGAGEMENT_SECRET').toBe(true);
        expect(signedWith(answer.token, `${secret}-other`)).toBe(false);
      }
      const visible = await page.waitForResponse(isEvent('visible'), { timeout: 30_000 });
      expect(visible.status()).toBe(204);
      expect((await visible.request().allHeaders()).authorization).toBeUndefined();

      // Moving between Sada, Karta and Još only changes the fragment: the same document, the same visit.
      for (const hash of ['#layer=u-pokretu', '#layer=kultura', '#layer=grad-sada']) {
        await page.evaluate((h) => { location.hash = h; }, hash);
        await page.waitForTimeout(700);
      }
      // The same milestone again is answered alike and never counted twice.
      const replay = await page.evaluate(async ({ path, token }) => {
        const res = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token, milestone: 'visible' }) });
        return res.status;
      }, { path: ENGAGEMENT_EVENT_PATH, token: answer.token });
      expect(replay).toBe(204);
      expect(seen.filter((s) => s.path === ENGAGEMENT_START_PATH).map((s) => [s.body.surface, new URL(s.page).pathname])).toEqual([['dashboard', '/']]);

      const after = await counts(request);
      expect(delta(before, after, 'page_visible|dashboard|public')).toBe(1);
      // Every counter that moved is the public cohort's: the session cohorts left with the screens.
      const moved = [...after.keys()].filter((key) => delta(before, after, key) !== 0);
      expect(moved.filter((key) => !key.endsWith('|public'))).toEqual([]);
    } finally {
      await context.close();
    }
  });

  test('about counts under public; landing, code-entry, kiosk-setup and a cohort in the body are refused with 400', async ({ browser }) => {
    const secret = engagementSecret();
    const context = await ordinary(browser);
    try {
      const page = await context.newPage();
      // A page in DEV runs no collector of its own, so the requests below are the only engagement traffic of this
      // document; they carry no ?DEV themselves, and the Worker judges each as it would any page's.
      await page.goto('/privatnost/?DEV');
      for (const surface of ['landing', 'code-entry', 'kiosk-setup']) {
        expect(await askStart(page, { surface }), surface).toEqual({ status: 400, json: { error: 'bad-request' } });
      }
      expect(await askStart(page, { surface: 'dashboard', cohort: 'session-venue' }), 'a cohort named by the page').toEqual({ status: 400, json: { error: 'bad-request' } });

      const about = await askStart(page, { surface: 'about' });
      expect(about.status).toBe(200);
      const aboutToken = (about.json as EngagementStartResponse).token;
      expect(claims(aboutToken)).toMatchObject({ surface: 'about', cohort: 'public' });
      if (secret) expect(signedWith(aboutToken, secret)).toBe(true);

      // A bearer from an old tab changes nothing: the Worker reads no credential, and the cohort stays public.
      const bearer = await askStart(page, { surface: 'dashboard' }, { authorization: 'Bearer old-session-data-token' });
      expect(bearer.status).toBe(200);
      expect(claims((bearer.json as EngagementStartResponse).token)).toMatchObject({ surface: 'dashboard', cohort: 'public' });
    } finally {
      await context.close();
    }
  });
});
