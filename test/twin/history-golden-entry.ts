// Worker entry for scripts/golden-history.mjs (bundled with esbuild, run in Miniflare): the HistoryDO of the tree it is bundled from, plus the two
// driver steps of test/twin/history-golden-scenario.ts. It works against both storage generations:
// the pre-rewrite month archive (version-1 batches through ingest, alarm work through its archive) and
// the rewritten one (deliver, tick). Never deployed.
import { HistoryDO } from '../../worker/do/history-do';
import type { Env } from '../../worker/env';
import { zagrebDate } from '../../shared/motion/episode-learning';
import type { HistoryDelivery } from '../../worker/twin/history-delivery';
import { runGoldenScenario } from './history-golden-scenario';

/* eslint-disable @typescript-eslint/no-explicit-any */
const BATCH_BYTES = 150_000;
const rewritten = typeof (HistoryDO.prototype as any).deliver === 'function';

export class GoldenHistoryDO extends HistoryDO {
  private goldenSequence = 0;
  /** Pre-rewrite ingest takes batches of at most 192 KB and applies cells, visits, expected and coverage in
   * that order. Splitting a delivery into consecutive parts in the same order applies exactly the same steps. */
  async goldenDeliver(d: HistoryDelivery): Promise<unknown> {
    const self = this as any;
    if (rewritten) return self.deliver(d);
    const results: unknown[] = [];
    for (const field of ['cells', 'visits', 'expected', 'coverage'] as const) {
      let part: unknown[] = [], size = 0;
      const flush = async () => {
        if (!part.length) return;
        results.push(await self.ingest({ version: 1, source: d.source, sequence: ++this.goldenSequence, month: d.month,
          cells: [], visits: [], expected: [], coverage: [], [field]: part }));
        part = [];
        size = 0;
      };
      for (const item of (d as any)[field] as unknown[]) {
        const bytes = JSON.stringify(item).length;
        if (size + bytes > BATCH_BYTES) await flush();
        part.push(item);
        size += bytes;
      }
      await flush();
    }
    return results;
  }
  async goldenSettle(nowMs: number): Promise<void> {
    const self = this as any;
    if (rewritten) {
      for (let i = 0; i < 100; i++) if (!(await self.tick(nowMs)).more) return;
      throw new Error('golden: alarm work did not settle');
    }
    // The old archive retried a job the kernel refused forever and held every later export behind it;
    // the goldens skip such a job, as the rewritten archive does (counted, marked, never retried).
    const sql = this.ctx.storage.sql;
    for (const job of sql.exec<{ scope: string; bucket: number; versions: string }>(
      'SELECT * FROM history_wait_jobs WHERE bucket<? ORDER BY bucket', nowMs - 2 * 3_600_000).toArray()) {
      try {
        this.ctx.storage.transactionSync(() => self.archive.finalizeWait(JSON.parse(job.scope), job.bucket, JSON.parse(job.versions)));
      } catch (error) {
        console.error(`golden: wait job refused ${new Date(job.bucket).toISOString()} ${(error as Error).message}`);
      }
      sql.exec('DELETE FROM history_wait_jobs WHERE scope=? AND bucket=?', job.scope, job.bucket);
    }
    for (;;) {
      const days = this.ctx.storage.sql.exec<{ day: string }>(`SELECT DISTINCT service_date AS day FROM history_cells
        WHERE service_date<? AND service_date NOT IN (SELECT day FROM history_exports WHERE state='complete') ORDER BY day LIMIT 2`,
      zagrebDate(nowMs - 6 * 3_600_000)).toArray();
      if (!days.length) break;
      for (const { day } of days) await this.exportDay(day, nowMs);
    }
    self.archive.prune(nowMs);
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const deliveries = (await request.json()) as HistoryDelivery[];
    const stub = (month: string) => env.HISTORY_DO!.get(env.HISTORY_DO!.idFromName(`history:${month}`)) as unknown as
      DurableObjectStub<GoldenHistoryDO>;
    const outputs = await runGoldenScenario(env, {
      deliver: (month, d) => stub(month).goldenDeliver(d) as Promise<unknown>,
      settle: (month, nowMs) => stub(month).goldenSettle(nowMs),
    }, deliveries);
    return Response.json({ rewritten, ...outputs });
  },
};
