// One recorded day (or a span of its hours) through every baseline Durable Object at once, on a fake clock:
// the twin reads the sealed day's frames every 10 s, its 15-minute deliveries go to the real HistoryDO, its
// hourly counters (and every other producer's) to the real MetricsDO, the ten-minute cron (worker/index.ts
// scheduled) pokes the twin, the catalogue and the last four history months, and every alarm the objects arm
// fires when the clock reaches it. A whole day then runs the next morning's history alarms, so the day's rollup,
// export and default report are counted once. Run by scripts/budget-day.mjs, which copies the day, sets BUDGET_DAY_DIR and
// BUDGET_DAY_SPEC (vitest.config.ts then binds the copy as BUDGET_CORPUS and its run directory as BUDGET_OUT),
// and prints the result against DAILY_CEILING and the Free limits. Without them this file is skipped.
//
// Counted per class, with the seams of the other budget tests:
// - rows written and read: every SQL cursor's rowsWritten and rowsRead (Cloudflare's own counters), plus 1 row
//   written for each setAlarm and deleteAlarm, plus 1 row per key of the storage KV API (the catalogue's);
// - Durable Object requests: every call into an object (alarm, RPC, cron poke);
// - R2 class A (put, list, multipart) and class B (get, head) on the buckets the object holds;
// - wall time of each call in workerd, as a proxy for GB-s (128 MB each): local, so not the platform's figure.
//
// What is stubbed: ZET (the corpus frames, as the golden harness serves them), the world (feed 000398, the sealed
// day's release, test/twin/golden-harness.ts), the twin's recording bucket (in memory, counted), and the
// catalogue's reference imports (answered as unchanged: the day's manifest writes are counted, chunk uploads not).

import { env, runInDurableObject } from 'cloudflare:test';
import { afterAll, describe, expect, it } from 'vitest';
import type { Env } from '../../worker/env';
import worker from '../../worker/index';
import { twinStub, type TwinDO } from '../../worker/do/twin-do';
import { historyStub, type HistoryDO } from '../../worker/do/history-do';
import { catalogueStub, type CatalogueDO } from '../../worker/do/catalogue-do';
import { metricsStub, zagrebDayHour } from '../../worker/metrics';
import type { MetricsBatchRow, MetricsDO } from '../../worker/metrics-do';
import type { HistoryDelivery } from '../../worker/twin/history-delivery';
import type { HourCounterRow } from '../../worker/twin/hour-counters';
import { setTwinRecordingBucketForTest, setTwinUpstreamForTest } from '../../worker/twin/seams';
import { setDeployedTransitReleaseForTest } from '../../worker/city/transit-release';
import type { CatalogueEntry } from '../../shared/city/types';
import type { ReferenceSource } from '../../worker/city/sources';
import { AVAILABLE_AFTER_MS, TICK_MS, clearSeams, clock, emptySinks, goldenEnv, goldenWorld, installSeams } from '../twin/golden-harness';

type Cls = 'twin' | 'history' | 'metrics' | 'catalogue';
const CLASSES: Cls[] = ['twin', 'history', 'metrics', 'catalogue'];
type Cursor = SqlStorageCursor<Record<string, SqlStorageValue>>;

/** What scripts/budget-day.mjs asks for. Instants are epoch ms; the twin runs [fromMs, throughMs), then only the
 *  other objects' alarms run through tailThroughMs (the day's rollup and export happen the next morning). */
interface Spec {
  label: string;
  fromMs: number;
  throughMs: number;
  tailThroughMs: number;
}

export interface ClassUse {
  doRequests: number;
  rowsWritten: number;
  rowsRead: number;
  sqlRowsWritten: number;
  alarmsSet: number;
  kvKeys: number;
  r2ClassA: number;
  r2ClassB: number;
  wallMs: number;
  lives: number;
  requests: Record<string, number>;
}

const BASE = env as unknown as Env & { BUDGET_DAY_SPEC?: string; BUDGET_CORPUS?: Fetcher; BUDGET_OUT?: Fetcher };
const SPEC: Spec | null = BASE.BUDGET_DAY_SPEC ? (JSON.parse(BASE.BUDGET_DAY_SPEC) as Spec) : null;
const CRON_MS = 600_000;
const HOUR_MS = 3_600_000;

const use = Object.fromEntries(CLASSES.map((c) => [c, {
  doRequests: 0, rowsWritten: 0, rowsRead: 0, sqlRowsWritten: 0, alarmsSet: 0, kvKeys: 0, r2ClassA: 0, r2ClassB: 0, wallMs: 0, lives: 0, requests: {},
} satisfies ClassUse])) as Record<Cls, ClassUse>;

