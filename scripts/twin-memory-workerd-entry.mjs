// The Worker scripts/twin-memory-workerd.mjs runs in workerd: the real TwinDO (worker/do/twin-do.ts) and the whole
// Worker script beside it (worker/index.ts), so the isolate holds what a deployment's does. MemoryTwin changes only
// what the replay needs: the clock is the driver's, the alarm is recorded instead of armed (a 3 December clock would
// fire every alarm at once), and its siblings are fakes: R2 counts puts and keeps nothing, HistoryDO acknowledges (or
// with HISTORY_DOWN fails), MetricsDO takes every batch. The release comes through ASSETS, a service binding the
// driver answers from the sealed day's release directory, and is fetched and verified exactly as deployed.
import { Buffer } from 'node:buffer';
import { gzipSync } from 'node:zlib';
import worker from '../worker/index';
import { TwinDO } from '../worker/do/twin-do';
import { setTwinRecordingBucketForTest, setTwinUpstreamForTest } from '../worker/twin/seams';
import * as checkpointModule from '../worker/twin/checkpoint';

void worker;
let clockMs = 0;
let current = null;
setTwinUpstreamForTest(async (etag) => {
  if (!current) return new Response(null, { status: 304 });
  const tag = `"${current.headerSec}"`;
  if (etag === tag) return new Response(null, { status: 304 });
  return new Response(current.bytes, { status: 200, headers: { etag: tag, 'content-type': 'application/x-protobuf' } });
});

const r2 = { checkpoints: 0, checkpointGz: 0, checkpointRaw: 0, maxCheckpointGz: 0, maxCheckpointRaw: 0, recordings: 0, recordingBytes: 0 };
const bucket = {
  put: async (key, body, options) => {
    const bytes = body instanceof Uint8Array ? body : new Uint8Array(body);
    if (key.includes('checkpoint')) {
      r2.checkpoints++;
      r2.checkpointGz = bytes.byteLength;
      const stated = Number(options?.customMetadata?.rawBytes);
      r2.checkpointRaw = Number.isFinite(stated) && stated > 0 ? stated
        : new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(bytes.byteLength - 4, true);
      r2.maxCheckpointGz = Math.max(r2.maxCheckpointGz, r2.checkpointGz);
      r2.maxCheckpointRaw = Math.max(r2.maxCheckpointRaw, r2.checkpointRaw);
    } else {
      r2.recordings++;
      r2.recordingBytes += bytes.byteLength;
    }
    return { key, size: bytes.byteLength };
  },
  get: async () => null,
  head: async () => null,
  list: async () => ({ objects: [], truncated: false, delimitedPrefixes: [] }),
  delete: async () => undefined,
};
setTwinRecordingBucketForTest(bucket);

const sent = { deliveries: 0, deliveryFailures: 0, counterBatches: 0, counterRows: 0 };
const log = { counts: {}, stateSize: [], errors: [] };
const capture = (line, error) => {
  const text = String(line);
  const m = /^\[vidikovac\] (\S+)(.*)$/.exec(text);
  const event = m ? m[1] : 'other';
  log.counts[event] = (log.counts[event] ?? 0) + 1;
  if (event === 'twin_state_size') log.stateSize.push(`${new Date(clockMs).toISOString()}${m[2]}`);
  else if (error && log.errors.length < 50) log.errors.push(`${new Date(clockMs).toISOString()} ${text.slice(0, 300)}`);
};
console.log = (line) => capture(line, false);
console.error = (line) => capture(line, true);

const namespace = (make) => ({ idFromName: (name) => ({ name, toString: () => name }), get: (id) => make(id.name) });
const keys = (o) => (o ? Object.keys(o).length : 0);
const sumLengths = (o) => Object.values(o ?? {}).reduce((n, v) => n + (Array.isArray(v) ? v.length : 0), 0);
let held = null;

export class MemoryTwin extends TwinDO {
  constructor(ctx, env) {
    let alarmAt = null;
    ctx.storage.setAlarm = async (at) => { alarmAt = typeof at === 'number' ? at : at.getTime(); };
    ctx.storage.getAlarm = async () => alarmAt;
    ctx.storage.deleteAlarm = async () => { alarmAt = null; };
    const fixtureEnv = { ...env, APP_ENV: 'test' };
    super(ctx, fixtureEnv);
    this.env = {
      ...fixtureEnv,
      DEPLOYMENT_MODE: 'live',
      HISTORY_CANONICAL_FROM: '1970-01-01',
      RECORDINGS: bucket,
      METRICS_DO: namespace(() => ({
        recordBatch: async (rows) => { sent.counterBatches++; sent.counterRows += rows.length; return { stored: rows.length, dropped: 0 }; },
        recordMany: async () => undefined,
      })),
      HISTORY_DO: namespace(() => ({
        deliver: async () => {
          if (env.HISTORY_DOWN === '1') { sent.deliveryFailures++; throw new Error('history down'); }
          sent.deliveries++;
          return { accepted: true, duplicate: false };
        },
      })),
      CF_VERSION_METADATA: { id: 'f9-twin-memory', tag: '', timestamp: '' },
      ZET_POLL_PHASE_MS: env.POLL_PHASE_MS,
    };
    this.now = () => clockMs;
  }

  ping() {
    // The driver calls this once before its capture window; measure an explicitly active twin.
    if (!this.setAcquisition(true).on) throw new Error('memory: active replay is not configured');
    return 'ok';
  }

