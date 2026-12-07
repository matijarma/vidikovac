#!/usr/bin/env node
// The twin's memory over a recorded day (rework risk R-2): the real TwinDO, its storage on node:sqlite, its release
// served through ASSETS as the deployment serves it, one alarm every 10 s on a fake clock, and every 15 simulated
// minutes the JS heap after a forced GC, the checkpoint's size, the waiting history deliveries, the sizes of the maps
// the twin holds and the CPU per tick. Workerd does not expose its isolate's heap and Miniflare does not enforce the
// 128 MB limit, so the measure is node's: the same V8, the same modules (scripts/twin-memory-core.mjs).
//
//   node scripts/twin-memory.mjs --corpus <sealed day> --out <tsv> [--summary <json>] [--hours 04-28] [--history-down]
//   node --max-old-space-size=110 scripts/twin-memory.mjs ...   (does the day fit a smaller heap?)
//
// --corpus takes a sealed day (manifest.json, objects/, release/: read only, never written) or a copy made by
// scripts/budget-day.mjs (frames.json, frames/, release/). --hours HH-HH is a span of Zagreb hours of the service
// date (default 04-28: 04:00 to 04:00 the next day, 8,640 ticks, the span of scripts/budget-day.mjs). --history-down
// makes every history delivery fail, so the waiting deliveries grow to their cap (the worst case of the checkpoint).
// --breakdown ends the run by dropping the twin's parts one at a time (stores, fleet, learned, release) and logging
// what each freed: where the heap goes at the end of the span. --evict-at HH:MM (Zagreb) evicts the object there and
// carries on with a fresh one restored from the last checkpoint, as after a platform reset. --verify-checkpoint checks
// at every sample that the checkpoint body inflates to exactly JSON.stringify of the twin's snapshot.
//
// Writes one TSV row per 15 simulated minutes as it goes (a run that dies keeps its rows) and, at the end, a JSON
// summary: the baselines (node, the bundled Worker code, the twin cold with its release loaded), the peaks, the
// twin's own log lines (twin_state_size) and its counts of every other log line.
import { build } from 'esbuild';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));

// The heap is only measurable after a forced collection: re-run with --expose-gc, keeping the caller's node flags.
if (typeof globalThis.gc !== 'function') {
  const run = spawnSync(process.execPath, [...process.execArgv, '--expose-gc', fileURLToPath(import.meta.url), ...process.argv.slice(2)],
    { stdio: 'inherit' });
  process.exit(run.status ?? (run.signal ? 3 : 1));
}

/** `cloudflare:workers` as the twin needs it: the base class that keeps `ctx` and `env`. */
const cloudflareShim = {
  name: 'cloudflare-workers-shim',
  setup(b) {
    b.onResolve({ filter: /^cloudflare:workers$/ }, () => ({ path: 'cloudflare:workers', namespace: 'cf-shim' }));
    b.onLoad({ filter: /.*/, namespace: 'cf-shim' }, () => ({
      contents: 'export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }\n'
        + 'export class WorkerEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }\n',
      loader: 'js',
    }));
  },
};

async function loadCore() {
  const tmpDir = await mkdtemp(join(tmpdir(), 'twin-memory-'));
  const outfile = join(tmpDir, 'twin-memory-core.mjs');
  try {
    await build({
      entryPoints: [join(here, 'twin-memory-core.mjs')],
      outfile,
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node22',
      logLevel: 'error',
      plugins: [cloudflareShim],
      // The bundle runs from a temp dir: node's own require for the few CommonJS deps that ask for it.
      banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
    });
    return await import(pathToFileURL(outfile).href);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
}

const args = process.argv.slice(2);
const option = (name, fallback = null) => {
  const i = args.indexOf(name);
  return i < 0 ? fallback : args[i + 1];
};
const corpus = option('--corpus');
const out = option('--out');
if (!corpus || !out) {
  console.error('usage: node scripts/twin-memory.mjs --corpus <sealed day or budget copy> --out <tsv> [--summary <json>] [--hours 04-28] [--history-down] [--breakdown] [--evict-at HH:MM] [--verify-checkpoint] [--ticks N]');
  process.exit(2);
}
globalThis.gc();
const nodeBaseline = process.memoryUsage();
const core = await loadCore();
const code = await core.runDay({
  corpus,
  out,
  summary: option('--summary'),
  hours: option('--hours', '04-28'),
  historyDown: args.includes('--history-down'),
  breakdown: args.includes('--breakdown'),
  evictAt: option('--evict-at'),
  verifyCheckpoint: args.includes('--verify-checkpoint'),
  maxTicks: option('--ticks') === null ? Infinity : Number(option('--ticks')),
  nodeBaseline,
});
process.exit(code);
