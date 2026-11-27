// Which /hitno requests the hitno_view counter measures, and that the one write
// it makes outlives the response. Driven through the real dispatcher
// (worker/routes/open.ts handleOpen) and the real recordMetric, in node: the
// Cache API is an in-memory map and MetricsDO is replaced at its binding
// (../pairing/metrics-fake.ts). What is counted is a coarse cut, not a count of
// people: the names below say what a request is, never that it was a person.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../../worker/env';
import { countsAsHitnoView } from '../../worker/hitno/route';
import { BOT_UA_RE, isBot, isDeliveredHtml, isMeasuredDocumentRequest, isSpeculative, isTopLevelNavigation } from '../../worker/open/http';
import { handleOpen } from '../../worker/routes/open';
import { HITNO_SECURITY_HEADERS } from '../../worker/security-headers';
import { brokenMetrics, delayedMetrics, holdingContext, unsettledCount } from '../pairing/metrics-fake';

const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
/** What a current browser sends when someone opens the page in a tab. */
const NAVIGATION = { 'user-agent': BROWSER_UA, 'sec-fetch-dest': 'document', 'sec-fetch-mode': 'navigate', 'sec-fetch-site': 'none', 'sec-fetch-user': '?1' };

/** caches.default as a map keyed by URL, so a second request of the minute is a hit. */
function memoryCache(): { entries: Map<string, Response>; default: Pick<Cache, 'match' | 'put'> } {
  const entries = new Map<string, Response>();
  const keyOf = (key: RequestInfo | URL) => (typeof key === 'string' ? key : key instanceof URL ? key.href : key.url);
  return {
    entries,
    default: {
      match: async (key: RequestInfo | URL) => entries.get(keyOf(key))?.clone(),
      put: async (key: RequestInfo | URL, response: Response) => {
        entries.set(keyOf(key), response);
      },
    },
  };
}

let cache: ReturnType<typeof memoryCache>;
let feedCalls = 0;
const getModules = async () => {
  feedCalls += 1;
  return [];
};

