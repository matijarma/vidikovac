// The Cloudflare Workers Free limits and the daily ceiling of every Durable
// Object class with nobody watching (docs/rework-2026-12.md, "Constraints" and
// "Architecture"). The budget tests replay recorded days through the Durable
// Objects against DAILY_CEILING; a script reads the live account's analytics
// against the same numbers. The no-viewer baseline must leave HEADROOM of every
// limit for viewers.

/** Workers Free: per day unless the name says otherwise. */
export const FREE_LIMITS = {
  workerRequests: 100_000,
  workerCpuMs: 10,
  doRequests: 100_000,
  doGbSeconds: 13_000,
  rowsRead: 5_000_000,
  rowsWritten: 100_000,
  doStorageBytes: 5_000_000_000,
  r2ClassAPerMonth: 1_000_000,
  r2ClassBPerMonth: 10_000_000,
  r2StorageBytes: 10_000_000_000,
  kvWrites: 1_000,
} as const;

/** The largest share of any Free limit the no-viewer baseline may use. */
export const HEADROOM = 0.6;

export type BudgetClass = 'twin' | 'history' | 'metrics' | 'catalogue' | 'feed' | 'city';

export interface DailyCeiling {
  doRequests: number;
  rowsWritten: number;
  rowsRead: number;
  gbSeconds: number;
  r2ClassA: number;
  r2ClassB: number;
}

const IDLE: DailyCeiling = { doRequests: 0, rowsWritten: 0, rowsRead: 0, gbSeconds: 0, r2ClassA: 0, r2ClassB: 0 };

/** No-viewer baseline per class per day. City works only when someone asks, so it is 0 at baseline. */
export const DAILY_CEILING: Record<BudgetClass, DailyCeiling> = {
  // R2 class A: a recording batch and a checkpoint every 2 minutes (1,440). Requests: 8,640 alarms, the cron's
  // 144 pokes and the timetable keeper's 144 looks at its health.
  twin: { doRequests: 9_000, rowsWritten: 9_500, rowsRead: 2_000, gbSeconds: 2_500, r2ClassA: 1_500, r2ClassB: 10 },
  // Spike S5 on the sealed day 2026-12-03: 7,275 rows written and 16,212 read a day, plus about 1,500 read
  // per uncached 90-day report (decision of 5 Dec 2026: ceilings 13,000 and 30,000). Requests: 96 deliveries, about
  // 100 alarms and the cron's hourly poke of 4 months (96), about 300 a day on 2026-12-03 (scripts/budget-day.mjs).
  history: { doRequests: 350, rowsWritten: 13_000, rowsRead: 30_000, gbSeconds: 60, r2ClassA: 5, r2ClassB: 5 },
  metrics: { doRequests: 80, rowsWritten: 2_500, rowsRead: 3_000, gbSeconds: 5, r2ClassA: 0, r2ClassB: 0 },
  // The timetable keeper and the alerts, every ten minutes: 144 requests, at most two rows written and one read past the cache each look, three
  // R2 reads a look and the live release's 32 departure files once an hour (worker/city/release-keeper.ts).
  catalogue: { doRequests: 250, rowsWritten: 600, rowsRead: 3_000, gbSeconds: 150, r2ClassA: 200, r2ClassB: 1_500 },
  // Nobody watching, the alerts still read every source once an hour (worker/city/alerts.ts).
  feed: { doRequests: 60, rowsWritten: 800, rowsRead: 1_500, gbSeconds: 200, r2ClassA: 60, r2ClassB: 60 },
  city: IDLE,
};

/** Each DailyCeiling field's Free limit per day; R2 operations are counted per month, so a day is a thirtieth. */
const DAILY_LIMIT: Record<keyof DailyCeiling, number> = {
  doRequests: FREE_LIMITS.doRequests,
  rowsWritten: FREE_LIMITS.rowsWritten,
  rowsRead: FREE_LIMITS.rowsRead,
  gbSeconds: FREE_LIMITS.doGbSeconds,
  r2ClassA: FREE_LIMITS.r2ClassAPerMonth / 30,
  r2ClassB: FREE_LIMITS.r2ClassBPerMonth / 30,
};

/** The no-viewer baseline summed over every class, as a share of the matching Free limit per day. */
export function baselineShare(): Record<keyof DailyCeiling, number> {
  const share = {} as Record<keyof DailyCeiling, number>;
  for (const key of Object.keys(DAILY_LIMIT) as (keyof DailyCeiling)[]) {
    let used = 0;
    for (const ceiling of Object.values(DAILY_CEILING)) used += ceiling[key];
    share[key] = used / DAILY_LIMIT[key];
  }
  return share;
}
