#!/usr/bin/env node
// Copies R2 objects from the old Cloudflare account to the new one at cutover
// (T0 and TC), through the `cf` CLI. Boringly safe by construction:
//
//   node scripts/migrate-r2.mjs --from-account <old> --to-account <new> --prefix <p> [--prefix <p>...]
//     [--before YYYY-MM-DD] [--overwrite] [--dry-run] [--jobs N]
//
// Accounts are 32 lowercase hex characters and must differ. The account of a
// call is chosen only by CLOUDFLARE_ACCOUNT_ID in the spawned process's env.
// Only the prefixes of PREFIXES are accepted:
//
//   zagreb-v1.pmtiles                 vidikovac-maps -> kajima-maps        (one exact key; longer keys are excluded)
//   city/v1/, transit/                vidikovac-maps -> kajima-maps
//   archive/strike-2026-09/public/    vidikovac-feed -> kajima-recordings
//   private/history/                  vidikovac-feed -> kajima-recordings  (needs --before)
//
// private/history/ copies only private/history/<day>.jsonl.gz with day < --before
// (the legacy days under the new HistoryDO floor, 2026-12-14 at T0); later days
// and everything else under it (reports/...) are counted as `excluded`.
// --before is refused with any other prefix.
//
// The one function that calls cf (createCf) enforces the policy: the old side
// (from) may only list and get, the new side (to) list, get and put; nothing
// ever deletes. With --dry-run both sides may only list, and nothing is written,
// not even a temp file.
//
// Per object of a real run: when the destination has the key with the same size,
// both copies are downloaded and compared by SHA-256 (`same`, no put). A key the
// destination already holds with other bytes (another size, or another SHA-256)
// is `differs` and left alone: the new deployment may have written it itself
// (city/v1/manifest.json is the new CatalogueDO's). Only --overwrite replaces such
// objects with the old account's bytes (the TC resync of transit/, whose registry
// only the old runner writes until cutover). A `differs` without --overwrite exits 1.
// Otherwise (missing at the destination) the source is downloaded into a private temp dir (removed at the end, also on
// error), its size checked against the listing, put with the source's
// content-type (custom metadata cannot be carried by cf), read back and compared
// by SHA-256 (`copied`). Objects over cf's 300 MB put limit are `failed` without
// an attempt. A failure never stops the other objects.
//
// Output: human lines, then one JSON line per prefix:
//   {"prefix","from":{"account","bucket"},"to":{"account","bucket"},"dryRun","before",
//    "source":{"objects","bytes"},"excluded","present":{"objects","bytes"},
//    "toCopy":{"objects","bytes"},"otherSize":{"objects","bytes"},"overwrite","overLimit":[key],
//    "same":{"objects","bytes"},"copied":{"objects","bytes"},"differs":[key],"failed":[{"key","reason"}]}
// `present` = at the destination with the same size (verified by hash in a real
// run), `toCopy` = missing or of another size, `otherSize` = the part of toCopy
// the destination holds with another size (copied only with --overwrite). `before` is null except for
// private/history/. In a dry run `same` and `copied` stay zero; a listing
// failure is one `failed` entry with key null.
// Exit 0 ok, 1 any failure, 2 usage.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, createReadStream, mkdtempSync, openSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ACCOUNT = /^[0-9a-f]{32}$/;
export const HISTORY_KEY = /^private\/history\/(\d{4}-\d{2}-\d{2})\.jsonl\.gz$/;
/** cf r2 objects put refuses objects over 300 MB; decimal, the stricter reading. */
export const PUT_LIMIT_BYTES = 300_000_000;
export const PER_PAGE = 1000;
export const DEFAULT_JOBS = 4;

/** @typedef {{ from: string, to: string, exact?: boolean, history?: boolean }} PrefixEntry */
/** @type {Readonly<Record<string, PrefixEntry>>} */
export const PREFIXES = Object.freeze({
  'zagreb-v1.pmtiles': { from: 'vidikovac-maps', to: 'kajima-maps', exact: true },
  'city/v1/': { from: 'vidikovac-maps', to: 'kajima-maps' },
  'transit/': { from: 'vidikovac-maps', to: 'kajima-maps' },
  'archive/strike-2026-09/public/': { from: 'vidikovac-feed', to: 'kajima-recordings' },
  'private/history/': { from: 'vidikovac-feed', to: 'kajima-recordings', history: true },
});

/** Which verbs each side may run. */
export const POLICY = Object.freeze({ from: Object.freeze(['list', 'get']), to: Object.freeze(['list', 'get', 'put']) });

