#!/usr/bin/env node
// Live meter of a Cloudflare account's daily use against the Workers Free limits (docs/rework-2026-12-plan/W3.md,
// L13). One read-only POST to the GraphQL analytics API, with the datasets of the 5 Dec 2026 measurement of the old
// production account; the limits, the per-class ceilings and HEADROOM come from shared/free-plan-budget.ts.
//
//   node scripts/free-plan-usage.mjs [--account <id>] --since <YYYY-MM-DD> [--until <YYYY-MM-DD>] [--script <worker>]
//     [--env <file>] [--namespaces <id>=<Class>,...] [--kv-namespace <id>] [--fixture <response.json>] [--json]
//
// The new account has no long-lived API token: run it through tools/with-new-account, which refreshes the cfa
// login and writes its OAuth access token (about 1 h; GraphQL takes it as a Bearer token like an API token) with
// the account id to a temp 0600 env file:
//
//   /data/projects/kajima/rework-private/tools/with-new-account bash -c \
//     'node scripts/free-plan-usage.mjs --env "$CF_NEW_ENV_FILE" --since <YYYY-MM-DD>'
//
// --account    default CF_NEW_ACCOUNT_ID of the env file; required with --fixture.
// --until      last day, inclusive; default yesterday (UTC), the last whole day.
// --script     the Worker whose requests and CPU are shown; default the name in wrangler.jsonc (with --fixture, the
//              script the fixture was recorded for). Account totals count every Worker on the account.
// --env        KEY=VALUE file with CF_NEW_ACCOUNT_ID and CF_NEW_API_TOKEN (default: $CF_NEW_ENV_FILE when set, else
//              the private new-account.env, which holds ids only). --account must equal CF_NEW_ACCOUNT_ID. The token
//              needs only Account Analytics read. It is never printed.
// --namespaces Durable Object namespace ids to class names. Without it, the class names come from the response's
//              own mapping (a fixture's extensions.recorded.namespaces); else the raw id is printed.
// --kv-namespace  also query KV operations of this namespace; default the first KV namespace in wrangler.jsonc, if any.
// --fixture    summarise a recorded GraphQL response instead of asking Cloudflare: no network, no env file.
// --json       print the summary as JSON instead of tables.
//
// Units: workersInvocationsAdaptive cpuTimeUs and its quantiles, and durableObjectsPeriodicGroups activeTime and
// cpuTime, are microseconds. Durable Object GB-s are billed at 128 MB: activeTime seconds x 0.128.
// R2 operations are limited per month, so a day is compared with a thirtieth of the monthly limit.
//
// Above 60% of a limit, apply the next valve; above 80%, act the same day. Durable Object memory resets
// (durableObjectsPeriodicGroups exceededMemoryErrors: an object past its isolate's 128 MB, risk R-2) are shown per
// class and as an account row whose only budget is none: any reset turns it red. Exit 1 when any account total of any
// day is over HEADROOM or any object was reset, 0 otherwise, 2 on a usage or configuration error (a refused token
// included: it has expired, rerun through with-new-account).
//
// It refuses the old production account (compared by hash; the id is not in this repository).
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DAILY_CEILING, FREE_LIMITS, HEADROOM } from '../shared/free-plan-budget.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export const GRAPHQL_URL = 'https://api.cloudflare.com/client/v4/graphql';
export const DEFAULT_ENV = '/data/projects/kajima/rework-private/new-account.env';
export const WITH_NEW_ACCOUNT = '/data/projects/kajima/rework-private/tools/with-new-account';
const WRAP = `run it through ${WITH_NEW_ACCOUNT} bash -c 'node scripts/free-plan-usage.mjs --env "$CF_NEW_ENV_FILE" ...'`;
/** sha256 of the old production account id: that account is never metered from here. */
export const OLD_ACCOUNT_SHA256 = 'cb83ce9cb52456a032650959b77b0f29f0e40a94cdfacc2634bed3d8da1dd25e';
/** Durable Objects are billed at 128 MB of memory: GB-s = active seconds x 0.128. */
export const DO_GB = 0.128;
/** Share of a limit above which the next valve is applied; above ACT_SHARE, act the same day. */
export const VALVE_SHARE = HEADROOM;
export const ACT_SHARE = 0.8;
const MICRO = 1e6;
const ROW_LIMIT = 10_000;

