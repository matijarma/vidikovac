// HTTP plumbing shared by the open routes (/hitno, /open/*): IP-keyed rate
// limiting on RL_OPEN, the coarse filter that decides which requests the
// hitno_view counter measures, and the Cache API wrapper that makes
// "edge-cached, s-maxage 60" true. A Worker response is NOT cached by
// Cloudflare's CDN on its own; putting it into caches.default with an s-maxage
// is what turns one render into one render per colo per minute.
//
// clientIp, json and html live in the controller-owned ../http (R-03); this
// module keeps only what is specific to the open tier.
import type { Env } from '../env';
import { clientIp } from '../http';

/**
 * User agents that say outright they are automation. The first line is the list
 * psdlat's metrics endpoint uses; the rest are common monitors, scanners, link
 * previewers and HTTP libraries that do not say "bot". Substrings, matched
 * case-insensitively; `\b` where a bare word could sit inside another one.
 */
export const BOT_UA_RE = new RegExp(
  [
    'bot', 'spider', 'crawl', 'headless', 'lighthouse', 'preview',
    // Link previews that do not call themselves bots (Facebook's also fetches for iMessage).
    'facebookexternalhit', 'whatsapp/', 'embedly', 'iframely',
    // Uptime and synthetic monitors.
    'monitor', 'uptime', 'pingdom', 'statuscake', 'site24x7', 'datadogsynthetics',
    // Internet-wide scanners.
    'censysinspect', 'zgrab', 'masscan', 'nmap', 'nuclei', 'expanse', 'internet-measurement', 'netcraft', 'nessus',
    // Command-line clients and HTTP libraries.
    '\\bcurl\\b', '\\bwget\\b', 'python-requests', 'python-urllib', 'python-httpx', 'aiohttp', 'go-http-client',
    'okhttp', '\\bjava/', 'apache-httpclient', 'libwww-perl', 'node-fetch', 'undici', 'axios/', 'httpie', 'scrapy',
    'postmanruntime',
  ].join('|'),
  'i',
);

/** The one field of Cloudflare's `request.cf` read here, every level optional:
 *  `botManagement` exists only on zones with Bot Management. */
interface CfBotManagement {
  botManagement?: { verifiedBot?: unknown } | null;
}

/**
 * A coarse automation filter, not a test of humanity: true for an empty or
 * missing User-Agent, one that names itself as automation (BOT_UA_RE), or a
 * request Cloudflare's edge has marked as a verified bot. The edge sets
 * `request.cf` and a client cannot forge it; without Bot Management the field
 * is absent and only the User-Agent rules apply. A request this lets through
 * is not shown to be a person: anything can send a browser's User-Agent. The
 * User-Agent is tested and dropped, never stored or logged; no IP, cookie or
 * fingerprint is involved.
 */
export function isBot(request: Request): boolean {
  if ((request.cf as CfBotManagement | undefined)?.botManagement?.verifiedBot === true) return true;
  const ua = (request.headers.get('user-agent') ?? '').trim();
  return ua === '' || BOT_UA_RE.test(ua);
}

/** Headers a browser or app sends on a speculative load: Sec-Purpose (Chromium's
 *  prefetch and prerender), Purpose (older Chromium), X-Purpose (Safari's
 *  previews), X-Moz (Firefox's link prefetch). */
const SPECULATION_HEADERS = ['sec-purpose', 'purpose', 'x-purpose', 'x-moz'] as const;
const SPECULATION_RE = /prefetch|prerender|preview/i;

/** True for a prefetch, prerender or preview load, which nobody may ever see. */
export function isSpeculative(request: Request): boolean {
  return SPECULATION_HEADERS.some((name) => SPECULATION_RE.test(request.headers.get(name) ?? ''));
}

/**
 * True unless Fetch Metadata says this is something other than a top-level page
 * load. A header that is present must read `Sec-Fetch-Dest: document` and
 * `Sec-Fetch-Mode: navigate` (so not an iframe, a fetch(), an image); a browser
 * too old to send them is accepted on the method and the User-Agent alone.
 */
export function isTopLevelNavigation(request: Request): boolean {
  const dest = request.headers.get('sec-fetch-dest');
  const mode = request.headers.get('sec-fetch-mode');
  return (dest === null || dest.toLowerCase() === 'document') && (mode === null || mode.toLowerCase() === 'navigate');
}

/**
 * Whether a page request is one the open tier's counter measures: a GET (never a
 * HEAD) for the top-level document, not speculative and not caught by isBot.
 * The answer to "was this read by a person" stays unknown; this only keeps out
 * what plainly was not.
 */
export function isMeasuredDocumentRequest(request: Request): boolean {
  return request.method === 'GET' && isTopLevelNavigation(request) && !isSpeculative(request) && !isBot(request);
}

/** A page that was actually delivered: a 2xx with an HTML body. */
export function isDeliveredHtml(response: Response): boolean {
  const type = (response.headers.get('content-type') ?? '').split(';', 1)[0].trim().toLowerCase();
  return response.status >= 200 && response.status < 300 && response.body !== null && type === 'text/html';
}

/**
 * True when RL_OPEN (120 requests per 60 s, wrangler.jsonc) says this IP is
 * over the line. A failing binding admits the request: the safety tier must
 * never go dark because a limiter hiccuped. The IP is used as a key inside
 * the binding call and never logged or stored.
 */
export async function openRateLimited(env: Env, bucket: string, request: Request): Promise<boolean> {
  try {
    const { success } = await env.RL_OPEN.limit({ key: `${bucket}:${clientIp(request)}` });
    return !success;
  } catch (error) {
    console.error(
      `[vidikovac] open-ratelimit-failed ${error instanceof Error ? `${error.name}: ${error.message}` : 'unknown-error'}`,
    );
    return false;
  }
}

export function cacheControl(seconds: number): string {
  return `public, max-age=0, s-maxage=${seconds}`;
}

/**
 * Serve from caches.default when present, otherwise produce and store. Only
 * 2xx responses that carry an s-maxage are stored; a 429 or a no-store page
 * is never cached.
 */
export async function edgeCached(
  ctx: ExecutionContext,
  cacheKey: Request,
  produce: () => Promise<Response>,
): Promise<{ response: Response; hit: boolean }> {
  const cache = caches.default;
  const hit = await cache.match(cacheKey);
  if (hit) return { response: hit, hit: true };
  const response = await produce();
  const cc = response.headers.get('cache-control') ?? '';
  if (response.ok && cc.includes('s-maxage')) {
    ctx.waitUntil(cache.put(cacheKey, response.clone()));
  }
  return { response, hit: false };
}
