// Worker entry for scripts/history-sealed-day.mjs (bundled with esbuild, run in Miniflare, never deployed):
// the HistoryDO of the tree it is bundled from, through the golden driver steps, one request per step.
import { GoldenHistoryDO } from './history-golden-entry';
import type { Env } from '../../worker/env';
import type { HistoryDelivery } from '../../worker/twin/history-delivery';
import { readTransitHistory } from '../../worker/twin/history-reader';
import { parseTransitQuery } from '../../worker/stats/transit-query';

export { GoldenHistoryDO };

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url), p = url.searchParams;
    const stub = (month: string) => env.HISTORY_DO!.get(env.HISTORY_DO!.idFromName(`history:${month}`)) as unknown as DurableObjectStub<GoldenHistoryDO>;
    try {
      if (url.pathname === '/deliver') {
        const d = (await request.json()) as HistoryDelivery;
        return Response.json(await (stub(d.month).goldenDeliver(d) as Promise<unknown>));
      }
      if (url.pathname === '/settle') {
        await stub(p.get('month')!).goldenSettle(Number(p.get('now')));
        return Response.json({ ok: true });
      }
      if (url.pathname === '/report') {
        const now = Number(p.get('now'));
        const query = parseTransitQuery(new URL('https://sealed.test/api/statistika/v2' + (p.get('q') ?? '')), new Date(now)).query;
        return Response.json(await readTransitHistory(env, query, now));
      }
      if (url.pathname === '/export') {
        const object = await env.RECORDINGS!.get(`private/history/${p.get('day')}.jsonl.gz`);
        return object ? new Response(object.body) : new Response('none', { status: 404 });
      }
      return new Response('not found', { status: 404 });
    } catch (error) {
      return new Response(String((error as Error).stack ?? error), { status: 500 });
    }
  },
};