/** @param {string} side @param {string} verb @param {boolean} dryRun */
export function allowed(side, verb, dryRun) {
  if (side !== 'from' && side !== 'to') return false;
  if (dryRun) return verb === 'list';
  return POLICY[side].includes(verb);
}

export class UsageError extends Error {}

export const USAGE = 'usage: node scripts/migrate-r2.mjs --from-account <old> --to-account <new> --prefix <p> [--prefix <p>...] [--before YYYY-MM-DD] [--overwrite] [--dry-run] [--jobs N]';

/** @param {string} s */
export function isDay(s) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const ms = Date.parse(`${s}T00:00:00Z`);
  return !Number.isNaN(ms) && new Date(ms).toISOString().slice(0, 10) === s;
}

/** @param {string[]} argv the arguments after the script name */
export function parseArgs(argv) {
  /** @type {{ fromAccount: string | null, toAccount: string | null, prefixes: string[], before: string | null, dryRun: boolean, overwrite: boolean, jobs: number }} */
  const options = { fromAccount: null, toAccount: null, prefixes: [], before: null, dryRun: false, overwrite: false, jobs: DEFAULT_JOBS };
  for (let i = 0; i < argv.length; i++) {
    const name = argv[i];
    if (name === '--dry-run') { options.dryRun = true; continue; }
    if (name === '--overwrite') { options.overwrite = true; continue; }
    if (!['--from-account', '--to-account', '--prefix', '--before', '--jobs'].includes(name)) throw new UsageError(`unknown argument ${name}`);
    const value = argv[++i];
    if (value === undefined || value.startsWith('--')) throw new UsageError(`${name} needs a value`);
    if (name === '--from-account' || name === '--to-account') {
      const key = name === '--from-account' ? 'fromAccount' : 'toAccount';
      if (options[key] !== null) throw new UsageError(`${name} given twice`);
      options[key] = value;
    } else if (name === '--prefix') {
      if (!Object.hasOwn(PREFIXES, value)) throw new UsageError(`unknown prefix ${value} (known: ${Object.keys(PREFIXES).join(', ')})`);
      if (!options.prefixes.includes(value)) options.prefixes.push(value);
    } else if (name === '--before') {
      if (!isDay(value)) throw new UsageError('--before is a day, YYYY-MM-DD');
      options.before = value;
    } else {
      if (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > 32) throw new UsageError('--jobs is an integer from 1 to 32');
      options.jobs = Number(value);
    }
  }
  if (!options.fromAccount || !options.toAccount) throw new UsageError('--from-account and --to-account are required');
  if (!ACCOUNT.test(options.fromAccount) || !ACCOUNT.test(options.toAccount)) throw new UsageError('accounts are 32 lowercase hex characters');
  if (options.fromAccount === options.toAccount) throw new UsageError('--from-account and --to-account are the same account');
  if (options.prefixes.length === 0) throw new UsageError('at least one --prefix is required');
  const history = options.prefixes.some((p) => PREFIXES[p].history);
  if (history && !options.before) throw new UsageError('private/history/ needs --before YYYY-MM-DD (the new HistoryDO floor)');
  if (options.before && options.prefixes.some((p) => !PREFIXES[p].history)) throw new UsageError('--before applies to private/history/ only; run the other prefixes without it');
  return options;
}

/** @typedef {{ key: string, size: number, http_metadata?: { contentType?: string }, custom_metadata?: Record<string, string> }} Item */

/** Splits a source listing into the keys to migrate and the excluded rest.
 * @param {string} prefix @param {Item[]} items @param {string | null} before */
export function selectKeys(prefix, items, before) {
  const entry = PREFIXES[prefix];
  /** @type {Item[]} */
  const selected = [];
  let excluded = 0;
  for (const item of items) {
    let keep = item.key.startsWith(prefix);
    if (keep && entry.exact) keep = item.key === prefix;
    if (keep && entry.history) {
      const match = HISTORY_KEY.exec(item.key);
      keep = !!match && before !== null && match[1] < before;
    }
    if (keep) selected.push(item);
    else excluded++;
  }
  return { selected, excluded };
}

/** Pairs each selected source item with the destination's object of the same key.
 * @param {Item[]} source @param {Item[]} destination */
export function planCopy(source, destination) {
  const byKey = new Map(destination.map((item) => [item.key, item]));
  /** @type {{ src: Item, dst: Item }[]} */
  const present = [];
  /** @type {{ src: Item, dst: Item | null }[]} */
  const toCopy = [];
  for (const src of source) {
    const dst = byKey.get(src.key) ?? null;
    if (dst && dst.size === src.size) present.push({ src, dst });
    else toCopy.push({ src, dst });
  }
  return { present, toCopy };
}

