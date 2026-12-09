// The driver of scripts/twin-memory.mjs, bundled with the Worker code it measures (see there).
//
// What runs is production's: TwinDO (worker/do/twin-do.ts) with its alarm, checkpoint, hourly flush, history
// deliveries and recording batches; its SQLite on node:sqlite (test/twin/sqlite-storage.ts); its release (network,
// trips, expect, crossings, observation timetable, dwell overrides, transit-release.json) fetched from ASSETS and
// verified exactly as deployed. What is faked: the ZET upstream (the day's frames, each two seconds after its
// header, as test/budget/day.workers.test.ts serves them), R2 (puts counted and dropped; nothing to restore from),
// MetricsDO and HistoryDO (acknowledge, or with --history-down fail), and the clock.
//
// The whole Worker script is in the bundle (worker/index.ts), so the code baseline counts what an isolate of the
// deployment loads, not only the twin's modules.
import { readFileSync, writeFileSync, appendFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { getHeapStatistics } from 'node:v8';
import worker from '../worker/index';
import { TwinDO } from '../worker/do/twin-do';
import { setTwinUpstreamForTest } from '../worker/twin/seams';
import { sqliteStorage } from '../test/twin/sqlite-storage';
import * as checkpointModule from '../worker/twin/checkpoint';

const TICK_MS = 10_000;
const AVAILABLE_AFTER_MS = 2_000;
const CRON_MS = 600_000;
const HOUR_MS = 3_600_000;
const SAMPLE_TICKS = 90;
const MB = 1024 * 1024;

/** Epoch ms of a Zagreb wall-clock hour on a civil date (hour may pass 24). */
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

/** The day's frames by header time, oldest first: [headerSec, absolute path]. Reads the sealed manifest (or the
 *  budget copy's frames.json) and lets it go before anything is measured. */
function dayFrames(corpus) {
  if (existsSync(join(corpus, 'frames.json'))) {
    const manifest = JSON.parse(readFileSync(join(corpus, 'manifest.json'), 'utf8'));
    const frames = JSON.parse(readFileSync(join(corpus, 'frames.json'), 'utf8')).map(([h, f]) => [h, join(corpus, f)]);
    return { serviceDate: manifest.serviceDate, frames };
  }
  const manifest = JSON.parse(readFileSync(join(corpus, 'manifest.json'), 'utf8'));
  const seen = new Set();
  const frames = [];
  for (const f of manifest.frames.filter((x) => x.accepted).sort((a, b) => a.headerSec - b.headerSec)) {
    if (seen.has(f.headerSec)) continue;
    seen.add(f.headerSec);
    frames.push([f.headerSec, join(corpus, 'objects', f.rawKey)]);
  }
  return { serviceDate: manifest.serviceDate, frames };
}

const median = (xs) => {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};
const quantile = (xs, q) => {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(q * s.length))];
};
const keys = (o) => (o ? Object.keys(o).length : 0);
const sumLengths = (o) => Object.values(o ?? {}).reduce((n, v) => n + (Array.isArray(v) ? v.length : 0), 0);
const mb = (n) => (n / MB).toFixed(2);

function heap() {
  globalThis.gc();
  globalThis.gc();
  const m = process.memoryUsage();
  const h = getHeapStatistics();
  return { heapUsed: m.heapUsed, heapTotal: m.heapTotal, external: m.external, arrayBuffers: m.arrayBuffers, rss: m.rss,
    usedHeapSize: h.used_heap_size, mallocedMemory: h.malloced_memory };
}

