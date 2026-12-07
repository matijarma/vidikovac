// scripts/free-plan-usage.mjs, the live meter of the account's daily use against the Workers Free limits
// (docs/rework-2026-12-plan/W3.md, L13). The fixture is a GraphQL response in the shape the meter's query returns,
// rebuilt from the measurement of the old production Worker on 1 to 4 Dec 2026; summarise() must give back every
// measured figure within 1%. No test reaches the network: the CLI runs read the fixture, and the live path gets a
// fetch that fails the test if it is ever called.
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildQuery,
  flagOf,
  formatText,
  isOldAccount,
  loadEnv,
  main,
  parseArgs,
  r2Class,
  summarise,
} from '../../scripts/free-plan-usage.mjs';
import { DAILY_CEILING, FREE_LIMITS, HEADROOM } from '../../shared/free-plan-budget';

const FIXTURE = resolve(import.meta.dirname, '../fixtures/free-plan-usage/2026-12-01_04.json');
const response = JSON.parse(readFileSync(FIXTURE, 'utf8'));
const PLACEHOLDER = '0123456789abcdef0123456789abcdef';
// The old account id is not in this public repository: the refusal is checked with it only on the host that keeps the
// private reference query (read, never run), and with a stand-in id and its hash everywhere.
const PRIVATE_REFERENCE = '/data/projects/kajima/rework-private/tools/old-account-usage.sh';
const OLD = existsSync(PRIVATE_REFERENCE) ? (/^ACC=([0-9a-f]{32})$/m.exec(readFileSync(PRIVATE_REFERENCE, 'utf8'))?.[1] ?? null) : null;
const DAYS = ['2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04'];

const near = (actual: number | null | undefined, expected: number, label: string) => {
  expect(actual, label).not.toBeNull();
  expect(Math.abs((actual as number) - expected), `${label}: ${actual} vs ${expected}`).toBeLessThanOrEqual(Math.abs(expected) * 0.01);
};

const noNetwork = (() => {
  throw new Error('the meter reached for the network');
}) as unknown as typeof fetch;

async function run(argv: string[]) {
  let out = '';
  let err = '';
  const code = await main(argv, { fetchImpl: noNetwork, write: (s) => (out += s), writeError: (s) => (err += s) });
  return { code, out, err };
}

