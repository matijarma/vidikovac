// The Worker's entry: the cached router for every request that reaches it (worker/router.ts), the ten-minute
// watchdog cron, and the Durable Object classes, re-exported so the migration in wrangler.jsonc can bind them.
import type { Env } from './env';
import { catalogueStub } from './do/catalogue-do';
import { historyStub } from './do/history-do';
import { HISTORY_WATCHDOG_MONTHS, recentZagrebMonths } from './do/names';
import { twinStub } from './do/twin-do';
import { logError } from './log';
import { producersEnabled } from './launch-state';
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
    if (!producersEnabled(env)) return;
    // The twin's alarm chain re-arms itself; this cron is only its watchdog, restarting a chain an isolate reset or a
    // day's exhausted write limit may have dropped (read-only unless the alarm is missing). The catalogue looks every
    // time whether the live timetable still fits (worker/city/release-keeper.ts): one request, 144 a day. The history
    // months' alarms need a nudge once an hour, the first run of each hour, on the last four months (finalising,
    // rollups, exports and prunes reach that far back): every ten minutes that would be 576 requests a day against
    // the class's ceiling, hourly it is 96.
    const jobs: Promise<unknown>[] = [
      twinStub(env).ensureRunning().catch((error) => logError('twin_watchdog_failed', error)),
    ];
    const catalogue = catalogueStub(env);
    if (catalogue) jobs.push(catalogue.ensureRunning().catch((error) => logError('catalogue_watchdog_failed', error)));
    if (env.HISTORY_DO && new Date(controller.scheduledTime).getUTCMinutes() < 10) {
      for (const month of recentZagrebMonths(controller.scheduledTime, HISTORY_WATCHDOG_MONTHS)) {
        jobs.push(historyStub(env, month).ensureRunning().catch((error) => logError('history_watchdog_failed', error)));
      }
    }
    await Promise.all(jobs);
  },
} satisfies ExportedHandler<Env>;
