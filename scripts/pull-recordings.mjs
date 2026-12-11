#!/usr/bin/env node
// The nightly VM mirror of the new deployment's kajima-recordings bucket, read
// only, through the `cf` CLI. Run by the systemd user timer
// kajima-recordings-mirror.timer at 04:45 Europe/Zagreb (installed at T0).
//
//   node scripts/pull-recordings.mjs [--account <id>] [--cf <bin>] [--root <dir>] [--day YYYY-MM-DD] [--catch-up N]
//     [--history-days N] [--now ISO] [--print-units]
//
// The account is --account or CLOUDFLARE_ACCOUNT_ID (32 lowercase hex); the
// root defaults to /data/projects/kajima/rework-private. The one function that
// calls cf (createCf) allows only `list` and `get`.
//
// The CLI is --cf <bin>, else KAJIMA_CF_BIN, else `cf` (scripts/cf-instance.mjs).
// The new account is reached only through `cfa`, the isolated instance with its
// own OAuth login, which refreshes itself on every call and so runs unattended
// from the timer: use --cf cfa (the native `cf` is logged into the old account).
// A cfa call gets no CLOUDFLARE_* variable at all; --account then only labels
// the report, and the account read is cfa's login's.
//
// Recordings: the 2-minute batches zet-rt/v2/YYYY/MM/DD/HHMM-<firstSeq>.kjr.gz
// (UTC days). The days mirrored are --day, or the UTC day before --now (default
// now) plus up to --catch-up (default 3) earlier days still lacking their
// marker. A day is downloaded into <root>/corpus-v2/.staging/<day>/batches/
// (sizes checked against the listing), unpacked there by
// scripts/unpack-recordings.mjs (zet-rt/... next to batches/), given its
// .complete.json {day, batches, bytes, listing, mirroredAt} and only then renamed
// to <root>/corpus-v2/<day>/, so a crash never leaves a half day that looks
// complete. A completed day of the last 3 (the target and two before it) is
// reconciled against a fresh listing: a batch the twin flushed late (a new name,
// or another size) rebuilds the whole day in staging, swapped in only when
// complete (`rebuilt`); batches gone from R2 (its expiry) never shrink the
// mirror. An older completed day is skipped without a cf call. A target day
// without any batch is an alarm (exit 1); an empty catch-up day is reported.
//
// History exports: private/history/<day>.jsonl.gz, Zagreb days, written by
// HistoryDO after 06:00 on the next day and deleted by R2 after 120 days. Every
// export of the --history-days (default 14) Zagreb days up to the newest
// export-eligible one (the day before the Zagreb date of now - 6 h) that
// is not yet in <root>/history-archive/ is downloaded, checked against the
// listing's size and custom_metadata.sha256 (when present), and linked into
// place as <day>.jsonl.gz, mode 0600. An archived file is never replaced; one
// whose size or SHA-256 differs from the listing is reported (exit 1).
//
// --print-units prints kajima-recordings-mirror.service and .timer and exits 0
// without a cf call; it installs nothing.
//
// Output: a summary line, then one JSON line
//   {"bucket","account","root","days":[{"day","role","status","batches","bytes","reason"?}],
//    "history":{"from","to","archived":[day],"present","failed":[{"day","reason"}]},"ok"}
// role is target|catch-up; status is mirrored|rebuilt|complete|empty|failed.
// Exit 0 ok, 1 any failure (or an empty target day), 2 usage.
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync, closeSync, createReadStream, existsSync, linkSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, unlinkSync,
  writeFileSync,
} from 'node:fs';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cfCallEnv, isAuthFailure, isolatedInstance, resolveCfBin } from './cf-instance.mjs';
import { downloadHistoryWire } from './history-wire.mjs';

