import type { Env } from '../env';
import type { ModuleId, ModuleSnapshot } from '../feed/schema';
import { json } from '../http';
import { TTL_HEADER, feedStub } from '../feed/feed-stub';
import { RADAR_IMAGE_PATH } from '../feed/modules/dhmz-radar';
import { isModuleId } from '../feed/registry';

// GET /api/data/:module serves any module's snapshot to anyone, with no credential: the app at / is public. The
// snapshot keeps its `tier` field, which /open/ reads to decide what it republishes. The radar crop is the other
// endpoint here. Both are made in FeedDO (worker/do/feed-do.ts); this file only forwards to it until the rework's
// router (worker/router.ts) takes the paths over.

export interface FeedDeps {
  /** Test seam: the snapshots /api/data/:module serves. Production asks FeedDO. */
  getModules?: (env: Env, ctx: ExecutionContext, ids: ModuleId[]) => Promise<ModuleSnapshot[]>;
}

/** DHMZ's composite around Zagreb, the 120-pixel crop (R3). */
export const RADAR_PATH = RADAR_IMAGE_PATH;

/** One FeedDO answer for `url`'s path (and query), without the edge-lifetime header, which never reaches a browser. */
export async function forwardToFeed(env: Env, url: URL): Promise<Response> {
  const response = await feedStub(env).fetch(new Request(url.toString()));
  const headers = new Headers(response.headers);
  headers.delete(TTL_HEADER);
  if (!headers.has('cache-control')) headers.set('cache-control', 'no-store');
  return new Response(response.body, { status: response.status, headers });
}

export async function handleFeed(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  url: URL,
  deps: FeedDeps = {},
): Promise<Response | null> {
  const path = url.pathname;
  if (path !== RADAR_PATH && !path.startsWith('/api/data/')) return null;
  if (request.method !== 'GET') return json({ error: 'method-not-allowed' }, 405, { allow: 'GET' });
  if (path === RADAR_PATH) return forwardToFeed(env, new URL(RADAR_PATH, url.origin));
  const id = path.slice('/api/data/'.length);
  if (!isModuleId(id)) return json({ error: 'not-found' }, 404);
  if (deps.getModules) {
    const [snapshot] = await deps.getModules(env, ctx, [id]);
    return json(snapshot);
  }
  return forwardToFeed(env, new URL(path, url.origin));
}