/** @param {{ size: number }[]} items */
export const tally = (items) => ({ objects: items.length, bytes: items.reduce((n, i) => n + i.size, 0) });

/** Keeps tokens out of logs: long opaque runs are redacted, the text is cut short. */
export function redact(text) {
  return String(text).replace(/[A-Za-z0-9_-]{40,}/g, '[redacted]').replace(/\s+/g, ' ').trim().slice(0, 400);
}

/** Runs one cf process; stdout to `outFile` (created 0600, never replaced) or collected. */
function spawnCf(bin, args, account, outFile) {
  return new Promise((resolve) => {
    let fd = null;
    try {
      if (outFile) fd = openSync(outFile, 'wx', 0o600);
    } catch (error) {
      resolve({ code: -1, stdout: Buffer.alloc(0), stderr: String(error) });
      return;
    }
    const child = spawn(bin, args, {
      env: { ...process.env, CLOUDFLARE_ACCOUNT_ID: account, CF_QUIET: '1', NO_COLOR: '1' },
      stdio: ['ignore', fd ?? 'pipe', 'pipe'],
    });
    /** @type {Buffer[]} */
    const out = [];
    let err = '';
    child.stdout?.on('data', (chunk) => out.push(chunk));
    child.stderr?.on('data', (chunk) => { if (err.length < 65536) err += chunk; });
    let done = false;
    const finish = (code, extra = '') => {
      if (done) return;
      done = true;
      if (fd !== null) closeSync(fd);
      resolve({ code, stdout: Buffer.concat(out), stderr: err + extra });
    };
    child.on('error', (error) => finish(-1, String(error)));
    child.on('close', (code) => finish(code ?? -1));
  });
}

export class PolicyError extends Error {}

/** The only way to call cf. Refuses any verb the side may not run (see POLICY and allowed()).
 * @param {{ accounts: { from: string, to: string }, dryRun: boolean, bin?: string }} options */
export function createCf({ accounts, dryRun, bin = 'cf' }) {
  /** @param {'from' | 'to'} side @param {'list' | 'get' | 'put'} verb
   * @param {{ bucket: string, key?: string, prefix?: string, startAfter?: string | null, perPage?: number, file?: string, contentType?: string, out?: string }} a */
  return async function cf(side, verb, a) {
    if (!allowed(side, verb, dryRun)) throw new PolicyError(`policy: ${side} side may not ${verb}${dryRun ? ' in a dry run' : ''}`);
    const account = accounts[side];
    if (!ACCOUNT.test(account ?? '')) throw new PolicyError(`policy: no account for the ${side} side`);
    /** @type {string[]} */
    let args;
    if (verb === 'list') {
      args = ['r2', 'objects', 'list', '--bucket-name', a.bucket, '--prefix', a.prefix ?? '', '--per-page', String(a.perPage ?? PER_PAGE)];
      if (a.startAfter) args.push('--start-after', a.startAfter);
    } else if (verb === 'get') {
      if (!a.key || !a.out) throw new Error('get needs a key and an output file');
      args = ['r2', 'objects', 'get', a.key, '--bucket-name', a.bucket];
    } else if (verb === 'put') {
      if (!a.key || !a.file) throw new Error('put needs a key and a file');
      args = ['r2', 'objects', 'put', a.key, '--bucket-name', a.bucket, '--file', a.file, '--content-type', a.contentType || 'application/octet-stream'];
    } else {
      throw new PolicyError(`policy: unknown verb ${verb}`);
    }
    const result = await spawnCf(bin, args, account, verb === 'get' ? a.out : undefined);
    if (result.code !== 0) {
      const missing = /\[10007\]/.test(result.stderr) ? ' (no such key)' : '';
      throw new Error(`cf r2 objects ${verb} ${a.bucket}${a.key ? `/${a.key}` : ''} failed with exit ${result.code}${missing}: ${redact(result.stderr)}`);
    }
    return result.stdout.toString('utf8');
  };
}

/** Every object under a prefix, paging with --start-after until a short page.
 * @param {ReturnType<typeof createCf>} cf @param {'from' | 'to'} side @param {string} bucket @param {string} prefix */
