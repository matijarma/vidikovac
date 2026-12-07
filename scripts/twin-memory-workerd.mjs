#!/usr/bin/env node
// The twin's memory over a recorded day, measured in workerd (rework risk R-2). scripts/twin-memory.mjs measures in
// node, whose official builds do not compress V8 pointers; workerd does, so an object of the twin's costs it about
// half of what it costs node (a four-number array: 44 bytes against 88), and only workerd's own heap says what an
// isolate holds. This runs scripts/twin-memory-workerd-entry.mjs (the real TwinDO, with the whole Worker script) in
// Miniflare's workerd, drives one alarm per 10 s of a fake clock over the sealed day, and every 15 simulated minutes
// reads the isolate's heap through the V8 inspector (HeapProfiler.collectGarbage, then Runtime.getHeapUsage): with
// nothing else in that isolate but this harness's few lines, it is the twin's own isolate.
//
//   node scripts/twin-memory-workerd.mjs --corpus <sealed day> --out <tsv> [--summary <json>] [--hours 04-28]
//                                        [--history-down] [--breakdown] [--ticks N] [--inspector-port 9342]
//
// Columns: the heap used after a full collection, the heap with one checkpoint's peak held (see the entry's
// holdCheckpoint), the checkpoint's size, the waiting deliveries, the sizes of the maps the twin holds, and the wall
// time per tick (workerd's clocks stand still inside a request, so CPU is node's, from scripts/twin-memory.mjs).
// Workerd enforces no memory limit locally: whether the day fits 128 MB is read from these numbers.
import { build } from 'esbuild';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Miniflare, Response as MfResponse } from 'miniflare';

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const option = (name, fallback = null) => {
  const i = args.indexOf(name);
  return i < 0 ? fallback : args[i + 1];
};
const corpus = option('--corpus');
const out = option('--out');
if (!corpus || !out) {
  console.error('usage: node scripts/twin-memory-workerd.mjs --corpus <sealed day> --out <tsv> [--summary <json>] [--hours 04-28] [--history-down] [--breakdown] [--ticks N] [--inspector-port 9342]');
  process.exit(2);
}
const hours = option('--hours', '04-28');
const maxTicks = option('--ticks') === null ? Infinity : Number(option('--ticks'));
const historyDown = args.includes('--history-down');
const port = Number(option('--inspector-port', '9342'));
const TICK_MS = 10_000, AVAILABLE_AFTER_MS = 2_000, CRON_MS = 600_000, HOUR_MS = 3_600_000, SAMPLE_TICKS = 90, MB = 1024 * 1024;
const mb = (n) => (n / MB).toFixed(2);

function zagrebHourMs(date, hour) {
  const guess = Date.parse(`${date}T00:00:00Z`) + hour * HOUR_MS;
  const day = new Date(Date.parse(`${date}T12:00:00Z`) + Math.floor(hour / 24) * 86_400_000).toISOString().slice(0, 10);
  for (const offset of [1, 2, 0]) {
    const ms = guess - offset * HOUR_MS;
    const parts = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Zagreb', hourCycle: 'h23', year: 'numeric', month: '2-digit',
      day: '2-digit', hour: '2-digit' }).formatToParts(new Date(ms));
    const get = (type) => parts.find((p) => p.type === type).value;
    if (`${get('year')}-${get('month')}-${get('day')}` === day && Number(get('hour')) === hour % 24) return ms;
  }
  throw new Error(`no Zagreb ${hour}:00 on ${date}`);
}

/** The day's accepted frames by header time, from a sealed day's manifest or a budget-day copy's frames.json. */
function dayFrames() {
  const manifest = JSON.parse(readFileSync(join(corpus, 'manifest.json'), 'utf8'));
  if (existsSync(join(corpus, 'frames.json'))) {
    return { serviceDate: manifest.serviceDate, frames: JSON.parse(readFileSync(join(corpus, 'frames.json'), 'utf8')).map(([h, f]) => [h, join(corpus, f)]) };
  }
  const seen = new Set();
  const frames = [];
  for (const f of manifest.frames.filter((x) => x.accepted).sort((a, b) => a.headerSec - b.headerSec)) {
    if (seen.has(f.headerSec)) continue;
    seen.add(f.headerSec);
    frames.push([f.headerSec, join(corpus, 'objects', f.rawKey)]);
  }
  return { serviceDate: manifest.serviceDate, frames };
}

const cloudflareExternal = {
  name: 'cloudflare-external',
  setup(b) { b.onResolve({ filter: /^cloudflare:/ }, (a) => ({ path: a.path, external: true })); },
};

async function bundle() {
  const dir = mkdtempSync(join(tmpdir(), 'twin-memory-workerd-'));
  const outfile = join(dir, 'entry.mjs');
  await build({
    entryPoints: [join(here, 'twin-memory-workerd-entry.mjs')], outfile, bundle: true, format: 'esm', platform: 'neutral',
    target: 'es2022', conditions: ['workerd', 'worker', 'browser'], mainFields: ['browser', 'module', 'main'],
    external: ['node:*'], plugins: [cloudflareExternal], logLevel: 'error',
  });
  return { dir, outfile };
}

