#!/usr/bin/env node
// Copies R2 objects from the old Cloudflare account to the new one at cutover
// (T0 and TC), through the `cf` CLI. Boringly safe by construction:
//
//   node scripts/migrate-r2.mjs --from-account <old> --to-account <new> --prefix <p> [--prefix <p>...]
//     [--before YYYY-MM-DD] [--overwrite] [--dry-run] [--jobs N] [--new-env FILE] [--old-env FILE]
//
// Accounts are 32 lowercase hex characters and must differ. The account of a
// call is chosen only by CLOUDFLARE_ACCOUNT_ID in the spawned process's env.
//
// Writes are bound to the new account by credential, not by argument order:
// every destination call carries CLOUDFLARE_API_TOKEN=CF_NEW_API_TOKEN from
// --new-env (a 0600 file of this user holding CF_NEW_ACCOUNT_ID and
// CF_NEW_API_TOKEN), and --to-account must be its CF_NEW_ACCOUNT_ID. The new
// account has no long-lived API token: rework-private/new-account.env holds ids
// only, and the token is the cfa login's OAuth access token (about 1 h), which
// tools/with-new-account refreshes and writes to a temp env file:
//
//   /data/projects/kajima/rework-private/tools/with-new-account bash -c \
//     'node scripts/migrate-r2.mjs --from-account <old> --to-account <new> --prefix <p> --new-env "$CF_NEW_ENV_FILE"'
//
// (--new-env defaults to $CF_NEW_ENV_FILE when set, else new-account.env.)
// Every call runs the native `cf` binary, never cfa: cfa would drop the token.
// Source calls never carry that token (nor the caller's CLOUDFLARE_API_TOKEN):
// they use CF_OLD_API_TOKEN from --old-env when given, else cf's own login (the
// old account's), and only list and get. A put without the new token is refused
// before cf runs.
//
// A copy that outlives the token stops: the first call any side's credential is
// refused on (HTTP 401/403, cf's authentication errors) ends the run with exit 3
// and "token expired, rerun through tools/with-new-account"; no further object is
// started and the calls in flight finish first. Rerunning the same command is
// safe: an object already copied is `same` (verified by SHA-256, never put again).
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
// A put without --overwrite is create-only. cf 1.0.0-beta.28 has no conditional
// put (no If-None-Match), so it is emulated: the exact key is listed on the
// destination right before the put, and one that appeared since the first
// listing is a `conflict` and not written; after the put, a read-back with other
// bytes is a `conflict` too (another write landed). Conflicts exit 1. What stays
// open is the moment between that check and the put itself.
// Manifests are published last (a reader never meets one that names a payload not
// there yet): payloads first, then index manifests (`.../manifests/...`), then the
// roots (`manifest.json`, `transit/releases/retained.json`). A phase runs only
// when every object of the earlier phases ended `same` or `copied`; otherwise its
// objects are `held` (not written, exit 1) for a rerun.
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
//    "same":{"objects","bytes"},"copied":{"objects","bytes"},"differs":[key],"conflicts":[{"key","reason"}],"held":[key],
//    "failed":[{"key","reason"}]}
// `present` = at the destination with the same size (verified by hash in a real
// run), `toCopy` = missing or of another size, `otherSize` = the part of toCopy
// the destination holds with another size (copied only with --overwrite). `before` is null except for
// private/history/. In a dry run `same` and `copied` stay zero; a listing
// failure is one `failed` entry with key null.
// Exit 0 ok, 1 any failure, 2 usage, 3 a credential was refused (token expired: rerun through with-new-account).
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, constants, createReadStream, fstatSync, mkdtempSync, openSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isAuthFailure } from './cf-instance.mjs';

export const ACCOUNT = /^[0-9a-f]{32}$/;
export const HISTORY_KEY = /^private\/history\/(\d{4}-\d{2}-\d{2})\.jsonl\.gz$/;
/** cf r2 objects put refuses objects over 300 MB; decimal, the stricter reading. */
export const PUT_LIMIT_BYTES = 300_000_000;
export const PER_PAGE = 1000;
export const DEFAULT_JOBS = 4;
export const DEFAULT_NEW_ENV = '/data/projects/kajima/rework-private/new-account.env';
export const WITH_NEW_ACCOUNT = '/data/projects/kajima/rework-private/tools/with-new-account';
/** What a token may look like before it is handed to cf (no whitespace, no quoting games). */
const TOKEN = /^[A-Za-z0-9_.-]{20,200}$/;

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

