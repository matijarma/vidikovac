// worker/routes/admin.ts
// Operator routes behind Cloudflare Access: the twin's operator routes, the metrics import and the transit health
// contract. Every unauthorised request, and every unexpected error, is the same 404.
import { json } from '../http';
import type { RouteHandler } from '../index';
import { logError } from '../log';
import { verifyAccess } from '../access';
import { forwardToMetrics } from '../metrics';
import { handleAuthorizedTwin } from './twin-admin';
import { transitHealthResponse } from './transit-health';

/** POST, behind Access: public page openings from the old site's /stats/data.json (worker/stats/legacy-import.ts). */
const METRICS_IMPORT_PATH = '/api/admin/metrics/import';

function notFound(): Response {
  // Byte-identical to the dispatcher's answer, on purpose.
  return json({ error: 'not-found' }, 404);
}

export const handleAdmin: RouteHandler = async (request, env, _ctx, url) => {
  if (url.pathname !== '/api/admin' && !url.pathname.startsWith('/api/admin/')) return null;
  try {
    // The gate comes before the path, so an unauthenticated caller learns nothing about the routes.
    if (!(await verifyAccess(env, request))) return notFound();
    const twin = await handleAuthorizedTwin(request, env, url);
    if (twin !== null) return twin;
    // Cutover step 3: the old site's /stats/data.json as the body, streamed on to MetricsDO, which parses it.
    if (url.pathname === METRICS_IMPORT_PATH) {
      if (request.method !== 'POST') return json({ error: 'method-not-allowed' }, 405, { allow: 'POST', 'cache-control': 'no-store' });
      return await forwardToMetrics(env, request);
    }
    if (url.pathname === '/api/admin/transit/health') {
      if (request.method !== 'GET') return json({ error: 'method-not-allowed' }, 405, { allow: 'GET', 'cache-control': 'no-store' });
      // deployment + collector, as before, and the transit readiness contract beside them.
      return await transitHealthResponse(env);
    }
    return notFound();
  } catch (error) {
    logError('admin-route-failed', error, { path: url.pathname });
    return notFound();
  }
};
