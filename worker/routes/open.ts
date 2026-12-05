import type { Env } from '../env';
import type { OpenDeps } from '../open/deps';
import { handleOpenData } from '../open/route';
import { securityHeadersFor, withSecurityHeaders } from '../security-headers';

/**
 * Open-tier dispatcher: /open and /open/* (Task D2). Returns null for any
 * other path so worker/index.ts moves on to the next handler and finally to
 * the asset store. Every response leaving here carries the page or data
 * security set (worker/security-headers.ts). The optional fifth argument is a
 * test seam only; the dispatcher calls it with four.
 */
export async function handleOpen(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  url: URL,
  deps: OpenDeps = {},
): Promise<Response | null> {
  if (url.pathname !== '/open' && !url.pathname.startsWith('/open/')) return null;
  const response = await handleOpenData(request, env, ctx, url, deps);
  if (response === null) return null;
  return withSecurityHeaders(response, securityHeadersFor(response));
}
