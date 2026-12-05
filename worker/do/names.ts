// The instance names of the singleton Durable Objects the router addresses, in a module that imports nothing, so the
// router reaches each object through its namespace without bundling the class (test/architecture/thin-worker.test.ts).
// TwinDO's and MetricsDO's names live beside their own code (worker/twin/twin-name.ts, worker/metrics-do-name.ts);
// HistoryDO is one object per Zagreb month, `history:YYYY-MM` (worker/do/history-do.ts historyStub).

/** FeedDO: every feed module, the radar crop, city live data and /open/. */
export const FEED_DO_NAME = 'feed';
/** CityDO: manifest, departures, arrivals, the statistics catalogue and the readiness contract. */
export const CITY_DO_NAME = 'city';

const zagrebMonthFormat = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Zagreb', year: 'numeric', month: '2-digit' });

/** The Zagreb civil month of an instant, `YYYY-MM`. */
export function zagrebMonth(nowMs: number): string {
  const parts = zagrebMonthFormat.formatToParts(new Date(nowMs));
  return `${parts.find((p) => p.type === 'year')!.value}-${parts.find((p) => p.type === 'month')!.value}`;
}

/** HistoryDO's instance for a month, `history:YYYY-MM`; the current month's answers the public report and "today". */
export function historyDoName(month: string): string {
  return `history:${month}`;
}

/** The front Worker's deployment id, which CityDO's readiness contract compares every runtime to. Only
 *  worker/routes/admin.ts sets it, on a request it builds itself; a client's copy never reaches CityDO. */
export const FRONT_DEPLOYMENT_HEADER = 'x-kajima-front-deployment';