describe('summarise() on the 1 to 4 Dec 2026 fixture', () => {
  const summary = summarise(response);
  const day = (date: string) => summary.days.find((d) => d.date === date)!;
  const cls = (date: string, name: string) => day(date).durableObjects.find((d) => d.className === name)!;
  const total = (date: string, key: string) => day(date).totals.find((t) => t.key === key)!;

  it('covers the four days', () => {
    expect(summary.days.map((d) => d.date)).toEqual(DAYS);
  });

  it('gives the Worker requests and CPU p50, p99 and total of each day', () => {
    const table: [string, number, number, number, number][] = [
      ['2026-12-01', 1_286, 0.7, 330, 48],
      ['2026-12-02', 549, 62.5, 400, 48],
      ['2026-12-03', 505, 74.4, 456, 50],
      ['2026-12-04', 690, 3.9, 341, 47],
    ];
    for (const [date, requests, p50, p99, cpu] of table) {
      const w = day(date).worker;
      expect(w.script).toBe('vidikovac');
      expect(w.successRequests, date).toBe(requests);
      expect(w.requests, date).toBe(requests);
      near(w.cpuP50Ms, p50, `${date} p50`);
      near(w.cpuP99Ms, p99, `${date} p99`);
      near(w.cpuTotalSeconds, cpu, `${date} CPU total`);
    }
  });

  // research note 01, "Durable Objects (per day, 1 to 4 Dec, ranges)": [min, max] over the four days.
  const ranges: Record<string, Partial<Record<'requests' | 'activeSeconds' | 'cpuSeconds' | 'rowsRead' | 'rowsWritten' | 'subrequests', [number, number]>>> = {
    TwinDO: { requests: [8_952, 8_977], activeSeconds: [51_661, 51_904], cpuSeconds: [2_200, 2_299], rowsRead: [9.45e6, 9.58e6], rowsWritten: [2.59e6, 2.64e6] },
    HistoryDO: { requests: [10_216, 10_241], activeSeconds: [1_037, 1_087], cpuSeconds: [73, 98], rowsRead: [4.0e6, 8.2e6], rowsWritten: [1.59e6, 1.61e6], subrequests: [0, 0] },
    MetricsDO: { requests: [36_467, 36_597], activeSeconds: [6_399, 6_796], cpuSeconds: [12.4, 12.8], rowsRead: [0.78e6, 2.31e6], rowsWritten: [283_000, 298_000], subrequests: [0, 0] },
    CatalogueDO: { requests: [331, 340], cpuSeconds: [7.3, 7.9], rowsRead: [66, 66], rowsWritten: [51, 51], subrequests: [141, 165] },
    BeaconDO: { requests: [3, 14], cpuSeconds: [0, 0] },
    RoomDO: { requests: [4, 22], cpuSeconds: [0, 0] },
  };

  it('gives each Durable Object class its measured range, endpoints included', () => {
    for (const [name, metrics] of Object.entries(ranges)) {
      for (const [metric, [lo, hi]] of Object.entries(metrics)) {
        const values = DAYS.map((d) => cls(d, name)[metric as keyof typeof metrics] as number);
        near(Math.min(...values), lo, `${name} ${metric} min`);
        near(Math.max(...values), hi, `${name} ${metric} max`);
      }
    }
  });

  it('keeps the approximate and upper-bound figures', () => {
    for (const d of DAYS) {
      near(cls(d, 'TwinDO').subrequests, 8_700, `${d} TwinDO subrequests`);
      near(cls(d, 'CatalogueDO').activeSeconds, 1_120, `${d} CatalogueDO active s`);
      expect(cls(d, 'BeaconDO').activeSeconds).toBeLessThanOrEqual(2);
      expect(cls(d, 'BeaconDO').rowsRead).toBeLessThanOrEqual(141);
      expect(cls(d, 'BeaconDO').rowsWritten).toBeLessThanOrEqual(92);
      expect(cls(d, 'RoomDO').activeSeconds).toBeLessThanOrEqual(1);
      expect(cls(d, 'RoomDO').rowsRead).toBeLessThanOrEqual(138);
      expect(cls(d, 'RoomDO').rowsWritten).toBeLessThanOrEqual(121);
    }
    expect(Math.max(...DAYS.map((d) => cls(d, 'BeaconDO').activeSeconds))).toBe(2);
    expect(Math.max(...DAYS.map((d) => cls(d, 'RoomDO').rowsWritten))).toBe(121);
  });

  it('turns activeTime microseconds into GB-s at 128 MB, against the Free limit and the class ceiling', () => {
    const twin = cls('2026-12-01', 'TwinDO');
    expect(twin.activeSeconds).toBe(51_661);
    near(twin.gbSeconds, 51_661 * 0.128, 'Twin GB-s');
    near(twin.free.gbSeconds, (51_661 * 0.128) / FREE_LIMITS.doGbSeconds, 'Twin GB-s share');
    near(twin.ceiling!.gbSeconds, (51_661 * 0.128) / DAILY_CEILING.twin.gbSeconds, 'Twin GB-s ceiling');
    near(twin.ceiling!.rowsWritten, 2.59e6 / DAILY_CEILING.twin.rowsWritten, 'Twin rows written ceiling');
    near(twin.free.rowsWritten, 2.59e6 / FREE_LIMITS.rowsWritten, 'Twin rows written share');
    expect(cls('2026-12-01', 'BeaconDO').ceiling).toBeNull();
  });

  it('gives the KV writes of 3 and 4 Dec, and none where the measurement has none', () => {
    for (const d of ['2026-12-03', '2026-12-04']) {
      near(day(d).kv!.write, 1_810, `${d} KV writes`);
      near(day(d).kv!.read, 760, `${d} KV reads`);
      near(total(d, 'kvWrites').share, 1_810 / FREE_LIMITS.kvWrites, `${d} KV share`);
    }
    expect(day('2026-12-01').kv).toBeNull();
    expect(total('2026-12-01', 'kvWrites').share).toBeNull();
  });

  it('gives the R2 operations per bucket and their class A and B totals against a thirtieth of the month', () => {
    for (const d of DAYS) {
      const feed = day(d).r2.find((b) => b.bucket === 'vidikovac-feed')!;
      const maps = day(d).r2.find((b) => b.bucket === 'vidikovac-maps')!;
      near(feed.ops.PutObject, 33_300, `${d} feed Put`);
      near(feed.ops.GetObject, 35_600, `${d} feed Get`);
      expect(feed.ops.ListObjects).toBe(42);
      near(maps.ops.PutObject, 72, `${d} maps Put`);
      near(maps.ops.DeleteObject, 90, `${d} maps Delete`);
      near(maps.ops.HeadObject, 195, `${d} maps Head`);
      near(maps.ops.GetObject, 50, `${d} maps Get`);
      expect(maps.free).toBe(maps.ops.DeleteObject);
      const a = total(d, 'r2ClassA');
      expect(a.used).toBe(feed.ops.PutObject + 42 + maps.ops.PutObject);
      expect(a.limit).toBeCloseTo(1_000_000 / 30, 6);
      near(total(d, 'r2ClassB').used, 35_600 + 195 + 50, `${d} class B`);
    }
  });

  it('flags the old production days far over the limits, so the meter exits 1', () => {
    for (const d of DAYS) {
      // Twin + History + Metrics, about 4.5 million a day against 100,000.
      expect(total(d, 'rowsWritten').used).toBeGreaterThanOrEqual(2.59e6 + 1.59e6 + 283_000);
      expect(total(d, 'rowsWritten').used).toBeLessThanOrEqual(2.64e6 + 1.61e6 + 298_000 + 51 + 92 + 121);
      expect(total(d, 'rowsWritten').flag).toBe('act-today');
      expect(total(d, 'r2ClassA').flag).toBe('act-today');
      expect(total(d, 'workerRequests').flag).toBeNull();
    }
    expect(summary.exitCode).toBe(1);
    expect(new Set(summary.over.map((o) => o.key))).toEqual(new Set(['workerCpuMs', 'rowsRead', 'rowsWritten', 'r2ClassA', 'kvWrites']));
  });
});