export const USAGE = 'usage: node scripts/migrate-r2.mjs --from-account <old> --to-account <new> --prefix <p> [--prefix <p>...] [--before YYYY-MM-DD] [--coexistence [--seed-catalogue] | --overwrite] [--dry-run] [--jobs N] [--new-env FILE] [--old-env FILE]';
const CATALOGUE = 'city/v1/manifest.json';
const LIVE_KEYS = new Set([CATALOGUE, 'transit/maintenance/status.json', 'transit/releases/retained.json']);
const HASH = /^[a-f0-9]{64}$/;

/** @param {string} s */
export function isDay(s) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const ms = Date.parse(`${s}T00:00:00Z`);
  return !Number.isNaN(ms) && new Date(ms).toISOString().slice(0, 10) === s;
}

/** @param {string[]} argv the arguments after the script name @param {Record<string, string | undefined>} env */
export function parseArgs(argv, env = process.env) {
  /** @type {{ fromAccount: string | null, toAccount: string | null, prefixes: string[], before: string | null, dryRun: boolean, overwrite: boolean, coexistence: boolean, seedCatalogue: boolean, jobs: number, newEnv: string, oldEnv: string | null }} */
  const options = { fromAccount: null, toAccount: null, prefixes: [], before: null, dryRun: false, overwrite: false, coexistence: false,
    seedCatalogue: false, jobs: DEFAULT_JOBS, newEnv: env.CF_NEW_ENV_FILE || DEFAULT_NEW_ENV, oldEnv: null };
  for (let i = 0; i < argv.length; i++) {
    const name = argv[i];
    if (name === '--dry-run') { options.dryRun = true; continue; }
    if (name === '--overwrite') { options.overwrite = true; continue; }
    if (name === '--coexistence') { options.coexistence = true; continue; }
    if (name === '--seed-catalogue') { options.seedCatalogue = true; continue; }
    if (!['--from-account', '--to-account', '--prefix', '--before', '--jobs', '--new-env', '--old-env'].includes(name)) throw new UsageError(`unknown argument ${name}`);
    const value = argv[++i];
    if (value === undefined || value.startsWith('--')) throw new UsageError(`${name} needs a value`);
    if (name === '--from-account' || name === '--to-account') {
      const key = name === '--from-account' ? 'fromAccount' : 'toAccount';
      if (options[key] !== null) throw new UsageError(`${name} given twice`);
      options[key] = value;
    } else if (name === '--prefix') {
      if (!Object.hasOwn(PREFIXES, value)) throw new UsageError(`unknown prefix ${value} (known: ${Object.keys(PREFIXES).join(', ')})`);
      if (!options.prefixes.includes(value)) options.prefixes.push(value);
    } else if (name === '--new-env' || name === '--old-env') {
      options[name === '--new-env' ? 'newEnv' : 'oldEnv'] = value;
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
  if (options.coexistence && options.overwrite) throw new UsageError('--coexistence never overwrites destination bytes');
  if (options.seedCatalogue && (!options.coexistence || !options.prefixes.includes('city/v1/')))
    throw new UsageError('--seed-catalogue needs --coexistence and city/v1/; only use with CatalogueDO still quiescent');
  if (options.coexistence && options.prefixes.includes('transit/') && !options.prefixes.includes('city/v1/'))
    throw new UsageError('coexistence transit migration must verify its city/v1/ dependencies in the same run');
  return options;
}

/** KEY=VALUE lines of a private env file: a regular file of this user with no group or world bits.
 * @param {string} path @param {string[]} keys */
export function readEnvFile(path, keys) {
  let fd;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW); }
  catch { throw new UsageError(`${path}: unreadable (the credentials file)`); }
  let text;
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || (process.getuid && st.uid !== process.getuid()) || (st.mode & 0o077)) {
      throw new UsageError(`${path}: must be a regular file of this user, mode 0600`);
    }
    text = readFileSync(fd, 'utf8');
  } finally { closeSync(fd); }
  /** @type {Record<string, string>} */
  const out = {};
  for (const raw of text.split('\n')) {
    const line = raw.trim().replace(/^export\s+/, '');
    const at = line.indexOf('=');
    if (line.startsWith('#') || at < 1) continue;
    const key = line.slice(0, at).trim();
    let value = line.slice(at + 1).trim();
    if (value.length >= 2 && (value[0] === '"' || value[0] === "'") && value.at(-1) === value[0]) value = value.slice(1, -1);
    if (keys.includes(key)) out[key] = value;
  }
  return out;
}