beforeEach(() => {
  cache = memoryCache();
  feedCalls = 0;
  vi.stubGlobal('caches', { default: cache.default });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function withCf(request: Request, cf: unknown): Request {
  Object.defineProperty(request, 'cf', { value: cf, configurable: true });
  return request;
}

function hitnoRequest(init: { method?: string; headers?: Record<string, string>; search?: string; cf?: unknown } = {}): Request {
  const request = new Request(`https://hitno-count.test/hitno${init.search ?? ''}`, {
    method: init.method ?? 'GET',
    headers: init.headers ?? NAVIGATION,
  });
  return init.cf === undefined ? request : withCf(request, init.cf);
}

async function open(request: Request, over: Partial<Env> = {}) {
  const { binding, writes } = delayedMetrics();
  const { ctx, held } = holdingContext();
  const env = { RL_OPEN: { limit: async () => ({ success: true }) }, METRICS_DO: binding, ...over } as unknown as Env;
  const response = await handleOpen(request, env, ctx, new URL(request.url), { getModules });
  return { response: response!, writes, held };
}

describe('the coarse automation filter (isBot): not proof of a person, only what plainly is not one', () => {
  it.each([
    ['Googlebot', 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)'],
    ['bingbot', 'Mozilla/5.0 (compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm)'],
    ['facebookexternalhit', 'facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)'],
    ['CensysInspect', 'Mozilla/5.0 (compatible; CensysInspect/1.1; +https://about.censys.io/)'],
    ['curl', 'curl/8.5.0'],
    ['python-requests', 'python-requests/2.31.0'],
    ['Wget', 'Wget/1.21.4'],
    ['HeadlessChrome', 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/120.0.0.0 Safari/537.36'],
    ['Lighthouse', 'Mozilla/5.0 (Linux; Android 11; moto g power (2022)) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/119.0.0.0 Mobile Safari/537.36 Chrome-Lighthouse'],
    ['UptimeRobot', 'Mozilla/5.0+(compatible; UptimeRobot/2.0; http://www.uptimerobot.com/)'],
    ['Uptime Kuma', 'Uptime-Kuma/1.23.11'],
    ['Go-http-client', 'Go-http-client/1.1'],
    ['WhatsApp preview', 'WhatsApp/2.23.20.0 A'],
    ['Slack preview', 'Slackbot-LinkExpanding 1.0 (+https://api.slack.com/robots)'],
    ['zgrab', 'Mozilla/5.0 zgrab/0.x'],
  ])('flags %s by its User-Agent', (_name, ua) => {
    expect(BOT_UA_RE.test(ua)).toBe(true);
    expect(isBot(new Request('https://x.test/hitno', { headers: { 'user-agent': ua } }))).toBe(true);
  });

  it('flags a missing, empty or blank User-Agent', () => {
    expect(isBot(new Request('https://x.test/hitno'))).toBe(true);
    expect(isBot(new Request('https://x.test/hitno', { headers: { 'user-agent': '' } }))).toBe(true);
    expect(isBot(new Request('https://x.test/hitno', { headers: { 'user-agent': '   ' } }))).toBe(true);
  });

  it('flags what Cloudflare\'s edge marked a verified bot, whatever its User-Agent says', () => {
    const request = withCf(new Request('https://x.test/hitno', { headers: { 'user-agent': BROWSER_UA } }), { botManagement: { verifiedBot: true } });
    expect(isBot(request)).toBe(true);
  });

  it('reads a missing cf, a missing botManagement or a false verifiedBot as no verdict, and falls back to the User-Agent', () => {
    const browser = () => new Request('https://x.test/hitno', { headers: { 'user-agent': BROWSER_UA } });
    expect(isBot(browser())).toBe(false);
    expect(isBot(withCf(browser(), {}))).toBe(false);
    expect(isBot(withCf(browser(), { botManagement: null }))).toBe(false);
    expect(isBot(withCf(browser(), { botManagement: {} }))).toBe(false);
    expect(isBot(withCf(browser(), { botManagement: { verifiedBot: false, score: 1 } }))).toBe(false);
    // Only the literal `true` from the edge counts; a truthy string is not that.
    expect(isBot(withCf(browser(), { botManagement: { verifiedBot: 'true' } }))).toBe(false);
  });

  it.each([
    ['Chrome on Windows', BROWSER_UA],
    ['Safari on iPhone', 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1'],
    ['Firefox on Android', 'Mozilla/5.0 (Android 14; Mobile; rv:131.0) Gecko/131.0 Firefox/131.0'],
    ['Samsung Internet', 'Mozilla/5.0 (Linux; Android 14; SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/25.0 Chrome/121.0.0.0 Mobile Safari/537.36'],
    ['Edge', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0'],
    ['Facebook\'s in-app browser', 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 [FBAN/FBIOS;FBAV/470.0.0.40.97;FBBV/618000000;FBDV/iPhone15,2;FBMD/iPhone;FBSN/iOS;FBSV/17.5;FBSS/3;FBCR/;FBID/phone;FBLC/hr_HR;FBOP/80]'],
    ['Instagram\'s in-app browser', 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/131.0.0.0 Mobile Safari/537.36 Instagram 355.0.0.36.111 Android'],
  ])('lets a browser User-Agent through (%s); that is not a finding that a person sent it', (_name, ua) => {
    expect(isBot(new Request('https://x.test/hitno', { headers: { 'user-agent': ua } }))).toBe(false);
  });
});

describe('the request shape a measured /hitno load has', () => {
  it('excludes prefetch, prerender and preview loads by Sec-Purpose, Purpose, X-Purpose and X-Moz', () => {
    const with_ = (headers: Record<string, string>) => new Request('https://x.test/hitno', { headers });
    expect(isSpeculative(with_({ 'sec-purpose': 'prefetch' }))).toBe(true);
    expect(isSpeculative(with_({ 'sec-purpose': 'prefetch;prerender' }))).toBe(true);
    expect(isSpeculative(with_({ 'sec-purpose': 'prefetch;anonymous-client-ip' }))).toBe(true);
    expect(isSpeculative(with_({ purpose: 'prefetch' }))).toBe(true);
    expect(isSpeculative(with_({ 'x-purpose': 'preview' }))).toBe(true);
    expect(isSpeculative(with_({ 'x-moz': 'prefetch' }))).toBe(true);
    expect(isSpeculative(with_({}))).toBe(false);
  });

  it('takes a missing Sec-Fetch-Dest/Mode as an older browser, and when present requires document and navigate', () => {
    const with_ = (headers: Record<string, string>) => new Request('https://x.test/hitno', { headers });
    expect(isTopLevelNavigation(with_({}))).toBe(true);
    expect(isTopLevelNavigation(with_({ 'sec-fetch-dest': 'document', 'sec-fetch-mode': 'navigate' }))).toBe(true);
    expect(isTopLevelNavigation(with_({ 'sec-fetch-dest': 'document' }))).toBe(true);
    expect(isTopLevelNavigation(with_({ 'sec-fetch-dest': 'iframe', 'sec-fetch-mode': 'navigate' }))).toBe(false);
    expect(isTopLevelNavigation(with_({ 'sec-fetch-dest': 'nested-document', 'sec-fetch-mode': 'navigate' }))).toBe(false);
    expect(isTopLevelNavigation(with_({ 'sec-fetch-dest': 'empty', 'sec-fetch-mode': 'cors' }))).toBe(false);
    expect(isTopLevelNavigation(with_({ 'sec-fetch-dest': 'image', 'sec-fetch-mode': 'no-cors' }))).toBe(false);
    expect(isTopLevelNavigation(with_({ 'sec-fetch-mode': 'cors' }))).toBe(false);
  });

  it('measures a GET only, never a HEAD', () => {
    expect(isMeasuredDocumentRequest(new Request('https://x.test/hitno', { headers: NAVIGATION }))).toBe(true);
    expect(isMeasuredDocumentRequest(new Request('https://x.test/hitno', { method: 'HEAD', headers: NAVIGATION }))).toBe(false);
  });

  it('counts a delivered page only: a 2xx with an HTML body', () => {
    expect(isDeliveredHtml(new Response('<p>', { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } }))).toBe(true);
    expect(isDeliveredHtml(new Response(null, { status: 204, headers: { 'content-type': 'text/html' } }))).toBe(false);
    expect(isDeliveredHtml(new Response(null, { status: 200, headers: { 'content-type': 'text/html' } }))).toBe(false);
    expect(isDeliveredHtml(new Response('<p>', { status: 200, headers: { 'content-type': 'text/htmlish' } }))).toBe(false);
    expect(isDeliveredHtml(new Response('<p>', { status: 503, headers: { 'content-type': 'text/html; charset=utf-8' } }))).toBe(false);
    expect(isDeliveredHtml(new Response('<p>', { status: 429, headers: { 'content-type': 'text/html; charset=utf-8' } }))).toBe(false);
    expect(isDeliveredHtml(new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }))).toBe(false);
    expect(isDeliveredHtml(new Response('x', { status: 200, headers: { 'content-type': '' } }))).toBe(false);
  });

  it('never counts DEV', () => {
    const page = new Response('<p>', { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
    const request = new Request('https://x.test/hitno?DEV', { headers: NAVIGATION });
    expect(countsAsHitnoView(request, new URL(request.url), page)).toBe(false);
    const plain = new Request('https://x.test/hitno', { headers: NAVIGATION });
    expect(countsAsHitnoView(plain, new URL(plain.url), page)).toBe(true);
  });
});

describe('GET /hitno: what one hitno_view is written for', () => {
  it('a document GET, rendered: one write, still in flight when the page is returned and held by ctx until it lands', async () => {
    const { response, writes, held } = await open(hitnoRequest());
    expect(response.status).toBe(200);
    expect(feedCalls).toBe(1);
    const html = await response.text();
    expect(html).not.toContain('<script');
    for (const [name, value] of Object.entries(HITNO_SECURITY_HEADERS)) expect(response.headers.get(name)).toBe(value);

    expect(writes.map(({ event, dim1, dim2 }) => [event, dim1, dim2])).toEqual([['hitno_view', 'page', 'filtered-v2']]);
    expect(writes[0]!.committed).toBe(false);
    // The cache put is held too and has settled; the counter write is the one that has not.
    expect(await unsettledCount(held)).toBe(1);
    writes[0]!.land();
    await Promise.all(held);
    expect(writes[0]!.committed).toBe(true);
  });

  it('the same document GET served from the edge cache is counted the same way', async () => {
    const first = await open(hitnoRequest());
    first.writes[0]!.land();
    await Promise.all(first.held);
    expect(cache.entries.size).toBe(1);

    const second = await open(hitnoRequest({ search: '?x=1' }));
    expect(feedCalls).toBe(1);
    expect(second.response.status).toBe(200);
    expect(second.writes.map(({ event }) => event)).toEqual(['hitno_view']);
    expect(await unsettledCount(second.held)).toBe(1);
    second.writes[0]!.land();
    await Promise.all(second.held);
    expect(second.writes[0]!.committed).toBe(true);
  });

  it('an older browser that sends no Fetch Metadata is counted', async () => {
    const { writes } = await open(hitnoRequest({ headers: { 'user-agent': BROWSER_UA } }));
    expect(writes).toHaveLength(1);
  });

  it('a request whose cf carries no Bot Management verdict is judged by the User-Agent alone', async () => {
    expect((await open(hitnoRequest({ cf: {} }))).writes).toHaveLength(1);
    expect((await open(hitnoRequest({ cf: { botManagement: { verifiedBot: false } } }))).writes).toHaveLength(1);
  });

  const notMeasured: [string, Parameters<typeof hitnoRequest>[0]][] = [
    ['HEAD', { method: 'HEAD' }],
    ['a Chromium prefetch', { headers: { ...NAVIGATION, 'sec-purpose': 'prefetch' } }],
    ['a prerender', { headers: { ...NAVIGATION, 'sec-purpose': 'prefetch;prerender' } }],
    ['an older Chromium prefetch', { headers: { ...NAVIGATION, purpose: 'prefetch' } }],
    ['a Firefox link prefetch', { headers: { ...NAVIGATION, 'x-moz': 'prefetch' } }],
    ['a framed load', { headers: { ...NAVIGATION, 'sec-fetch-dest': 'iframe' } }],
    ['a fetch()', { headers: { ...NAVIGATION, 'sec-fetch-dest': 'empty', 'sec-fetch-mode': 'cors' } }],
    ['an image load', { headers: { ...NAVIGATION, 'sec-fetch-dest': 'image', 'sec-fetch-mode': 'no-cors' } }],
    ['Googlebot', { headers: { ...NAVIGATION, 'user-agent': 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)' } }],
    ['CensysInspect', { headers: { 'user-agent': 'Mozilla/5.0 (compatible; CensysInspect/1.1; +https://about.censys.io/)' } }],
    ['facebookexternalhit', { headers: { 'user-agent': 'facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)' } }],
    ['curl', { headers: { 'user-agent': 'curl/8.5.0' } }],
    ['python-requests', { headers: { 'user-agent': 'python-requests/2.31.0' } }],
    ['Wget', { headers: { 'user-agent': 'Wget/1.21.4' } }],
    ['an empty User-Agent', { headers: { ...NAVIGATION, 'user-agent': '' } }],
    ['no User-Agent at all', { headers: { 'sec-fetch-dest': 'document', 'sec-fetch-mode': 'navigate' } }],
    ['a verified bot with a browser User-Agent', { cf: { botManagement: { verifiedBot: true } } }],
  ];

  it.each(notMeasured)('%s: still served the page, and no write is sent or held', async (_name, init) => {
    const { response, writes, held } = await open(hitnoRequest(init));
    expect(response.status).toBe(200);
    expect(writes).toEqual([]);
    expect(await unsettledCount(held)).toBe(0);
  });

  it('a page from the cache that is not a 2xx is not counted', async () => {
    cache.entries.set('https://hitno-count.test/hitno', new Response('<p>kvar</p>', { status: 503, headers: { 'content-type': 'text/html; charset=utf-8' } }));
    const { response, writes } = await open(hitnoRequest());
    expect(response.status).toBe(503);
    expect(writes).toEqual([]);
  });

  it('a cached answer that is not HTML is not counted', async () => {
    cache.entries.set('https://hitno-count.test/hitno', new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }));
    const { response, writes } = await open(hitnoRequest());
    expect(response.status).toBe(200);
    expect(writes).toEqual([]);
  });

  it('a 429 from RL_OPEN and a 405 are not counted', async () => {
    const limited = await open(hitnoRequest(), { RL_OPEN: { limit: async () => ({ success: false }) } } as Partial<Env>);
    expect(limited.response.status).toBe(429);
    expect(limited.writes).toEqual([]);
    const post = await open(hitnoRequest({ method: 'POST' }));
    expect(post.response.status).toBe(405);
    expect(post.writes).toEqual([]);
  });
});

describe('GET /hitno: a counter write that fails never touches the page', () => {
  it('MetricsDO rejects the write: the page is the same, waiting on ctx still ends, and the failure is logged once', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { response, writes, held } = await open(hitnoRequest());
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('href="tel:112"');
    expect(await unsettledCount(held)).toBe(1);
    writes[0]!.fail(new Error('MetricsDO overloaded'));
    await expect(Promise.all(held)).resolves.toBeDefined();
    const failures = consoleError.mock.calls.map(([line]) => String(line)).filter((line) => line.includes('metrics-write-failed'));
    expect(failures).toHaveLength(1);
    expect(failures[0]).toContain('hitno_view');
    expect(consoleError).toHaveBeenCalledTimes(1);
  });

  it('the METRICS_DO binding throws while the stub is built: the page is the same, and the failure is logged once', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { response, held } = await open(hitnoRequest(), { METRICS_DO: brokenMetrics() });
    expect(response.status).toBe(200);
    expect(await unsettledCount(held)).toBe(0);
    expect(consoleError).toHaveBeenCalledTimes(1);
    expect(String(consoleError.mock.calls[0]![0])).toContain('metrics-write-failed');
  });
});