const { serviceDate, frames } = dayFrames();
const [fromHour, toHour] = hours.split('-').map(Number);
const fromMs = zagrebHourMs(serviceDate, fromHour);
const throughMs = zagrebHourMs(serviceDate, toHour);
const phase = (frames[0][0] * 1000 + AVAILABLE_AFTER_MS) % TICK_MS;
const releaseDir = join(corpus, 'release');
const assetsFetched = {};

const { dir, outfile } = await bundle();
const mf = new Miniflare({
  scriptPath: outfile, modules: true, modulesRoot: dir, compatibilityDate: '2026-07-01', compatibilityFlags: ['nodejs_compat'],
  durableObjects: { TWIN: { className: 'MemoryTwin', useSQLite: true } },
  serviceBindings: {
    ASSETS: (request) => {
      const name = new URL(request.url).pathname.replace(/^\/data\//, '');
      assetsFetched[name] = (assetsFetched[name] ?? 0) + 1;
      const path = join(releaseDir, name);
      return /^[a-z0-9-]+\.json$/.test(name) && existsSync(path) ? new MfResponse(readFileSync(path)) : new MfResponse('not found', { status: 404 });
    },
  },
  bindings: { POLL_PHASE_MS: String(phase), HISTORY_DOWN: historyDown ? '1' : '0' },
  inspectorPort: port,
});
await mf.ready;
const call = async (path, init) => {
  const response = await mf.dispatchFetch(`http://twin${path}`, init);
  if (!response.ok) throw new Error(`${path}: ${response.status} ${await response.text()}`);
  return response.json();
};

// ---- the inspector: workerd answers it when a request enters the isolate, so each call is nudged ----
const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
const target = targets.find((t) => t.id === 'core:user:') ?? targets[0];
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((resolve, reject) => { ws.addEventListener('open', resolve, { once: true }); ws.addEventListener('error', reject, { once: true }); });
let nextId = 0;
const waiting = new Map();
ws.addEventListener('message', (event) => {
  const message = JSON.parse(event.data);
  if (message.id && waiting.has(message.id)) { waiting.get(message.id)(message); waiting.delete(message.id); }
});
async function cdp(method, params = {}) {
  const id = ++nextId;
  const answer = new Promise((resolve) => waiting.set(id, resolve));
  ws.send(JSON.stringify({ id, method, params }));
  let done = false;
  answer.then(() => { done = true; });
  for (let i = 0; i < 600 && !done; i++) {
    await mf.dispatchFetch('http://twin/nudge').then((r) => r.text());
    await Promise.race([answer, new Promise((resolve) => setTimeout(resolve, 50))]);
  }
  if (!done) throw new Error(`inspector: no answer to ${method}`);
  const message = await answer;
  if (message.error) throw new Error(`inspector: ${method}: ${message.error.message}`);
  return message.result;
}
await cdp('Runtime.enable');
await cdp('HeapProfiler.enable');
async function heap() {
  await cdp('HeapProfiler.collectGarbage');
  await cdp('HeapProfiler.collectGarbage');
  return cdp('Runtime.getHeapUsage');
}

// ---- the day ----
const columns = ['sim_utc', 'tick', 'heap_used_mb', 'heap_total_mb', 'embedder_mb', 'backing_mb', 'ckpt_peak_mb', 'ckpt_path', 'ckpt_raw_bytes',
  'ckpt_gz_bytes', 'state_bytes', 'deliveries_waiting', 'deliveries_waiting_bytes', 'obs_window_bytes', 'tracks', 'fixes', 'trip_updates',
  'published_plans', 'pending_learned_cells', 'learned_cells', 'forecast_truth_bytes', 'forecast_issue_bytes', 'forecast_daily_rows',
  'forecast_daily_cells', 'obs_cursors', 'obs_cursor_bytes', 'counter_cells', 'wall_ms_median', 'wall_ms_p95', 'ticks_in_window', 'frames_served'];
writeFileSync(out, columns.join('\t') + '\n');
const quantile = (xs, q) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.floor(q * s.length))] : 0; };

const codeHeap = await heap();
await call('/ping');
const constructedHeap = await heap();
console.error(`twin-memory-workerd: code ${mb(codeHeap.usedSize)} MB, with the object constructed ${mb(constructedHeap.usedSize)} MB`);

