/** What Cloudflare counted on one UTC day. Its numbers include robots, and "visits" are its own: an arrival from elsewhere. */
export interface UsageFacts {
  requests: number; visits: number; bytes: number;
  /** Requests by country code; "XX" is every country with under ten that day. */
  countries: Record<string, number>;
  errors: number;
  /** Processor time per request of the Worker: the middle one and the slowest in a hundred, milliseconds. */
  cpuMs: [number, number];
  /** Used of the account's free day (shared/free-plan-budget.ts FREE_LIMITS). */
  used: { workerRequests: number; doRequests: number; doGbSeconds: number; rowsRead: number; rowsWritten: number; r2Writes: number; r2Reads: number };
}
/** The days folded for the page, each list per day of AppFacts.days, null where not known. */
export interface TrafficFacts { requests: (number | null)[]; visits: (number | null)[]; bytes: (number | null)[]; countries: [string, number][]; cpuMs: [number, number] | null; errors: number; used: (UsageFacts['used'] | null)[] }

export function foldTraffic(days: readonly (UsageFacts | undefined)[]): TrafficFacts | null {
  const known = days.filter((d) => d !== undefined);
  if (!known.length) return null;
  const countries = new Map<string, number>(), each = <T>(value: (u: UsageFacts) => T): (T | null)[] => days.map((d) => (d ? value(d) : null)), mean = (i: 0 | 1): number => Math.round((100 * known.reduce((n, d) => n + d.cpuMs[i], 0)) / known.length) / 100;
  for (const d of known) for (const [country, n] of Object.entries(d.countries)) countries.set(country, (countries.get(country) ?? 0) + n);
  return { requests: each((u) => u.requests), visits: each((u) => u.visits), bytes: each((u) => u.bytes), countries: [...countries].sort((a, b) => b[1] - a[1]), cpuMs: [mean(0), mean(1)], errors: known.reduce((n, d) => n + d.errors, 0), used: each((u) => u.used) };
}
