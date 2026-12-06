#!/usr/bin/env node
// A recorded day against the free-plan budget (docs/free-plan-budget.md).
//
//   node scripts/budget-day.mjs --corpus <dir of one sealed day> [--hours 06-12] [--copy-root <dir>]
//
// 1. Copies the day once (the source stays read-only): its manifest, its release and every accepted raw frame go
//    to <copy-root>/<service date>/ (default /data/projects/kajima/rework-private/budget/), with frames.json
//    listing the frames by header time.
// 2. Runs test/budget/day.workers.test.ts in the workers test pool with the copy bound to it: the twin reads the
//    frames every 10 s on a fake clock, its deliveries reach the real HistoryDO, every producer's counters the real
//    MetricsDO, the ten-minute cron pokes the twin, the catalogue and the history months, and each object's alarms
//    fire when the clock reaches them. Rows, requests and R2 operations are counted per class with the seams of
//    test/budget/*.
// 3. Prints one table per class against DAILY_CEILING and one for the account against the Free limits
//    (shared/free-plan-budget.ts), and writes both to the run's directory.
//
// The span: --hours HH-HH is that span of Zagreb hours on the service date, compared with the ceilings pro rata
// (the catalogue, whose day is one burst of imports, with its whole day).
// Without it, the whole day: 04:00 to 04:00 Zagreb (24 hours of the twin and the cron), then the next morning
// through 11:00 with only the history months' own alarms, so that the day's rollup, export and default report count
// (their 15-minute alarms of those hours count twice, so history errs high).
//
// Exit 0 when every class is within its ceiling and the classes together within HEADROOM of every Free limit;
// 1 when not; 2 on a usage or replay error. GB-s is a local proxy (wall time in workerd at 128 MB) and is not gated.
import { spawn } from 'node:child_process';
import { copyFileSync, createWriteStream, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DAILY_CEILING, FREE_LIMITS, HEADROOM } from '../shared/free-plan-budget.ts';

const repo = join(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const option = (name, fallback) => {
  const i = args.indexOf(name);
  return i < 0 ? fallback : args[i + 1];
};
const fail = (message) => {
  console.error(`budget-day: ${message}`);
  process.exit(2);
};

const CORPUS = option('--corpus', null);
const HOURS = option('--hours', null);
const COPY_ROOT = option('--copy-root', '/data/projects/kajima/rework-private/budget');
if (!CORPUS) fail('usage: node scripts/budget-day.mjs --corpus <dir of one sealed day> [--hours 06-12] [--copy-root <dir>]');
// The recovery session's own corpus is not this run's to read (rework rule OD2): replay its sealed copy instead.
if (resolve(CORPUS).includes('/recovery-private/')) fail('read the sealed copy under rework-private/corpus/, never recovery-private/');

const DAY_MS = 86_400_000;
/** Classes whose day is one burst at a time of day of their own (the catalogue imports each source once a day,
 *  one per alarm, from the hour its object first ran): a span of hours is compared with their whole day. */
const DAILY_BURST = new Set(['catalogue']);
const HOUR_MS = 3_600_000;
const GB_PER_OBJECT = 0.128;

/** Epoch ms of a Zagreb wall-clock hour on a civil date. */
export function zagrebHourMs(date, hour) {
  const guess = Date.parse(`${date}T00:00:00Z`) + hour * HOUR_MS;
  for (const offset of [1, 2, 0]) {
    const ms = guess - offset * HOUR_MS;
    const parts = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Zagreb', hourCycle: 'h23', year: 'numeric', month: '2-digit',
      day: '2-digit', hour: '2-digit' }).formatToParts(new Date(ms));
    const get = (type) => parts.find((p) => p.type === type).value;
    if (`${get('year')}-${get('month')}-${get('day')}` === date && Number(get('hour')) === hour % 24) return ms;
  }
  throw new Error(`no Zagreb ${hour}:00 on ${date}`);
}