/** R2 operations by class (developers.cloudflare.com/r2/pricing). Deletes and aborts are free. */
const R2_CLASS_A = new Set([
  'ListBuckets', 'PutBucket', 'ListObjects', 'ListObjectsV2', 'PutObject', 'CopyObject', 'CompleteMultipartUpload',
  'CreateMultipartUpload', 'UploadPart', 'UploadPartCopy', 'ListMultipartUploads', 'ListParts', 'PutBucketEncryption',
  'PutBucketCors', 'PutBucketLifecycleConfiguration', 'LifecycleStorageTierTransition',
]);
const R2_CLASS_B = new Set([
  'HeadBucket', 'HeadObject', 'GetObject', 'UsageSummary', 'GetBucketEncryption', 'GetBucketLocation', 'GetBucketCors',
  'GetBucketLifecycleConfiguration',
]);
const R2_FREE = new Set(['DeleteObject', 'DeleteObjects', 'DeleteBucket', 'AbortMultipartUpload']);

/**
 * The class of one R2 action: 'A', 'B' or 'free'. An action not in the price list falls back on its verb, and an
 * unknown verb counts as class A, the scarcer one.
 * @param {string} action
 * @returns {'A' | 'B' | 'free'}
 */
export function r2Class(action) {
  if (R2_CLASS_A.has(action)) return 'A';
  if (R2_CLASS_B.has(action)) return 'B';
  if (R2_FREE.has(action)) return 'free';
  if (/^(Delete|Abort)/.test(action)) return 'free';
  if (/^(Get|Head)/.test(action)) return 'B';
  return 'A';
}

/** @param {string} id @param {string} [hash] the sha256 to compare with; the old account's by default */
export function isOldAccount(id, hash = OLD_ACCOUNT_SHA256) {
  return createHash('sha256').update(String(id).trim().toLowerCase()).digest('hex') === hash;
}

/** @param {string} id */
export function assertNotOldAccount(id) {
  if (isOldAccount(id)) throw new UsageError('free-plan-usage: refusing the old production account; meter the new account only');
}

export class UsageError extends Error {}

/**
 * The single GraphQL request: every dataset for the account and the date range, account-wide (the Free limits are
 * per account), grouped by day.
 * @param {{ account: string, since: string, until: string, kvNamespaceId?: string | null }} options
 * @returns {{ query: string, variables: Record<string, string> }}
 */
export function buildQuery({ account, since, until, kvNamespaceId = null }) {
  const range = 'date_geq: $since, date_leq: $until';
  const kv = kvNamespaceId
    ? `
      kvOperationsAdaptiveGroups(limit: ${ROW_LIMIT}, filter: { ${range}, namespaceId: $kv }) {
        sum { requests }
        dimensions { date actionType }
      }`
    : '';
  const query = `query FreePlanUsage($account: String!, $since: Date!, $until: Date!${kvNamespaceId ? ', $kv: String!' : ''}) {
  viewer {
    accounts(filter: { accountTag: $account }) {
      workersInvocationsAdaptive(limit: ${ROW_LIMIT}, filter: { ${range} }) {
        sum { requests subrequests errors cpuTimeUs }
        quantiles { cpuTimeP50 cpuTimeP99 }
        dimensions { date scriptName status }
      }
      durableObjectsPeriodicGroups(limit: ${ROW_LIMIT}, filter: { ${range} }) {
        sum { activeTime cpuTime rowsRead rowsWritten subrequests exceededMemoryErrors }
        dimensions { date namespaceId }
      }
      durableObjectsInvocationsAdaptiveGroups(limit: ${ROW_LIMIT}, filter: { ${range} }) {
        sum { requests }
        dimensions { date namespaceId }
      }
      r2OperationsAdaptiveGroups(limit: ${ROW_LIMIT}, filter: { ${range} }) {
        sum { requests }
        dimensions { date bucketName actionType }
      }
      r2StorageAdaptiveGroups(limit: ${ROW_LIMIT}, filter: { ${range} }) {
        max { objectCount payloadSize metadataSize }
        dimensions { date bucketName }
      }${kv}
    }
  }
}`;
  /** @type {Record<string, string>} */
  const variables = { account, since, until };
  if (kvNamespaceId) variables.kv = kvNamespaceId;
  return { query, variables };
}

