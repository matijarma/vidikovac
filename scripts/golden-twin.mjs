#!/usr/bin/env node
// Captures the twin's golden outputs: replays the frame fixtures of
// GOLDEN_FIXTURES in test/twin/golden-harness.ts (2026-09-21-1715-1744,
// 2026-09-28-0530-0630-peak and 2026-12-03-0640-0704-all)
// through a real TwinDO in workerd on a fake clock
// (test/twin/golden-capture.workers.test.ts over test/twin/golden-harness.ts)
// and writes, per fixture, into test/fixtures/golden/twin/:
//
//   <fixture>.twin.json.gz        the published-payload SHA-256 per tick, the
//                                 hindsight and other counter sums, the
//                                 forecast_daily rows and the learned aggregates;
//   <fixture>.deliveries.json.gz  the history the twin produced, merged into
//                                 15-minute deliveries (worker/twin/history-delivery.ts).
//
//   node scripts/golden-twin.mjs            # capture and write
//   node scripts/golden-twin.mjs --check    # capture and compare with the committed files
//
// The capture belongs to the code it ran on: run it once before a storage
// change and commit the result on its own; the golden test
// (test/twin/golden.workers.test.ts) then holds the new code to it. Output is
// gzip with a zero mtime, so the same capture writes the same bytes.

import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync, gzipSync } from 'node:zlib';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = join(ROOT, 'test/fixtures/golden/twin');
const check = process.argv.includes('--check');

const work = mkdtempSync(join(tmpdir(), 'golden-twin-'));
try {
  const report = join(work, 'report.json');
  const run = spawnSync('npx', ['vitest', 'run', '--project', 'workers', 'test/twin/golden-capture.workers.test.ts',
    '--reporter=default', '--reporter=json', `--outputFile.json=${report}`], {
    cwd: ROOT,
    stdio: 'inherit',
    env: { ...process.env, VITE_GOLDEN_TWIN_CAPTURE: '1' },
  });
  if (run.status !== 0) {
    console.error(`golden-twin: the capture run failed (exit ${run.status})`);
    process.exit(1);
  }
  const results = JSON.parse(readFileSync(report, 'utf8'));
  let written = 0;
  let differs = 0;
  for (const file of results.testResults) {
    for (const test of file.assertionResults) {
      const golden = test.meta?.golden;
      if (!golden) continue;
      for (const [suffix, value] of [['twin', golden.twin], ['deliveries', golden.deliveries]]) {
        const path = join(OUT, `${golden.twin.fixture}.${suffix}.json.gz`);
        const json = `${JSON.stringify(value)}\n`;
        if (check) {
          let committed = null;
          try { committed = gunzipSync(readFileSync(path)).toString('utf8'); } catch { /* missing */ }
          if (committed !== json) {
            differs++;
            console.error(`golden-twin: ${path} differs from the capture`);
          }
        } else {
          writeFileSync(path, gzipSync(Buffer.from(json), { level: 9 }));
          console.log(`golden-twin: wrote ${path} (${json.length} bytes of JSON)`);
        }
        written++;
      }
    }
  }
  if (written === 0) {
    console.error('golden-twin: the capture produced nothing (is VITE_GOLDEN_TWIN_CAPTURE reaching the test?)');
    process.exit(1);
  }
  if (differs) process.exit(1);
} finally {
  rmSync(work, { recursive: true, force: true });
}
