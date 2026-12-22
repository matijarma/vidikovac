// What Cloudflare counted on one day (UTC, as its free limits do): requests by country and what the app used of the free
// plan. One question a day to its analytics, with a key that can only read them. The secret CF_ANALYTICS holds the key,
// the account and the zone as JSON; without it the statistics page leaves these numbers out.
import type { UsageFacts } from '../../shared/stats/usage-facts';
import type { Env } from '../env';

const API = 'https://api.cloudflare.com/client/v4/graphql', HOST = 'kajima.924732.xyz', WORKER = 'kajima';
/** A country with fewer requests than this in a day is counted with the others. */
const FEW = 10;
const READS = /^(Get|Head)/, FREE = /^(Delete|Abort)/;

export interface UsageAnswer {
  accounts: { workers: { sum: { requests: number; errors: number }; quantiles: { cpuTimeP50: number; cpuTimeP99: number }; dimensions: { scriptName: string } }[];
    objects: { sum: { rowsRead: number; rowsWritten: number; activeTime: number } }[]; calls: { sum: { requests: number } }[]; storage: { sum: { requests: number }; dimensions: { actionType: string } }[] }[];
  zones: { traffic: { count: number; sum: { edgeResponseBytes: number; visits: number }; dimensions: { clientCountryName: string } }[] }[];
}

export function usageFacts(answer: UsageAnswer): UsageFacts | null {
  const account = answer.accounts[0], traffic = answer.zones[0]?.traffic ?? [], own = account?.workers.find((w) => w.dimensions.scriptName === WORKER);
  if (!account || !own) return null;
  const sum = (values: number[]): number => values.reduce((a, b) => a + b, 0), countries: Record<string, number> = {};
  for (const { count, dimensions: { clientCountryName: country } } of traffic) { const key = count < FEW || !/^[A-Z]{2}$/.test(country) ? 'XX' : country; countries[key] = (countries[key] ?? 0) + count; }
  const operations = (wanted: (action: string) => boolean): number => sum(account.storage.filter((s) => wanted(s.dimensions.actionType)).map((s) => s.sum.requests));
  return { requests: sum(traffic.map((t) => t.count)), visits: sum(traffic.map((t) => t.sum.visits)), bytes: sum(traffic.map((t) => t.sum.edgeResponseBytes)), countries,
    errors: own.sum.errors, cpuMs: [own.quantiles.cpuTimeP50 / 1000, own.quantiles.cpuTimeP99 / 1000],
    // The limits are the account's: everything that runs on it counts.
    used: { workerRequests: sum(account.workers.map((w) => w.sum.requests)), doRequests: sum(account.calls.map((c) => c.sum.requests)), doGbSeconds: Math.round(sum(account.objects.map((o) => o.sum.activeTime)) / 1e6 * 0.128),
      rowsRead: sum(account.objects.map((o) => o.sum.rowsRead)), rowsWritten: sum(account.objects.map((o) => o.sum.rowsWritten)), r2Writes: operations((a) => !READS.test(a) && !FREE.test(a)), r2Reads: operations((a) => READS.test(a)) } };
}

export async function cloudflareUsage(env: Env, day: string, ask: typeof fetch = fetch): Promise<UsageFacts | null> {
  if (!env.CF_ANALYTICS || env.APP_ENV === 'test' && ask === fetch) return null;
  const { token, account, zone } = JSON.parse(env.CF_ANALYTICS) as Record<string, string>;
  const next = new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10), on = 'filter:{date_geq:$day,date_leq:$day}';
  const query = `query($account:String!,$zone:String!,$day:Date!,$from:Time!,$to:Time!){viewer{accounts(filter:{accountTag:$account}){
    workers:workersInvocationsAdaptive(limit:100,${on}){sum{requests errors}quantiles{cpuTimeP50 cpuTimeP99}dimensions{scriptName}}
    objects:durableObjectsPeriodicGroups(limit:1,${on}){sum{rowsRead rowsWritten activeTime}}
    calls:durableObjectsInvocationsAdaptiveGroups(limit:1,${on}){sum{requests}}
    storage:r2OperationsAdaptiveGroups(limit:100,${on}){sum{requests}dimensions{actionType}}}
    zones(filter:{zoneTag:$zone}){traffic:httpRequestsAdaptiveGroups(limit:300,filter:{datetime_geq:$from,datetime_lt:$to,clientRequestHTTPHost:"${HOST}"},orderBy:[count_DESC]){count sum{edgeResponseBytes visits}dimensions{clientCountryName}}}}}`;
  const response = await ask(API, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ query, variables: { account, zone, day, from: `${day}T00:00:00Z`, to: `${next}T00:00:00Z` } }) });
  if (!response.ok) throw new Error(`cloudflare-usage ${response.status}`);
  const body = await response.json() as { data?: { viewer: UsageAnswer } | null; errors?: { message: string }[] | null };
  if (!body.data || body.errors?.length) throw new Error(`cloudflare-usage: ${body.errors?.[0]?.message.slice(0, 160) ?? 'no data'}`);
  return usageFacts(body.data.viewer);
}
