// FeedDO, a stub until its rework lane fills it in (docs/rework-2026-12.md,
// "Architecture"). It will fetch and parse every feed module on demand with a
// single refresh in flight, keep last-good copies, and serve radar, city live
// data and /open/. Until then every request answers 501 and nothing routes here.
import { DurableObject } from 'cloudflare:workers';
import type { Env } from '../env';

export class FeedDO extends DurableObject<Env> {
  async fetch(_request: Request): Promise<Response> {
    return new Response('Not Implemented', { status: 501 });
  }
}