describe('flags and exit', () => {
  const day = (requests: number, rowsWritten: number) => ({
    data: { viewer: { accounts: [{
      workersInvocationsAdaptive: [{ sum: { requests, errors: 0, cpuTimeUs: requests * 1000 }, quantiles: { cpuTimeP50: 500, cpuTimeP99: 2000 }, dimensions: { date: '2027-01-02', scriptName: 'kajima', status: 'success' } }],
      durableObjectsPeriodicGroups: [{ sum: { activeTime: 1e6, cpuTime: 1e5, rowsRead: 10, rowsWritten }, dimensions: { date: '2027-01-02', namespaceId: 'n1' } }],
      durableObjectsInvocationsAdaptiveGroups: [{ sum: { requests: 100 }, dimensions: { date: '2027-01-02', namespaceId: 'n1' } }],
      r2OperationsAdaptiveGroups: [],
      r2StorageAdaptiveGroups: [{ max: { objectCount: 3, payloadSize: 2e9, metadataSize: 1e6 }, dimensions: { date: '2027-01-02', bucketName: 'kajima-maps' } }],
    }] } },
  });

  it('marks over 60% for the next valve and over 80% for the same day', () => {
    expect(flagOf(HEADROOM)).toBeNull();
    expect(flagOf(0.61)).toBe('next-valve');
    expect(flagOf(0.8)).toBe('next-valve');
    expect(flagOf(0.81)).toBe('act-today');
    expect(flagOf(null)).toBeNull();
  });

  it('exits 0 within HEADROOM and 1 just over it', () => {
    const calm = summarise(day(50_000, 60_000), { script: 'kajima', namespaces: { n1: 'TwinDO' } });
    expect(calm.exitCode).toBe(0);
    expect(calm.days[0].totals.find((t) => t.key === 'workerRequests')!.flag).toBeNull();
    expect(calm.days[0].totals.find((t) => t.key === 'r2StorageBytes')!.used).toBe(2_001_000_000);
    expect(calm.days[0].totals.some((t) => t.key === 'kvWrites')).toBe(false);
    expect(calm.days[0].durableObjects[0].className).toBe('TwinDO');
    const busy = summarise(day(61_000, 60_000), { script: 'kajima' });
    expect(busy.days[0].totals.find((t) => t.key === 'workerRequests')!.flag).toBe('next-valve');
    expect(busy.exitCode).toBe(1);
    expect(busy.over).toEqual([{ date: '2027-01-02', key: 'workerRequests', share: 0.61 }]);
    expect(busy.days[0].durableObjects[0].className).toBe('n1');
  });

  it('turns the memory row red and exits 1 on any reset, naming the class (risk R-2)', () => {
    const withResets = (errors: number) => {
      const response = day(50_000, 60_000);
      const account = response.data.viewer.accounts[0];
      account.durableObjectsPeriodicGroups.push({ sum: { activeTime: 1e6, cpuTime: 1e5, rowsRead: 0, rowsWritten: 0, exceededMemoryErrors: errors } as never,
        dimensions: { date: '2027-01-02', namespaceId: 'n2' } });
      return summarise(response, { script: 'kajima', namespaces: { n1: 'HistoryDO', n2: 'TwinDO' } });
    };
    const calm = withResets(0);
    const row = (summary: ReturnType<typeof summarise>) => summary.days[0].totals.find((t) => t.key === 'doMemoryErrors')!;
    expect(row(calm)).toMatchObject({ used: 0, limit: 0, share: 0, flag: null });
    expect(calm.exitCode).toBe(0);
    const reset = withResets(4);
    expect(reset.days[0].durableObjects.map((d) => [d.className, d.memoryErrors])).toEqual([['TwinDO', 4], ['HistoryDO', 0]]);
    expect(row(reset)).toMatchObject({ used: 4, limit: 0, share: Number.POSITIVE_INFINITY, flag: 'memory' });
    expect(reset.days[0].memoryResets).toEqual([{ className: 'TwinDO', errors: 4 }]);
    expect(reset.over).toEqual([{ date: '2027-01-02', key: 'doMemoryErrors', share: Number.POSITIVE_INFINITY }]);
    expect(reset.exitCode).toBe(1);
    const text = formatText(reset);
    expect(text).toMatch(/DO memory resets +4 +0 +over 0 +RED: an object outgrew its 128 MB isolate and was reset \(R-2\): TwinDO 4/);
    expect(text).toMatch(/TwinDO .* 4\n/);
  });

  it('throws on GraphQL errors', () => {
    expect(() => summarise({ data: null, errors: [{ message: 'not authorized' }] })).toThrow(/not authorized/);
  });
});