/**
 * @typedef {null | 'next-valve' | 'act-today' | 'memory'} Flag
 * @typedef {{ key: string, label: string, used: number | null, limit: number, share: number | null, flag: Flag }} Total
 * @typedef {{ doRequests: number, gbSeconds: number, rowsRead: number, rowsWritten: number }} ClassShares
 * @typedef {{ namespaceId: string, className: string, requests: number, activeSeconds: number, cpuSeconds: number,
 *   gbSeconds: number, rowsRead: number, rowsWritten: number, subrequests: number, memoryErrors: number, free: ClassShares,
 *   ceiling: ClassShares | null }} DoClass
 * @typedef {{ bucket: string, classA: number, classB: number, free: number, ops: Record<string, number> }} R2Bucket
 * @typedef {{ script: string, requests: number, successRequests: number, errors: number, cpuP50Ms: number | null,
 *   cpuP99Ms: number | null, cpuTotalSeconds: number }} WorkerDay
 * @typedef {{ date: string, worker: WorkerDay, durableObjects: DoClass[], r2: R2Bucket[],
 *   r2StorageBytes: number | null, kv: Record<string, number> | null, totals: Total[],
 *   memoryResets: { className: string, errors: number }[] }} Day
 * @typedef {{ days: Day[], over: { date: string, key: string, share: number }[], exitCode: 0 | 1 }} Summary
 */

/** @param {number | null} share @returns {Flag} */
export function flagOf(share) {
  if (share === null) return null;
  if (share > ACT_SHARE) return 'act-today';
  if (share > VALVE_SHARE) return 'next-valve';
  return null;
}

/** @param {Record<string, unknown>} row */
const dims = (row) => /** @type {Record<string, string>} */ (row.dimensions ?? {});
/** @param {unknown} v */
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : Number(v) || 0);

/**
 * The daily summary of one GraphQL response.
 * @param {any} response the parsed JSON body ({ data, errors })
 * @param {{ script?: string, namespaces?: Record<string, string> }} [options]
 * @returns {Summary}
 */