export async function runDay(options) {
  const { corpus, out, summary, hours, historyDown, maxTicks, nodeBaseline } = options;
  const codeBaseline = heap();

  // ---- the day and the fakes --------------------------------------------------------------
  const { serviceDate, frames } = dayFrames(corpus);
  const releaseDir = join(corpus, 'release');
  const [fromHour, toHour] = hours.split('-').map(Number);
  const fromMs = zagrebHourMs(serviceDate, fromHour);
  const throughMs = zagrebHourMs(serviceDate, toHour);

  const clock = { ms: 0 };
  const log = { counts: {}, stateSize: [], errors: [] };
  const realLog = console.log, realError = console.error;
  const capture = (line, error) => {
    const text = String(line);
    const m = /^\[vidikovac\] (\S+)(.*)$/.exec(text);
    const event = m ? m[1] : 'other';
    log.counts[event] = (log.counts[event] ?? 0) + 1;
    if (event === 'twin_state_size') log.stateSize.push(`${new Date(clock.ms).toISOString()}${m[2]}`);
    else if (error && log.errors.length < 50) log.errors.push(`${new Date(clock.ms).toISOString()} ${text.slice(0, 300)}`);
  };
  console.log = (line) => capture(line, false);
  console.error = (line) => capture(line, true);

  const release = new Map();
  for (const name of ['transit-release.json', 'zet-network.json', 'zet-trips.json', 'zet-expect.json', 'zet-crossings.json',
    'zet-observation-timetable.json', 'stop-dwell-overrides.json']) {
    if (existsSync(join(releaseDir, name))) release.set(name, join(releaseDir, name));
  }
  const assetBytes = [...release.values()].reduce((n, p) => n + readFileSync(p).byteLength, 0);
  const assetsFetched = {};
  const ASSETS = {
    fetch: async (input) => {
      const url = new URL(typeof input === 'string' ? input : input.url);
      const name = url.pathname.replace(/^\/data\//, '');
      const path = release.get(name);
      assetsFetched[name] = (assetsFetched[name] ?? 0) + 1;
      return path ? new Response(readFileSync(path)) : new Response('not found', { status: 404 });
    },
  };

  /** The last checkpoint's bytes, for a twin restored after --evict-at. */
  let keptCheckpoint = null;
  const r2 = { checkpoints: 0, checkpointGz: 0, checkpointRaw: 0, maxCheckpointGz: 0, maxCheckpointRaw: 0, recordings: 0, recordingBytes: 0 };
  const RECORDINGS = {
    put: async (key, body, putOptions) => {
      const bytes = body instanceof Uint8Array ? body : new Uint8Array(body);
      if (key.includes('checkpoint')) {
        r2.checkpoints++;
        r2.checkpointGz = bytes.byteLength;
        // The writer's own count of the raw JSON; before it gave one, ISIZE, the gzip trailer's uncompressed length
        // (one member then, so the whole JSON's).
        const stated = Number(putOptions?.customMetadata?.rawBytes);
        r2.checkpointRaw = Number.isFinite(stated) && stated > 0 ? stated
          : new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(bytes.byteLength - 4, true);
        r2.maxCheckpointGz = Math.max(r2.maxCheckpointGz, r2.checkpointGz);
        r2.maxCheckpointRaw = Math.max(r2.maxCheckpointRaw, r2.checkpointRaw);
        if (options.evictAt && key === checkpointModule.CHECKPOINT_KEY) keptCheckpoint = bytes;
      } else {
        r2.recordings++;
        r2.recordingBytes += bytes.byteLength;
      }
      return { key, size: bytes.byteLength };
    },
    get: async (key) => (key === checkpointModule.CHECKPOINT_KEY && keptCheckpoint
      ? { key, size: keptCheckpoint.byteLength, arrayBuffer: async () => new Uint8Array(keptCheckpoint).buffer } : null),
    head: async () => null,
    list: async () => ({ objects: [], truncated: false, delimitedPrefixes: [] }),
    delete: async () => undefined,
  };
  const sent = { deliveries: 0, deliveryFailures: 0, counterBatches: 0, counterRows: 0 };
  const namespace = (make) => ({ idFromName: (name) => ({ name, toString: () => name }), get: (id) => make(id.name) });
  const METRICS_DO = namespace(() => ({
    recordBatch: async (rows) => { sent.counterBatches++; sent.counterRows += rows.length; return { stored: rows.length, dropped: 0 }; },
    recordMany: async () => undefined,
  }));
  const HISTORY_DO = namespace(() => ({
    deliver: async () => {
      if (historyDown) { sent.deliveryFailures++; throw new Error('history down'); }
      sent.deliveries++;
      return { accepted: true, duplicate: false };
    },
  }));

  const storage = sqliteStorage();
  let alarmAt = null;
  storage.setAlarm = async (at) => { alarmAt = typeof at === 'number' ? at : at.getTime(); };
  storage.getAlarm = async () => alarmAt;
  storage.deleteAlarm = async () => { alarmAt = null; };
  const background = [];
  const ctx = {
    storage,
    // A Durable Object id is 64 hex characters (worker/twin/record.ts acquisitionBase checks it).
    id: { toString: () => 'f9'.padEnd(64, '0'), name: 'twin' },
    blockConcurrencyWhile: (fn) => { const p = Promise.resolve().then(fn); background.push(p); return p; },
    waitUntil: (p) => { background.push(Promise.resolve(p).catch(() => undefined)); },
  };
  const settle = async () => { while (background.length) await Promise.allSettled(background.splice(0)); };

  let at = -1;
  let current = null;
  setTwinUpstreamForTest(async (etag) => {
    if (!current) return new Response(null, { status: 304 });
    const tag = `"${current.headerSec}"`;
    if (etag === tag) return new Response(null, { status: 304 });
    return new Response(current.bytes, { status: 200, headers: { etag: tag, 'content-type': 'application/x-protobuf' } });
  });
  const advanceFrames = (nowMs) => {
    let next = at;
    while (next + 1 < frames.length && frames[next + 1][0] * 1000 + AVAILABLE_AFTER_MS <= nowMs) next++;
    if (next === at || next < 0) return;
    at = next;
    current = { headerSec: frames[at][0], bytes: new Uint8Array(readFileSync(frames[at][1])) };
  };

  const phase = (frames[0][0] * 1000 + AVAILABLE_AFTER_MS) % TICK_MS;
  const env = {
    APP_ENV: 'production', DEPLOYMENT_MODE: 'live', HISTORY_CANONICAL_FROM: '1970-01-01',
    ASSETS, RECORDINGS, METRICS_DO, HISTORY_DO,
    CF_VERSION_METADATA: { id: 'f9-twin-memory', tag: '', timestamp: '' },
    ZET_POLL_PHASE_MS: String(phase),
  };
  void worker;
  const harnessBaseline = heap();

  let twin = new TwinDO(ctx, env);
  twin.now = () => clock.ms;
  await settle();
  if (!twin.setAcquisition(true).on) throw new Error('memory: active replay is not configured');
  // --evict-at HH:MM (Zagreb, on the service date or, before 04:00, the next day): the object is evicted (its memory
  // gone, SQLite and the last checkpoint kept) and a fresh one carries on from the checkpoint, as after a reset.
  let evictMs = null;
  if (options.evictAt) {
    const [hh, mm] = options.evictAt.split(':').map(Number);
    evictMs = zagrebHourMs(serviceDate, hh < 4 ? hh + 24 : hh) + mm * 60_000;
  }
  let restoredHeap = null;

  // ---- what the twin holds ------------------------------------------------------------------
  const sizes = () => {
    const state = twin.state;
    const learnedCells = (a) => keys(a?.edges) + keys(a?.stops) + keys(a?.nodes) + keys(a?.nodePasses);
    const forecast = twin.forecast;
    let dailyCells = 0, dailyDirty = 0;
    for (const row of forecast.daily.values()) { dailyCells += row.cells.size; if (row.dirty) dailyDirty++; }
    const obs = twin.observation;
    let cursorBytes = 0;
    if (obs) for (const row of obs.cursors.values()) cursorBytes += row.body.length;
    const windowJson = obs?.window ? JSON.stringify(obs.window.toJSON()).length : 0;
    // The open window by kind: items and JSON bytes (cells/visits/coverage/expected).
    const kinds = { cells: [0, 0], visits: [0, 0], coverage: [0, 0], expected: [0, 0] };
    for (const part of obs?.window ? obs.window.toJSON().parts : []) {
      for (const kind of Object.keys(kinds)) { kinds[kind][0] += part[kind].length; kinds[kind][1] += JSON.stringify(part[kind]).length; }
    }
    const windowKinds = Object.entries(kinds).map(([k, [n, b]]) => `${k}:${n}/${b}`).join(' ');
    const pendingKeys = state ? state.pendingLearned : null;
    return {
      tracks: keys(state?.tracks),
      fixes: Object.values(state?.tracks ?? {}).reduce((n, t) => n + t.fixes.length, 0),
      tripUpdates: keys(state?.tripUpdates),
      publishedVehicles: keys(state?.published),
      publishedPlans: sumLengths(state?.published),
      learnedUpTo: keys(state?.learnedUpTo),
      pendingLearnedCells: learnedCells(pendingKeys),
      learnedCells: learnedCells(twin.learned),
      dwellRecentStops: keys(twin.dwellRecent),
      dwellRecentSamples: sumLengths(twin.dwellRecent),
      forecastTruth: forecast.truth.length,
      forecastTruthBytes: forecast.truth.reduce((n, t) => n + t.body.length, 0),
      forecastIssues: forecast.issues.size,
      forecastIssueBytes: [...forecast.issues.values()].reduce((n, t) => n + t.body.length, 0),
      forecastDailyRows: forecast.daily.size,
      forecastDailyDirty: dailyDirty,
      forecastDailyCells: dailyCells,
      obsCursors: obs?.cursors.size ?? 0,
      obsCursorBytes: cursorBytes,
      obsAliases: obs?.aliases.size ?? 0,
      obsWindowBytes: windowJson,
      obsWindowKinds: windowKinds,
      deliveriesWaiting: obs?.pendingDeliveries().length ?? 0,
      deliveriesWaitingBytes: obs?.unackedBytes() ?? 0,
      counterCells: twin.counters.cells.size,
      counterUnsent: twin.counters.unsent.length,
      recordingRecords: twin.recording.size,
      recordingBytes: twin.recording.bytes,
      stateBytes: twin.lastStateBytes,
    };
  };

  /** The heap at a checkpoint's peak. Before F9, writeCheckpoint held the snapshot (with the serialized fleet), the
   *  checkpoint's JSON, its bytes and their gzip at once: all four are held here. From F9 on (checkpointBody), the
   *  snapshot, the gzip members and the body they are joined into, plus one member's text (at most two bytes a
   *  character) and its bytes, which are allowed for rather than caught. */
  const { gzipSync, gunzipSync } = await import('node:zlib');
  const memberChars = checkpointModule.CHECKPOINT_MEMBER_CHARS ?? 0;
  const checkpointPeak = () => {
    const saved = twin.lastStateBytes;
    let snapshot = twin.snapshot();
    let peak;
    if (typeof checkpointModule.checkpointBody === 'function') {
      let { body } = checkpointModule.checkpointBody(snapshot);
      const h = heap();
      peak = { heapUsed: h.heapUsed + 2 * memberChars, arrayBuffers: h.arrayBuffers + memberChars + body.byteLength };
      body = null;
    } else {
      let json = JSON.stringify(snapshot);
      let bytes = Buffer.from(json);
      let gz = gzipSync(bytes);
      const h = heap();
      peak = { heapUsed: h.heapUsed, arrayBuffers: h.arrayBuffers };
      json = bytes = gz = null;
    }
    snapshot = null;
    twin.lastStateBytes = saved;
    return peak;
  };

  // ---- the day --------------------------------------------------------------------------------
  const columns = ['sim_utc', 'tick', 'heap_used_mb', 'heap_total_mb', 'array_buffers_mb', 'external_mb', 'rss_mb', 'heap_pre_gc_mb',
    'ckpt_peak_heap_mb', 'ckpt_peak_ab_mb', 'ckpt_raw_bytes', 'ckpt_gz_bytes', 'state_bytes', 'deliveries_waiting', 'deliveries_waiting_bytes',
    'obs_window_bytes', 'tracks', 'fixes', 'trip_updates', 'published_vehicles', 'published_plans', 'learned_up_to', 'pending_learned_cells',
    'learned_cells', 'dwell_recent_samples', 'forecast_truth', 'forecast_truth_bytes', 'forecast_issues', 'forecast_issue_bytes',
    'forecast_daily_rows', 'forecast_daily_dirty', 'forecast_daily_cells', 'obs_cursors', 'obs_cursor_bytes', 'obs_aliases', 'counter_cells',
    'counter_unsent', 'recording_records', 'cpu_ms_median', 'cpu_ms_p95', 'cpu_ms_max', 'wall_ms_median', 'ticks_in_window', 'frames_served',
    'obs_window_kinds'];
  writeFileSync(out, columns.join('\t') + '\n');

  const first = Math.ceil((fromMs - phase) / TICK_MS) * TICK_MS + phase;
  let ticks = 0, crons = 0, lastCron = Math.ceil(fromMs / CRON_MS) - 1;
  let windowCpu = [], windowWall = [];
  const allCpu = [];
  const peaks = { heapUsed: 0, heapUsedAt: null, checkpointPeakHeap: 0, checkpointPeakTotal: 0, checkpointPeakAt: null };
  let coldHeap = null;
  const started = Date.now();
  let verified = 0;
  /** --verify-checkpoint: the body checkpointBody builds is the snapshot's JSON exactly, on the real twin's snapshot.
   *  A function of its own, so nothing it held is still on the stack when the heap is measured. */
  const verifyCheckpoint = (t) => {
    const saved = twin.lastStateBytes;
    const snapshot = twin.snapshot();
    twin.lastStateBytes = saved;
    const text = new TextDecoder().decode(gunzipSync(checkpointModule.checkpointBody(snapshot).body));
    if (text !== JSON.stringify(snapshot)) throw new Error(`checkpoint body differs from JSON.stringify at ${new Date(t).toISOString()}`);
    verified++;
  };
  const sample = (t) => {
    if (options.verifyCheckpoint && typeof checkpointModule.checkpointBody === 'function') verifyCheckpoint(t);
    const pre = process.memoryUsage().heapUsed;
    const h = heap();
    const s = sizes();
    const cp = checkpointPeak();
    if (h.heapUsed > peaks.heapUsed) { peaks.heapUsed = h.heapUsed; peaks.heapUsedAt = new Date(t).toISOString(); }
    if (cp.heapUsed + cp.arrayBuffers > peaks.checkpointPeakTotal) {
      peaks.checkpointPeakTotal = cp.heapUsed + cp.arrayBuffers;
      peaks.checkpointPeakHeap = cp.heapUsed;
      peaks.checkpointPeakAt = new Date(t).toISOString();
    }
    const row = [new Date(t).toISOString(), ticks, mb(h.heapUsed), mb(h.heapTotal), mb(h.arrayBuffers), mb(h.external), mb(h.rss), mb(pre),
      mb(cp.heapUsed), mb(cp.arrayBuffers), r2.checkpointRaw, r2.checkpointGz, s.stateBytes, s.deliveriesWaiting, s.deliveriesWaitingBytes,
      s.obsWindowBytes, s.tracks, s.fixes, s.tripUpdates, s.publishedVehicles, s.publishedPlans, s.learnedUpTo, s.pendingLearnedCells,
      s.learnedCells, s.dwellRecentSamples, s.forecastTruth, s.forecastTruthBytes, s.forecastIssues, s.forecastIssueBytes,
      s.forecastDailyRows, s.forecastDailyDirty, s.forecastDailyCells, s.obsCursors, s.obsCursorBytes, s.obsAliases, s.counterCells,
      s.counterUnsent, s.recordingRecords, median(windowCpu).toFixed(1), quantile(windowCpu, 0.95).toFixed(1),
      Math.max(0, ...windowCpu).toFixed(1), median(windowWall).toFixed(1), windowCpu.length, at + 1, s.obsWindowKinds];
    appendFileSync(out, row.join('\t') + '\n');
    realError(`twin-memory ${new Date(t).toISOString()} tick ${ticks}: heap ${mb(h.heapUsed)} MB, checkpoint ${r2.checkpointGz} B gz `
      + `(${r2.checkpointRaw} raw), cpu median ${median(windowCpu).toFixed(0)} ms, wall ${Math.round((Date.now() - started) / 1000)} s`);
    windowCpu = [];
    windowWall = [];
  };

  for (let t = first; t < throughMs && ticks < maxTicks; t += TICK_MS) {
    clock.ms = t;
    advanceFrames(t);
    let restoring = false;
    if (evictMs !== null && t >= evictMs) {
      evictMs = null;
      restoring = true;
      const before = heap();
      twin = null;
      realError(`twin-memory evict at ${new Date(t).toISOString()}: heap ${mb(before.heapUsed)} MB before, ${mb(heap().heapUsed)} MB with the object gone`);
      twin = new TwinDO(ctx, env);
      twin.now = () => clock.ms;
      await settle();
    }
    const c0 = process.cpuUsage();
    const w0 = performance.now();
    const slot = Math.floor(t / CRON_MS);
    if (slot !== lastCron) {
      lastCron = slot;
      crons++;
      await twin.ensureRunning();
    }
    await twin.alarm();
    await settle();
    const wall = performance.now() - w0;
    const cpu = process.cpuUsage(c0);
    const cpuMs = (cpu.user + cpu.system) / 1000;
    ticks++;
    windowCpu.push(cpuMs);
    windowWall.push(wall);
    allCpu.push(cpuMs);
    if (restoring) {
      restoredHeap = { at: new Date(t).toISOString(), heap: heap(), cpuMs };
      realError(`twin-memory restored: heap ${mb(restoredHeap.heap.heapUsed)} MB after the first tick of the new object (cpu ${cpuMs.toFixed(0)} ms)`);
    }
    if (ticks === 1) {
      coldHeap = heap();
      realError(`twin-memory cold: heap ${mb(coldHeap.heapUsed)} MB after the first tick (release loaded)`);
    }
    if (ticks % SAMPLE_TICKS === 0) sample(t);
  }
  if (windowCpu.length) sample(clock.ms);

  // What each part of the twin holds at the end of the span: drop it, collect, and count what was freed. Destructive,
  // so last; the order goes from what nothing else references (the stores) to what everything does (the release).
  const breakdown = [];
  if (options.breakdown) {
    const drop = (label, fn) => {
      const before = heap().heapUsed;
      fn();
      breakdown.push([label, +mb(before - heap().heapUsed)]);
    };
    drop('forecast store (truth, issues, daily rows)', () => { twin.forecast = new twin.forecast.constructor(storage.sql); });
    drop('fleet state and payload', () => { twin.state = twin.savedState = twin.payload = twin.lastShape = twin.lastReport = null; });
    drop('learned aggregates', () => { for (const k of Object.keys(twin.learned)) twin.learned[k] = {}; });
    drop('dwell window', () => { for (const k of Object.keys(twin.dwellRecent)) delete twin.dwellRecent[k]; });
    drop('history store (cursors, open window, waiting deliveries)', () => {
      const o = twin.observation;
      if (o) { o.cursors.clear(); o.aliases.clear(); o.window = null; o.unacked = []; o.closedAt = []; o.bytes = []; }
    });
    drop('observation runtime (timetable, crossings, caches)', () => { if (twin.engine) twin.engine.transitObservation = null; twin.observation = null; });
    drop('engine', () => { twin.engine = null; });
    drop('trip index', () => { twin.index = null; });
    drop('network', () => { twin.net = null; });
    drop('expect', () => { twin.expect = null; });
    drop('counters and recording batch', () => { twin.counters = new twin.counters.constructor(); twin.recording = new twin.recording.constructor(); });
    breakdown.push(['left (code, harness, node)', +mb(heap().heapUsed)]);
    for (const [label, size] of breakdown) realError(`twin-memory breakdown ${label}: ${size} MB`);
  }
  console.log = realLog;
  console.error = realError;

  const hourly = [];
  for (let i = 0; i < allCpu.length; i += 360) {
    const slice = allCpu.slice(i, i + 360);
    hourly.push({ hour: new Date(first + i * TICK_MS).toISOString().slice(0, 13), median: +median(slice).toFixed(1), p95: +quantile(slice, 0.95).toFixed(1) });
  }
  const result = {
    serviceDate, span: { from: new Date(first).toISOString(), through: new Date(clock.ms).toISOString() }, ticks, crons, framesServed: at + 1,
    historyDown, evictAt: options.evictAt ?? null, checkpointsVerified: verified,
    restored: restoredHeap ? { at: restoredHeap.at, heapMB: +mb(restoredHeap.heap.heapUsed), cpuMs: +restoredHeap.cpuMs.toFixed(1) } : null,
    wallSeconds: Math.round((Date.now() - started) / 1000), maxOldSpace: process.execArgv.find((a) => a.startsWith('--max-old-space-size')) ?? null,
    baselineMB: { node: +mb(nodeBaseline.heapUsed), code: +mb(codeBaseline.heapUsed), harness: +mb(harnessBaseline.heapUsed), cold: coldHeap ? +mb(coldHeap.heapUsed) : null },
    releaseAssetBytes: assetBytes, assetsFetched,
    peaksMB: { heapUsed: +mb(peaks.heapUsed), heapUsedAt: peaks.heapUsedAt, checkpointPeakHeap: +mb(peaks.checkpointPeakHeap),
      checkpointPeakHeapPlusBuffers: +mb(peaks.checkpointPeakTotal), checkpointPeakAt: peaks.checkpointPeakAt },
    checkpoint: { writes: r2.checkpoints, maxGz: r2.maxCheckpointGz, maxRaw: r2.maxCheckpointRaw },
    recordings: { puts: r2.recordings, bytes: r2.recordingBytes },
    sent,
    cpuMs: { median: +median(allCpu).toFixed(1), p95: +quantile(allCpu, 0.95).toFixed(1), p99: +quantile(allCpu, 0.99).toFixed(1), max: +Math.max(...allCpu).toFixed(1), hourly },
    log: log.counts, stateSizeLines: log.stateSize, errors: log.errors, breakdownMB: breakdown,
  };
  if (summary) writeFileSync(summary, JSON.stringify(result, null, 1));
  realError(`twin-memory done: ${ticks} ticks, peak heap ${result.peaksMB.heapUsed} MB at ${result.peaksMB.heapUsedAt}, checkpoint peak `
    + `${result.peaksMB.checkpointPeakHeapPlusBuffers} MB, cpu median ${result.cpuMs.median} ms, ${result.wallSeconds} s`);
  return 0;
}
