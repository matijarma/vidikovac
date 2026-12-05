// Security headers, one typed definition.
//
// HOW THEY ARE APPLIED. Static assets (everything under app/dist, every HTML
// page included) never invoke the Worker: `run_worker_first` in wrangler.jsonc
// lists only /api/*, /maps/*, /open, /open/*, /stats and /stats/*. Their
// headers come from `app/public/_headers`, which the asset layer applies
// without a Worker invocation; that file is hand-authored to give every page
// APP_SECURITY_HEADERS (and `/` and `/statistika/*` the sameOriginFramed form
// of it), and test/open/security-headers.test.ts fails when the two drift.
// Worker-generated responses get their set stamped in code:
// worker/routes/open.ts and worker/routes/stats.ts call withSecurityHeaders.
//
// THE APP POLICY (the app at / and every static page):
//   script-src 'self'            no inline scripts, no eval. Theme init is an
//                                external module. INLINE_SCRIPT_HASHES exists for
//                                the day a hashed inline bootstrap is unavoidable:
//                                add `sha256-<base64>` computed with
//                                node -e "const c=require('crypto');process.stdout.write('sha256-'+c.createHash('sha256').update(require('fs').readFileSync(process.argv[1])).digest('base64'))" script.js
//   style-src 'unsafe-inline'    MapLibre GL and theme.ts set style attributes.
//   img-src / connect-src TILE_HOST   raster tiles; MapLibre fetches tiles with
//                                fetch(), so both directives name the host.
//   worker-src 'self' blob:      MapLibre GL spawns its worker from a blob URL.
//   Permissions-Policy geolocation=(self) for a user-initiated "my location"
//   control on the map: nothing asks for a position on its own, the browser
//   prompts when the person taps, and the coordinates stay on the phone (never
//   sent to the Worker). No camera: there is no code to scan.
//
// THE PAGE POLICY (/open/): server-rendered, zero JS, one inline <style>, no
// fetch of any kind, so `default-src 'none'` holds.
// THE STATS POLICY adds noindex and no-store: the page sits behind Access.
// THE FRAMEABLE PAGES: `/` (the /dev/ grid frames the app at two widths) and
// /statistika/ (the /prijava/ dialog) carry the app policy with
// `frame-ancestors 'self'` and X-Frame-Options SAMEORIGIN (sameOriginFramed),
// set in app/public/_headers. Every other page stays 'none' / DENY.
// THE DATA POLICY (/open/*.json, .geojson): nothing executes, nothing frames.

export const TILE_HOST = 'https://tile.openstreetmap.org';

/** `sha256-...` tokens for inline scripts the app cannot avoid. Empty by design. */
export const INLINE_SCRIPT_HASHES: readonly string[] = [];

const scriptSrc = ["'self'", ...INLINE_SCRIPT_HASHES.map((h) => `'${h}'`)].join(' ');

export const APP_CSP = [
  "default-src 'self'",
  `script-src ${scriptSrc}`,
  "style-src 'self' 'unsafe-inline'",
  `img-src 'self' data: blob: ${TILE_HOST}`,
  `connect-src 'self' ${TILE_HOST}`,
  "worker-src 'self' blob:",
  "child-src 'self' blob:",
  "font-src 'self'",
  "manifest-src 'self'",
  "media-src 'none'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

const HSTS = 'max-age=31536000';
const REFERRER = 'strict-origin-when-cross-origin';

export const APP_SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'Content-Security-Policy': APP_CSP,
  'Strict-Transport-Security': HSTS,
  'Referrer-Policy': REFERRER,
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Permissions-Policy': 'camera=(), geolocation=(self), microphone=(), payment=(), usb=(), browsing-topics=()',
};

const NONE_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/** The /open/ index: a public, cacheable, zero-JS page. */
export const PAGE_SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'Content-Security-Policy': NONE_CSP,
  'Strict-Transport-Security': HSTS,
  'Referrer-Policy': REFERRER,
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Permissions-Policy': 'camera=(), geolocation=(), microphone=(), payment=(), usb=(), browsing-topics=()',
};

/** A header set that lets a page of this origin frame the page: frame-ancestors 'self', X-Frame-Options SAMEORIGIN.
 *  `/` and `/statistika/*` carry sameOriginFramed(APP_SECURITY_HEADERS) through app/public/_headers. */
export function sameOriginFramed(set: Readonly<Record<string, string>>): Readonly<Record<string, string>> {
  const csp = set['Content-Security-Policy'];
  return {
    ...set,
    ...(csp === undefined ? {} : { 'Content-Security-Policy': csp.replace("frame-ancestors 'none'", "frame-ancestors 'self'") }),
    'X-Frame-Options': 'SAMEORIGIN',
  };
}

/** /open/*.json and .geojson. CORS is set by the route, not here. */
export const DATA_SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
  'Strict-Transport-Security': HSTS,
  'Referrer-Policy': REFERRER,
  'X-Content-Type-Options': 'nosniff',
};

/** /stats and every response under it, the fail-closed 404s included. */
export const STATS_SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'Content-Security-Policy': NONE_CSP,
  'Strict-Transport-Security': HSTS,
  'Referrer-Policy': REFERRER,
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'X-Robots-Tag': 'noindex',
  'Cache-Control': 'no-store',
};

export function withSecurityHeaders(response: Response, headers: Readonly<Record<string, string>>): Response {
  const secured = new Response(response.body, response);
  for (const [name, value] of Object.entries(headers)) secured.headers.set(name, value);
  return secured;
}

/**
 * HTML is served as written: `no-transform` tells the edge not to rewrite it (Cloudflare
 * injects the Web Analytics beacon into HTML for the whole zone, and this page's CSP
 * forbids third-party scripts on purpose). Other directives stay; non-HTML is untouched.
 */
export function withoutEdgeTransforms(response: Response): Response {
  const type = response.headers.get('content-type') ?? '';
  if (!type.startsWith('text/html')) return response;
  const current = response.headers.get('cache-control') ?? '';
  if (current.split(',').some((d) => d.trim() === 'no-transform')) return response;
  const out = new Response(response.body, response);
  out.headers.set('cache-control', current ? `${current}, no-transform` : 'no-transform');
  return out;
}

/** Pages get the page set, everything else the data set. */
export function securityHeadersFor(response: Response): Readonly<Record<string, string>> {
  const type = response.headers.get('content-type') ?? '';
  return type.startsWith('text/html') ? PAGE_SECURITY_HEADERS : DATA_SECURITY_HEADERS;
}
