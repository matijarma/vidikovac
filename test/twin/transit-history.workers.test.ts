import { env, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import type { Env } from '../../worker/env';
import { twinStub } from '../../worker/do/twin-do';
import type { HistoryDO } from '../../worker/do/history-do';
import {
  TransitHistoryStore,
  transitStreamKey,
  type TransitStoreOptions,
} from '../../worker/twin/transit-history-store';
import { HistoryStore, SegmentRow } from '../../worker/twin/history-archive';
import { HistoryOutbox } from '../../worker/twin/history-outbox';
import { HISTORY_BACKLOG_BATCHES, historyMonths, type HistoryBatch } from '../../worker/twin/history-batch';
import { createTransitObservationRuntime } from '../../worker/twin/transit-runtime';
import { buildTransitReport } from '../../worker/twin/transit-report';
import { durationCell, DAY_MS, HOUR_MS, historyCellKey } from '../../shared/motion/transit-history';
import { emptyState } from '../../worker/twin/state';
import { context, extract, lookupOf, report, START, stopContext } from '../motion/episode-fixture';
import type { TransitReportQuery } from '../../shared/statistika-v2';
import { TRANSIT_TABLE_SPECS } from '../../worker/twin/transit-schema';
import { newTrack } from '../../shared/motion/track';
import { createEngine, type Engine } from '../../worker/twin/engine';
import { corridorSpec, syntheticNetwork } from '../motion/synthetic-network';
import { corridorIndex } from './engine-fixture';
import { episodePlannerProviders } from '../../shared/motion/episode-learning';

const e = env as unknown as Env;
const twin = () => twinStub(e, `history-test-${crypto.randomUUID()}`);
const history = () =>
  e.HISTORY_DO!.get(e.HISTORY_DO!.idFromName(`history-test-${crypto.randomUUID()}`)) as DurableObjectStub<HistoryDO>;
const options: TransitStoreOptions = {
  learningVersion: 'restored',
  catalogueVersion: 'catalogue',
  learningEpoch: null,
};
const key = transitStreamKey('private-vehicle');
const reports = () => [
  report(0, 80),
  ...Array.from({ length: 5 }, (_, i) => report(10 + i * 10, 140)),
  report(60, 220),
];
const query = (fromMs = START, toMs = START + HOUR_MS): TransitReportQuery => ({
  fromMs,
  toMs,
  windows: [{ fromMs, toMs }],
  resolution: 'hour',
});
const names = { platform: (id: string) => id, crossing: (id: string) => id, approach: (id: string) => id };
const cell = () => durationCell(extract(reports())[0].episode, options)!;
const batch = (sequence = 1): HistoryBatch => ({
  version: 1,
  source: 'a'.repeat(64),
  sequence,
  month: '2026-11',
  cells: [cell()],
  visits: [],
  expected: [],
  coverage: [],
});

// S1-S5 are the independent Fable store reproductions, inverted for D2R.
describe('Twin extraction and isolated month archive', () => {
  it('persists pooled platform history and separate recent scopes through a cold SQL reader', async () => {
    await runInDurableObject(twin(), (_i, ctx) => {
      const configured = { ...options, learningVersion: '2/transit-episodes-v1', learningEpoch: {
        baselineEpoch: 2, method: 'transit-episodes-v1' as const, activatedAtMs: START, catalogueVersion: 'catalogue',
      } };
      const store = new TransitHistoryStore(ctx.storage, configured);
      ctx.storage.sql.exec("INSERT INTO meta VALUES ('learning:baseline:v1',?)", JSON.stringify({ epoch: 2, activatedAt: START }));
      for (let i = 0; i < 30; i++) {
        const c = stopContext({ routeId: i < 20 ? '3' : '7', direction: i < 20 ? 0 : 1 });
        const r = i < 20 ? [report(0, 80, c), report(10, 140, c), report(20, 220, c)]
          : [report(0, 80, c), report(10, 140, c), report(50, 140, c), report(60, 220, c)];
        store.consumeFrame([{ streamKey: transitStreamKey(`pool-${i}`), reports: r }], lookupOf([]), START + 60000);
      }
      const learning = new TransitHistoryStore(ctx.storage, configured).readLearning()!;
      expect(learning.cells).toEqual({});
      const provider = (routeId: string, direction: number, nowMs: number, experiment: 'q50-recent' | 'q75-history') =>
        episodePlannerProviders({ learning, nowMs, experiment, crossings: lookupOf([]),
          scope: { mode: 'tram', routeId, direction, compatibilityKey: () => 'physical-v1' },
          restoredDwell: { plannedSec: () => 999 }, restoredJunctions: { aheadOf: () => [] }, defaultDwell: { plannedSec: () => 20 } });
      expect(provider('3', 0, START + 60000, 'q50-recent').dwell.plannedSec('platform')).toBe(10);
      expect(provider('7', 1, START + 60000, 'q50-recent').dwell.plannedSec('platform')).toBe(50);
      expect(provider('9', 1, START + DAY_MS, 'q75-history').dwell.plannedSec('platform')).toBe(50);
    });
  });
  it('archives once across lost acknowledgements, retry and cold constructors', async () => {
    const outer = history(),
      id = outer.id.toString();
    await runInDurableObject(twin(), async (_instance, ctx) => {
      const h = e.HISTORY_DO!.get(e.HISTORY_DO!.idFromString(id)) as DurableObjectStub<HistoryDO>;
      const store = new TransitHistoryStore(ctx.storage, options),
        frames = [{ streamKey: key, reports: reports() }];
      expect(store.consumeFrame(frames, lookupOf(), START + 60000)).toEqual({ episodes: 1, acceptedReports: 7 });
      expect(
        new TransitHistoryStore(ctx.storage, options).consumeFrame(frames, lookupOf(), START + 65000).episodes,
      ).toBe(0);
      await store.outbox.flush(async (b) => {
        await h.ingest(b);
        throw new Error('lost ack');
      }, START + 60000);
      await store.outbox.flush((b) => h.ingest(b), START + 70000);
      const result = await h.read(query());
      expect(result.cells).toHaveLength(1);
      expect(result.cells[0]).toMatchObject({ samples: 1 });
      expect(
        ctx.storage.sql.exec("SELECT name FROM sqlite_master WHERE name LIKE 'transit_history_%'").toArray(),
      ).toEqual([]);
      for (const forbidden of ['private-vehicle', 'eventId', 'serviceSpellId', 'continuityId', 'tripId', 'vehicleId'])
        expect(JSON.stringify(result.cells)).not.toContain(forbidden);
    });
  });
  it.each(['witnessed', 'unwitnessed', 'missing'] as const)(
    'closes a layover on a path change and archives the %s exit in the source hour', async (exit) => {
      const id = history().id.toString();
      await runInDurableObject(twin(), async (_i, ctx) => {
        const h = e.HISTORY_DO!.get(e.HISTORY_DO!.idFromString(id)) as DurableObjectStub<HistoryDO>;
        const store = new TransitHistoryStore(ctx.storage, options);
        const loop = { ...lookupOf().traversalsOnPath(0)[0], terminal: true };
        const line = { ...loop, terminal: false, entryS: 390, stopLineS: 410, exitS: exit === 'witnessed' ? 450 : 415 };
        const onPath = (path: number) => lookupOf(path === 0 ? [loop] : exit === 'missing' ? [] : [line]);
        const lookup = {
          traversalsOnPath: (p: number) => onPath(p).traversalsOnPath(p),
          traversalAt: (p: number, s: number) => onPath(p).traversalAt(p, s),
          traversalsBetween: (p: number, a: number, b: number) => onPath(p).traversalsBetween(p, a, b),
        };
        const consume = (...fixes: ReturnType<typeof report>[]) =>
          store.consumeFrame([{ streamKey: key, reports: fixes }], lookup, fixes.at(-1)!.receivedAtMs).episodes;
        expect(consume(report(3540, 80), ...[3550, 3560, 3570, 3590].map(t => report(t, 170)))).toBe(0);
        expect(consume(report(3610, 510, context({ pathIdx: 1 })))).toBe(1);
        expect(store.readCheckpoint(key).checkpoint.pending).toHaveLength(0);
        expect(consume(report(3620, 170), report(3630, 220))).toBe(0);
        await store.outbox.flush((b) => h.ingest(b), START + 3_640_000);
        const result = await h.read(query(START, START + 2 * HOUR_MS));
        const witnessed = exit === 'witnessed';
        expect(result.cells).toHaveLength(1);
        expect(result.cells[0]).toMatchObject({
          classification: 'terminal-layover', samples: 1, counts: { censored: witnessed ? 0 : 1 },
          bucketStartMs: START + (witnessed ? HOUR_MS : 0),
          persistedThroughMs: START + (witnessed ? 3_610_000 : 3_590_000),
        });
      });
    },
  );
  it('S1 measures 60 seconds of silence after receipt and resumes a 45-second source gap', async () => {
    const outer = history(),
      id = outer.id.toString();
    await runInDurableObject(twin(), async (_i, ctx) => {
      const h = e.HISTORY_DO!.get(e.HISTORY_DO!.idFromString(id)) as DurableObjectStub<HistoryDO>;
      const store = new TransitHistoryStore(ctx.storage, options),
        fixes = [
          report(0, 80),
          report(10, 140),
          report(20, 140),
          report(65, 140),
          report(75, 140),
          report(85, 140),
          report(95, 220),
        ];
      let next = 0;
      for (let wall = 25000; wall <= 130000; wall += 10000) {
        const due = [];
        while (next < fixes.length && fixes[next].sourceAtMs - START + 25000 <= wall)
          due.push({ ...fixes[next++], receivedAtMs: START + wall });
        store.consumeFrame(due.length ? [{ streamKey: key, reports: due }] : [], lookupOf(), START + wall);
      }
      await store.outbox.flush((b) => h.ingest(b), START + 140000);
      expect((await h.read(query())).cells[0]).toMatchObject({
        samples: 1,
        counts: { censored: 0 },
        histogram: { unbounded: 0 },
      });
    });
  });
  it('suspends at 60 seconds, resumes within five minutes, then finalizes exactly once', async () => {
    const outer = history(),
      id = outer.id.toString();
    await runInDurableObject(twin(), async (_i, ctx) => {
      const h = e.HISTORY_DO!.get(e.HISTORY_DO!.idFromString(id)) as DurableObjectStub<HistoryDO>;
      const store = new TransitHistoryStore(ctx.storage, options);
      store.consumeFrame([{ streamKey: key, reports: reports().slice(0, 3) }], lookupOf(), START + 20000);
      expect(store.consumeFrame([], lookupOf(), START + 90000).episodes).toBe(0);
      expect(store.readCheckpoint(key).checkpoint.suspended).toBe(true);
      expect(
        store.consumeFrame(
          [{ streamKey: key, reports: [report(120, 140), report(130, 220)] }],
          lookupOf(),
          START + 130000,
        ).episodes,
      ).toBe(1);
      await store.outbox.flush((b) => h.ingest(b), START + 140000);
      expect((await h.read(query())).cells[0]).toMatchObject({ counts: { ambiguous: 1, censored: 0 } });
    });
  });
  it('final timeout closes only at the last source witness and inactivity deletes cursors', async () => {
    await runInDurableObject(twin(), (_i, ctx) => {
      const store = new TransitHistoryStore(ctx.storage, options);
      store.consumeFrame([{ streamKey: key, reports: reports().slice(0, 3) }], lookupOf(), START + 20000);
      expect(store.consumeFrame([], lookupOf(), START + 321000).episodes).toBe(1);
      expect(store.consumeFrame([], lookupOf(), START + 322000).episodes).toBe(0);
      store.prune(START + 2 * DAY_MS);
      expect(ctx.storage.sql.exec('SELECT * FROM transit_episode_checkpoint').toArray()).toEqual([]);
      expect(
        store.consumeFrame([{ streamKey: key, reports: reports() }], lookupOf(), START + 2 * DAY_MS).acceptedReports,
      ).toBe(0);
    });
  });
  it('S2 saves live state even when one context throws and counts the failure', async () => {
    await runInDurableObject(twin(), (_i, ctx) => {
      let saves = 0,
        failures = 0;
      const runtime = createTransitObservationRuntime(
        ctx.storage,
        options,
        lookupOf(),
        () => {
          throw new Error('broken adapter');
        },
        { failure: () => failures++ },
      );
      const state = emptyState(),
        track = newTrack('v', '3', 't', 'tram');
      track.fixes = [
        { x: 0, y: 0, lon: 16, lat: 45.8, atSec: START / 1000, arc: { key: 'p0', s: 140, atStop: false } },
      ];
      state.tracks.v = track;
      runtime.checkpoint(
        state,
        {
          headerTs: START / 1000,
          tripUpdates: [],
          vehicles: [{ vehicleId: 'v', tripId: 't', routeId: '3', lon: 16, lat: 45.8, atSec: START / 1000 }],
        },
        START,
        () => saves++,
      );
      expect(saves).toBe(1);
      expect(failures).toBe(1);
    });
  });
  it('isolates a malformed vehicle window while accepting the healthy vehicle', async () => {
    await runInDurableObject(twin(), (_i, ctx) => {
      const bad = stopContext();
      bad.platforms = [...bad.platforms, ...bad.platforms];
      const store = new TransitHistoryStore(ctx.storage, options);
      const result = store.consumeFrame(
        [
          { streamKey: key, reports: reports().map((r) => ({ ...r, context: bad })) },
          { streamKey: 'b'.repeat(64), reports: reports() },
        ],
        lookupOf(),
        START + 60000,
      );
      expect(result.episodes).toBe(1);
      expect(
        ctx.storage.sql
          .exec<{ value: string }>("SELECT value FROM transit_observation_meta WHERE key='measurement-failures'")
          .one().value,
      ).toBe('1');
    });
  });
  it('actual Twin advance publishes and saves when all episode measurement throws', async () => {
    await runInDurableObject(twin(), (instance, ctx) => {
      const net = syntheticNetwork(corridorSpec()),
        engine = createEngine(net, corridorIndex(net, [{ tripId: 't', pathId: '1_0' }]));
      engine.transitObservation = {
        learning: null,
        checkpoint() {
          throw new Error('all measurement broken');
        },
      };
      const live = instance as unknown as {
        engine: Engine;
        advance: (
          s: ReturnType<typeof emptyState>,
          f: null,
          n: number,
          r: Record<string, never>,
        ) => { stateBytes: number };
        payload: unknown;
      };
      live.engine = engine;
      const result = live.advance(emptyState(), null, START, {});
      expect(result.stateBytes).toBeGreaterThan(0);
      expect(live.payload).not.toBeNull();
      expect(ctx.storage.sql.exec('SELECT * FROM state').toArray().length).toBeGreaterThan(0);
    });
  });
  it('a changed A baseline stops teaching without stopping collection; planner reads are lazy', async () => {
    await runInDurableObject(twin(), (_i, ctx) => {
      const configured = {
        ...options,
        learningVersion: '2/transit-episodes-v1',
        learningEpoch: {
          baselineEpoch: 2,
          method: 'transit-episodes-v1' as const,
          activatedAtMs: START,
          catalogueVersion: 'catalogue',
        },
      };
      const store = new TransitHistoryStore(ctx.storage, configured);
      expect(store.readLearning()).toBeNull();
      ctx.storage.sql.exec(
        "INSERT INTO meta VALUES ('learning:baseline:v1',?)",
        JSON.stringify({ epoch: 2, activatedAt: START }),
      );
      store.consumeFrame([{ streamKey: key, reports: reports() }], lookupOf(), START + 60000);
      const learning = store.readLearning()!;
      expect(learning.cells).toEqual({});
      expect(learning.loadCell).toBeTypeOf('function');
      ctx.storage.sql.exec(
        "UPDATE meta SET value=? WHERE key='learning:baseline:v1'",
        JSON.stringify({ epoch: 3, activatedAt: START + 70000 }),
      );
      expect(() => store.consumeFrame([], lookupOf(), START + 80000)).not.toThrow();
      expect(store.readLearning()).toBeNull();
    });
  });
  it('S4 changes learning/catalogue provenance without splitting a compatible measurement cell', () => {
    const original = cell(),
      changed = { ...original, learningVersion: '3/new', catalogueVersion: 'submetre-redraw' };
    expect(historyCellKey(changed)).toBe(historyCellKey(original));
  });
  it('S5 outages cannot advance the source watermark; partly observed hours stay unknown', async () => {
    const h = history();
    await h.ingest({
      ...batch(),
      coverage: [{ fromMs: START, toMs: START + 60000, fresh: true, joined: true, sourceThroughMs: START + 40000 }],
    });
    await h.ingest({
      ...batch(2),
      cells: [],
      coverage: [
        { fromMs: START + 60000, toMs: START + 50 * 60000, fresh: false, joined: false, sourceThroughMs: null },
      ],
    });
    const data = await h.read(query()),
      result = buildTransitReport(data.cells, query(), START + HOUR_MS, data.collected, names);
    expect(result.collected.persistedThroughMs).toBe(START + 40000);
    expect(result.completeness.availableBuckets).toBe(0);
    expect(result.completeness.unknownBuckets).toBe(1);
    expect(result.rows[0].coverage).toMatchObject({ freshMs: 60000, joinedMs: 60000, unknownMs: HOUR_MS - 60000 });
  });
  it('counts dropped episodes and bounds the backlog while remote history fails', async () => {
    await runInDurableObject(twin(), async (_i, ctx) => {
      new TransitHistoryStore(ctx.storage, options);
      const outbox = new HistoryOutbox(ctx.storage.sql);
      for (let i = 0; i < HISTORY_BACKLOG_BATCHES + 10; i++) outbox.enqueue(batch(i + 1));
      expect(
        ctx.storage.sql
          .exec<{ n: number }>("SELECT count(*) AS n FROM transit_observation_meta WHERE key GLOB 'outbox:*'")
          .one().n,
      ).toBe(HISTORY_BACKLOG_BATCHES);
      expect(
        ctx.storage.sql
          .exec<{ value: string }>("SELECT value FROM transit_observation_meta WHERE key='history-dropped-episodes'")
          .one().value,
      ).toBe('10');
      let calls = 0;
      await outbox.flush(async () => {
        calls++;
        throw new Error('unavailable');
      }, START);
      await outbox.flush(async () => calls++, START + 1000);
      expect(calls).toBe(1);
    });
  });
  it('a stalled RPC cannot create more concurrent work or block local extraction', async () => {
    await runInDurableObject(twin(), async (_i, ctx) => {
      const store = new TransitHistoryStore(ctx.storage, options);
      store.outbox.enqueue(batch());
      let calls = 0,
        release!: () => void;
      const pending = new Promise<void>((r) => (release = r)),
        send = () => {
          calls++;
          return pending;
        };
      const a = store.outbox.flush(send, START),
        b = store.outbox.flush(send, START + 10000);
      expect(a).toBe(b);
      expect(calls).toBe(1);
      expect(store.consumeFrame([{ streamKey: key, reports: reports() }], lookupOf(), START + 60000).episodes).toBe(1);
      release();
      await a;
    });
  });
  it('persists a salt across construction and pins only the small profile tables', async () => {
    await runInDurableObject(twin(), (_i, ctx) => {
      const a = new TransitHistoryStore(ctx.storage, options),
        b = new TransitHistoryStore(ctx.storage, options);
      expect(a.salt).toBe(b.salt);
      expect(a.salt).toHaveLength(64);
      expect(transitStreamKey('v', a.salt)).not.toBe(transitStreamKey('v', 'another-deployment'));
      expect(TRANSIT_TABLE_SPECS.map((s) => s.name)).toEqual([
        'transit_episode_checkpoint',
        'transit_episode_learning',
        'transit_observation_meta',
      ]);
    });
  });
});

describe('HistoryDO', () => {
  it('deduplicates batches, rejects conflicting retries and wrong months', async () => {
    const h = history();
    expect(await h.ingest(batch())).toEqual({ duplicate: false });
    expect(await h.ingest(batch())).toEqual({ duplicate: true });
    // A different body under a used (source, sequence) is answered as a duplicate and never applied.
    expect(await h.ingest({ ...batch(), cells: [] })).toEqual({ duplicate: true });
    // A delivery is never thrown back at the twin: another month is refused.
    expect(await h.ingest({ ...batch(2), month: '2026-12' })).toEqual({ duplicate: false, rejected: 'refused' });
  });
  it('S3 reads a ninety-day selection one partition row per hour', async () => {
    await runInDurableObject(history(), (_i, ctx) => {
      const store = new HistoryStore(ctx.storage),
        q = { ...query(START, START + 90 * DAY_MS), platformId: 'wanted' };
      const base = durationCell(
        extract(
          [report(0, 80, stopContext()), report(10, 140, stopContext()), report(20, 220, stopContext())],
          lookupOf([]),
        )[0].episode,
        options,
      )!;
      ctx.storage.transactionSync(() => {
        for (let hour = 0; hour < 90 * 24; hour++) {
          const row = { ...base, bucketStartMs: START + hour * HOUR_MS, bucketEndMs: START + (hour + 1) * HOUR_MS };
          // 47 unrelated cells per hour (100,000 over the range) share the row and are never selected.
          const cells = [{ ...row, entityId: 'wanted' }, ...Array.from({ length: 47 }, (_, n) => ({ ...row, entityId: `other-${n}` }))];
          const body = new SegmentRow();
          body.set(row.routeId, { cells, coverage: [], source: null });
          ctx.storage.sql.exec('INSERT INTO "partition" VALUES (?,?)', row.bucketStartMs, body.encode().buffer as ArrayBuffer);
        }
      });
      const start = performance.now(),
        result = store.readCells(q);
      expect(result.cells).toHaveLength(1);
      expect(result.cells[0].observedBuckets).toHaveLength(2160);
      // One row per hour plus each day's end-of-range probe.
      expect(result.rowsRead).toBeLessThan(2160 + 2 * 91);
      expect(performance.now() - start).toBeLessThan(5000);
    });
  }, 30000);
  it('routes civil months correctly at Zagreb midnight and DST', () => {
    expect(historyMonths(Date.parse('2026-10-31T23:00:00Z'), Date.parse('2026-11-01T01:00:00Z'))).toEqual(['2026-11']);
    expect(historyMonths(Date.parse('2026-08-31T22:00:00Z'), Date.parse('2026-11-29T23:00:00Z'))).toEqual([
      '2026-09',
      '2026-10',
      '2026-11',
    ]);
  });
  it('exports a closed Zagreb day once using immutable conditional R2 writes', async () => {
    const h = history();
    await h.ingest(batch());
    const at = Date.parse('2026-11-25T12:00:00Z');
    expect(await h.exportDay('2026-11-23', at)).toBe(true);
    // R2 succeeded but the durable acknowledgement was lost: recompress and
    // verify the same immutable bytes before accepting the retry.
    await runInDurableObject(h, (_i, ctx) => {
      ctx.storage.sql.exec("UPDATE exports SET state='sealed' WHERE day='2026-11-23'");
    });
    expect(await h.exportDay('2026-11-23', at)).toBe(false);
    expect(await e.RECORDINGS!.head('private/history/2026-11-23.jsonl.gz')).not.toBeNull();
    // A late batch for the exported day is acknowledged (never retried) and nothing of it is kept.
    expect(await h.ingest(batch(2))).toEqual({ duplicate: false });
    expect((await h.read(query())).cells).toMatchObject([{ samples: 1 }]);
    await expect(Promise.resolve(h.exportDay('2026-11-25', at))).rejects.toThrow('not closed');
  });
  it('retains boarding bounds as actual passenger-wait kernel input and original expectations', async () => {
    const h = history(),
      ctx = stopContext(),
      visits = extract([report(0, 80, ctx), report(10, 140, ctx), report(20, 220, ctx)], lookupOf([]))
        .map((f) => ({ ...f.episode, expectedKey: 'original' }))
        .filter((v) => v.kind === 'stop');
    const scope = {
      platformId: 'platform',
      routeId: '3',
      direction: 0 as const,
      mode: 'tram' as const,
      proxy: 'arrival' as const,
    };
    await h.ingest({
      ...batch(),
      cells: [],
      visits,
      expected: [
        {
          key: 'original',
          scope,
          serviceSpellId: 'service',
          serviceDate: '2026-11-23',
          epoch: context().epoch,
          originalScheduledMs: START + 10000,
          eventId: null,
          eligibility: 'eligible',
          observedService: false,
          trustedActiveTripNoService: false,
          genericCanceled: true,
        },
      ],
    });
    await runInDurableObject(h, (_i, ctx) => {
      const store = new HistoryStore(ctx.storage);
      expect(store.finalizeHour(START, START + 4 * HOUR_MS)).toEqual({ added: 1, errors: 0, failures: [] });
      expect(store.finalizeHour(START, START + 4 * HOUR_MS)).toEqual({ added: 0, errors: 0, failures: [] });
      const c = store.readCells({ ...query(), platformId: 'platform' }).cells[0];
      expect(c.kind).toBe('passenger-wait');
      if (c.kind === 'passenger-wait') {
        expect(c.summary.whole.unknownMs).toBe(HOUR_MS);
        expect(c.summary.whole.meanUpperSec).toBeNull();
      }
    });
  });
  it('drains scheduled-hour jobs without observations or source coverage, preserving unknown exposure', async () => {
    const h = history();
    const scope = { platformId: 'platform', routeId: '3', direction: 0 as const, mode: 'tram' as const, proxy: 'arrival' as const };
    await h.ingest({ ...batch(), cells: [], expected: [0, 1].map((hour) => ({
      key: `unobserved-${hour}`, scope, serviceSpellId: 'service', serviceDate: '2026-11-23',
      epoch: context().epoch, originalScheduledMs: START + hour * HOUR_MS + 10_000,
      eventId: null, eligibility: 'eligible' as const, observedService: false,
      trustedActiveTripNoService: false, genericCanceled: false,
    })) });
    await runInDurableObject(h, (_i, ctx) => {
      const store = new HistoryStore(ctx.storage);
      // One delivery only: its hours are finalised by the six-hour fallback.
      expect(store.finalizeDue(START + 4 * HOUR_MS)).toMatchObject({ hours: 0, more: false });
      expect(store.finalizeDue(START + 7 * HOUR_MS)).toMatchObject({ hours: 2, more: false });
      expect(store.finalizeDue(START + 7 * HOUR_MS)).toMatchObject({ hours: 0, more: false });
      const cells = store.readCells({ ...query(START, START + 2 * HOUR_MS), platformId: 'platform' }).cells;
      expect(cells).toHaveLength(1); // the reader merges the two hourly cells
      for (const cell of cells) {
        expect(cell.kind).toBe('passenger-wait');
        if (cell.kind !== 'passenger-wait') throw new Error('wrong cell kind');
        expect(cell.observedBuckets).toHaveLength(2);
        expect(cell.summary.whole.unknownMs).toBe(2 * HOUR_MS);
        expect(cell.summary.whole.meanUpperSec).toBeNull();
        expect(cell.summary.whole.freshJoinedMs).toBe(0);
      }
    });
  });
});

it('rotates deployment pseudonyms while keeping the private source cursor', async () => {
  await runInDurableObject(twin(), (_i, ctx) => {
    const a = new TransitHistoryStore(ctx.storage, options, 'deployment-a'),
      old = a.streamKey('vehicle');
    a.consumeFrame([{ streamKey: old, reports: reports().slice(0, 3) }], lookupOf(), START + 20000);
    const b = new TransitHistoryStore(ctx.storage, options, 'deployment-b'),
      next = b.streamKey('vehicle');
    expect(next).not.toBe(old);
    expect(b.rootSalt).toBe(a.rootSalt);
    expect(b.readCheckpoint(next).checkpoint.cursorMs).toBe(START + 20000);
    expect(
      b.consumeFrame([{ streamKey: next, reports: reports().slice(0, 3) }], lookupOf(), START + 25000).acceptedReports,
    ).toBe(0);
    b.prune(START + 2 * DAY_MS);
    expect(
      ctx.storage.sql.exec("SELECT key FROM transit_observation_meta WHERE key GLOB 'cursoralias:*'").toArray(),
    ).toEqual([]);
  });
});
it('closed-day rollups retain exact DST hours and read one rollup row', async () => {
  const h = history(),
    start = Date.parse('2026-10-24T22:00:00Z');
  await h.ingest({ ...batch(), month: '2026-10',
    cells: Array.from({ length: 25 }, (_, i) => ({ ...cell(), bucketStartMs: start + i * HOUR_MS, bucketEndMs: start + (i + 1) * HOUR_MS })) });
  expect(await h.exportDay('2026-10-25', Date.parse('2026-10-27T00:00:00Z'))).toBe(true);
  await runInDurableObject(h, (_i, ctx) => {
    const result = new HistoryStore(ctx.storage).readCells({ ...query(start, start + 25 * HOUR_MS), crossingId: 'crossing' });
    expect(result.cells).toHaveLength(1);
    expect(result.cells[0].observedBuckets).toHaveLength(25);
    expect(result.rowsRead).toBeLessThan(5);
  });
});

it('the Worker reader fans out over the real month objects using the same query contract', async () => {
  const { historyStub } = await import('../../worker/do/history-do');
  const { readTransitHistory } = await import('../../worker/twin/history-reader');
  const from = Date.parse('2026-08-31T22:00:00Z'),
    to = Date.parse('2026-11-29T22:00:00Z');
  for (const [month, at] of [
    ['2026-09', Date.parse('2026-09-10T08:00:00Z')],
    ['2026-10', Date.parse('2026-10-10T08:00:00Z')],
    ['2026-11', Date.parse('2026-11-10T08:00:00Z')],
  ] as const) {
    await historyStub(e, month).ingest({
      ...batch(),
      month,
      cells: [{ ...cell(), bucketStartMs: at, bucketEndMs: at + HOUR_MS }],
    });
  }
  const result = await readTransitHistory(e, { ...query(from, to), crossingId: 'crossing' }, to);
  expect(result.rows).toHaveLength(1);
  expect(result.rows[0]).toMatchObject({ samples: 3 });
});

it('does not accept a conflicting existing immutable export', async () => {
  const h = history(),
    at = Date.parse('2026-11-25T12:00:00Z');
  await h.ingest(batch());
  await e.RECORDINGS!.put('private/history/2026-11-23.jsonl.gz', 'conflicting bytes');
  await expect(Promise.resolve(h.exportDay('2026-11-23', at))).rejects.toThrow('conflicting immutable export');
});

it('a tram without an actual source clock prevents complete route join exposure', async () => {
  await runInDurableObject(twin(), async (_i, ctx) => {
    const batches: HistoryBatch[] = [],
      tasks: Promise<void>[] = [];
    const runtime = createTransitObservationRuntime(ctx.storage, options, lookupOf(), () => context(), {
      send: async (batch) => {
        batches.push(batch);
      },
      background: (task) => tasks.push(task),
    });
    const state = emptyState();
    state.tracks.good = newTrack('good', '3', 'good-trip', 'tram');
    state.tracks.blind = newTrack('blind', '3', 'blind-trip', 'tram');
    for (const ms of [START, START + 10000]) {
      state.tracks.good.fixes = [
        { x: 0, y: 0, lon: 16, lat: 45.8, atSec: ms / 1000, arc: { key: 'p0', s: 80, atStop: false } },
      ];
      runtime.checkpoint(
        state,
        {
          headerTs: ms / 1000,
          tripUpdates: [],
          vehicles: [
            { vehicleId: 'good', tripId: 'good-trip', routeId: '3', lon: 16, lat: 45.8, atSec: ms / 1000 },
            { vehicleId: 'blind', tripId: 'blind-trip', routeId: '3', lon: 16, lat: 45.8, atSec: null },
          ],
        },
        ms,
        () => {},
      );
      await Promise.all(tasks.splice(0));
    }
    expect(batches.flatMap((b) => b.coverage).find((c) => c.routeId === '3')).toMatchObject({
      fresh: true,
      joined: false,
    });
  });
});

it('backfills expected opportunities without dropping batches, and resumes its cursor after restart', async () => {
  await runInDurableObject(twin(), async (_i, ctx) => {
    const store = new TransitHistoryStore(ctx.storage, { ...options, releaseId: 'release' });
    const expected = Array.from({ length: 1000 }, (_, n) => ({
      key: `expected-${n}`, scope: { mode: 'tram' as const, routeId: '3', direction: 0 as const,
        platformId: 'platform', proxy: 'arrival' as const }, serviceSpellId: 'service', serviceDate: '2026-11-23',
      epoch: context().epoch, originalScheduledMs: START + n, eventId: null, eligibility: 'eligible' as const,
      observedService: false, trustedActiveTripNoService: false, genericCanceled: false,
    }));
    for (let n = 0; n < 31; n++) store.outbox.enqueue({ ...batch(n + 1), source: store.salt });
    expect(store.commitExpectedWindow(expected, START + 60_000)).toBe(false);
    expect(store.expectedThrough()).toBeNull();
    expect(ctx.storage.sql.exec("SELECT key FROM transit_observation_meta WHERE key='history-dropped-batches'").toArray()).toEqual([]);
    for (let n = 0; n < 8; n++) await store.outbox.flush(async () => {}, START);
    expect(store.commitExpectedWindow(expected, START + 60_000)).toBe(true);
    const restored = new TransitHistoryStore(ctx.storage, { ...options, releaseId: 'release' });
    expect(restored.expectedThrough()).toBe(START + 60_000);
    const delivered: string[] = [];
    while (restored.outbox.pendingBatches()) await restored.outbox.flush(async batch => {
      delivered.push(...batch.expected.map(e => e.key));
    }, START);
    expect(delivered).toEqual(expected.map(e => e.key));
    expect(ctx.storage.sql.exec("SELECT key FROM transit_observation_meta WHERE key='history-dropped-batches'").toArray()).toEqual([]);
    const next = restored.transitionEpoch({ ...options, releaseId: 'next-release' });
    expect(next.expectedThrough()).toBeNull();
  });
});

it('a cold observation runtime continues the persisted minute window instead of replaying three hours', async () => {
  await runInDurableObject(twin(), (_i, ctx) => {
    new TransitHistoryStore(ctx.storage, options);
    const windows: number[][] = [];
    const runtime = () => createTransitObservationRuntime(ctx.storage, options, lookupOf(), () => null, {
      expected: (from, to) => { windows.push([from, to]); return []; },
    });
    runtime().checkpoint(emptyState(), null, START, () => {});
    runtime().checkpoint(emptyState(), null, START + 10_000, () => {});
    expect(windows).toEqual([[START - HOUR_MS, START - HOUR_MS + 60_000],
      [START - HOUR_MS + 60_000, START - HOUR_MS + 120_000]]);
  });
});