const first = Math.ceil((fromMs - phase) / TICK_MS) * TICK_MS + phase;
let at = -1, ticks = 0, lastCron = Math.ceil(fromMs / CRON_MS) - 1, windowWall = [], coldHeap = null;
const peaks = { heap: 0, heapAt: null, checkpoint: 0, checkpointAt: null };
const started = Date.now();
for (let t = first; t < throughMs && ticks < maxTicks; t += TICK_MS) {
  let next = at;
  while (next + 1 < frames.length && frames[next + 1][0] * 1000 + AVAILABLE_AFTER_MS <= t) next++;
  const body = next !== at && next >= 0 ? readFileSync(frames[next][1]) : null;
  at = next;
  const slot = Math.floor(t / CRON_MS);
  const cron = slot !== lastCron;
  lastCron = slot;
  const w0 = performance.now();
  await call(`/drive?t=${t}&h=${body ? frames[at][0] : 0}&cron=${cron ? 1 : 0}`, body ? { method: 'POST', body } : undefined);
  windowWall.push(performance.now() - w0);
  ticks++;
  if (ticks === 1) {
    coldHeap = await heap();
    console.error(`twin-memory-workerd cold: heap ${mb(coldHeap.usedSize)} MB after the first tick (release loaded)`);
  }
  if (ticks % SAMPLE_TICKS === 0 || t + TICK_MS >= throughMs || ticks >= maxTicks) {
    const h = await heap();
    const s = await call('/sizes');
    const hold = await call('/hold');
    const cp = await heap();
    await call('/release');
    // The heap and the ArrayBuffers behind it (the old path's JSON bytes, the gzip bodies) with the peak held; a member's
    // text (at most two bytes a character) and its bytes are not caught by a collection between ticks, so are added.
    const cpPeak = cp.usedSize + (cp.backingStorageSize ?? 0) + 3 * hold.memberChars;
    if (h.usedSize > peaks.heap) { peaks.heap = h.usedSize; peaks.heapAt = new Date(t).toISOString(); }
    if (cpPeak > peaks.checkpoint) { peaks.checkpoint = cpPeak; peaks.checkpointAt = new Date(t).toISOString(); }
    appendFileSync(out, [new Date(t).toISOString(), ticks, mb(h.usedSize), mb(h.totalSize), mb(h.embedderHeapUsedSize), mb(h.backingStorageSize ?? 0), mb(cpPeak), hold.path,
      s.checkpointRaw, s.checkpointGz, s.stateBytes, s.deliveriesWaiting, s.deliveriesWaitingBytes, s.obsWindowBytes, s.tracks, s.fixes,
      s.tripUpdates, s.publishedPlans, s.pendingLearnedCells, s.learnedCells, s.forecastTruthBytes, s.forecastIssueBytes, s.forecastDailyRows,
      s.forecastDailyCells, s.obsCursors, s.obsCursorBytes, s.counterCells, quantile(windowWall, 0.5).toFixed(1), quantile(windowWall, 0.95).toFixed(1),
      windowWall.length, at + 1].join('\t') + '\n');
    console.error(`twin-memory-workerd ${new Date(t).toISOString()} tick ${ticks}: heap ${mb(h.usedSize)} MB (+${mb(h.backingStorageSize ?? 0)} buffers), checkpoint peak ${mb(cpPeak)} MB `
      + `(${hold.path}), checkpoint ${s.checkpointGz} B gz (${s.checkpointRaw} raw), wall median ${quantile(windowWall, 0.5).toFixed(0)} ms, ${Math.round((Date.now() - started) / 1000)} s`);
    windowWall = [];
  }
}

const breakdown = [];
if (args.includes('--breakdown')) {
  for (let step = 0; ; step++) {
    const before = (await heap()).usedSize;
    const label = await call(`/drop?step=${step}`);
    if (label === null) break;
    breakdown.push([label, +mb(before - (await heap()).usedSize)]);
  }
  breakdown.push(['left (code, harness, workerd)', +mb((await heap()).usedSize)]);
  for (const [label, size] of breakdown) console.error(`twin-memory-workerd breakdown ${label}: ${size} MB`);
}
const report = await call('/report');
const summary = {
  serviceDate, span: { from: new Date(first).toISOString(), through: new Date(Math.min(throughMs, first + ticks * TICK_MS)).toISOString() }, ticks,
  framesServed: at + 1, historyDown, wallSeconds: Math.round((Date.now() - started) / 1000),
  baselineMB: { code: +mb(codeHeap.usedSize), constructed: +mb(constructedHeap.usedSize), cold: coldHeap ? +mb(coldHeap.usedSize) : null },
  peaksMB: { heap: +mb(peaks.heap), heapAt: peaks.heapAt, checkpointPeak: +mb(peaks.checkpoint), checkpointAt: peaks.checkpointAt },
  assetsFetched, breakdownMB: breakdown, r2: report.r2, sent: report.sent, log: report.log.counts, stateSizeLines: report.log.stateSize, errors: report.log.errors,
};
if (option('--summary')) writeFileSync(option('--summary'), JSON.stringify(summary, null, 1));
console.error(`twin-memory-workerd done: ${ticks} ticks, peak heap ${summary.peaksMB.heap} MB at ${summary.peaksMB.heapAt}, checkpoint peak `
  + `${summary.peaksMB.checkpointPeak} MB at ${summary.peaksMB.checkpointAt}, ${summary.wallSeconds} s`);
ws.close();
await mf.dispose();
rmSync(dir, { recursive: true, force: true });