/** The credential of each side: the new token (required, bound to --to-account) and the old one (optional).
 * @param {{ fromAccount: string, toAccount: string, newEnv: string, oldEnv: string | null }} options */
export function loadCredentials(options) {
  const fresh = readEnvFile(options.newEnv, ['CF_NEW_ACCOUNT_ID', 'CF_NEW_API_TOKEN']);
  if (!ACCOUNT.test(fresh.CF_NEW_ACCOUNT_ID ?? '') || !TOKEN.test(fresh.CF_NEW_API_TOKEN ?? '')) {
    throw new UsageError(`${options.newEnv} needs CF_NEW_ACCOUNT_ID and CF_NEW_API_TOKEN (new-account.env holds ids only): run through ${WITH_NEW_ACCOUNT} bash -c '... --new-env "$CF_NEW_ENV_FILE"'`);
  }
  if (fresh.CF_NEW_ACCOUNT_ID !== options.toAccount) {
    throw new UsageError(`--to-account ${options.toAccount} is not CF_NEW_ACCOUNT_ID of ${options.newEnv} (new-account.env): refusing to write there`);
  }
  if (fresh.CF_NEW_ACCOUNT_ID === options.fromAccount) throw new UsageError('--from-account is the new account');
  /** @type {string | null} */
  let from = null;
  if (options.oldEnv) {
    const old = readEnvFile(options.oldEnv, ['CF_OLD_ACCOUNT_ID', 'CF_OLD_API_TOKEN']);
    if (!TOKEN.test(old.CF_OLD_API_TOKEN ?? '')) throw new UsageError(`${options.oldEnv} needs CF_OLD_API_TOKEN`);
    if (old.CF_OLD_ACCOUNT_ID !== undefined && old.CF_OLD_ACCOUNT_ID !== options.fromAccount) throw new UsageError(`--from-account is not CF_OLD_ACCOUNT_ID of ${options.oldEnv}`);
    if (old.CF_OLD_API_TOKEN === fresh.CF_NEW_API_TOKEN) throw new UsageError('the old and the new token are the same token');
    from = old.CF_OLD_API_TOKEN;
  }
  return { to: fresh.CF_NEW_API_TOKEN, from };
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

/** The environment of one cf call: the caller's, minus every Cloudflare token, plus this side's account and token. */
function cfEnv(account, token) {
  const env = { ...process.env, CLOUDFLARE_ACCOUNT_ID: account, CF_QUIET: '1', NO_COLOR: '1' };
  for (const key of ['CLOUDFLARE_API_TOKEN', 'CF_API_TOKEN', 'CF_NEW_API_TOKEN', 'CF_OLD_API_TOKEN', 'CLOUDFLARE_API_KEY']) delete env[key];
  if (token) env.CLOUDFLARE_API_TOKEN = token;
  return env;
}

/** Runs one cf process; stdout to `outFile` (created 0600, never replaced) or collected. */
function spawnCf(bin, args, account, outFile, token = null) {
  return new Promise((resolve) => {
    let fd = null;
    try {
      if (outFile) fd = openSync(outFile, 'wx', 0o600);
    } catch (error) {
      resolve({ code: -1, stdout: Buffer.alloc(0), stderr: String(error) });
      return;
    }
    const child = spawn(bin, args, {
      env: cfEnv(account, token),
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

/** A credential refused by Cloudflare (HTTP 401/403): the whole run stops, on any side. */
export class AuthError extends Error {
  /** @param {'from' | 'to'} side @param {string} detail */
  constructor(side, detail) {
    super(`${side === 'to' ? 'the new account' : 'the old account'} refused the credential: ${detail}`);
    this.side = side;
  }
}

/** What to do about an AuthError, in one line. @param {AuthError} error */
export function authAdvice(error) {
  if (error.side === 'to') {
    return `token expired (or revoked): the new account refused CF_NEW_API_TOKEN, whose OAuth access token lasts about 1 h. Stopped; nothing more is written. Rerun the same command through ${WITH_NEW_ACCOUNT} bash -c '... --new-env "$CF_NEW_ENV_FILE"'; completed keys are skipped on rerun (verified by SHA-256, not put again).`;
  }
  return `the old account refused the source credential (cf's own login, or CF_OLD_API_TOKEN of --old-env). Stopped; nothing more is written. Check \`cf auth whoami\`, then rerun; completed keys are skipped on rerun (verified by SHA-256, not put again).`;
}

/** The only way to call cf. Refuses any verb the side may not run (see POLICY and allowed()), and any put that
 * would not carry the new account's own token.
 * @param {{ accounts: { from: string, to: string }, credentials: { from: string | null, to: string | null }, dryRun: boolean, bin?: string }} options */
export function createCf({ accounts, credentials, dryRun, bin = 'cf' }) {
  /** @param {'from' | 'to'} side @param {'list' | 'get' | 'put'} verb
   * @param {{ bucket: string, key?: string, prefix?: string, startAfter?: string | null, perPage?: number, file?: string, contentType?: string, out?: string }} a */
  return async function cf(side, verb, a) {
    if (!allowed(side, verb, dryRun)) throw new PolicyError(`policy: ${side} side may not ${verb}${dryRun ? ' in a dry run' : ''}`);
    const account = accounts[side];
    if (!ACCOUNT.test(account ?? '')) throw new PolicyError(`policy: no account for the ${side} side`);
    const token = credentials?.[side] ?? null;
    if (verb === 'put' && (side !== 'to' || !token || token === credentials?.from)) throw new PolicyError('policy: a put carries the new account token only');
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
    const result = await spawnCf(bin, args, account, verb === 'get' ? a.out : undefined, token);
    if (result.code !== 0) {
      const what = `cf r2 objects ${verb} ${a.bucket}${a.key ? `/${a.key}` : ''} failed with exit ${result.code}`;
      if (isAuthFailure(result.stderr)) throw new AuthError(side, `${what}: ${redact(result.stderr)}`);
      const missing = /\[10007\]/.test(result.stderr) ? ' (no such key)' : '';
      throw new Error(`${what}${missing}: ${redact(result.stderr)}`);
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

/** Runs fn over items with at most `jobs` at a time, results in input order. The first error stops the pool: no
 * further item starts, the ones in flight finish, then it is thrown (nothing outlives the call). */
export async function pool(items, jobs, fn) {
  const out = new Array(items.length);
  let next = 0;
  /** @type {{ error: unknown } | null} */
  let stop = null;
  await Promise.all(Array.from({ length: Math.min(jobs, items.length) }, async () => {
    while (next < items.length && !stop) {
      const n = next++;
      try {
        out[n] = await fn(items[n], n);
      } catch (error) {
        stop ??= { error };
      }
    }
  }));
  if (stop) throw stop.error;
  return out;
}

function checkSize(path, size, what) {
  const actual = statSync(path).size;
  if (actual !== size) throw new Error(`${what} is ${actual} bytes, the listing says ${size}`);
}

/** 0 payload, 1 index manifest, 2 root manifest: the order of publication. */
export function phaseOf(key) {
  const name = key.slice(key.lastIndexOf('/') + 1);
  if (name === 'manifest.json' || key === 'transit/releases/retained.json') return 2;
  if (key.includes('/manifests/')) return 1;
  return 0;
}

/** Whether the destination holds exactly this key now (a list with the key as prefix). */
async function exists(cf, bucket, key) {
  const page = JSON.parse(await cf('to', 'list', { bucket, prefix: key, perPage: 10 }));
  return Array.isArray(page) && page.some((item) => item?.key === key);
}

/** One object of a real run: `same`, `copied`, `differs` (the destination holds other bytes; kept), `conflict`
 * (another write raced this one; kept) or `failed`. */
async function migrateObject(cf, entry, { src, dst }, tmp, n, overwrite = false, verifyReferences = () => {}) {
  const files = { src: join(tmp, `${n}.src`), dst: join(tmp, `${n}.dst`), back: join(tmp, `${n}.back`) };
  try {
    /** @type {string | null} */
    let srcHash = null;
    if (dst && dst.size === src.size) {
      await cf('to', 'get', { bucket: entry.to, key: src.key, out: files.dst });
      await cf('from', 'get', { bucket: entry.from, key: src.key, out: files.src });
      checkSize(files.src, src.size, 'the source download');
      const [a, b] = await Promise.all([sha256File(files.src), sha256File(files.dst)]);
      if (a === b) {
        verifyReferences(src.key, files.src);
        return { state: 'same', key: src.key, size: src.size, sha256: a };
      }
      srcHash = a;
    }
    if (dst && !overwrite) return { state: 'differs', key: src.key, size: src.size };
    if (src.size > PUT_LIMIT_BYTES) return { state: 'failed', key: src.key, reason: `${src.size} bytes is over the cf put limit of ${PUT_LIMIT_BYTES} bytes; copy it another way` };
    if (srcHash === null) {
      await cf('from', 'get', { bucket: entry.from, key: src.key, out: files.src });
      checkSize(files.src, src.size, 'the source download');
      srcHash = await sha256File(files.src);
    }
    verifyReferences(src.key, files.src);
    if (!overwrite && await exists(cf, entry.to, src.key)) {
      return { state: 'conflict', key: src.key, reason: 'appeared at the destination since the listing: another writer; kept (create-only)' };
    }
    await cf('to', 'put', { bucket: entry.to, key: src.key, file: files.src, contentType: src.http_metadata?.contentType || 'application/octet-stream' });
    await cf('to', 'get', { bucket: entry.to, key: src.key, out: files.back });
    if (statSync(files.back).size !== src.size || (await sha256File(files.back)) !== srcHash) {
      return { state: 'conflict', key: src.key, reason: 'the read-back differs from the source (SHA-256): another write landed, or the upload broke' };
    }
    return { state: 'copied', key: src.key, size: src.size, sha256: srcHash };
  } catch (error) {
    if (error instanceof AuthError) throw error;  // the credential, not this object: the run stops
    return { state: 'failed', key: src.key, reason: error instanceof Error ? error.message : String(error) };
  } finally {
    for (const path of Object.values(files)) rmSync(path, { force: true });
  }
}

async function planPrefix({ cf, prefix, accounts, before, dryRun, overwrite = false, coexistence = false, seedCatalogue = false, perPage = PER_PAGE, log = console.log }) {
  const entry = PREFIXES[prefix];
  const zero = { objects: 0, bytes: 0 };
  const result = {
    prefix, from: { account: accounts.from, bucket: entry.from }, to: { account: accounts.to, bucket: entry.to }, dryRun,
    before: entry.history ? before : null, source: zero, excluded: 0, present: zero, toCopy: zero, otherSize: zero, overwrite,
    /** @type {string[]} */ overLimit: [], same: zero, copied: zero, /** @type {string[]} */ differs: [],
    /** @type {{ key: string, reason: string }[]} */ conflicts: [], /** @type {string[]} */ held: [],
    /** @type {{ key: string | null, reason: string }[]} */ failed: [],
    /** @type {string[]} */ omittedMutable: [],
    /** @type {{ key: string, bytes: number, sha256: string }[]} */ verified: [],
  };
  log(`migrate-r2: ${prefix} ${entry.from} (${accounts.from}) -> ${entry.to} (${accounts.to})${dryRun ? ', dry run' : ''}${result.before ? `, days before ${result.before}` : ''}`);
  let plan;
  try {
    const [sourceItems, destinationItems] = [await listAll(cf, 'from', entry.from, prefix, perPage), await listAll(cf, 'to', entry.to, prefix, perPage)];
    let { selected, excluded } = selectKeys(prefix, sourceItems, before);
    if (coexistence) {
      const omit = (item) => LIVE_KEYS.has(item.key) && !(seedCatalogue && item.key === CATALOGUE);
      result.omittedMutable = selected.filter(omit).map((item) => item.key);
      excluded += result.omittedMutable.length;
      selected = selected.filter((item) => !omit(item));
    }
    const wanted = new Set(selected.map((i) => i.key));
    plan = planCopy(selected, destinationItems.filter((i) => wanted.has(i.key)));
    result.source = tally(selected);
    result.excluded = excluded;
    result.present = tally(plan.present.map((p) => p.src));
    result.toCopy = tally(plan.toCopy.map((p) => p.src));
    result.otherSize = tally(plan.toCopy.filter((p) => p.dst).map((p) => p.src));
    result.overLimit = plan.toCopy.filter((p) => p.src.size > PUT_LIMIT_BYTES).map((p) => p.src.key);
  } catch (error) {
    if (error instanceof AuthError) throw error;
    result.failed.push({ key: null, reason: error instanceof Error ? error.message : String(error) });
    log(`  failed to list: ${result.failed[0].reason}`);
    return { result, entry, work: [], outcomes: [] };
  }
  log(`  source: ${result.source.objects} objects, ${result.source.bytes} bytes; excluded: ${result.excluded}`);
  for (const key of result.omittedMutable) log(`  omitted live key ${key} (reconcile separately)`);
  log(`  present with the same size (${dryRun ? 'would be verified' : 'verified'} by SHA-256): ${result.present.objects} objects, ${result.present.bytes} bytes`);
  log(`  missing or of another size (${dryRun ? 'would be copied' : 'to copy'}): ${result.toCopy.objects} objects, ${result.toCopy.bytes} bytes`);
  if (result.otherSize.objects) log(`  of those, held with another size at the destination (${overwrite ? 'replaced' : 'kept: only --overwrite replaces them'}): ${result.otherSize.objects} objects, ${result.otherSize.bytes} bytes`);
  if (result.overLimit.length) log(`  over the ${PUT_LIMIT_BYTES} byte put limit: ${result.overLimit.join(', ')}`);
  return { result, entry, work: [...plan.present, ...plan.toCopy], outcomes: [] };
}

/** Verify the bytes named by the exact manifest being copied, not a locally newer catalogue read.
 * Older, builder-less transit manifests have only static-asset motion hashes, not R2 artefact references. */
function checkReferences(key, file, verified) {
  const chunkKey = /^city\/v1\/chunks\/([a-f0-9]{64})\.json$/.exec(key);
  if (chunkKey) return; // validated by the referring manifest below, against this object's actual bytes
  const release = /^transit\/releases\/manifests\/([A-Za-z0-9_-]+)\.json$/.exec(key);
  if (!release && key !== CATALOGUE) return;
  if (statSync(file).size > 2 * 1024 * 1024) throw new Error('unexpected manifest size');
  const manifestBytes = readFileSync(file);
  const manifest = JSON.parse(manifestBytes.toString('utf8'));
  const checkChunks = (chunks) => {
    if (!Array.isArray(chunks)) throw new Error('invalid catalogue chunk inventory');
    for (const chunk of chunks) {
      const item = verified.get(`city/v1/chunks/${chunk?.hash}.json`);
      if (!HASH.test(chunk?.hash ?? '') || item?.sha256 !== chunk.hash || item.size !== chunk.bytes)
        throw new Error('unverified catalogue chunk ' + String(chunk?.hash ?? '').slice(0, 64));
    }
  };
  if (manifest?.schema !== 1) throw new Error('unexpected migration manifest schema');
  if (key === CATALOGUE) {
    if (!Array.isArray(manifest.sources)) throw new Error('invalid catalogue sources');
    for (const source of manifest.sources) checkChunks(source?.chunks);
    return;
  }
  const id = release[1];
  if (id.startsWith('legacy-')) {
    // Runner release0(): there is no releaseId field; the exact stored JSON bytes name the release.
    const synthetic = 'legacy-' + createHash('sha256').update(manifestBytes).digest('hex').slice(0, 16);
    if (manifest.kind !== 'legacy-catalogue-zet' || manifest.releaseId !== undefined || manifest.zet?.id !== 'zet-schedule' || synthetic !== id)
      throw new Error('release manifest identity differs from key');
  } else if (manifest.releaseId !== id) throw new Error('release manifest identity differs from key');
  checkChunks(manifest.zet?.chunks);
  if (manifest.builderVersion === undefined) return;
  for (const [field, name] of Object.entries({ networkSha256: 'zet-network.json', tripsSha256: 'zet-trips.json',
    expectSha256: 'zet-expect.json', crossingsSha256: 'zet-crossings.json', observationTimetableSha256: 'zet-observation-timetable.json' })) {
    const digest = manifest.motion?.[field];
    if (!HASH.test(digest ?? '') || verified.get(`transit/releases/artefacts/${id}/${name}`)?.sha256 !== digest)
      throw new Error(`unverified release artefact ${id}/${name}`);
  }
}

/** All selected source payloads across all prefixes must land before any index, then roots. */
export async function migratePrefixes({ prefixes, cf, accounts, before = null, dryRun = false, overwrite = false, coexistence = false,
  seedCatalogue = false, jobs = DEFAULT_JOBS, tmp = null, perPage = PER_PAGE, log = console.log }) {
  const plans = [];
  for (const prefix of prefixes) plans.push(await planPrefix({ cf, prefix, accounts, before, dryRun, overwrite, coexistence, seedCatalogue, perPage, log }));
  if (dryRun) return plans.map(({ result }) => result);
  if (!tmp) throw new Error('a real run needs a temp dir');
  let n = 0;
  const verified = new Map();
  for (const phase of [0, 1, 2]) {
    const held = phase > 0 && plans.some(({ result, outcomes }) => result.failed.length || outcomes.some((o) => !o.sha256));
    for (const { entry, work, outcomes } of plans) {
      const items = work.filter((item) => phaseOf(item.src.key) === phase);
      if (held) {
        for (const item of items) {
          outcomes.push({ state: 'held', key: item.src.key });
          log(`  held ${item.src.key} (an earlier payload or manifest did not land; not published)`);
        }
        continue;
      }
      const base = n;
      n += items.length;
      const thisPhase = await pool(items, jobs, async (item, i) => {
        const outcome = await migrateObject(cf, entry, item, tmp, base + i, overwrite,
          coexistence ? (key, file) => checkReferences(key, file, verified) : undefined);
        log(`  ${outcome.state} ${outcome.key}${outcome.state === 'failed' || outcome.state === 'conflict' ? `: ${outcome.reason}` : outcome.state === 'differs' ? ' (other bytes at the destination; kept without --overwrite)' : ` (${outcome.size} bytes)`}`);
        return outcome;
      });
      outcomes.push(...thisPhase);
      for (const outcome of thisPhase) if (outcome.sha256) verified.set(outcome.key, outcome);
    }
  }
  return plans.map(({ result, outcomes }) => summarize(result, outcomes, log));
}

/** Keep the single-prefix API used by the runner tools and existing tests. */
export async function migratePrefix({ prefix, ...options }) {
  return (await migratePrefixes({ ...options, prefixes: [prefix] }))[0];
}

function summarize(result, outcomes, log) {
  result.verified = outcomes.filter((o) => o.sha256).map((o) => ({ key: o.key, bytes: o.size, sha256: o.sha256 }));
  result.held = outcomes.filter((o) => o.state === 'held').map((o) => o.key);
  result.same = tally(outcomes.filter((o) => o.state === 'same'));
  result.copied = tally(outcomes.filter((o) => o.state === 'copied'));
  result.differs = outcomes.filter((o) => o.state === 'differs').map((o) => o.key);
  result.conflicts = outcomes.filter((o) => o.state === 'conflict').map((o) => ({ key: o.key, reason: o.reason }));
  result.failed.push(...outcomes.filter((o) => o.state === 'failed').map((o) => ({ key: o.key, reason: o.reason })));
  log(`  done: ${result.copied.objects} copied, ${result.same.objects} same, ${result.differs.length} differ (kept), ${result.conflicts.length} conflicts (kept), ${result.held.length} held, ${result.failed.length} failed`);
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
  let credentials;
  try {
    credentials = loadCredentials(options);
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    console.error(`migrate-r2: ${error.message}`);
    return 2;
  }
  const cf = createCf({ accounts, credentials, dryRun: options.dryRun });
  const tmp = options.dryRun ? null : mkdtempSync(join(tmpdir(), 'migrate-r2-'));
  const cleanup = () => { if (tmp) rmSync(tmp, { recursive: true, force: true }); };
  const onSignal = (signal) => { cleanup(); process.exit(signal === 'SIGINT' ? 130 : 143); };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  let failed = false;
  try {
    for (const result of await migratePrefixes({ ...options, cf, accounts, tmp })) {
      if (result.failed.length || result.differs.length || result.conflicts.length || result.held.length) failed = true;
      console.log(JSON.stringify(result));
    }
  } catch (error) {
    if (!(error instanceof AuthError)) throw error;
    console.error(`migrate-r2: ${error.message}`);
    console.error(`migrate-r2: ${authAdvice(error)}`);
    return 3;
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