export const BUCKET = 'kajima-recordings';
export const DEFAULT_ROOT = '/data/projects/kajima/rework-private';
export const ACCOUNT = /^[0-9a-f]{32}$/;
export const HISTORY_KEY = /^private\/history\/(\d{4}-\d{2}-\d{2})\.jsonl\.gz$/;
export const BATCH_NAME = /^\d{4}-\d+\.kjr\.gz$/;
export const POLICY = Object.freeze(['list', 'get']);
export const PER_PAGE = 1000;
const DAY_MS = 86_400_000;
/** Completed days reconciled against R2 each run: the target day and the two before it. */
export const RECONCILE_DAYS = 3;
const SCRIPT = fileURLToPath(import.meta.url);
const UNPACK = join(dirname(SCRIPT), 'unpack-recordings.mjs');

export class UsageError extends Error {}
export const USAGE = 'usage: node scripts/pull-recordings.mjs [--account <id>] [--cf <bin>] [--root <dir>] [--day YYYY-MM-DD] [--catch-up N] [--history-days N] [--now ISO] [--history-wire] [--print-units]';

/** @param {string} s */
export function isDay(s) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const ms = Date.parse(`${s}T00:00:00Z`);
  return !Number.isNaN(ms) && new Date(ms).toISOString().slice(0, 10) === s;
}

/** @param {string} day @param {number} n */
export const addDays = (day, n) => new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);

/** @param {number} ms */
export const utcDay = (ms) => new Date(ms).toISOString().slice(0, 10);

const ZAGREB = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Zagreb', year: 'numeric', month: '2-digit', day: '2-digit' });
/** @param {number} ms */
export const zagrebDay = (ms) => ZAGREB.format(new Date(ms));

/** @param {string[]} argv @param {Record<string, string | undefined>} env */
export function parseArgs(argv, env = process.env) {
  /** @type {{ account: string | null, cf: string, root: string, day: string | null, catchUp: number, historyDays: number, nowMs: number, printUnits: boolean, historyWire: boolean }} */
  const options = { account: null, cf: 'cf', root: DEFAULT_ROOT, day: null, catchUp: 3, historyDays: 14, nowMs: Date.now(), printUnits: false, historyWire: false };
  /** @type {string | null} */
  let cfFlag = null;
  for (let i = 0; i < argv.length; i++) {
    const name = argv[i];
    if (name === '--print-units') { options.printUnits = true; continue; }
    if (name === '--history-wire') { options.historyWire = true; continue; }
    if (!['--account', '--cf', '--root', '--day', '--catch-up', '--history-days', '--now'].includes(name)) throw new UsageError(`unknown argument ${name}`);
    const value = argv[++i];
    if (value === undefined || value.startsWith('--')) throw new UsageError(`${name} needs a value`);
    if (name === '--account') options.account = value;
    else if (name === '--cf') cfFlag = value;
    else if (name === '--root') options.root = resolve(value);
    else if (name === '--day') {
      if (!isDay(value)) throw new UsageError('--day is YYYY-MM-DD');
      options.day = value;
    } else if (name === '--catch-up') {
      if (!/^\d+$/.test(value) || Number(value) > 31) throw new UsageError('--catch-up is an integer from 0 to 31');
      options.catchUp = Number(value);
    } else if (name === '--history-days') {
      if (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > 119) throw new UsageError('--history-days is an integer from 1 to 119');
      options.historyDays = Number(value);
    } else {
      const ms = Date.parse(value);
      if (!/^\d{4}-\d{2}-\d{2}T/.test(value) || Number.isNaN(ms)) throw new UsageError('--now is an ISO time, e.g. 2026-12-15T03:45:00Z');
      options.nowMs = ms;
    }
  }
  try { options.cf = resolveCfBin(cfFlag, env); } catch (error) { throw new UsageError(`--cf: ${error instanceof Error ? error.message : String(error)}`); }
  options.account ??= env.CLOUDFLARE_ACCOUNT_ID || null;
  if (options.account !== null && !ACCOUNT.test(options.account)) throw new UsageError('the account is 32 lowercase hex characters');
  if (!options.printUnits && options.account === null) throw new UsageError('no account: pass --account or set CLOUDFLARE_ACCOUNT_ID');
  return options;
}

/** The days to mirror: the target first, then the catch-up days, newest first.
 * @param {{ day: string | null, nowMs: number, catchUp: number }} o */
