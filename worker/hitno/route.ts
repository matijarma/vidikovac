// GET /hitno. Order of operations: method gate, RL_OPEN by IP, edge cache,
// render. The hitno_view counter counts the page as delivered, cached or not,
// because the question it answers is "how often is the open tier read", not
// "how often did we render". What it measures is narrower than every request:
// a GET for the top-level document that got a 2xx HTML page, outside DEV, and
// not a HEAD, a prefetch or prerender, a frame or fetch(), or a request the
// coarse automation filter catches (worker/open/http.ts). That filter cannot
// prove a person read the page, so the counter is page loads, not visitors.
import type { Env } from '../env';
import { HITNO_FILTER_METHOD } from '../../shared/statistika';
import { getModules } from '../feed/cache';
import { recordMetric } from '../metrics';
import type { OpenDeps } from '../open/deps';
import { cacheControl, edgeCached, isDeliveredHtml, isMeasuredDocumentRequest, openRateLimited } from '../open/http';
import { isDevRequest, withDevChip } from './dev';
import { renderHitnoPage, renderTooManyRequests } from './render';
import { HITNO_MODULES, selectHitno } from './select';

export const HITNO_TTL_SECONDS = 60;

const HTML_HEADERS = {
  'content-type': 'text/html; charset=utf-8',
  'content-language': 'hr',
} as const;

/** One hitno_view for this request and the page it got: a measured document
 *  request (GET, top-level, not speculative, not caught by the automation
 *  filter), a delivered HTML page, and not DEV. */
export function countsAsHitnoView(request: Request, url: URL, response: Response): boolean {
  return !isDevRequest(url) && isMeasuredDocumentRequest(request) && isDeliveredHtml(response);
}

export async function handleHitno(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  url: URL,
  deps: OpenDeps = {},
): Promise<Response> {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response('Metoda nije dopuštena.', {
      status: 405,
      headers: { allow: 'GET, HEAD', 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
    });
  }
  if (await openRateLimited(env, 'hitno', request)) return renderTooManyRequests();

  const load = deps.getModules ?? getModules;
  const now = deps.now ?? (() => new Date());
  // One cache entry per origin regardless of query string.
  const cacheKey = new Request(`${url.origin}/hitno`, { method: 'GET' });

  const { response } = await edgeCached(ctx, cacheKey, async () => {
    try {
      const snapshots = await load(env, ctx, [...HITNO_MODULES]);
      const html = renderHitnoPage(selectHitno(snapshots, now()), now());
      return new Response(html, {
        status: 200,
        headers: { ...HTML_HEADERS, 'cache-control': cacheControl(HITNO_TTL_SECONDS) },
      });
    } catch (error) {
      // The feed layer promises never to throw; if it does, the page still
      // opens with every panel honestly "nedostupan" and is not cached.
      console.error(
        `[vidikovac] hitno-feed-failed ${error instanceof Error ? `${error.name}: ${error.message}` : 'unknown-error'}`,
      );
      const html = renderHitnoPage(selectHitno([], now()), now());
      return new Response(html, { status: 200, headers: { ...HTML_HEADERS, 'cache-control': 'no-store' } });
    }
  });

  // DEV (worker/hitno/dev.ts): the chip on the same page, and no count. The
  // write is held by this request's ctx (worker/metrics.ts recordMetric) and
  // the page goes out without waiting for it.
  const dev = isDevRequest(url);
  if (countsAsHitnoView(request, url, response)) recordMetric(env, 'hitno_view', 'page', HITNO_FILTER_METHOD, ctx);
  if (request.method === 'HEAD') return new Response(null, response);
  return dev ? withDevChip(response, request) : response;
}
