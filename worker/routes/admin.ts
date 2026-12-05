// worker/routes/admin.ts
// The operator routes, reached only after Cloudflare Access: the router verifies the Access JWT before it calls here
// (worker/router.ts), and so does /stats before it reads the health document in process (worker/routes/stats.ts).
// This module does not verify again; nothing else may call it. Each path goes to its owner:
//   /api/admin/twin/*            TwinDO, over RPC (worker/routes/twin-admin.ts)
//   /api/admin/transit/health    CityDO: the readiness contract, judged against this Worker's deployment
//   /api/admin/history/*         HistoryDO of the month of `?day=`, else of the current Zagreb month
//   /api/admin/metrics/*         MetricsDO
// Anything else, and every failure, is the same 404 the router gives an unauthenticated caller.
import type { Env } from '../env';
import { json } from '../http';
import { logError } from '../log';
import { CITY_DO_NAME, FRONT_DEPLOYMENT_HEADER, historyDoName, zagrebMonth } from '../do/names';
import { METRICS_DO_NAME } from '../metrics-do-name';
import { handleAuthorizedTwin } from './twin-admin';

export const TRANSIT_HEALTH_PATH = '/api/admin/transit/health';
const DAY = /^\d{4}-\d{2}-\d{2}$/;

function notFound(): Response {
  // Byte-identical to the router's answer, on purpose.
  return json({ error: 'not-found' }, 404);
}

export interface AdminDeps {
  now?: () => number;
}

function stub(namespace: DurableObjectNamespace | undefined, name: string): DurableObjectStub | null {
  return namespace ? namespace.get(namespace.idFromName(name)) : null;
}

/** The request as the owning object should see it: method, body and URL, without the client's headers. */
function forwarded(request: Request, url: URL, headers: Record<string, string> = {}): Request {
  const contentType = request.headers.get('content-type');
  return new Request(url.toString(), {
    method: request.method,
    headers: { ...(contentType ? { 'content-type': contentType } : {}), ...headers },
    body: request.method === 'GET' || request.method === 'HEAD' ? null : request.body,
  });
}

export async function handleAuthorizedAdmin(request: Request, env: Env, url: URL, deps: AdminDeps = {}): Promise<Response> {
  try {
    const twin = await handleAuthorizedTwin(request, env, url);
    if (twin !== null) return twin;
    if (url.pathname === TRANSIT_HEALTH_PATH) {
      if (request.method !== 'GET') return json({ error: 'method-not-allowed' }, 405, { allow: 'GET', 'cache-control': 'no-store' });
      const city = stub(env.CITY_DO, CITY_DO_NAME);
      if (!city) return notFound();
      return await city.fetch(forwarded(request, url, { [FRONT_DEPLOYMENT_HEADER]: env.CF_VERSION_METADATA?.id ?? '' }));
    }
    if (url.pathname.startsWith('/api/admin/history/')) {
      const day = url.searchParams.get('day') ?? '';
      const month = DAY.test(day) ? day.slice(0, 7) : zagrebMonth((deps.now ?? Date.now)());
      const history = stub(env.HISTORY_DO, historyDoName(month));
      return history ? await history.fetch(forwarded(request, url)) : notFound();
    }
    if (url.pathname.startsWith('/api/admin/metrics/')) {
      const metrics = stub(env.METRICS_DO, METRICS_DO_NAME);
      return metrics ? await metrics.fetch(forwarded(request, url)) : notFound();
    }
    return notFound();
  } catch (error) {
    logError('admin-route-failed', error, { path: url.pathname.slice(0, 64) });
    return notFound();
  }
}