export async function listAll(cf, side, bucket, prefix, perPage = PER_PAGE) {
  /** @type {Map<string, Item>} */
  const items = new Map();
  /** @type {string | null} */
  let after = null;
  for (;;) {
    const text = await cf(side, 'list', { bucket, prefix, perPage, startAfter: after });
    let page;
    try { page = JSON.parse(text); } catch { throw new Error(`cf r2 objects list ${bucket}: output is not JSON`); }
    if (!Array.isArray(page)) throw new Error(`cf r2 objects list ${bucket}: output is not an array`);
    for (const item of page) {
      if (typeof item?.key !== 'string' || !Number.isSafeInteger(item.size) || item.size < 0) throw new Error(`cf r2 objects list ${bucket}: malformed item`);
      if (!item.key.startsWith(prefix)) throw new Error(`cf r2 objects list ${bucket}: ${item.key} is outside ${prefix}`);
      if (items.has(item.key)) throw new Error(`cf r2 objects list ${bucket}: ${item.key} listed twice`);
      items.set(item.key, item);
    }
    if (page.length < perPage) break;
    const last = page[page.length - 1].key;
    if (after !== null && last <= after) throw new Error(`cf r2 objects list ${bucket}: the cursor did not advance past ${after}`);
    after = last;
  }
  return [...items.values()].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

/** @param {string} path */
export function sha256File(path) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    createReadStream(path).on('error', reject).on('data', (c) => hash.update(c)).on('end', () => resolve(hash.digest('hex')));
  });
}

/** Runs fn over items with at most `jobs` at a time, results in input order. */
export async function pool(items, jobs, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(jobs, items.length) }, async () => {
    while (next < items.length) {
      const n = next++;
      out[n] = await fn(items[n], n);
    }
  }));
  return out;
}

function checkSize(path, size, what) {
  const actual = statSync(path).size;
  if (actual !== size) throw new Error(`${what} is ${actual} bytes, the listing says ${size}`);
}

/** One object of a real run: `same`, `copied`, `differs` (the destination holds other bytes; kept) or `failed`. */
async function migrateObject(cf, entry, { src, dst }, tmp, n, overwrite = false) {
  const files = { src: join(tmp, `${n}.src`), dst: join(tmp, `${n}.dst`), back: join(tmp, `${n}.back`) };
  try {
    /** @type {string | null} */
    let srcHash = null;
    if (dst && dst.size === src.size) {
      await cf('to', 'get', { bucket: entry.to, key: src.key, out: files.dst });
      await cf('from', 'get', { bucket: entry.from, key: src.key, out: files.src });
      checkSize(files.src, src.size, 'the source download');
      const [a, b] = await Promise.all([sha256File(files.src), sha256File(files.dst)]);
      if (a === b) return { state: 'same', key: src.key, size: src.size };
      srcHash = a;
    }
    if (dst && !overwrite) return { state: 'differs', key: src.key, size: src.size };
    if (src.size > PUT_LIMIT_BYTES) return { state: 'failed', key: src.key, reason: `${src.size} bytes is over the cf put limit of ${PUT_LIMIT_BYTES} bytes; copy it another way` };
    if (srcHash === null) {
      await cf('from', 'get', { bucket: entry.from, key: src.key, out: files.src });
      checkSize(files.src, src.size, 'the source download');
      srcHash = await sha256File(files.src);
    }
    await cf('to', 'put', { bucket: entry.to, key: src.key, file: files.src, contentType: src.http_metadata?.contentType || 'application/octet-stream' });
    await cf('to', 'get', { bucket: entry.to, key: src.key, out: files.back });
    if (statSync(files.back).size !== src.size || (await sha256File(files.back)) !== srcHash) throw new Error('the read-back differs from the source (SHA-256)');
    return { state: 'copied', key: src.key, size: src.size };
  } catch (error) {
    return { state: 'failed', key: src.key, reason: error instanceof Error ? error.message : String(error) };
  } finally {
    for (const path of Object.values(files)) rmSync(path, { force: true });
  }
}

/** Lists, plans and (unless dry) copies one prefix. Never throws for cf trouble: it lands in `failed`.
 * @param {{ cf: ReturnType<typeof createCf>, prefix: string, accounts: { from: string, to: string }, before: string | null,
 *   dryRun: boolean, jobs?: number, tmp?: string | null, perPage?: number, log?: (line: string) => void }} o */