/** The day's copy: manifest, release and accepted raw frames; files already copied at the same size are kept. */
function copyDay(source) {
  const manifest = JSON.parse(readFileSync(join(source, 'manifest.json'), 'utf8'));
  if (!manifest.serviceDate || !Array.isArray(manifest.frames)) fail(`${source}/manifest.json is not a sealed day's manifest`);
  const target = join(COPY_ROOT, manifest.serviceDate);
  mkdirSync(join(target, 'frames'), { recursive: true });
  mkdirSync(join(target, 'release'), { recursive: true });
  const copy = (from, to) => {
    const size = statSync(from).size;
    if (existsSync(to) && statSync(to).size === size) return 0;
    copyFileSync(from, to);
    return size;
  };
  let bytes = copy(join(source, 'manifest.json'), join(target, 'manifest.json'));
  for (const file of readdirSync(join(source, 'release'))) bytes += copy(join(source, 'release', file), join(target, 'release', file));
  const frames = [];
  const seen = new Set();
  for (const frame of manifest.frames.filter((f) => f.accepted).sort((a, b) => a.headerSec - b.headerSec)) {
    if (seen.has(frame.headerSec)) continue;
    seen.add(frame.headerSec);
    const name = `frames/${frame.headerSec}.pb`;
    bytes += copy(join(source, 'objects', frame.rawKey), join(target, name));
    frames.push([frame.headerSec, name]);
  }
  writeFileSync(join(target, 'frames.json'), JSON.stringify(frames));
  console.error(`budget-day: ${manifest.serviceDate}: ${frames.length} frames in ${target} (${(bytes / 1e6).toFixed(1)} MB copied now)`);
  return { manifest, target, frames };
}

const fmt = (n) => (Math.abs(n) >= 100 ? Math.round(n).toLocaleString('en-US') : n.toLocaleString('en-US', { maximumFractionDigits: 1 }));
const pct = (n) => `${(100 * n).toFixed(n < 0.1 ? 1 : 0)}%`;

/** The two tables (Markdown) and whether the span is within budget. */
export function judge(result, hours) {
  const scale = hours / 24;
  const span = hours === 24 ? 'a day' : `${hours} h, ceilings pro rata`;
  const classes = ['twin', 'history', 'metrics', 'catalogue', 'feed', 'city'];
  const zero = { doRequests: 0, rowsWritten: 0, rowsRead: 0, r2ClassA: 0, r2ClassB: 0, wallMs: 0 };
  const used = Object.fromEntries(classes.map((c) => [c, { ...zero, ...(result.use[c] ?? {}) }]));
  for (const c of classes) used[c].gbSeconds = (used[c].wallMs / 1000) * GB_PER_OBJECT;
  const keys = [['doRequests', 'DO requests'], ['rowsWritten', 'Rows written'], ['rowsRead', 'Rows read'], ['r2ClassA', 'R2 class A'],
    ['r2ClassB', 'R2 class B'], ['gbSeconds', 'GB-s (proxy)']];
  const over = [];
  const rows = [`| Class (${span}) | ${keys.map(([, label]) => label).join(' | ')} |`, `|---|${keys.map(() => '---:').join('|')}|`];
  for (const c of classes) {
    const cells = keys.map(([key]) => {
      const ceiling = DAILY_CEILING[c][key] * (DAILY_BURST.has(c) ? 1 : scale);
      const value = used[c][key];
      if (key !== 'gbSeconds' && value > ceiling + 1e-9) over.push(`${c} ${key} ${fmt(value)} > ${fmt(ceiling)}`);
      return ceiling > 0 ? `${fmt(value)} / ${fmt(ceiling)} (${pct(value / ceiling)})` : `${fmt(value)} / 0`;
    });
    rows.push(`| ${c}${DAILY_BURST.has(c) && scale < 1 ? ' (whole day)' : ''} | ${cells.join(' | ')} |`);
  }
  const limits = [
    ['DO requests', 'doRequests', FREE_LIMITS.doRequests],
    ['Rows written', 'rowsWritten', FREE_LIMITS.rowsWritten],
    ['Rows read', 'rowsRead', FREE_LIMITS.rowsRead],
    ['R2 class A', 'r2ClassA', FREE_LIMITS.r2ClassAPerMonth / 30],
    ['R2 class B', 'r2ClassB', FREE_LIMITS.r2ClassBPerMonth / 30],
    ['GB-s (proxy, not gated)', 'gbSeconds', FREE_LIMITS.doGbSeconds],
  ];
  const account = [`| Free limit (${span}) | Baseline | Limit | Share | Within ${pct(HEADROOM)} |`, '|---|---:|---:|---:|---|'];
  for (const [label, key, limit] of limits) {
    const total = classes.reduce((n, c) => n + used[c][key], 0);
    const share = total / (limit * scale);
    const ok = share <= HEADROOM;
    if (!ok && key !== 'gbSeconds') over.push(`account ${key} ${pct(share)} > ${pct(HEADROOM)}`);
    account.push(`| ${label} | ${fmt(total)} | ${fmt(limit * scale)} | ${pct(share)} | ${ok ? 'yes' : 'NO'} |`);
  }
  const workerShare = result.crons / (FREE_LIMITS.workerRequests * scale);
  account.push(`| Worker requests (cron runs) | ${fmt(result.crons)} | ${fmt(FREE_LIMITS.workerRequests * scale)} | ${pct(workerShare)} | ${workerShare <= HEADROOM ? 'yes' : 'NO'} |`);
  return { classTable: rows.join('\n'), accountTable: account.join('\n'), over };
}