export function mirrorDays({ day, nowMs, catchUp }) {
  const target = day ?? addDays(utcDay(nowMs), -1);
  return [{ day: target, role: 'target' }, ...Array.from({ length: catchUp }, (_, i) => ({ day: addDays(target, -(i + 1)), role: 'catch-up' }))];
}

/** The Zagreb days whose exports are mirrored: the last `days` before today, inclusive.
 * @param {number} nowMs @param {number} days */
/** worker/do/history-do.ts exportDay: day D is exported once D < the Zagreb date of now - 6 h. */
export const EXPORT_DELAY_MS = 6 * 3_600_000;

/** The newest export-eligible Zagreb day and the `days` before it, inclusive (not counted from yesterday: at
 * 04:45 yesterday's export does not exist yet, and counting from it would lose the oldest day of the window). */
export function historyWindow(nowMs, days) {
  const latest = addDays(zagrebDay(nowMs - EXPORT_DELAY_MS), -1);
  return { from: addDays(latest, -(days - 1)), to: latest };
}

/** The history exports of the window, by day.
 * @param {{ key: string, size: number, custom_metadata?: Record<string, string> }[]} items @param {{ from: string, to: string }} window */
export function selectHistory(items, window) {
  return items.flatMap((item) => {
    const match = HISTORY_KEY.exec(item.key);
    return match && match[1] >= window.from && match[1] <= window.to ? [{ day: match[1], item }] : [];
  });
}