// ---- counting seams ------------------------------------------------------------------

/** Cursors the object in hand opened; settled into its class after each call. */
const open: Cursor[] = [];
/** The armed alarm of every object, by `class:name`: it outlives an evicted instance, as the platform's does. */
const alarms = new Map<string, number | null>();
const patched = new WeakSet<object>();

function settle(cls: Cls): void {
  for (const cursor of open.splice(0)) {
    use[cls].rowsWritten += cursor.rowsWritten;
    use[cls].sqlRowsWritten += cursor.rowsWritten;
    use[cls].rowsRead += cursor.rowsRead;
  }
}

const CLASS_A = new Set(['put', 'list', 'createMultipartUpload', 'resumeMultipartUpload']);
const CLASS_B = new Set(['get', 'head']);

/** A bucket whose operations are counted against `cls`. */
function countingBucket(cls: Cls, bucket: R2Bucket): R2Bucket {
  return new Proxy(bucket, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver) as unknown;
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) => {
        if (CLASS_A.has(String(prop))) use[cls].r2ClassA++;
        if (CLASS_B.has(String(prop))) use[cls].r2ClassB++;
        return (value as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  });
}

/** The twin's recording bucket: counted, keeping only its checkpoint (a day of recording batches would not fit). */
function twinBucket(): R2Bucket {
  const kept = new Map<string, Uint8Array>();
  const bytesOf = async (value: unknown): Promise<Uint8Array> => {
    if (value instanceof Uint8Array) return value.slice();
    if (value instanceof ArrayBuffer) return new Uint8Array(value.slice(0));
    if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength));
    if (typeof value === 'string') return new TextEncoder().encode(value);
    if (value instanceof ReadableStream) return new Uint8Array(await new Response(value).arrayBuffer());
    return new Uint8Array(0);
  };
  const object = (key: string, bytes: Uint8Array) => ({
    key, size: bytes.byteLength, body: new Response(bytes).body,
    arrayBuffer: async () => bytes.slice().buffer, text: async () => new TextDecoder().decode(bytes),
    json: async () => JSON.parse(new TextDecoder().decode(bytes)) as unknown,
  });
  return {
    put: async (key: string, value: unknown) => {
      use.twin.r2ClassA++;
      use.twin.requests[key.includes('checkpoint') ? 'r2 put checkpoint' : 'r2 put recording'] = (use.twin.requests[key.includes('checkpoint') ? 'r2 put checkpoint' : 'r2 put recording'] ?? 0) + 1;
      const bytes = await bytesOf(value);
      if (key.includes('checkpoint')) kept.set(key, bytes);
      return { key, size: bytes.byteLength };
    },
    get: async (key: string) => {
      use.twin.r2ClassB++;
      const bytes = kept.get(key);
      return bytes ? object(key, bytes) : null;
    },
    head: async (key: string) => {
      use.twin.r2ClassB++;
      const bytes = kept.get(key);
      return bytes ? { key, size: bytes.byteLength } : null;
    },
    list: async () => {
      use.twin.r2ClassA++;
      return { objects: [], truncated: false, delimitedPrefixes: [] };
    },
    delete: async (key: string | string[]) => {
      for (const k of Array.isArray(key) ? key : [key]) kept.delete(k);
    },
  } as unknown as R2Bucket;
}

/** Calls other objects would make, held until the driver delivers them to the real objects. */
const outbox = {
  deliveries: [] as HistoryDelivery[],
  metrics: [] as { producer: Cls; rows: MetricsBatchRow[]; source?: string }[],
  pokes: [] as { cls: Cls; name: string }[],
};

/** MetricsDO as a producer sees it. The twin stamps its own rows; recordMetric stamps the real clock's hour, so
 *  other producers' rows are filed at the replay's hour instead. */
function metricsNamespace(producer: Cls): DurableObjectNamespace {
  const stub = {
    recordBatch: async (rows: HourCounterRow[] | MetricsBatchRow[], source?: string) => {
      const { day, hour } = zagrebDayHour(new Date(clock.ms));
      const copy = (rows as MetricsBatchRow[]).map((r) => (producer === 'twin' ? { ...r } : { ...r, day, hour }));
      outbox.metrics.push({ producer, rows: copy, source });
      return { stored: copy.length, dropped: 0 };
    },
  };
  return { idFromName: (name: string) => ({ name, toString: () => name }), get: () => stub } as unknown as DurableObjectNamespace;
}