describe('the query and the R2 classes', () => {
  it('asks the five datasets account-wide in one query, KV only with a namespace', () => {
    const { query, variables } = buildQuery({ account: PLACEHOLDER, since: '2027-01-01', until: '2027-01-07' });
    for (const set of ['workersInvocationsAdaptive', 'durableObjectsPeriodicGroups', 'durableObjectsInvocationsAdaptiveGroups', 'r2OperationsAdaptiveGroups', 'r2StorageAdaptiveGroups']) {
      expect(query).toContain(set);
    }
    expect(query).not.toContain('kvOperationsAdaptiveGroups');
    expect(query).toMatch(/durableObjectsPeriodicGroups\(.*\n\s*sum \{[^}]*exceededMemoryErrors[^}]*\}/);
    expect(variables).toEqual({ account: PLACEHOLDER, since: '2027-01-01', until: '2027-01-07' });
    const withKv = buildQuery({ account: PLACEHOLDER, since: '2027-01-01', until: '2027-01-07', kvNamespaceId: 'k' });
    expect(withKv.query).toContain('kvOperationsAdaptiveGroups');
    expect(withKv.variables.kv).toBe('k');
  });

  it('classes R2 actions as A, B or free', () => {
    for (const a of ['PutObject', 'CopyObject', 'ListObjects', 'CreateMultipartUpload', 'UploadPart', 'CompleteMultipartUpload', 'PutBucket']) expect(r2Class(a), a).toBe('A');
    for (const a of ['GetObject', 'HeadObject', 'HeadBucket']) expect(r2Class(a), a).toBe('B');
    for (const a of ['DeleteObject', 'AbortMultipartUpload']) expect(r2Class(a), a).toBe('free');
  });
});

