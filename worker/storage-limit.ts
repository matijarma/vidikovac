// Workers Free gives the whole account five million SQLite rows read and a hundred thousand written a day. Past either,
// every Durable Object's statements of that kind throw until 00:00 UTC. What visitors see must outlive that day: an
// object that keeps copies in SQLite treats the refusal as "nothing stored", never as a reason not to start.

/** Whether an error is the platform refusing storage because the day's free allowance is spent. */
export function isStorageLimit(error: unknown): boolean {
  return error instanceof Error && /exceeded allowed .*free tier/i.test(error.message);
}

/** How long an object waits before it asks a refused storage again. */
export const STORAGE_RETRY_MS = 60_000;

/** The hour of the day in Zagreb at which the allowance is new again (00:00 UTC): 1 in winter, 2 in summer. */
export function allowanceBackAt(now: number): number {
  const next = new Date(Math.floor(now / 86_400_000) * 86_400_000 + 86_400_000);
  return Number(new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Zagreb', hour: '2-digit', hourCycle: 'h23' }).format(next));
}