const historyNamespace = {
  idFromName: (name: string) => ({ name, toString: () => name }),
  get: () => ({
    deliver: async (delivery: HistoryDelivery) => {
      outbox.deliveries.push(delivery);
      return { accepted: true, duplicate: false };
    },
  }),
} as unknown as DurableObjectNamespace;

/** The cron's view of the three namespaces it pokes. */
function pokeNamespace(cls: Cls): DurableObjectNamespace {
  return {
    idFromName: (name: string) => ({ name, toString: () => name }),
    get: (id: { name: string }) => ({
      ensureRunning: async () => {
        outbox.pokes.push({ cls, name: id.name });
        return { alarmMs: null, armed: false };
      },
    }),
  } as unknown as DurableObjectNamespace;
}

/** A reference import that finds the source unchanged since yesterday. */
function unchangedImport(source: ReferenceSource, _now: number, previous?: CatalogueEntry) {
  const entry = previous ?? ({ ...(source as unknown as Record<string, unknown>), status: 'live', chunks: [] } as unknown as CatalogueEntry);
  return Promise.resolve({ chunks: [] as { hash: string; body: string }[], entry });
}

const twinRecordings = twinBucket();
const sinks = emptySinks();

/** Installs the counting seams on an object the first time a life of it is called. */
function patch(cls: Cls, key: string, instance: object, ctx: DurableObjectState): void {
  const storage = ctx.storage;
  if (patched.has(storage)) return;
  patched.add(storage);
  use[cls].lives++;
  const sql = storage.sql;
  const exec = sql.exec.bind(sql);
  sql.exec = ((query: string, ...bindings: SqlStorageValue[]) => {
    const cursor = exec(query, ...bindings);
    open.push(cursor);
    return cursor;
  }) as typeof sql.exec;
  storage.setAlarm = (async (at: number | Date) => {
    alarms.set(key, typeof at === 'number' ? at : at.getTime());
    use[cls].alarmsSet++;
    use[cls].rowsWritten++;
  }) as typeof storage.setAlarm;
  storage.getAlarm = (async () => alarms.get(key) ?? null) as typeof storage.getAlarm;
  storage.deleteAlarm = (async () => {
    alarms.set(key, null);
    use[cls].rowsWritten++;
  }) as typeof storage.deleteAlarm;
  const keys = (k: unknown) => (Array.isArray(k) ? k.length : typeof k === 'object' && k !== null ? Object.keys(k).length : 1);
  const get = storage.get.bind(storage), put = storage.put.bind(storage), del = storage.delete.bind(storage), list = storage.list.bind(storage);
  storage.get = ((k: string | string[], ...rest: unknown[]) => {
    use[cls].rowsRead += keys(k);
    use[cls].kvKeys += keys(k);
    return (get as (...a: unknown[]) => unknown)(k, ...rest);
  }) as typeof storage.get;
  storage.put = ((k: string | Record<string, unknown>, ...rest: unknown[]) => {
    use[cls].rowsWritten += keys(k);
    use[cls].kvKeys += keys(k);
    return (put as (...a: unknown[]) => unknown)(k, ...rest);
  }) as typeof storage.put;
  storage.delete = ((k: string | string[], ...rest: unknown[]) => {
    use[cls].rowsWritten += keys(k);
    use[cls].kvKeys += keys(k);
    return (del as (...a: unknown[]) => unknown)(k, ...rest);
  }) as typeof storage.delete;
  storage.list = (async (...args: unknown[]) => {
    const out = await (list as (...a: unknown[]) => Promise<Map<string, unknown>>)(...args);
    use[cls].rowsRead += out.size;
    return out;
  }) as typeof storage.list;
  const self = instance as { env: Env; now?: () => number; clock?: () => number; importSource?: unknown };
  if (cls === 'twin') {
    self.env = { ...goldenEnv(self.env, sinks), RECORDINGS: twinRecordings, METRICS_DO: metricsNamespace('twin'), HISTORY_DO: historyNamespace } as Env;
    self.now = () => clock.ms;
  } else if (cls === 'history') {
    self.env = { ...self.env, METRICS_DO: metricsNamespace('history'), RECORDINGS: countingBucket('history', self.env.RECORDINGS!) } as Env;
    self.now = () => clock.ms;
  } else if (cls === 'metrics') {
    self.clock = () => clock.ms;
  } else {
    self.env = { ...self.env, METRICS_DO: metricsNamespace('catalogue'), MAPS: countingBucket('catalogue', self.env.MAPS!) } as Env;
    self.importSource = unchangedImport;
  }
}