describe('the command line', () => {
  it('compares an account id by its sha256, ignoring case and spaces', () => {
    const standIn = 'feedfacefeedfacefeedfacefeedface';
    const hash = createHash('sha256').update(standIn).digest('hex');
    expect(isOldAccount(standIn, hash)).toBe(true);
    expect(isOldAccount(` ${standIn.toUpperCase()} `, hash)).toBe(true);
    expect(isOldAccount(PLACEHOLDER, hash)).toBe(false);
    expect(isOldAccount(PLACEHOLDER)).toBe(false);
  });

  it.runIf(OLD !== null)('refuses the old account before reading anything', async () => {
    const old = OLD as string;
    expect(isOldAccount(old)).toBe(true);
    expect(isOldAccount(old.toUpperCase())).toBe(true);
    const r = await run(['--account', old, '--since', '2026-12-01', '--until', '2026-12-04', '--fixture', FIXTURE]);
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/refusing the old production account/);
    expect(r.out).toBe('');
  });

  it('stops with a clear error when the env file is missing', async () => {
    const missing = join(tmpdir(), 'free-plan-usage-no-such-dir', 'new-account.env');
    expect(() => loadEnv(missing)).toThrow(/env file .* not found\. Pass --env <file> with two lines, CF_NEW_ACCOUNT_ID=.* and CF_NEW_API_TOKEN=.*tools\/with-new-account bash -c .*--env "\$CF_NEW_ENV_FILE"/);
    const r = await run(['--account', PLACEHOLDER, '--since', '2026-12-01', '--env', missing]);
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/not found/);
  });

  it('needs both keys, and --account equal to CF_NEW_ACCOUNT_ID', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'free-plan-usage-'));
    const half = join(dir, 'half.env');
    writeFileSync(half, 'CF_NEW_ACCOUNT_ID=abc\n');
    expect(() => loadEnv(half)).toThrow(/lacks CF_NEW_API_TOKEN \(new-account\.env holds ids only: run it through .*with-new-account/);
    const env = join(dir, 'new.env');
    writeFileSync(env, `# new account\nCF_NEW_ACCOUNT_ID="${PLACEHOLDER}"\nexport CF_NEW_API_TOKEN=test-token\n`);
    expect(loadEnv(env)).toEqual({ account: PLACEHOLDER, token: 'test-token' });
    const other = await run(['--account', 'ffffffffffffffffffffffffffffffff', '--since', '2026-12-01', '--env', env]);
    expect(other.code).toBe(2);
    expect(other.err).toMatch(/does not match CF_NEW_ACCOUNT_ID/);
    if (OLD !== null) {
      const old = join(dir, 'old.env');
      writeFileSync(old, `CF_NEW_ACCOUNT_ID=${OLD}\nCF_NEW_API_TOKEN=x\n`);
      expect((await run(['--account', PLACEHOLDER, '--since', '2026-12-01', '--env', old])).err).toMatch(/refusing the old/);
    }
  });

  it('posts one query with the token and summarises the answer', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'free-plan-usage-'));
    const env = join(dir, 'new.env');
    writeFileSync(env, `CF_NEW_ACCOUNT_ID=${PLACEHOLDER}\nCF_NEW_API_TOKEN=test-token\n`);
    const calls: { url: string; init: RequestInit }[] = [];
    const fake = (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response(JSON.stringify(response), { status: 200 });
    }) as unknown as typeof fetch;
    let out = '';
    let err = '';
    const code = await main(['--account', PLACEHOLDER, '--since', '2026-12-01', '--until', '2026-12-04', '--script', 'vidikovac', '--json', '--env', env], { fetchImpl: fake, write: (s) => (out += s), writeError: (s) => (err += s) });
    expect(err).toBe('');
    expect(code).toBe(1);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://api.cloudflare.com/client/v4/graphql');
    expect((calls[0].init.headers as Record<string, string>).authorization).toBe('Bearer test-token');
    const body = JSON.parse(String(calls[0].init.body));
    expect(body.variables).toEqual({ account: PLACEHOLDER, since: '2026-12-01', until: '2026-12-04' });
    expect(JSON.parse(out).days).toHaveLength(4);
  });

  it('takes the account from the env file of with-new-account, sends the OAuth token as Bearer, never prints it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'free-plan-usage-'));
    const env = join(dir, 'with-new-account.env');
    // tools/with-new-account: new-account.env (ids, comments) plus the cfa login's OAuth access token.
    const token = 'oauth.Access-Token_' + 'x'.repeat(74);
    writeFileSync(env, `# New Cloudflare account\nCF_NEW_ACCOUNT_ID=${PLACEHOLDER}\nCF_NEW_ZONE=example.org\nCF_NEW_API_TOKEN=${token}\n`, { mode: 0o600 });
    let seen: RequestInit | null = null;
    const ok = (async (_url: string, init: RequestInit) => {
      seen = init;
      return new Response(JSON.stringify(response), { status: 200 });
    }) as unknown as typeof fetch;
    let out = '';
    let err = '';
    const code = await main(['--env', env, '--since', '2026-12-01', '--until', '2026-12-04', '--script', 'vidikovac', '--json'], { fetchImpl: ok, write: (s) => (out += s), writeError: (s) => (err += s) });
    expect(err).toBe('');
    expect(code).toBe(1);
    expect((seen!.headers as Record<string, string>).authorization).toBe(`Bearer ${token}`);
    expect(JSON.parse(String(seen!.body)).variables.account).toBe(PLACEHOLDER);
    expect(out).not.toContain(token);
    // An expired token: GraphQL answers 401; the meter says so, points at the wrapper, and never prints the token.
    for (const status of [401, 403]) {
      const expired = (async () => new Response('{"success":false,"errors":[{"code":10000,"message":"Authentication error"}]}', { status })) as unknown as typeof fetch;
      out = '';
      err = '';
      expect(await main(['--env', env, '--since', '2026-12-01', '--until', '2026-12-04'], { fetchImpl: expired, write: (s) => (out += s), writeError: (s) => (err += s) })).toBe(2);
      expect(err).toMatch(new RegExp(`GraphQL HTTP ${status}: the token was refused\\. It has expired .*with-new-account`));
      expect(out + err).not.toContain(token);
    }
  });

  it('prints the fixture tables and exits 1 on the old production days', async () => {
    const r = await run(['--account', PLACEHOLDER, '--since', '2026-12-01', '--until', '2026-12-04', '--fixture', FIXTURE]);
    expect(r.err).toBe('');
    expect(r.code).toBe(1);
    expect(r.out).toContain('== 2026-12-04');
    expect(r.out).toMatch(/DO rows written .* over 80%: act today/);
    expect(r.out).toMatch(/Exit 1\.\n$/);
  });

  it('parses the options, with yesterday (UTC) as the default last day', () => {
    const a = parseArgs(['--account', PLACEHOLDER, '--since=2026-12-01', '--namespaces', 'n1=TwinDO,n2=HistoryDO', '--json']);
    expect(a).toMatchObject({ account: PLACEHOLDER, since: '2026-12-01', namespaces: { n1: 'TwinDO', n2: 'HistoryDO' }, json: true });
    expect(a.until).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(parseArgs(['--since', '2026-12-01']).account).toBeUndefined();  // CF_NEW_ACCOUNT_ID of the env file
    expect(() => parseArgs(['--since', '2026-12-01', '--fixture', FIXTURE])).toThrow(/--account <id> is required with --fixture/);
    expect(() => parseArgs(['--account', 'x', '--since', '1 Dec'])).toThrow(/YYYY-MM-DD/);
    expect(() => parseArgs(['--account', 'x', '--since', '2026-12-05', '--until', '2026-12-01'])).toThrow(/after/);
  });
});