  async drive(t, headerSec, bytes, cron) {
    clockMs = t;
    if (bytes) current = { headerSec, bytes: new Uint8Array(bytes) };
    if (cron) await this.ensureRunning();
    await this.alarm();
    return null;
  }

  sizes() {
    const state = this.state;
    const learnedCells = (a) => keys(a?.edges) + keys(a?.stops) + keys(a?.nodes) + keys(a?.nodePasses);
    const forecast = this.forecast;
    let dailyCells = 0, dailyDirty = 0;
    for (const row of forecast.daily.values()) { dailyCells += row.cells.size; if (row.dirty) dailyDirty++; }
    const obs = this.observation;
    let cursorBytes = 0;
    if (obs) for (const row of obs.cursors.values()) cursorBytes += row.body.length;
    return {
      ...r2, ...sent,
      stateBytes: this.lastStateBytes,
      deliveriesWaiting: obs?.pendingDeliveries().length ?? 0,
      deliveriesWaitingBytes: obs?.unackedBytes() ?? 0,
      obsWindowBytes: obs?.window ? JSON.stringify(obs.window.toJSON()).length : 0,
      tracks: keys(state?.tracks),
      fixes: Object.values(state?.tracks ?? {}).reduce((n, t) => n + t.fixes.length, 0),
      tripUpdates: keys(state?.tripUpdates),
      publishedPlans: sumLengths(state?.published),
      pendingLearnedCells: learnedCells(state?.pendingLearned),
      learnedCells: learnedCells(this.learned),
      forecastTruthBytes: forecast.truth.reduce((n, t) => n + t.body.length, 0),
      forecastIssueBytes: [...forecast.issues.values()].reduce((n, t) => n + t.body.length, 0),
      forecastDailyRows: forecast.daily.size,
      forecastDailyCells: dailyCells,
      obsCursors: obs?.cursors.size ?? 0,
      obsCursorBytes: cursorBytes,
      counterCells: this.counters.cells.size,
    };
  }

  /** A checkpoint's peak, held until releaseCheckpoint: before F9 the snapshot, its JSON, the JSON's bytes and their
   *  gzip (writeCheckpoint held all four); from F9 on the snapshot and the body of gzip members (checkpointBody). */
  holdCheckpoint() {
    const saved = this.lastStateBytes;
    const snapshot = this.snapshot();
    this.lastStateBytes = saved;
    if (typeof checkpointModule.checkpointBody === 'function') {
      const { body } = checkpointModule.checkpointBody(snapshot);
      held = { snapshot, body };
      return { path: 'members', gz: body.byteLength, memberChars: checkpointModule.CHECKPOINT_MEMBER_CHARS };
    }
    const json = JSON.stringify(snapshot);
    const bytes = Buffer.from(json);
    held = { snapshot, json, bytes, gz: gzipSync(bytes) };
    return { path: 'whole', gz: held.gz.byteLength, memberChars: 0 };
  }

  releaseCheckpoint() {
    held = null;
    return null;
  }

  /** The breakdown's steps, in scripts/twin-memory-core.mjs's order; each drops one part of the twin. */
  dropPart(step) {
    const steps = [
      ['forecast store (truth, issues, daily rows)', () => { this.forecast = new this.forecast.constructor(this.ctx.storage.sql); }],
      ['fleet state and payload', () => { this.state = this.savedState = this.payload = this.lastShape = this.lastReport = null; }],
      ['learned aggregates', () => { for (const k of Object.keys(this.learned)) this.learned[k] = {}; }],
      ['dwell window', () => { for (const k of Object.keys(this.dwellRecent)) delete this.dwellRecent[k]; }],
      ['history store (cursors, open window, waiting deliveries)', () => {
        const o = this.observation;
        if (o) { o.cursors.clear(); o.aliases.clear(); o.window = null; o.unacked = []; o.closedAt = []; o.bytes = []; }
      }],
      ['observation runtime (timetable, crossings, caches)', () => { if (this.engine) this.engine.transitObservation = null; this.observation = null; }],
      ['engine', () => { this.engine = null; }],
      ['trip index', () => { this.index = null; }],
      ['network', () => { this.net = null; }],
      ['expect', () => { this.expect = null; }],
      ['counters and recording batch', () => { this.counters = new this.counters.constructor(); this.recording = new this.recording.constructor(); }],
    ];
    if (step >= steps.length) return null;
    steps[step][1]();
    return steps[step][0];
  }

  report() {
    return { r2, sent, log };
  }
}

const twin = (env) => env.TWIN.get(env.TWIN.idFromName('twin'));

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const q = (k) => url.searchParams.get(k);
    const json = (value) => Response.json(value);
    switch (url.pathname) {
      case '/nudge': return new Response('ok');
      case '/ping': return json(await twin(env).ping());
      case '/drive': {
        const body = request.method === 'POST' ? await request.arrayBuffer() : null;
        return json(await twin(env).drive(Number(q('t')), Number(q('h')), body, q('cron') === '1'));
      }
      case '/sizes': return json(await twin(env).sizes());
      case '/hold': return json(await twin(env).holdCheckpoint());
      case '/release': return json(await twin(env).releaseCheckpoint());
      case '/drop': return json(await twin(env).dropPart(Number(q('step'))));
      case '/report': return json(await twin(env).report());
      default: return new Response('not found', { status: 404 });
    }
  },
};