export function summarise(response, options = {}) {
  if (Array.isArray(response?.errors) && response.errors.length > 0) {
    throw new Error(`GraphQL errors: ${response.errors.map((/** @type {any} */ e) => e?.message ?? String(e)).join('; ')}`);
  }
  const accounts = response?.data?.viewer?.accounts;
  if (!Array.isArray(accounts) || accounts.length === 0) throw new Error('GraphQL response has no account (wrong id, or the token cannot read its analytics)');
  const account = accounts[0];
  const recorded = response?.extensions?.recorded ?? {};
  const script = options.script ?? recorded.script ?? null;
  const names = { ...(recorded.namespaces ?? {}), ...(options.namespaces ?? {}) };

  /** @type {any[]} */ const workers = account.workersInvocationsAdaptive ?? [];
  /** @type {any[]} */ const periodic = account.durableObjectsPeriodicGroups ?? [];
  /** @type {any[]} */ const invocations = account.durableObjectsInvocationsAdaptiveGroups ?? [];
  /** @type {any[]} */ const r2ops = account.r2OperationsAdaptiveGroups ?? [];
  /** @type {any[]} */ const r2storage = account.r2StorageAdaptiveGroups ?? [];
  /** @type {any[] | undefined} */ const kvops = account.kvOperationsAdaptiveGroups;

  const dates = new Set();
  for (const list of [workers, periodic, invocations, r2ops, r2storage, kvops ?? []]) for (const row of list) if (dims(row).date) dates.add(dims(row).date);

  /** @type {Day[]} */
  const days = [...dates].sort().map((date) => {
    const on = (/** @type {any[]} */ list) => list.filter((row) => dims(row).date === date);

    // Worker: the named script's rows; quantiles from its largest status group (quantiles do not add up).
    const all = on(workers);
    const mine = all.filter((row) => script === null || dims(row).scriptName === undefined || dims(row).scriptName === script);
    const biggest = mine.reduce((best, row) => (best === null || num(row.sum?.requests) > num(best.sum?.requests) ? row : best), null);
    const p50 = biggest?.quantiles?.cpuTimeP50;
    const p99 = biggest?.quantiles?.cpuTimeP99;
    /** @type {WorkerDay} */
    const worker = {
      script: script ?? '(all)',
      requests: mine.reduce((s, row) => s + num(row.sum?.requests), 0),
      successRequests: mine.filter((row) => dims(row).status === 'success').reduce((s, row) => s + num(row.sum?.requests), 0),
      errors: mine.reduce((s, row) => s + num(row.sum?.errors), 0),
      cpuP50Ms: p50 === undefined || p50 === null ? null : num(p50) / 1000,
      cpuP99Ms: p99 === undefined || p99 === null ? null : num(p99) / 1000,
      cpuTotalSeconds: mine.reduce((s, row) => s + num(row.sum?.cpuTimeUs), 0) / MICRO,
    };
    const accountRequests = all.reduce((s, row) => s + num(row.sum?.requests), 0);

    // Durable Objects per namespace.
    /** @type {Map<string, DoClass>} */
    const byNs = new Map();
    const ns = (/** @type {string} */ id) => {
      let entry = byNs.get(id);
      if (!entry) {
        const className = names[id] ?? id;
        entry = { namespaceId: id, className, requests: 0, activeSeconds: 0, cpuSeconds: 0, gbSeconds: 0, rowsRead: 0, rowsWritten: 0, subrequests: 0,
          memoryErrors: 0, free: /** @type {ClassShares} */ ({}), ceiling: null };
        byNs.set(id, entry);
      }
      return entry;
    };
    for (const row of on(periodic)) {
      const entry = ns(dims(row).namespaceId);
      entry.activeSeconds += num(row.sum?.activeTime) / MICRO;
      entry.cpuSeconds += num(row.sum?.cpuTime) / MICRO;
      entry.rowsRead += num(row.sum?.rowsRead);
      entry.rowsWritten += num(row.sum?.rowsWritten);
      entry.subrequests += num(row.sum?.subrequests);
      entry.memoryErrors += num(row.sum?.exceededMemoryErrors);
    }
    for (const row of on(invocations)) ns(dims(row).namespaceId).requests += num(row.sum?.requests);
    // The budgeted classes in DAILY_CEILING order, then the rest by name: the same order every day.
    const rank = (/** @type {DoClass} */ d) => {
      const i = Object.keys(DAILY_CEILING).indexOf(ceilingKey(d.className));
      return i < 0 ? Number.MAX_SAFE_INTEGER : i;
    };
    const durableObjects = [...byNs.values()].sort((a, b) => rank(a) - rank(b) || a.className.localeCompare(b.className));
    for (const entry of durableObjects) {
      entry.gbSeconds = entry.activeSeconds * DO_GB;
      entry.free = {
        doRequests: entry.requests / FREE_LIMITS.doRequests,
        gbSeconds: entry.gbSeconds / FREE_LIMITS.doGbSeconds,
        rowsRead: entry.rowsRead / FREE_LIMITS.rowsRead,
        rowsWritten: entry.rowsWritten / FREE_LIMITS.rowsWritten,
      };
      const budget = /** @type {Record<string, import('../shared/free-plan-budget.ts').DailyCeiling>} */ (DAILY_CEILING)[ceilingKey(entry.className)];
      if (budget) {
        entry.ceiling = {
          doRequests: shareOf(entry.requests, budget.doRequests),
          gbSeconds: shareOf(entry.gbSeconds, budget.gbSeconds),
          rowsRead: shareOf(entry.rowsRead, budget.rowsRead),
          rowsWritten: shareOf(entry.rowsWritten, budget.rowsWritten),
        };
      }
    }

    // R2 per bucket.
    /** @type {Map<string, R2Bucket>} */
    const buckets = new Map();
    for (const row of on(r2ops)) {
      const name = dims(row).bucketName ?? '(account)';
      const action = dims(row).actionType ?? 'unknown';
      let bucket = buckets.get(name);
      if (!bucket) buckets.set(name, (bucket = { bucket: name, classA: 0, classB: 0, free: 0, ops: {} }));
      const n = num(row.sum?.requests);
      bucket.ops[action] = (bucket.ops[action] ?? 0) + n;
      const cls = r2Class(action);
      if (cls === 'A') bucket.classA += n;
      else if (cls === 'B') bucket.classB += n;
      else bucket.free += n;
    }
    const r2 = [...buckets.values()].sort((a, b) => a.bucket.localeCompare(b.bucket));
    const storageRows = on(r2storage);
    const r2StorageBytes = storageRows.length === 0 ? null : storageRows.reduce((s, row) => s + num(row.max?.payloadSize) + num(row.max?.metadataSize), 0);

    // KV: null when the dataset was not asked for, or has no rows that day.
    let kv = null;
    if (kvops) {
      const rows = on(kvops);
      if (rows.length > 0) {
        kv = /** @type {Record<string, number>} */ ({});
        for (const row of rows) kv[dims(row).actionType ?? 'unknown'] = (kv[dims(row).actionType ?? 'unknown'] ?? 0) + num(row.sum?.requests);
      }
    }

    const sum = (/** @type {keyof DoClass} */ key) => durableObjects.reduce((s, entry) => s + num(entry[key]), 0);
    /** @type {[string, string, number | null, number][]} */
    const rows = [
      ['workerRequests', 'Worker requests', accountRequests, FREE_LIMITS.workerRequests],
      ['workerCpuMs', `Worker CPU p99 ms (${worker.script})`, worker.cpuP99Ms, FREE_LIMITS.workerCpuMs],
      ['doRequests', 'DO requests', sum('requests'), FREE_LIMITS.doRequests],
      ['doGbSeconds', 'DO GB-s', sum('gbSeconds'), FREE_LIMITS.doGbSeconds],
      ['rowsRead', 'DO rows read', sum('rowsRead'), FREE_LIMITS.rowsRead],
      ['rowsWritten', 'DO rows written', sum('rowsWritten'), FREE_LIMITS.rowsWritten],
      // An object past its isolate's 128 MB is reset by the platform (risk R-2, spike S1): none is the only budget.
      ['doMemoryErrors', 'DO memory resets', sum('memoryErrors'), 0],
      ['r2ClassA', 'R2 class A', r2.reduce((s, b) => s + b.classA, 0), FREE_LIMITS.r2ClassAPerMonth / 30],
      ['r2ClassB', 'R2 class B', r2.reduce((s, b) => s + b.classB, 0), FREE_LIMITS.r2ClassBPerMonth / 30],
      ['r2StorageBytes', 'R2 storage bytes', r2StorageBytes, FREE_LIMITS.r2StorageBytes],
    ];
    if (kvops) rows.push(['kvWrites', 'KV writes', kv === null ? null : (kv.write ?? 0), FREE_LIMITS.kvWrites]);
    const totals = rows.map(([key, label, used, limit]) => {
      const share = used === null ? null : shareOf(used, limit);
      return { key, label, used, limit, share, flag: key === 'doMemoryErrors' ? (used ? /** @type {Flag} */ ('memory') : null) : flagOf(share) };
    });
    const reset = durableObjects.filter((d) => d.memoryErrors > 0);
    return { date, worker, durableObjects, r2, r2StorageBytes, kv, totals, memoryResets: reset.map((d) => ({ className: d.className, errors: d.memoryErrors })) };
  });

  const over = [];
  for (const day of days) for (const t of day.totals) if (t.share !== null && t.share > HEADROOM) over.push({ date: day.date, key: t.key, share: t.share });
  return { days, over, exitCode: over.length > 0 ? 1 : 0 };
}

