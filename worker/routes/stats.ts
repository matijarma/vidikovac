// /stats: the operator surface over MetricsDO. TWO GATES, both required:
// Cloudflare Access in front of the route, and verifyAccess re-checking the
// injected JWT in full here in the Worker, before anything is forwarded. Every
// failure mode (verifier says no, non-GET, unknown path, an object that cannot
// answer) is the same `404 {"error":"not-found"}`, so an unauthenticated
// caller cannot learn that the route exists.
//
// Past the gates the request goes, as it is, to MetricsDO.fetch, which renders
// the page and streams the exports next to the rows (worker/stats/serve.ts says
// what each path reads). Nothing here imports the page renderer.
import type { Env } from '../env';
import { verifyAccess } from '../access';
import { forwardToMetrics } from '../metrics';
import { STATS_SECURITY_HEADERS, withSecurityHeaders } from '../security-headers';

export const STATS_PATHS = ['/stats', '/stats/data.json', '/stats/export.csv', '/stats/forecasts.json'] as const;

export interface StatsDeps {
  /** Test seam; production uses worker/access.ts. */
  verify?: (env: Env, request: Request) => Promise<boolean>;
  /** Test seam; production forwards to the MetricsDO singleton (forwardToMetrics). */
  forward?: (env: Env, request: Request) => Promise<Response>;
}

const NO_STORE = { 'cache-control': 'no-store', 'x-robots-tag': 'noindex' } as const;

function notFound(): Response {
  return new Response(JSON.stringify({ error: 'not-found' }), {
    status: 404,
    headers: { 'content-type': 'application/json; charset=utf-8', ...NO_STORE },
  });
}

async function handleStatsInner(request: Request, env: Env, url: URL, deps: StatsDeps): Promise<Response | null> {
  if (url.pathname !== '/stats' && !url.pathname.startsWith('/stats/')) return null;
  const verify = deps.verify ?? verifyAccess;
  if (!(await verify(env, request))) return notFound();
  if (request.method !== 'GET') return notFound();
  if (!(STATS_PATHS as readonly string[]).includes(url.pathname)) return notFound();
  try {
    const response = await (deps.forward ?? forwardToMetrics)(env, request);
    return response.status === 200 ? response : notFound();
  } catch (error) {
    console.error(`[vidikovac] stats-forward-failed ${error instanceof Error ? `${error.name}: ${error.message}` : 'unknown-error'}`);
    return notFound();
  }
}

/** Every response under /stats, the fail-closed 404 included, carries STATS_SECURITY_HEADERS. */
export async function handleStats(
  request: Request,
  env: Env,
  _ctx: ExecutionContext,
  url: URL,
  deps: StatsDeps = {},
): Promise<Response | null> {
  const response = await handleStatsInner(request, env, url, deps);
  return response === null ? null : withSecurityHeaders(response, STATS_SECURITY_HEADERS);
}