/** One call into an object: one Durable Object request, its rows and its wall time. */
async function call<T, I>(cls: Cls, stub: unknown, key: string, kind: string,
  fn: (instance: I, ctx: DurableObjectState) => Promise<T>): Promise<T> {
  const started = Date.now();
  const out = await runInDurableObject(stub as DurableObjectStub, async (instance, ctx) => {
    patch(cls, key, instance as object, ctx);
    // The catalogue reads Date.now(); within its call the replay's clock stands in.
    const realNow = Date.now;
    if (cls === 'catalogue') Date.now = () => clock.ms;
    try {
      return await fn(instance as unknown as I, ctx);
    } finally {
      Date.now = realNow;
      settle(cls);
    }
  });
  use[cls].wallMs += Date.now() - started;
  use[cls].doRequests++;
  use[cls].requests[kind] = (use[cls].requests[kind] ?? 0) + 1;
  return out;
}

// ---- the replay ----------------------------------------------------------------------

interface FrameRef { headerSec: number; file: string }

async function corpusJson<T>(path: string): Promise<T> {
  const response = await BASE.BUDGET_CORPUS!.fetch(`http://corpus/${path}`);
  if (!response.ok) throw new Error(`budget-day: ${path}: ${response.status}`);
  return JSON.parse(new TextDecoder().decode(await response.arrayBuffer())) as T;
}

