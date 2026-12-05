// The way into FeedDO (worker/do/feed-do.ts) from the Worker and from other
// objects. One instance holds every feed module, so every caller names the
// same one.
import type { Env } from '../env';
import type { ModuleId, ModuleSnapshot } from './schema';

export const FEED_DO_NAME = 'feed-v1';
/** Seconds the edge may keep a FeedDO answer; the router turns it into s-maxage and never forwards it. */
export const TTL_HEADER = 'x-kajima-ttl';
/** The origin of a request a caller makes to FeedDO itself (the path is what it reads). */
export const FEED_ORIGIN = 'https://feed.kajima.internal';

export function feedStub(env: Env): DurableObjectStub {
  return env.FEED_DO.get(env.FEED_DO.idFromName(FEED_DO_NAME));
}

/** One module's snapshot as FeedDO serves it at /api/data/:id. */
export async function feedSnapshot(env: Env, id: ModuleId): Promise<ModuleSnapshot> {
  const response = await feedStub(env).fetch(new Request(`${FEED_ORIGIN}/api/data/${id}`));
  if (!response.ok) throw new Error(`feed-do ${response.status} for ${id}`);
  return (await response.json()) as ModuleSnapshot;
}