/** The DAILY_CEILING key of a class name: TwinDO is 'twin'. @param {string} className */
function ceilingKey(className) {
  return className.replace(/DO$/, '').toLowerCase();
}

/** @param {number} used @param {number} ceiling */
function shareOf(used, ceiling) {
  if (ceiling === 0) return used === 0 ? 0 : Number.POSITIVE_INFINITY;
  return used / ceiling;
}

// ---- formatting ----

const int = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });
const one = new Intl.NumberFormat('en-US', { maximumFractionDigits: 1 });
/** @param {number | null} n */
function fmt(n) {
  if (n === null) return '-';
  return Math.abs(n) >= 100 ? int.format(n) : one.format(n);
}
/** @param {number | null} share */
export function pct(share) {
  if (share === null) return '-';
  if (!Number.isFinite(share)) return 'over 0';
  const p = share * 100;
  return `${p < 100 ? one.format(p) : int.format(p)}%`;
}
/** @param {number} bytes */
function bytes(bytes) {
  if (bytes >= 1e9) return `${one.format(bytes / 1e9)} GB`;
  if (bytes >= 1e6) return `${one.format(bytes / 1e6)} MB`;
  return `${int.format(bytes)} B`;
}
/** @param {string[][]} rows @param {boolean[]} right */
function table(rows, right) {
  const widths = rows[0].map((_, i) => Math.max(...rows.map((r) => r[i].length)));
  return rows.map((r) => '  ' + r.map((c, i) => (right[i] ? c.padStart(widths[i]) : c.padEnd(widths[i]))).join('  ').trimEnd()).join('\n');
}
const FLAG_TEXT = { 'next-valve': 'over 60%: apply the next valve', 'act-today': 'over 80%: act today',
  memory: 'RED: an object outgrew its 128 MB isolate and was reset (R-2)' };

