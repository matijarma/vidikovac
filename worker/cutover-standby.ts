// OLD project-only cutover entry. Existing class names/migration tags remain
// bound to the same namespaces; this build neither reads nor deletes their data.
// Select it through the OLD Git-connected config only at the handover.
import { DurableObject } from 'cloudflare:workers';
import type { Env } from './env';

class IdleObject extends DurableObject<Env> {
  // Let the delivered alarm expire without touching storage or rearming it.
  async alarm(): Promise<void> {}

  webSocketMessage(socket: WebSocket, _message: string | ArrayBuffer): void {
    socket.close(1001, 'application paused');
  }

  webSocketClose(): void {}
  webSocketError(): void {}
}

export class BeaconDO extends IdleObject {}
export class RoomDO extends IdleObject {}
export class IndexDO extends IdleObject {}
export class MetricsDO extends IdleObject {}
export class TwinDO extends IdleObject {}
export class HistoryDO extends IdleObject {}
export class CatalogueDO extends IdleObject {}

export default {
  async fetch(request: Request, env: Env, _ctx: ExecutionContext): Promise<Response> {
    if (request.method === 'GET' && new URL(request.url).pathname === '/api/health') {
      return Response.json({ ok: true, quiescent: true, deploymentId: env.CF_VERSION_METADATA?.id ?? null },
        { headers: { 'cache-control': 'no-store' } });
    }
    return Response.json({ error: 'old-application-paused' }, { status: 503, headers: { 'cache-control': 'no-store' } });
  },
  async scheduled(_controller: ScheduledController, _env: Env, _ctx: ExecutionContext): Promise<void> {},
} satisfies ExportedHandler<Env>;