/** @param {string} s */
const unitArg = (s) => {
  const escaped = s.replace(/%/g, '%%');
  return /[\s"'\\;]/.test(escaped) ? `"${escaped.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"` : escaped;
};

/** Finds `name` on PATH without running it. */
function which(name, path = process.env.PATH ?? '') {
  for (const dir of path.split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, name);
    try {
      if (statSync(candidate).isFile()) return candidate;
    } catch { /* not here */ }
  }
  return null;
}

/** The systemd user units, as text. With an isolated instance (cfa), the service passes --account and --cf and sets
 * no CLOUDFLARE_ACCOUNT_ID; its PATH holds cfa and the cf it runs.
 * @param {{ node: string, script: string, root: string, account: string | null, cfPath: string | null, cf?: string, nativeCfPath?: string | null }} o */
export function units({ node, script, root, account, cfPath, cf = 'cf', nativeCfPath = null }) {
  const isolated = isolatedInstance(cf);
  const dirs = [cfPath ? dirname(cfPath) : null, isolated && nativeCfPath ? dirname(nativeCfPath) : null, dirname(node), '/usr/local/bin', '/usr/bin', '/bin'];
  const path = [...new Set(dirs.filter(Boolean))].join(':');
  const flags = isolated ? [...(account ? ['--account', account] : []), '--cf', cf] : [];
  const service = [
    '# ~/.config/systemd/user/kajima-recordings-mirror.service',
    '[Unit]',
    'Description=Kaj ima? nightly mirror of the kajima-recordings bucket (read only)',
    'Wants=network-online.target',
    'After=network-online.target',
    '',
    '[Service]',
    'Type=oneshot',
    ...(account && !isolated ? [`Environment=CLOUDFLARE_ACCOUNT_ID=${account}`] : []),
    `Environment=PATH=${path}`,
    ...(cfPath ? [] : [`# ${cf} was not found on PATH when these units were printed; fix Environment=PATH.`]),
    ...(isolated && !nativeCfPath ? [`# cf (which ${cf} runs) was not found on PATH when these units were printed; fix Environment=PATH.`] : []),
    `ExecStart=${[unitArg(node), unitArg(script), ...flags.map(unitArg), '--root', unitArg(root)].join(' ')}`,
    'UMask=0077',
    'Nice=10',
    '',
  ].join('\n');
  const timer = [
    '# ~/.config/systemd/user/kajima-recordings-mirror.timer',
    '[Unit]',
    'Description=Kaj ima? nightly mirror of the kajima-recordings bucket at 04:45 Zagreb',
    '',
    '[Timer]',
    'OnCalendar=*-*-* 04:45:00 Europe/Zagreb',
    'Persistent=true',
    '',
    '[Install]',
    'WantedBy=timers.target',
    '',
  ].join('\n');
  return { service, timer };
}

/** Keeps tokens out of logs: long opaque runs are redacted, the text is cut short. */
export function redact(text) {
  return String(text).replace(/[A-Za-z0-9_-]{40,}/g, '[redacted]').replace(/\s+/g, ' ').trim().slice(0, 400);
}

/** Runs one cf process; stdout to `outFile` (created 0600, never replaced) or collected. */
function spawnCf(bin, args, account, outFile) {
  return new Promise((resolvePromise) => {
    let fd = null;
    try {
      if (outFile) fd = openSync(outFile, 'wx', 0o600);
    } catch (error) {
      resolvePromise({ code: -1, stdout: Buffer.alloc(0), stderr: String(error) });
      return;
    }
    const child = spawn(bin, args, {
      env: cfCallEnv(bin, account),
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
      resolvePromise({ code, stdout: Buffer.concat(out), stderr: err + extra });
    };
    child.on('error', (error) => finish(-1, String(error)));
    child.on('close', (code) => finish(code ?? -1));
  });
}

/** The only way to call cf: list and get on kajima-recordings, nothing else. The native cf acts on `account`; an
 * isolated instance (cfa) on its own login's.
 * @param {{ account: string, bin?: string }} options */
export function createCf({ account, bin = 'cf' }) {
  if (!ACCOUNT.test(account)) throw new Error('policy: bad account');
  /** @param {'list' | 'get'} verb @param {{ key?: string, prefix?: string, startAfter?: string | null, perPage?: number, out?: string }} a */
  return async function cf(verb, a) {
    if (!POLICY.includes(verb)) throw new Error(`policy: the mirror may not ${verb}`);
    const args = verb === 'list'
      ? ['r2', 'objects', 'list', '--bucket-name', BUCKET, '--prefix', a.prefix ?? '', '--per-page', String(a.perPage ?? PER_PAGE), ...(a.startAfter ? ['--start-after', a.startAfter] : [])]
      : ['r2', 'objects', 'get', String(a.key), '--bucket-name', BUCKET];
    if (verb === 'get' && (!a.key || !a.out)) throw new Error('get needs a key and an output file');
    const result = await spawnCf(bin, args, account, verb === 'get' ? a.out : undefined);
    if (result.code !== 0) {
      const missing = /\[10007\]/.test(result.stderr) ? ' (no such key)'
        : isAuthFailure(result.stderr) ? ` (credential refused: check \`${bin} auth whoami\`${isolatedInstance(bin) ? '' : '; the new account is reached with --cf cfa'})` : '';
      throw new Error(`cf r2 objects ${verb} ${a.key ?? a.prefix} failed with exit ${result.code}${missing}: ${redact(result.stderr)}`);
    }
    return result.stdout.toString('utf8');
  };
}

/** Every object under a prefix, paging with --start-after until a short page. */
export async function listAll(cf, prefix, perPage = PER_PAGE) {
  const items = new Map();
  let after = null;
  for (;;) {
    let page;
    try { page = JSON.parse(await cf('list', { prefix, perPage, startAfter: after })); } catch (error) {
      if (error instanceof SyntaxError) throw new Error(`cf r2 objects list ${prefix}: output is not JSON`);
      throw error;
    }
    if (!Array.isArray(page)) throw new Error(`cf r2 objects list ${prefix}: output is not an array`);
    for (const item of page) {
      if (typeof item?.key !== 'string' || !Number.isSafeInteger(item.size) || item.size < 0) throw new Error(`cf r2 objects list ${prefix}: malformed item`);
      if (!item.key.startsWith(prefix)) throw new Error(`cf r2 objects list ${prefix}: ${item.key} is outside the prefix`);
      if (items.has(item.key)) throw new Error(`cf r2 objects list ${prefix}: ${item.key} listed twice`);
      items.set(item.key, item);
    }
    if (page.length < perPage) break;
    const last = page[page.length - 1].key;
    if (after !== null && last <= after) throw new Error(`cf r2 objects list ${prefix}: the cursor did not advance past ${after}`);
    after = last;
  }
  return [...items.values()].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

function sha256File(path) {
  return new Promise((resolvePromise, reject) => {
    const hash = createHash('sha256');
    createReadStream(path).on('error', reject).on('data', (c) => hash.update(c)).on('end', () => resolvePromise(hash.digest('hex')));
  });
}

async function pool(items, jobs, fn) {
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

const message = (error) => (error instanceof Error ? error.message : String(error));

/** Mirrors one UTC day of batches. */
/** [name, size] of every batch, sorted: what a completed day's marker records of its listing. */
const listingOf = (items, prefix) => items.map((item) => [item.key.slice(prefix.length), item.size]).sort((a, b) => (a[0] < b[0] ? -1 : 1));

/** Whether R2 now holds a batch the mirror lacks (a new name, or another size). Fewer batches (expiry) is no change. */
export function listingGrew(marker, listing) {
  if (Array.isArray(marker?.listing)) {
    const known = new Map(marker.listing.map(([name, size]) => [name, size]));
    return listing.some(([name, size]) => known.get(name) !== size);
  }
  // A marker from before listings were recorded: compare what it counted.
  return listing.length > (marker?.batches ?? 0) || listing.reduce((n, [, size]) => n + size, 0) > (marker?.bytes ?? 0);
}

export async function mirrorDay({ cf, root, day, role, reconcile = false, log = console.log, perPage = PER_PAGE }) {
  const corpus = join(root, 'corpus-v2');
  const final = join(corpus, day);
  const base = { day, role, batches: 0, bytes: 0 };
  const markerPath = join(final, '.complete.json');
  const aside = join(corpus, '.staging', `${day}.replaced`);
  if (!existsSync(final) && existsSync(join(aside, '.complete.json'))) {
    const saved = JSON.parse(readFileSync(join(aside, '.complete.json'), 'utf8'));
    if (saved.day !== day) throw new Error('interrupted mirror backup has wrong day');
    renameSync(aside, final);
  }
  const complete = existsSync(markerPath);
  if (complete && !reconcile) return { ...base, status: 'complete' };
  if (!complete && existsSync(final)) return { ...base, status: 'failed', reason: `${final} exists without .complete.json; left alone, move it away to mirror the day again` };
  const prefix = `zet-rt/v2/${day.replaceAll('-', '/')}/`;
  let items;
  try {
    items = (await listAll(cf, prefix, perPage)).filter((item) => BATCH_NAME.test(item.key.slice(prefix.length)));
  } catch (error) {
    return { ...base, status: 'failed', reason: complete ? `existing mirror kept but not reconciled: ${message(error)}` : message(error) };
  }
  let listing = listingOf(items, prefix);
  const localOnly = new Map();
  if (complete) {
    let marker = null;
    try { marker = JSON.parse(readFileSync(markerPath, 'utf8')); } catch { /* unreadable: rebuilt below */ }
    if (marker && !listingGrew(marker, listing)) return { ...base, status: 'complete', batches: marker.batches ?? 0, bytes: marker.bytes ?? 0 };
    if (items.length === 0) return { ...base, status: 'complete' };
    if (!Array.isArray(marker?.listing) || marker.listing.some(([name, size]) => !BATCH_NAME.test(name) || !Number.isSafeInteger(size) || size <= 0)) {
      return { ...base, status: 'failed', reason: 'cannot safely rebuild without an intact local inventory' };
    }
    const remote = new Map(listing);
    for (const [name, size] of marker.listing) if (!remote.has(name)) localOnly.set(name, size);
    listing = [...listing, ...localOnly].sort(([a], [b]) => a.localeCompare(b));
  }
  if (items.length === 0) return { ...base, status: 'empty' };
  const staging = join(corpus, '.staging', day);
  rmSync(staging, { recursive: true, force: true });
  mkdirSync(join(staging, 'batches'), { recursive: true, mode: 0o700 });
  try {
    await pool(items, 4, async (item) => {
      const out = join(staging, 'batches', item.key.slice(prefix.length));
      await cf('get', { key: item.key, out });
      const size = statSync(out).size;
      if (size !== item.size) throw new Error(`${item.key} is ${size} bytes, the listing says ${item.size}`);
    });
    for (const [name, size] of localOnly) {
      const existing = join(final, 'batches', name);
      if (statSync(existing).size !== size) throw new Error(`local-only batch ${name} does not match prior inventory`);
      linkSync(existing, join(staging, 'batches', name));
    }
    const unpack = spawnSync(process.execPath, [UNPACK, '--in', join(staging, 'batches'), '--out', staging], { encoding: 'utf8' });
    if (unpack.status !== 0) throw new Error(`unpack-recordings failed: ${redact(unpack.stderr || unpack.stdout || String(unpack.error))}`);
    const bytes = listing.reduce((n, [, size]) => n + size, 0);
    writeFileSync(join(staging, '.complete.json'), JSON.stringify({ day, batches: listing.length, bytes, listing, mirroredAt: new Date().toISOString() }) + '\n', { mode: 0o600 });
    if (complete) {
      // The rebuilt day replaces the old one only now, whole: the old copy is set aside, then removed.
      rmSync(aside, { recursive: true, force: true });
      renameSync(final, aside);
      renameSync(staging, final);
      rmSync(aside, { recursive: true, force: true });
    } else {
      renameSync(staging, final);
    }
    log(`pull-recordings: ${day} ${complete ? 'rebuilt (a late batch)' : 'mirrored'}, ${listing.length} batches, ${bytes} bytes; ${unpack.stdout.trim()}`);
    return { ...base, status: complete ? 'rebuilt' : 'mirrored', batches: listing.length, bytes };
  } catch (error) {
    rmSync(staging, { recursive: true, force: true });
    return { ...base, status: 'failed', reason: message(error) };
  }
}

/** Preserve the launch-day boundary beyond R2 retention, without rewriting immutable gzip bytes. */
function preservePartialMetadata(path, day, metadata) {
  if (metadata?.partialCollection !== 'true') return;
  if (metadata.canonicalFrom !== day || metadata.day !== day || metadata.format !== 'history-jsonl-v1'
    || !/^[a-f0-9]{64}$/.test(metadata.sha256 ?? '')) throw new Error('invalid partial history provenance');
  const sidecar = `${path}.metadata.json`;
  const body = JSON.stringify({ schema: 1, day, sha256: metadata.sha256, format: metadata.format, canonicalFrom: day, partialCollection: true }) + '\n';
  if (existsSync(sidecar)) {
    if (readFileSync(sidecar, 'utf8') !== body) throw new Error('conflicting partial history provenance; kept existing sidecar');
    return;
  }
  const tmp = `${sidecar}.${process.pid}.tmp`;
  writeFileSync(tmp, body, { flag: 'wx', mode: 0o600 });
  try { linkSync(tmp, sidecar); }
  finally { unlinkSync(tmp); }
}

/** Archives the window's history exports that are not archived yet.
 * @param {{cf: ReturnType<typeof createCf>, getHistory?: null | ((object: {key:string, out:string, size:number, sha256:string})=>Promise<void>), canonicalFrom?: string | null, expectedThrough?: string | null, root:string, window:{from:string,to:string}, log?:typeof console.log, perPage?:number}} options */
export async function mirrorHistory({ cf, getHistory = null, canonicalFrom = null, expectedThrough = null, root, window, log = console.log, perPage = PER_PAGE }) {
  const result = { from: window.from, to: window.to, /** @type {string[]} */ archived: [], present: 0, /** @type {{ day: string | null, reason: string }[]} */ failed: [] };
  let wanted;
  try {
    wanted = selectHistory(await listAll(cf, 'private/history/', perPage), window);
  } catch (error) {
    result.failed.push({ day: null, reason: message(error) });
    return result;
  }
  const dir = join(root, 'history-archive');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (canonicalFrom && expectedThrough) {
    const returned = new Set(wanted.map(({day}) => day));
    for (let day = window.from > canonicalFrom ? window.from : canonicalFrom; day <= expectedThrough; day = addDays(day, 1)) {
      if (!returned.has(day) && !existsSync(join(dir, `${day}.jsonl.gz`))) result.failed.push({ day, reason: 'canonical export absent after the close grace period' });
    }
  }
  for (const { day, item } of wanted) {
    const path = join(dir, `${day}.jsonl.gz`);
    let sha = item.custom_metadata?.sha256 ?? null;
    if (getHistory && canonicalFrom && day < canonicalFrom && !sha && existsSync(path)) {
      // Migrated pre-floor objects can lack R2 metadata. They are never fetched
      // unverified: verify the existing private copy against its import receipt.
      try {
        const receipt = JSON.parse(readFileSync(`${path}.source-receipt.json`, 'utf8'));
        const closed = receipt.sourceKey === item.key && receipt.closedSourceDay === true;
        // The earliest preserved day used a pre-closedSourceDay receipt.
        const initialPartial = receipt.schema === 1 && receipt.sourceKey === undefined
          && receipt.partialSourceObservation === true && receipt.eligibleWaitsClaimed === false;
        if (receipt.day !== day || receipt.compressedBytes !== item.size || (!closed && !initialPartial)
          || !/^[a-f0-9]{64}$/.test(receipt.sha256 ?? '')) throw new Error('legacy history receipt does not match');
        sha = receipt.sha256;
      } catch (error) { result.failed.push({ day, reason: `missing or invalid legacy history receipt: ${message(error)}` }); continue; }
    }
    if ((getHistory || item.custom_metadata?.canonicalFrom) && !/^[a-f0-9]{64}$/.test(sha ?? '')) {
      result.failed.push({ day, reason: 'missing or invalid history SHA-256' });
      continue;
    }
    if (getHistory && canonicalFrom && day >= canonicalFrom && (item.custom_metadata?.canonicalFrom !== canonicalFrom
      || item.custom_metadata?.day !== day || item.custom_metadata?.format !== 'history-jsonl-v1'
      || item.custom_metadata?.partialCollection !== String(day === canonicalFrom))) {
      result.failed.push({ day, reason: 'invalid canonical history provenance' });
      continue;
    }
    if (existsSync(path)) {
      const size = statSync(path).size;
      if (size !== item.size) result.failed.push({ day, reason: `archived ${size} bytes, the bucket has ${item.size}; the archive is kept` });
      else if (sha && (await sha256File(path)) !== sha) result.failed.push({ day, reason: 'archived SHA-256 differs from the bucket; the archive is kept' });
      else {
        try { preservePartialMetadata(path, day, item.custom_metadata); result.present++; }
        catch (error) { result.failed.push({ day, reason: message(error) }); }
      }
      continue;
    }
    const tmp = join(dir, `.${day}.jsonl.gz.${process.pid}.tmp`);
    rmSync(tmp, { force: true });
    try {
      if (getHistory) await getHistory({ key: item.key, out: tmp, size: item.size, sha256: sha });
      else await cf('get', { key: item.key, out: tmp });
      const size = statSync(tmp).size;
      if (size !== item.size) throw new Error(`downloaded ${size} bytes, the listing says ${item.size}`);
      if (sha && (await sha256File(tmp)) !== sha) throw new Error('SHA-256 differs from custom_metadata.sha256');
      chmodSync(tmp, 0o600);
      preservePartialMetadata(path, day, item.custom_metadata);
      linkSync(tmp, path); // never replaces; matching provenance is already installed
      result.archived.push(day);
      log(`pull-recordings: history ${day} archived, ${size} bytes`);
    } catch (error) {
      result.failed.push({ day, reason: message(error) });
    } finally {
      rmSync(tmp, { force: true });
    }
  }
  return result;
}

/** The OS owns the lock; EOF on the child's private pipe releases it, even after a parent crash. */
export async function lock(root) {
  const path = join(root, '.pull-recordings.flock');
  closeSync(openSync(path, 'a', 0o600));
  const child = spawn('/usr/bin/flock', ['-n', '-E', '73', '--no-fork', path, process.execPath,
    '-e', "process.stdout.write('locked\\n'); process.stdin.resume();"], { stdio: ['pipe', 'pipe', 'ignore'] });
  const closed = new Promise((resolve) => child.once('close', resolve));
  child.stdin.on('error', () => {});
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => { child.stdin.end(); child.kill(); reject(new Error('mirror lock handshake timed out')); }, 5000);
    child.once('error', (error) => { clearTimeout(timeout); reject(error); });
    child.once('close', (code) => { clearTimeout(timeout); reject(new Error(code === 73 ? 'another mirror holds the archive lock' : 'mirror lock exited before acquisition')); });
    let text = '';
    child.stdout.on('data', (chunk) => {
      text += chunk.toString('utf8');
      if (text === 'locked\n') { clearTimeout(timeout); resolve(undefined); }
    });
  });
  return async () => { child.stdin.end(); await closed; };
}

/** @param {string[]} argv */
export async function main(argv) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    console.error(`pull-recordings: ${error.message}`);
    console.error(USAGE);
    return 2;
  }
  if (options.printUnits) {
    if (options.historyWire) throw new Error('wire mode uses the pinned NEW systemd bundle; plain generated units do not handle its credentials');
    const { service, timer } = units({ node: process.execPath, script: SCRIPT, root: options.root, account: options.account,
      cf: options.cf, cfPath: options.cf.startsWith('/') ? options.cf : which(options.cf), nativeCfPath: which('cf') });
    process.stdout.write(`${service}\n${timer}`);
    return 0;
  }
  const account = /** @type {string} */ (options.account);
  const token = process.env.CF_NEW_API_TOKEN;
  const canonicalFrom = process.env.KAJIMA_CANONICAL_HISTORY_FROM ?? null;
  if (options.historyWire && (!isolatedInstance(options.cf) || !token || process.env.CF_NEW_ACCOUNT_ID !== account
    || !canonicalFrom || !isDay(canonicalFrom))) {
    throw new Error('--history-wire requires the matching isolated NEW account wrapper and history floor');
  }
  const getHistory = options.historyWire ? (item) => downloadHistoryWire({ ...item, account, token }) : null;
  const cf = createCf({ account, bin: options.cf });
  mkdirSync(join(options.root, 'corpus-v2'), { recursive: true, mode: 0o700 });
  const unlock = await lock(options.root);
  try {
    const days = [];
    for (const [i, { day, role }] of mirrorDays(options).entries()) {
      const result = await mirrorDay({ cf, root: options.root, day, role, reconcile: i < RECONCILE_DAYS });
      if (result.status === 'empty') console.log(`pull-recordings: ${day} (${role}) has no batches${role === 'target' ? ': ALARM, the recorder wrote nothing' : ''}`);
      if (result.status === 'failed') console.log(`pull-recordings: ${day} (${role}) failed: ${result.reason}`);
      days.push(result);
    }
    const history = await mirrorHistory({ cf, getHistory, canonicalFrom,
      expectedThrough: options.historyWire ? historyWindow(options.nowMs - 3_600_000, options.historyDays).to : null,
      root: options.root, window: historyWindow(options.nowMs, options.historyDays) });
    for (const f of history.failed) console.log(`pull-recordings: history ${f.day ?? '(listing)'} failed: ${f.reason}`);
    const ok = days.every((d) => d.status !== 'failed' && !(d.role === 'target' && d.status === 'empty')) && history.failed.length === 0;
    const count = (status) => days.filter((d) => d.status === status).length;
    console.log(`pull-recordings: ${ok ? 'ok' : 'FAILED'}; days ${count('mirrored')} mirrored, ${count('rebuilt')} rebuilt, ${count('complete')} already complete, ${count('empty')} empty, ${count('failed')} failed; history ${history.from}..${history.to}: ${history.archived.length} archived, ${history.present} present, ${history.failed.length} failed`);
    console.log(JSON.stringify({ bucket: BUCKET, account, root: options.root, days, history, ok }));
    return ok ? 0 : 1;
  } finally {
    await unlock();
  }
}

if (process.argv[1] === SCRIPT) {
  main(process.argv.slice(2)).then((code) => process.exit(code), (error) => {
    console.error(`pull-recordings: ${message(error)}`);
    process.exit(1);
  });
}