/**
 * The summary as plain-text tables.
 * @param {Summary} summary
 * @param {{ account?: string, since?: string, until?: string, source?: string }} [meta]
 */
export function formatText(summary, meta = {}) {
  const out = [];
  const head = [`Free-plan usage`];
  if (meta.account) head.push(`account ${meta.account.slice(0, 4)}..${meta.account.slice(-4)}`);
  if (meta.since) head.push(`${meta.since} to ${meta.until}`);
  if (meta.source) head.push(meta.source);
  out.push(head.join(', '));
  for (const day of summary.days) {
    const w = day.worker;
    out.push('', `== ${day.date}`);
    out.push(`  Worker ${w.script}: ${int.format(w.requests)} requests (${int.format(w.successRequests)} success, ${int.format(w.errors)} errors), CPU p50 ${fmt(w.cpuP50Ms)} ms, p99 ${fmt(w.cpuP99Ms)} ms, total ${fmt(w.cpuTotalSeconds)} s`);
    if (day.durableObjects.length > 0) {
      const rows = [['DO class', 'requests', 'free', 'ceil', 'GB-s', 'free', 'ceil', 'rows read', 'free', 'ceil', 'rows written', 'free', 'ceil', 'active s', 'CPU s', 'mem resets']];
      for (const d of day.durableObjects) {
        const c = d.ceiling;
        rows.push([
          d.className,
          int.format(d.requests), pct(d.free.doRequests), c ? pct(c.doRequests) : '-',
          fmt(d.gbSeconds), pct(d.free.gbSeconds), c ? pct(c.gbSeconds) : '-',
          int.format(d.rowsRead), pct(d.free.rowsRead), c ? pct(c.rowsRead) : '-',
          int.format(d.rowsWritten), pct(d.free.rowsWritten), c ? pct(c.rowsWritten) : '-',
          fmt(d.activeSeconds), fmt(d.cpuSeconds), int.format(d.memoryErrors),
        ]);
      }
      out.push(table(rows, rows[0].map((_, i) => i > 0)));
    }
    for (const b of day.r2) {
      const ops = Object.entries(b.ops).sort((x, y) => y[1] - x[1]).map(([a, n]) => `${a} ${int.format(n)}`).join(', ');
      out.push(`  R2 ${b.bucket}: class A ${int.format(b.classA)}, class B ${int.format(b.classB)}, free ${int.format(b.free)} (${ops})`);
    }
    if (day.kv) out.push(`  KV: ${Object.entries(day.kv).map(([a, n]) => `${a} ${int.format(n)}`).join(', ')}`);
    const rows = [['Account total', 'used', 'Free limit/day', 'share', '']];
    for (const t of day.totals) {
      const used = t.key === 'r2StorageBytes' ? (t.used === null ? '-' : bytes(t.used)) : fmt(t.used);
      const limit = t.key === 'r2StorageBytes' ? bytes(t.limit) : fmt(t.limit);
      const flag = t.flag === 'memory' ? `${FLAG_TEXT.memory}: ${day.memoryResets.map((r) => `${r.className} ${int.format(r.errors)}`).join(', ')}`
        : t.flag ? FLAG_TEXT[t.flag] : '';
      rows.push([t.label, used, limit, pct(t.share), flag]);
    }
    out.push(table(rows, [false, true, true, true, false]));
  }
  out.push('');
  if (summary.over.length === 0) out.push(`Every account total is within HEADROOM (${pct(HEADROOM)}). Exit 0.`);
  else {
    const keys = [...new Set(summary.over.map((o) => o.key))];
    const dates = [...new Set(summary.over.map((o) => o.date))];
    out.push(`Over HEADROOM (${pct(HEADROOM)}) on ${dates.length} of ${summary.days.length} days: ${keys.join(', ')}. Exit 1.`);
  }
  return out.join('\n');
}

