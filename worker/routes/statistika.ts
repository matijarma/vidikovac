// /statistika/ and /api/statistika: the public report over the counters.
//
// The page is a static Vite entry (app/statistika/index.html) served from the
// asset store; it passes through here only so another page of this site may
// frame it (/prijava/ opens it in a dialog): its CSP says `frame-ancestors
// 'self'` and X-Frame-Options SAMEORIGIN, where every other page, but the four
// the /dev/ grid frames (worker/routes/dev.ts), says 'none' and DENY.
//
// The JSON is the system report (sources and the tram model; no person in it),
// public, rate-limited per IP on RL_OPEN like the other open routes, and
// edge-cached for five minutes per window. On a miss the request goes to
// MetricsDO.fetch, which builds it next to the rows (worker/stats/serve.ts) and
// asks the twin for its live tables. Page openings are /api/statistika/v2/usage.
import type { Env } from '../env';
import { statistikaWindow } from '../../shared/statistika';
import { json } from '../http';
import { logError } from '../log';
import { forwardToMetrics } from '../metrics';
import { edgeCached, openRateLimited } from '../open/http';
import { DATA_SECURITY_HEADERS, withSecurityHeaders } from '../security-headers';

export const STATISTIKA_API = '/api/statistika';
export const STATISTIKA_TTL_SECONDS = 300;

const CORS = { 'access-control-allow-origin': '*' } as const;

export interface StatistikaDeps {
  /** Test seam; production forwards to the MetricsDO singleton (forwardToMetrics). */
  forward?: (env: Env, request: Request) => Promise<Response>;
}

/** A page this site lets itself frame (this one; /kiosk/, /d/ and /s/ in worker/routes/dev.ts): CSP frame-ancestors 'self', X-Frame-Options SAMEORIGIN. */
export function allowSameOriginFrame(response: Response): Response {
  const out = new Response(response.body, response);
  const csp = out.headers.get('content-security-policy');
  if (csp !== null) out.headers.set('content-security-policy', csp.replace("frame-ancestors 'none'", "frame-ancestors 'self'"));
  out.headers.set('x-frame-options', 'SAMEORIGIN');
  return out;
}

async function page(request: Request, env: Env): Promise<Response> {
  const response = await env.ASSETS.fetch(request);
  if (!(response.headers.get('content-type') ?? '').startsWith('text/html')) return response;
  return allowSameOriginFrame(response);
}

async function produce(env: Env, key: Request, deps: StatistikaDeps): Promise<Response> {
  try {
    return await (deps.forward ?? forwardToMetrics)(env, key);
  } catch (error) {
    logError('statistika-failed', error);
    return json({ error: 'unavailable' }, 503, { 'retry-after': '60', ...CORS });
  }
}

async function api(request: Request, env: Env, ctx: ExecutionContext, url: URL, deps: StatistikaDeps): Promise<Response> {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return json({ error: 'method-not-allowed' }, 405, { allow: 'GET, HEAD', ...CORS });
  }
  if (await openRateLimited(env, 'statistika', request)) {
    return json({ error: 'rate-limited', message: 'Previše zahtjeva. Pokušaj ponovno za minutu.' }, 429, { 'retry-after': '60', ...CORS });
  }
  // One cache entry per window: `dani=abc`, `dani=31` and no `dani` all share the default's.
  const days = statistikaWindow(url.searchParams.get('dani'));
  const key = new Request(`${url.origin}${STATISTIKA_API}?dani=${days}`, { method: 'GET' });
  const { response } = await edgeCached(ctx, key, () => produce(env, key, deps));
  return request.method === 'HEAD' ? new Response(null, response) : response;
}

export async function handleStatistika(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  url: URL,
  deps: StatistikaDeps = {},
): Promise<Response | null> {
  if (url.pathname === '/statistika' || url.pathname === '/statistika/') return await page(request, env);
  if (url.pathname !== STATISTIKA_API) return null;
  return withSecurityHeaders(await api(request, env, ctx, url, deps), DATA_SECURITY_HEADERS);
}