describe.skipIf(!SPEC)('a recorded day against the free-plan budget', () => {
  afterAll(() => clearSeams());

  it('replays the twin, history, metrics, catalogue and the cron on one clock and counts what each class uses', { timeout: 6 * 3_600_000 }, async () => {
    const spec = SPEC!;
    const started = Date.now();
    const frames = (await corpusJson<[number, string][]>('frames.json')).map(([headerSec, file]) => ({ headerSec, file }) satisfies FrameRef);
    expect(frames.length).toBeGreaterThan(0);

    // The world of the sealed day, and a lazy upstream: the newest frame two seconds after its header.
    installSeams([{ headerTs: frames[0].headerSec, bytes: new Uint8Array(0) }], sinks, '000398');
    const w = goldenWorld('000398');
    // The catalogue reads the deployed release's chunk list; the twin's world has none.
    setDeployedTransitReleaseForTest({ mode: 'release', release: { ...w.release, zet: { ...(w.release.zet ?? {}), chunks: [] } } as typeof w.release });
    setTwinRecordingBucketForTest(twinRecordings);
    let at = -1;
    let current: { headerSec: number; bytes: Uint8Array } | null = null;
    setTwinUpstreamForTest(async (etag) => {
      if (!current) return new Response(null, { status: 304 });
      const tag = `"${current.headerSec}"`;
      if (etag === tag) return new Response(null, { status: 304 });
      return new Response(current.bytes, { status: 200, headers: { etag: tag, 'content-type': 'application/x-protobuf' } });
    });
    const advanceFrames = async (nowMs: number) => {
      let next = at;
      while (next + 1 < frames.length && frames[next + 1].headerSec * 1000 + AVAILABLE_AFTER_MS <= nowMs) next++;
      if (next === at || next < 0) return;
      at = next;
      const response = await BASE.BUDGET_CORPUS!.fetch(`http://corpus/${frames[at].file}`);
      if (!response.ok) throw new Error(`budget-day: frame ${frames[at].file}: ${response.status}`);
      current = { headerSec: frames[at].headerSec, bytes: new Uint8Array(await response.arrayBuffer()) };
    };

    const twin = twinStub(BASE, 'budget-day-twin');
    const metrics = metricsStub(BASE);
    const catalogue = catalogueStub(BASE)!;
    const cronEnv = { ...BASE, TWIN_DO: pokeNamespace('twin'), CATALOGUE_DO: pokeNamespace('catalogue'), HISTORY_DO: pokeNamespace('history') } as Env;
    const stubs = new Map<string, () => DurableObjectStub<HistoryDO | MetricsDO | CatalogueDO>>([
      ['metrics:metrics', () => metrics], ['catalogue:catalogue', () => catalogue],
    ]);
    const historyKey = (month: string) => {
      const key = `history:${month}`;
      if (!stubs.has(key)) stubs.set(key, () => historyStub(BASE, month));
      return key;
    };

    const drainMetrics = async () => {
      for (const { producer, rows, source } of outbox.metrics.splice(0)) {
        await call('metrics', metrics, 'metrics:metrics', `recordBatch from ${producer}`, (i: MetricsDO) => i.recordBatch(rows, source));
      }
    };
    const drain = async () => {
      for (const d of outbox.deliveries.splice(0)) {
        const key = historyKey(d.month);
        await call('history', historyStub(BASE, d.month), key, 'deliver', (i: HistoryDO) => i.deliver(d));
      }
      for (const { cls, name } of outbox.pokes.splice(0)) {
        if (cls === 'twin') await call('twin', twin, 'twin', 'cron ensureRunning', (i: TwinDO) => i.ensureRunning());
        else if (cls === 'catalogue') await call('catalogue', catalogue, 'catalogue:catalogue', 'cron ensureRunning', (i: CatalogueDO) => i.ensureRunning());
        else {
          const month = name.replace(/^history:/, '');
          await call('history', historyStub(BASE, month), historyKey(month), 'cron ensureRunning', (i: HistoryDO) => i.ensureRunning());
        }
      }
      await drainMetrics();
    };
    /** Every alarm other than the twin's whose time has come, as the runtime fires them (re-armed ones included). */
    const fireDue = async (nowMs: number, only?: Cls) => {
      for (let turn = 0; turn < 100; turn++) {
        const due = [...alarms.entries()].filter(([key, ms]) => key !== 'twin' && ms !== null && ms <= nowMs && (!only || key.startsWith(`${only}:`)));
        if (!due.length) return;
        for (const [key] of due) {
          alarms.set(key, null);
          const [cls] = key.split(':') as [Cls];
          const stub = stubs.get(key)!();
          await call(cls, stub, key, 'alarm', (i: { alarm: () => Promise<void> }) => i.alarm());
        }
        await drain();
      }
      throw new Error('budget-day: alarms did not settle');
    };

    // The twin's tick grid: two seconds after a frame header, every ten seconds.
    const phase = (frames[0].headerSec * 1000 + AVAILABLE_AFTER_MS) % TICK_MS;
    const first = Math.ceil((spec.fromMs - phase) / TICK_MS) * TICK_MS + phase;
    // Model the operator's explicit activation before this already-active capture window, and count its cost.
    clock.ms = first - TICK_MS;
    expect(await call('twin', twin, 'twin', 'activate collector', async (i: TwinDO) => i.setAcquisition(true))).toEqual({ on: true });
    // Every cron slot that starts inside the span runs, the first one included.
    let ticks = 0, crons = 0, lastCron = Math.ceil(spec.fromMs / CRON_MS) - 1, lastLog = first;
    for (let t = first; t < spec.throughMs; t += TICK_MS) {
      clock.ms = t;
      const slot = Math.floor(t / CRON_MS);
      if (slot !== lastCron) {
        lastCron = slot;
        crons++;
        const controller = { scheduledTime: slot * CRON_MS, cron: '*/10 * * * *', noRetry: () => undefined } as ScheduledController;
        await worker.scheduled(controller, cronEnv);
        await drain();
      }
      await advanceFrames(t);
      alarms.set('twin', null);
      await call('twin', twin, 'twin', 'alarm', (i: TwinDO) => i.alarm());
      ticks++;
      await drain();
      await fireDue(t);
      if (t - lastLog >= HOUR_MS) {
        lastLog = t;
        console.log(`budget-day ${spec.label}: ${new Date(t).toISOString()} ticks=${ticks} twin.rowsWritten=${use.twin.rowsWritten} `
          + `history.rowsWritten=${use.history.rowsWritten} wall=${Math.round((Date.now() - started) / 1000)}s`);
      }
    }
    // The next morning: only the history months' own alarms (the day's last waits, rollup, export and default
    // report). Their 15-minute alarms of these hours are counted again (the replay's first hours had them too), so
    // the history figure errs high; the catalogue's next daily burst and the metrics belong to the next day.
    for (let t = spec.throughMs; t <= spec.tailThroughMs; t += 60_000) {
      clock.ms = t;
      await fireDue(t, 'history');
    }
    await drain();

    const result = {
      label: spec.label, fromMs: spec.fromMs, throughMs: spec.throughMs, tailThroughMs: spec.tailThroughMs,
      ticks, crons, framesServed: at + 1, wallSeconds: Math.round((Date.now() - started) / 1000), use,
      pendingAlarms: Object.fromEntries([...alarms.entries()].filter(([, ms]) => ms !== null).map(([k, ms]) => [k, new Date(ms!).toISOString()])),
    };
    console.log('BUDGET_DAY_RESULT ' + JSON.stringify(result));
    if (BASE.BUDGET_OUT) {
      const put = await BASE.BUDGET_OUT.fetch('http://out/result.json', { method: 'PUT', body: JSON.stringify(result, null, 1) });
      expect(put.ok, `writing result.json: ${put.status}`).toBe(true);
    }
    expect(ticks).toBeGreaterThan(0);
    expect(use.twin.rowsWritten).toBeGreaterThan(0);
  });
});
