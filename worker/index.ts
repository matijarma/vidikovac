// The Worker's entry: the cached router for every request that reaches it (worker/router.ts), the ten-minute
// watchdog cron, and the Durable Object classes, re-exported so the migration in wrangler.jsonc can bind them.
import type { Env } from './env';
import { catalogueStub } from './do/catalogue-do';
import { twinStub } from './do/twin-do';
import { logError } from './log';
import { handleFetch } from './router';

export { MetricsDO } from './metrics-do';
export { TwinDO } from './do/twin-do';
export { HistoryDO } from './do/history-do';
export { CatalogueDO } from './do/catalogue-do';
export { FeedDO } from './do/feed-do';
export { CityDO } from './do/city-do';
export type { RouteHandler } from './router';

export default {
  fetch: (request: Request, env: Env, ctx: ExecutionContext): Promise<Response> => handleFetch(request, env, ctx),
  async scheduled(controller: ScheduledController, env: Env): Promise<void> {
    // The twin's alarm chain re-arms itself; this cron is only its watchdog, restarting a chain an isolate reset or a
    // day's exhausted write limit may have dropped (read-only unless the alarm is missing). The catalogue's daily
    // import and timetable watch need a nudge once an hour: the first run of each hour.
    const jobs: Promise<void>[] = [
      twinStub(env).ensureRunning().catch((error) => logError('twin_watchdog_failed', error)),
    ];
    const catalogue = catalogueStub(env);
    if (catalogue && new Date(controller.scheduledTime).getUTCMinutes() < 10) {
      jobs.push(catalogue.ensureRunning().catch((error) => logError('catalogue_watchdog_failed', error)));
    }
    await Promise.all(jobs);
  },
} satisfies ExportedHandler<Env>;