// ---- command line ----

/** @param {string[]} argv */
export function parseArgs(argv) {
  /** @type {Record<string, string | boolean>} */
  const args = {};
  const known = new Set(['account', 'since', 'until', 'script', 'env', 'namespaces', 'kv-namespace', 'fixture', 'json', 'help']);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) throw new UsageError(`free-plan-usage: unexpected argument ${a}`);
    const [name, inline] = a.slice(2).split(/=(.*)/s, 2);
    if (!known.has(name)) throw new UsageError(`free-plan-usage: unknown option --${name}`);
    if (name === 'json' || name === 'help') { args[name] = true; continue; }
    const value = inline ?? argv[++i];
    if (value === undefined || value.startsWith('--')) throw new UsageError(`free-plan-usage: --${name} needs a value`);
    args[name] = value;
  }
  if (args.help) return { help: true };
  if (typeof args.account !== 'string' && typeof args.fixture === 'string') throw new UsageError('free-plan-usage: --account <id> is required with --fixture');
  if (typeof args.since !== 'string') throw new UsageError('free-plan-usage: --since <YYYY-MM-DD> is required');
  const until = typeof args.until === 'string' ? args.until : yesterdayUtc();
  for (const [k, v] of [['since', args.since], ['until', until]]) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(v) || Number.isNaN(Date.parse(`${v}T00:00:00Z`))) throw new UsageError(`free-plan-usage: --${k} must be a date YYYY-MM-DD, got ${v}`);
  }
  if (args.since > until) throw new UsageError(`free-plan-usage: --since ${args.since} is after --until ${until}`);
  /** @type {Record<string, string> | undefined} */
  let namespaces;
  if (typeof args.namespaces === 'string') {
    namespaces = {};
    for (const pair of args.namespaces.split(',').filter(Boolean)) {
      const [id, cls] = pair.split('=');
      if (!id || !cls) throw new UsageError(`free-plan-usage: --namespaces wants id=Class pairs, got ${pair}`);
      namespaces[id.trim()] = cls.trim();
    }
  }
  return {
    help: false,
    account: typeof args.account === 'string' ? args.account.trim() : undefined,
    since: args.since,
    until,
    script: typeof args.script === 'string' ? args.script : undefined,
    env: typeof args.env === 'string' ? args.env : process.env.CF_NEW_ENV_FILE || DEFAULT_ENV,
    namespaces,
    kvNamespace: typeof args['kv-namespace'] === 'string' ? args['kv-namespace'] : undefined,
    fixture: typeof args.fixture === 'string' ? args.fixture : undefined,
    json: args.json === true,
  };
}

export function yesterdayUtc(now = new Date()) {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - 1)).toISOString().slice(0, 10);
}

/**
 * CF_NEW_ACCOUNT_ID and CF_NEW_API_TOKEN from a KEY=VALUE file.
 * @param {string} path
 * @returns {{ account: string, token: string }}
 */