function run(spec, target) {
  return new Promise((resolveRun) => {
    const log = createWriteStream(join(spec.outDir, 'vitest.log'));
    const child = spawn('npx', ['vitest', 'run', '--project', 'workers', 'test/budget/day.workers.test.ts'], {
      cwd: repo, env: { ...process.env, BUDGET_DAY_DIR: target, BUDGET_DAY_SPEC: JSON.stringify(spec) }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    for (const stream of [child.stdout, child.stderr]) {
      stream.on('data', (chunk) => {
        log.write(chunk);
        for (const line of String(chunk).split('\n')) if (/^budget-day |FAIL|Error|✓|×|Tests /.test(line.trim())) console.error(line.trim().slice(0, 300));
      });
    }
    child.on('close', (code) => log.end(() => resolveRun(code)));
  });
}

const { manifest, target } = copyDay(CORPUS);
let fromMs, throughMs, tailThroughMs, hours, label;
if (HOURS) {
  const m = /^(\d{1,2})-(\d{1,2})$/.exec(HOURS);
  if (!m || Number(m[1]) >= Number(m[2]) || Number(m[2]) > 24) fail(`--hours wants HH-HH within one day, got ${HOURS}`);
  fromMs = zagrebHourMs(manifest.serviceDate, Number(m[1]));
  throughMs = fromMs + (Number(m[2]) - Number(m[1])) * HOUR_MS;
  tailThroughMs = throughMs;
  hours = Number(m[2]) - Number(m[1]);
  label = `hours-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}`;
} else {
  fromMs = zagrebHourMs(manifest.serviceDate, 4);
  throughMs = fromMs + DAY_MS;
  tailThroughMs = throughMs + 7 * HOUR_MS;
  hours = 24;
  label = 'day';
}
const stamp = new Date().toISOString().replace(/[-:]/g, '').slice(0, 13);
const outDir = join(target, 'runs', `${label}-${stamp}`);
mkdirSync(outDir, { recursive: true });
const spec = { label, fromMs, throughMs, tailThroughMs, outDir };
console.error(`budget-day: ${manifest.serviceDate} ${label}: ${new Date(fromMs).toISOString()} to ${new Date(throughMs).toISOString()}`
  + (tailThroughMs > throughMs ? `, alarms only through ${new Date(tailThroughMs).toISOString()}` : '') + `; run ${outDir}`);
const code = await run(spec, target);
const resultFile = join(outDir, 'result.json');
if (code !== 0 || !existsSync(resultFile)) fail(`the replay failed (vitest exit ${code}); see ${join(outDir, 'vitest.log')}`);
const result = JSON.parse(readFileSync(resultFile, 'utf8'));
const { classTable, accountTable, over } = judge(result, hours);
const detail = Object.entries(result.use).map(([c, u]) => `- ${c}: ${Object.entries(u.requests).map(([k, n]) => `${k} ${fmt(n)}`).join(', ')}; `
  + `setAlarm ${fmt(u.alarmsSet)}, SQL rows written ${fmt(u.sqlRowsWritten)}, KV keys ${fmt(u.kvKeys)}, lives ${u.lives}`).join('\n');
const report = [`## ${manifest.serviceDate}, ${label} (${basename(outDir)})`, '',
  `${result.ticks} twin ticks, ${result.framesServed} frames, ${result.crons} cron runs, replayed in ${result.wallSeconds} s.`, '',
  classTable, '', accountTable, '', detail, '', over.length ? `OVER: ${over.join('; ')}` : 'Within budget.', ''].join('\n');
writeFileSync(join(outDir, 'table.md'), report);
console.log(report);
process.exit(over.length ? 1 : 0);
