#!/usr/bin/env node
// Captures the history goldens: runs test/twin/history-golden-scenario.ts against the HistoryDO of a
// source tree inside Miniflare (workerd, SQLite Durable Objects, local R2) and writes what it read.
//
//   node scripts/golden-history.mjs --out test/fixtures/golden/history [--tree <dir>] [--deliveries <file>]
//
// --tree       the source tree whose worker/ and shared/ are bundled (default: this repository). The
//              goldens were captured once from the pre-rewrite tree (git archive of 8b3ae5d6); this
//              script copies its entry, the scenario and the today fixture into that tree first.
// --deliveries the twin's 15-minute deliveries of the golden frame replays (test/fixtures/golden/twin/,
//              JSON array or NDJSON, optionally .gz; the option may repeat); without it only the today
//              fixture runs.
//
// Output: inputs.json (the delivery files and their sha256), rollups.json.gz and reports.json.gz (gzip
// JSON), today.json, exports.json (sha256 and size per day) and exports/<day>.jsonl.gz, the private
// history export bytes.
//
// Capture, from the repository root (L5's twin goldens are the input):
//   git archive 8b3ae5d6 worker shared | tar -x -C /tmp/pre-rewrite
//   node scripts/golden-history.mjs --tree /tmp/pre-rewrite --out test/fixtures/golden/history \
//     --deliveries test/fixtures/golden/twin/2026-09-21-1715-1744.deliveries.json.gz \
//     --deliveries test/fixtures/golden/twin/2026-09-28-0530-0630-peak.deliveries.json.gz
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync, gzipSync } from 'node:zlib';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';

const repo = join(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const option = (name) => {
  const i = args.indexOf(name);
  return i < 0 ? null : args[i + 1];
};
const out = option('--out');
if (!out) {
  console.error('usage: node scripts/golden-history.mjs --out <dir> [--tree <dir>] [--deliveries <file>]');
  process.exit(2);
}
const tree = resolve(option('--tree') ?? repo);
if (tree !== repo)
  for (const file of ['test/twin/history-golden-entry.ts', 'test/twin/history-golden-scenario.ts', 'test/twin/history-today-fixture.ts']) {
    mkdirSync(dirname(join(tree, file)), { recursive: true });
    copyFileSync(join(repo, file), join(tree, file));
  }

function readDeliveries(file) {
  let bytes = readFileSync(file);
  if (file.endsWith('.gz')) bytes = gunzipSync(bytes);
  const text = bytes.toString('utf8').trim();
  if (!text.startsWith('[') && text.includes('\n')) return text.split('\n').filter(Boolean).map((line) => JSON.parse(line));
  const value = JSON.parse(text);
  // The twin's goldens: {fixture, complete, tail}; the open tail window is delivered when it closes.
  return Array.isArray(value) ? value : value.version === 2 ? [value] : [...value.complete, ...value.tail];
}
const files = args.flatMap((arg, i) => (args[i - 1] === '--deliveries' ? [arg] : []));
const deliveries = files.flatMap(readDeliveries);

const bundle = await build({
  entryPoints: [join(tree, 'test/twin/history-golden-entry.ts')], bundle: true, write: false, format: 'esm',
  platform: 'browser', target: 'es2022', external: ['cloudflare:*', 'node:*'], logLevel: 'warning',
  nodePaths: [join(repo, 'node_modules')],
});
const mf = new Miniflare({
  modules: [{ type: 'ESModule', path: 'golden.mjs', contents: bundle.outputFiles[0].text }],
  compatibilityDate: '2026-07-01', compatibilityFlags: ['nodejs_compat'],
  bindings: { DEPLOYMENT_MODE: 'live', HISTORY_CANONICAL_FROM: '1970-01-01' },
  durableObjects: { HISTORY_DO: { className: 'GoldenHistoryDO', useSQLite: true } },
  r2Buckets: ['RECORDINGS'],
});
try {
  const response = await mf.dispatchFetch('http://golden/', { method: 'POST', body: JSON.stringify(deliveries) });
  if (!response.ok) throw new Error(`golden scenario failed: ${response.status} ${await response.text()}`);
  const { rewritten, rollups, reports, today, exports } = await response.json();
  mkdirSync(join(out, 'exports'), { recursive: true });
  const write = (name, value) => writeFileSync(join(out, name), JSON.stringify(value, null, 1) + '\n');
  write('inputs.json', { deliveries: deliveries.length, files: files.map((f) => ({ path: resolve(f).replace(repo + '/', ''),
    sha256: createHash('sha256').update(readFileSync(f)).digest('hex') })) });
  writeFileSync(join(out, 'rollups.json.gz'), gzipSync(JSON.stringify(rollups) + '\n', { level: 9 }));
  writeFileSync(join(out, 'reports.json.gz'), gzipSync(JSON.stringify(reports) + '\n', { level: 9 }));
  write('today.json', today);
  const manifest = {};
  for (const [day, { sha256, size, base64 }] of Object.entries(exports)) {
    writeFileSync(join(out, 'exports', `${day}.jsonl.gz`), Buffer.from(base64, 'base64'));
    manifest[day] = { sha256, size };
  }
  write('exports.json', manifest);
  console.log(JSON.stringify({ tree, rewritten, deliveries: deliveries.length, days: Object.keys(rollups), reports: Object.keys(reports),
    today: Object.keys(today), exports: Object.fromEntries(Object.entries(exports).map(([d, e]) => [d, { sha256: e.sha256, size: e.size }])) }, null, 1));
} finally {
  await mf.dispose();
}