export function loadEnv(path) {
  if (!existsSync(path)) {
    throw new UsageError(`free-plan-usage: env file ${path} not found. Pass --env <file> with two lines, CF_NEW_ACCOUNT_ID=<account id> and CF_NEW_API_TOKEN=<token with Account Analytics read>, or ${WRAP}.`);
  }
  /** @type {Record<string, string>} */
  const env = {};
  for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (!m || line.trimStart().startsWith('#')) continue;
    env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
  }
  const missing = ['CF_NEW_ACCOUNT_ID', 'CF_NEW_API_TOKEN'].filter((k) => !env[k]);
  if (missing.length > 0) throw new UsageError(`free-plan-usage: env file ${path} lacks ${missing.join(' and ')}${missing.includes('CF_NEW_API_TOKEN') ? ` (new-account.env holds ids only: ${WRAP})` : ''}`);
  return { account: env.CF_NEW_ACCOUNT_ID.trim(), token: env.CF_NEW_API_TOKEN.trim() };
}

/** wrangler.jsonc without its comments and trailing commas. @param {string} text */
export function parseJsonc(text) {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j;
    } else if (c === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++;
      out += '\n';
    } else if (c === '/' && text[i + 1] === '*') {
      i = text.indexOf('*/', i + 2) + 1;
      if (i === 0) break;
    } else out += c;
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, '$1'));
}

function wrangler() {
  return parseJsonc(readFileSync(resolve(ROOT, 'wrangler.jsonc'), 'utf8'));
}

/**
 * Runs the meter; returns the exit code. `fetchImpl` and `write` are seams for the unit test.
 * @param {string[]} argv
 * @param {{ fetchImpl?: typeof fetch, write?: (s: string) => void, writeError?: (s: string) => void }} [io]
 * @returns {Promise<number>}
 */
export async function main(argv, io = {}) {
  const write = io.write ?? ((s) => process.stdout.write(s));
  const writeError = io.writeError ?? ((s) => process.stderr.write(s));
  try {
    const opts = parseArgs(argv);
    if (opts.help) {
      write('node scripts/free-plan-usage.mjs [--account <id>] --since <YYYY-MM-DD> [--until <YYYY-MM-DD>] [--script <worker>] [--env <file>] [--namespaces <id>=<Class>,...] [--kv-namespace <id>] [--fixture <response.json>] [--json]\n');
      return 0;
    }
    if (opts.account !== undefined) assertNotOldAccount(opts.account);
    let response;
    let source;
    let script = opts.script;
    if (opts.fixture) {
      response = JSON.parse(readFileSync(opts.fixture, 'utf8'));
      source = `fixture ${opts.fixture.split('/').pop()}`;
    } else {
      const env = loadEnv(opts.env);
      assertNotOldAccount(env.account);
      opts.account ??= env.account;
      if (env.account !== opts.account) throw new UsageError(`free-plan-usage: --account does not match CF_NEW_ACCOUNT_ID in ${opts.env}`);
      const config = wrangler();
      script ??= config.name;
      const kvNamespaceId = opts.kvNamespace ?? config.kv_namespaces?.[0]?.id ?? null;
      const body = buildQuery({ account: opts.account, since: opts.since, until: opts.until, kvNamespaceId });
      const res = await (io.fetchImpl ?? fetch)(GRAPHQL_URL, {
        method: 'POST',
        headers: { authorization: `Bearer ${env.token}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      const text = await res.text();
      if (res.status === 401 || res.status === 403) throw new Error(`GraphQL HTTP ${res.status}: the token was refused. It has expired (the cfa OAuth access token lasts about 1 h) or lacks Account Analytics read: ${WRAP}. ${text.slice(0, 300)}`);
      if (!res.ok) throw new Error(`GraphQL HTTP ${res.status}: ${text.slice(0, 300)}`);
      response = JSON.parse(text);
      source = 'live';
    }
    const summary = summarise(response, { script, namespaces: opts.namespaces });
    if (opts.json) write(`${JSON.stringify(summary, null, 2)}\n`);
    else write(`${formatText(summary, { account: opts.account, since: opts.since, until: opts.until, source })}\n`);
    return summary.exitCode;
  } catch (error) {
    writeError(`${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = await main(process.argv.slice(2));
}