export async function migratePrefix({ cf, prefix, accounts, before, dryRun, overwrite = false, jobs = DEFAULT_JOBS, tmp = null, perPage = PER_PAGE, log = console.log }) {
  const entry = PREFIXES[prefix];
  const zero = { objects: 0, bytes: 0 };
  const result = {
    prefix, from: { account: accounts.from, bucket: entry.from }, to: { account: accounts.to, bucket: entry.to }, dryRun,
    before: entry.history ? before : null, source: zero, excluded: 0, present: zero, toCopy: zero, otherSize: zero, overwrite,
    /** @type {string[]} */ overLimit: [], same: zero, copied: zero, /** @type {string[]} */ differs: [],
    /** @type {{ key: string | null, reason: string }[]} */ failed: [],
  };
  log(`migrate-r2: ${prefix} ${entry.from} (${accounts.from}) -> ${entry.to} (${accounts.to})${dryRun ? ', dry run' : ''}${result.before ? `, days before ${result.before}` : ''}`);
  let plan;
  try {
    const [sourceItems, destinationItems] = [await listAll(cf, 'from', entry.from, prefix, perPage), await listAll(cf, 'to', entry.to, prefix, perPage)];
    const { selected, excluded } = selectKeys(prefix, sourceItems, before);
    const wanted = new Set(selected.map((i) => i.key));
    plan = planCopy(selected, destinationItems.filter((i) => wanted.has(i.key)));
    result.source = tally(selected);
    result.excluded = excluded;
    result.present = tally(plan.present.map((p) => p.src));
    result.toCopy = tally(plan.toCopy.map((p) => p.src));
    result.otherSize = tally(plan.toCopy.filter((p) => p.dst).map((p) => p.src));
    result.overLimit = plan.toCopy.filter((p) => p.src.size > PUT_LIMIT_BYTES).map((p) => p.src.key);
  } catch (error) {
    result.failed.push({ key: null, reason: error instanceof Error ? error.message : String(error) });
    log(`  failed to list: ${result.failed[0].reason}`);
    return result;
  }
  log(`  source: ${result.source.objects} objects, ${result.source.bytes} bytes; excluded: ${result.excluded}`);
  log(`  present with the same size (${dryRun ? 'would be verified' : 'verified'} by SHA-256): ${result.present.objects} objects, ${result.present.bytes} bytes`);
  log(`  missing or of another size (${dryRun ? 'would be copied' : 'to copy'}): ${result.toCopy.objects} objects, ${result.toCopy.bytes} bytes`);
  if (result.otherSize.objects) log(`  of those, held with another size at the destination (${overwrite ? 'replaced' : 'kept: only --overwrite replaces them'}): ${result.otherSize.objects} objects, ${result.otherSize.bytes} bytes`);
  if (result.overLimit.length) log(`  over the ${PUT_LIMIT_BYTES} byte put limit: ${result.overLimit.join(', ')}`);
  if (dryRun) return result;
  if (!tmp) throw new Error('a real run needs a temp dir');

  const work = [...plan.present, ...plan.toCopy];
  const outcomes = await pool(work, jobs, async (item, n) => {
    const outcome = await migrateObject(cf, entry, item, tmp, n, overwrite);
    log(`  ${outcome.state} ${outcome.key}${outcome.state === 'failed' ? `: ${outcome.reason}` : outcome.state === 'differs' ? ' (other bytes at the destination; kept without --overwrite)' : ` (${outcome.size} bytes)`}`);
    return outcome;
  });
  result.same = tally(outcomes.filter((o) => o.state === 'same'));
  result.copied = tally(outcomes.filter((o) => o.state === 'copied'));
  result.differs = outcomes.filter((o) => o.state === 'differs').map((o) => o.key);
  result.failed = outcomes.filter((o) => o.state === 'failed').map((o) => ({ key: o.key, reason: o.reason }));
  log(`  done: ${result.copied.objects} copied, ${result.same.objects} same, ${result.differs.length} differ (kept), ${result.failed.length} failed`);
  return result;
}

/** @param {string[]} argv */
export async function main(argv) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    console.error(`migrate-r2: ${error.message}`);
    console.error(USAGE);
    return 2;
  }
  const accounts = { from: options.fromAccount, to: options.toAccount };
  const cf = createCf({ accounts, dryRun: options.dryRun });
  const tmp = options.dryRun ? null : mkdtempSync(join(tmpdir(), 'migrate-r2-'));
  const cleanup = () => { if (tmp) rmSync(tmp, { recursive: true, force: true }); };
  const onSignal = (signal) => { cleanup(); process.exit(signal === 'SIGINT' ? 130 : 143); };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  let failed = false;
  try {
    for (const prefix of options.prefixes) {
      const result = await migratePrefix({ cf, prefix, accounts, before: options.before, dryRun: options.dryRun, overwrite: options.overwrite, jobs: options.jobs, tmp });
      if (result.failed.length || result.differs.length) failed = true;
      console.log(JSON.stringify(result));
    }
  } finally {
    cleanup();
  }
  return failed ? 1 : 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => process.exit(code), (error) => {
    console.error(`migrate-r2: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  });
}
