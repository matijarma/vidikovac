#!/usr/bin/env node
// The sealed-day comparison gate of the history rewrite: the pre-rewrite month archive (8b3ae5d6) against
// this tree's HistoryDO over the twin's 103 deliveries of the sealed day 2026-12-03 (spike S5, produced from
// the corpus copy by the production twin code). Both run in Miniflare through the golden driver
// (test/twin/history-golden-entry.ts; the old archive's refused wait jobs are skipped, not retried for ever).
// It compares four public reports row by row and both days' private exports line by line.
//
//   node scripts/history-sealed-day.mjs [--deliveries <file>] [--base <commit>] [--out <dir>]
//
// Defaults read from the private rework directory (never committed). Exit 0 when every difference is one
// of the expected ones:
// - a passenger-wait cell only the rewrite has: a job the old archive's kernel refused (2,213 on this day,
//   mostly night lines and the last day trips at the service-date boundary) that the rewrite finalises on the
//   hour's own service spell; and any report row of a boarding scope that has such a cell;
// - the residuals listed in scripts/history-sealed-day.expected.json, each with its reason.
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { createReadStream } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createGunzip, gunzipSync } from 'node:zlib';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';

const repo = join(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const option = (name, fallback) => {
  const i = args.indexOf(name);
  return i < 0 ? fallback : args[i + 1];
};
const DELIVERIES = option('--deliveries', '/data/projects/kajima/rework-private/spikes/s5-data/deliveries.ndjson.gz');
const BASE = option('--base', '8b3ae5d6');
const OUT = option('--out', null);
/** Differences that are understood, each with its reason: [report, row key] or [day, side, kind, key]. */
const EXPECTED = JSON.parse(readFileSync(join(repo, 'scripts/history-sealed-day.expected.json'), 'utf8'));
const QUERIES = [['all', '?days=14&band=all'], ['night', '?days=14&band=night'], ['default', ''], ['evening', '?days=14&band=evening']];
const DAYS = ['2026-12-03', '2026-12-04'];
const ENTRY_FILES = ['test/twin/history-sealed-day-entry.ts', 'test/twin/history-golden-entry.ts', 'test/twin/history-golden-scenario.ts',
  'test/twin/history-today-fixture.ts'];

async function run(tree) {
  const bundle = await build({ entryPoints: [join(tree, 'test/twin/history-sealed-day-entry.ts')], bundle: true, write: false, format: 'esm',
    platform: 'browser', target: 'es2022', external: ['cloudflare:*', 'node:*'], logLevel: 'error', nodePaths: [join(repo, 'node_modules')] });
  const mf = new Miniflare({ modules: [{ type: 'ESModule', path: 'w.mjs', contents: bundle.outputFiles[0].text }],
    compatibilityDate: '2026-07-01', compatibilityFlags: ['nodejs_compat'],
    // This is a sealed, already-active capture, never a production deployment or bootstrap rehearsal.
    bindings: { DEPLOYMENT_MODE: 'live', HISTORY_CANONICAL_FROM: '1970-01-01' },
    durableObjects: { HISTORY_DO: { className: 'GoldenHistoryDO', useSQLite: true } }, r2Buckets: ['RECORDINGS'] });
  const call = async (path, body) => {
    const r = await mf.dispatchFetch('http://x' + path, body === undefined ? {} : { method: 'POST', body });
    if (!r.ok && r.status !== 404) throw new Error(`${path}: ${r.status} ${(await r.text()).slice(0, 2000)}`);
    return r;
  };
  try {
    const months = new Set();
    for await (const line of createInterface({ input: createReadStream(DELIVERIES).pipe(createGunzip()), crlfDelay: Infinity })) {
      if (!line) continue;
      const { month, sequence } = JSON.parse(line);
      months.add(month);
      const receipt = await (await call('/deliver', line)).json();
      // The legacy driver returns an array of split v1 imports; the rewritten one returns a single ACK.
      if (!Array.isArray(receipt) && receipt?.accepted !== true && receipt?.duplicate !== true)
        throw new Error(`sealed-day history shard refused ${month} delivery ${sequence}`);
    }
    // Two hours and seven hours after the last day with cells closes (2026-12-04, Zagreb): every wait is final,
    // then every day is rolled up and exported.
    const after = Date.parse('2026-12-04T23:00:00Z');
    for (const at of [after + 2 * 3_600_000, after + 7 * 3_600_000]) for (const month of months) await call(`/settle?month=${month}&now=${at}`);
    const now = after + 7 * 3_600_000, reports = {}, exports = {};
    for (const [name, q] of QUERIES) reports[name] = await (await call(`/report?now=${now}&q=${encodeURIComponent(q)}`)).json();
    for (const day of DAYS) {
      const r = await call(`/export?day=${day}`);
      exports[day] = r.status === 404 ? null : gunzipSync(Buffer.from(await r.arrayBuffer())).toString('utf8');
    }
    return { reports, exports };
  } finally {
    await mf.dispose();
  }
}

const rowKey = (r) => JSON.stringify([r.kind, r.platformId ?? r.entityId, r.approachId ?? null, r.routeId, r.direction, r.mode, r.proxy ?? null]);
function compareReports(a, b) {
  const out = [];
  for (const [name] of QUERIES) {
    const A = new Map(a[name].rows.map((r) => [rowKey(r), r])), B = new Map(b[name].rows.map((r) => [rowKey(r), r]));
    for (const key of new Set([...A.keys(), ...B.keys()])) {
      const x = A.get(key), y = B.get(key);
      if (x && y && JSON.stringify(x) === JSON.stringify(y)) continue;
      const row = x ?? y;
      out.push({ report: name, key, kind: row.kind, routeId: row.routeId, change: !x ? 'only-new' : !y ? 'only-old' : 'differs',
        old: x?.summary?.accounting ?? null, new: y?.summary?.accounting ?? null });
    }
  }
  return out;
}
function compareExports(a, b) {
  const out = [];
  for (const day of DAYS) {
    const lines = (text) => {
      const m = new Map();
      for (const l of (text ?? '').split('\n')) if (l) m.set(l, (m.get(l) ?? 0) + 1);
      return m;
    };
    const A = lines(a[day]), B = lines(b[day]);
    for (const [side, X, Y] of [['only-old', A, B], ['only-new', B, A]])
      for (const [l, n] of X) if ((Y.get(l) ?? 0) < n) {
        const { kind, value } = JSON.parse(l);
        const routeId = kind === 'expected' ? value.scope.routeId : value.routeId;
        const scope = kind === 'cell' && value.kind === 'passenger-wait' ? rowKey({ kind: value.kind, platformId: value.summary.scope.platformId,
          routeId: value.routeId, direction: value.direction, mode: value.mode, proxy: value.summary.scope.proxy }) : null;
        out.push({ day, side, kind, routeId, cellKind: value.kind ?? null, scope, key: kind === 'expected' ? value.key : kind === 'cell'
          ? JSON.stringify([value.kind, value.routeId, value.direction, value.summary?.scope?.platformId ?? value.entityId, value.bucketStartMs]) : undefined });
      }
  }
  return out;
}

const tmp = mkdtempSync(join(tmpdir(), 'history-sealed-day-'));
try {
  execFileSync('bash', ['-c', `git -C ${repo} archive ${BASE} worker shared | tar -x -C ${tmp}`]);
  for (const file of ENTRY_FILES) {
    mkdirSync(dirname(join(tmp, file)), { recursive: true });
    copyFileSync(join(repo, file), join(tmp, file));
  }
  const t0 = Date.now();
  const old = await run(tmp);
  console.error(`old archive (${BASE}) ${((Date.now() - t0) / 1000).toFixed(0)} s`);
  const current = await run(repo);
  console.error(`rewrite ${((Date.now() - t0) / 1000).toFixed(0)} s`);
  const rows = compareReports(old.reports, current.reports), lines = compareExports(old.exports, current.exports);
  // Wait cells only the rewrite has (no old cell of the same key and hour): jobs the old kernel refused.
  const changed = new Set(lines.filter((d) => d.side === 'only-old').map((d) => `${d.day}|${d.key}`));
  const recovered = lines.filter((d) => d.side === 'only-new' && d.cellKind === 'passenger-wait' && !changed.has(`${d.day}|${d.key}`));
  const scopes = new Set(recovered.map((d) => d.scope));
  const night = (d) => recovered.includes(d) || (d.kind === 'passenger-wait' && scopes.has(d.key));
  const expected = new Set(EXPECTED.map((e) => JSON.stringify(e.match)));
  const residual = (d) => expected.has(JSON.stringify(d.report ? [d.report, d.key] : [d.day, d.side, d.kind, d.key]));
  const unexplained = [...rows, ...lines].filter((d) => !night(d) && !residual(d));
  const summary = {
    reports: Object.fromEntries(QUERIES.map(([n]) => [n, { rows: current.reports[n].rows.length,
      differing: rows.filter((d) => d.report === n).length, recovered: rows.filter((d) => d.report === n && night(d)).length }])),
    exports: Object.fromEntries(DAYS.map((day) => [day, Object.fromEntries(['cell', 'visit', 'expected', 'coverage'].map((k) =>
      [k, lines.filter((d) => d.day === day && d.kind === k).length]))])),
    recoveredWaitCells: recovered.length, recoveredScopes: scopes.size,
    recoveredByZagrebHour: recovered.reduce((by, d) => {
      const hour = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Zagreb', hour: '2-digit', hourCycle: 'h23' }).format(JSON.parse(d.key)[4]);
      by[hour] = (by[hour] ?? 0) + 1;
      return by;
    }, {}),
    reportRowsOfRecoveredScopes: rows.filter(night).length,
    residual: [...rows, ...lines].filter((d) => !night(d) && residual(d)), unexplained,
  };
  if (OUT) {
    mkdirSync(OUT, { recursive: true });
    writeFileSync(join(OUT, 'sealed-day.json'), JSON.stringify({ summary, rows, lines }, null, 1));
  }
  console.log(JSON.stringify(summary, null, 1));
  console.log(unexplained.length ? `FAIL: ${unexplained.length} unexplained differences`
    : 'PASS: only waits the old archive refused (and the report rows of their scopes) and the listed residuals differ');
  process.exitCode = unexplained.length ? 1 : 0;
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
