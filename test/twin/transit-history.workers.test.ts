import { env, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import type { Env } from '../../worker/env';
import { twinStub } from '../../worker/do/twin-do';
import type { HistoryDO } from '../../worker/do/history-do';
import {
  TransitHistoryStore,
  transitStreamKey,
  type ObservationSalts,
  type TransitStoreOptions,
} from '../../worker/twin/transit-history-store';
import { HistoryArchive } from '../../worker/twin/history-archive';
import { historyMonths, type HistoryBatch, type HistoryCoverage } from '../../worker/twin/history-batch';
import {
  HISTORY_DELIVERY_MS,
  HISTORY_UNACKED_CAP,
  type HistoryDelivery,
  type HistoryDeliveryAck,
} from '../../worker/twin/history-delivery';
import { deliveryWindowOf } from '../../worker/twin/delivery';
import { createTransitObservationRuntime } from '../../worker/twin/transit-runtime';
import { buildTransitReport } from '../../worker/twin/transit-report';
import { durationCell, DAY_MS, HOUR_MS, historyCellKey } from '../../shared/motion/transit-history';
import { emptyEpisodeCheckpoint, type EpisodeCheckpoint } from '../../shared/motion/episodes';
import { emptyState } from '../../worker/twin/state';
import { context, extract, lookupOf, report, START, stopContext } from '../motion/episode-fixture';
import type { TransitReportQuery } from '../../shared/statistika-v2';
import { newTrack } from '../../shared/motion/track';
import { createEngine, type Engine } from '../../worker/twin/engine';
import { corridorSpec, syntheticNetwork } from '../motion/synthetic-network';
import { corridorIndex } from './engine-fixture';

const e = env as unknown as Env;
const twin = () => twinStub(e, `history-test-${crypto.randomUUID()}`);
const history = () =>
  e.HISTORY_DO!.get(e.HISTORY_DO!.idFromName(`history-test-${crypto.randomUUID()}`)) as DurableObjectStub<HistoryDO>;
const options: TransitStoreOptions = {
  learningVersion: 'restored',
  catalogueVersion: 'catalogue',
  learningEpoch: null,
};
const ROOT_SALT = 'c'.repeat(64);
const salts = (salt = 'd'.repeat(64)): ObservationSalts => ({ rootSalt: ROOT_SALT, salt });
const key = transitStreamKey('private-vehicle');
const WINDOW = HISTORY_DELIVERY_MS;
const reports = (offsetSec = 0) => [
  report(offsetSec, 80),
  ...Array.from({ length: 5 }, (_, i) => report(offsetSec + 10 + i * 10, 140)),
  report(offsetSec + 60, 220),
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
const ack: HistoryDeliveryAck = { accepted: true, duplicate: false };
/** Some coverage, so the window it falls in is not empty. */
const slice = (fromMs: number): HistoryCoverage => ({
  fromMs,
  toMs: fromMs + 10_000,
  fresh: true,
  joined: true,
  sourceThroughMs: fromMs + 10_000,
});

/** A fresh life of the store: its checkpointed JSON read back, as the twin restores it. */
const restart = (store: TransitHistoryStore, s = salts()) =>
  TransitHistoryStore.fromJSON(JSON.parse(JSON.stringify(store.toJSON())), s);
/** One stream's extraction cursor as the store holds it (empty when there is none). */
const checkpointOf = (store: TransitHistoryStore, stream: string): EpisodeCheckpoint => {
  const row = new Map(store.toJSON().cursors).get(stream);
  return row ? (JSON.parse(row.body) as { checkpoint: EpisodeCheckpoint }).checkpoint : emptyEpisodeCheckpoint();
};
/** The current history object accepts version-1 batches; a delivery's fields are a superset. */
const deliverTo =
  (h: DurableObjectStub<HistoryDO>) =>
  async (delivery: HistoryDelivery): Promise<HistoryDeliveryAck> => {
    const result = await h.ingest({ ...delivery, version: 1 });
    return { accepted: !result.duplicate, duplicate: result.duplicate };
  };
/** Closes every window before `atMs` and hands what waits to the history object. */
async function deliverAll(store: TransitHistoryStore, h: DurableObjectStub<HistoryDO>, atMs: number) {
  store.beginTick(atMs);
  await store.sendPending(deliverTo(h), atMs);
  expect(store.pendingDeliveries()).toHaveLength(0);
}

// S1-S5 are the independent Fable store reproductions, inverted for D2R.
describe('Twin extraction and isolated month archive', () => {
  it('archives once across lost acknowledgements, retry and cold constructors', async () => {
    const h = history();
    const store = new TransitHistoryStore(options, salts()),
      frames = [{ streamKey: key, reports: reports() }];
    expect(store.consumeFrame(frames, lookupOf(), START + 60000)).toEqual({ episodes: 1, acceptedReports: 7 });
    const cold = restart(store);
    expect(cold.consumeFrame(frames, lookupOf(), START + 65000).episodes).toBe(0);
    cold.beginTick(START + WINDOW);
    await cold.sendPending(async (d) => {
      await deliverTo(h)(d);
      throw new Error('lost ack');
    }, START + WINDOW);
    expect(cold.pendingDeliveries()).toHaveLength(1);
    await cold.sendPending(deliverTo(h), START + WINDOW + 10000);
    expect(cold.pendingDeliveries()).toHaveLength(0);
    const result = await h.read(query());
    expect(result.cells).toHaveLength(1);
    expect(result.cells[0]).toMatchObject({ samples: 1 });
    await runInDurableObject(twin(), (_instance, ctx) => {
      expect(
        ctx.storage.sql.exec("SELECT name FROM sqlite_master WHERE name LIKE 'transit_history_%'").toArray(),
      ).toEqual([]);
    });
    for (const forbidden of ['private-vehicle', 'eventId', 'serviceSpellId', 'continuityId', 'tripId', 'vehicleId'])
      expect(JSON.stringify(result.cells)).not.toContain(forbidden);
  });
  it.each(['witnessed', 'unwitnessed', 'missing'] as const)(
    'closes a layover on a path change and archives the %s exit in the source hour', async (exit) => {
      const h = history();
      const store = new TransitHistoryStore(options, salts());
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
      expect(checkpointOf(store, key).pending).toHaveLength(0);
      expect(consume(report(3620, 170), report(3630, 220))).toBe(0);
      await deliverAll(store, h, START + 2 * HOUR_MS);
      const result = await h.read(query(START, START + 2 * HOUR_MS));
      const witnessed = exit === 'witnessed';
      expect(result.cells).toHaveLength(1);
      expect(result.cells[0]).toMatchObject({
        classification: 'terminal-layover', samples: 1, counts: { censored: witnessed ? 0 : 1 },
        bucketStartMs: START + (witnessed ? HOUR_MS : 0),
        persistedThroughMs: START + (witnessed ? 3_610_000 : 3_590_000),
      });
    },
  );
  it('S1 measures 60 seconds of silence after receipt and resumes a 45-second source gap', async () => {
    const h = history();
    const store = new TransitHistoryStore(options, salts()),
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
    await deliverAll(store, h, START + WINDOW);
    expect((await h.read(query())).cells[0]).toMatchObject({
      samples: 1,
      counts: { censored: 0 },
      histogram: { unbounded: 0 },
    });
  });
  it('suspends at 60 seconds, resumes within five minutes, then finalizes exactly once', async () => {
    const h = history();
    const store = new TransitHistoryStore(options, salts());
    store.consumeFrame([{ streamKey: key, reports: reports().slice(0, 3) }], lookupOf(), START + 20000);
    expect(store.consumeFrame([], lookupOf(), START + 90000).episodes).toBe(0);
    expect(checkpointOf(store, key).suspended).toBe(true);
    expect(
      store.consumeFrame(
        [{ streamKey: key, reports: [report(120, 140), report(130, 220)] }],
        lookupOf(),
        START + 130000,
      ).episodes,
    ).toBe(1);
    await deliverAll(store, h, START + WINDOW);
    expect((await h.read(query())).cells[0]).toMatchObject({ counts: { ambiguous: 1, censored: 0 } });
  });
  it('final timeout closes only at the last source witness and inactivity deletes cursors', () => {
    const store = new TransitHistoryStore(options, salts());
    store.consumeFrame([{ streamKey: key, reports: reports().slice(0, 3) }], lookupOf(), START + 20000);
    expect(store.consumeFrame([], lookupOf(), START + 321000).episodes).toBe(1);
    expect(store.consumeFrame([], lookupOf(), START + 322000).episodes).toBe(0);
    store.prune(START + 2 * DAY_MS);
    expect(store.toJSON().cursors).toEqual([]);
    expect(
      store.consumeFrame([{ streamKey: key, reports: reports() }], lookupOf(), START + 2 * DAY_MS).acceptedReports,
    ).toBe(0);
  });
  it('S2 saves live state even when one context throws and counts the failure', () => {
    let saves = 0,
      failures = 0;
    const runtime = createTransitObservationRuntime(
      new TransitHistoryStore(options, salts()),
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
  it('isolates a malformed vehicle window while accepting the healthy vehicle', () => {
    const bad = stopContext();
    bad.platforms = [...bad.platforms, ...bad.platforms];
    const store = new TransitHistoryStore(options, salts());
    const result = store.consumeFrame(
      [
        { streamKey: key, reports: reports().map((r) => ({ ...r, context: bad })) },
        { streamKey: 'b'.repeat(64), reports: reports() },
      ],
      lookupOf(),
      START + 60000,
    );
    expect(result.episodes).toBe(1);
    expect(store.counter('measurement-failures')).toBe(1);
  });
  it('actual Twin advance publishes and saves when all episode measurement throws', async () => {
    await runInDurableObject(twin(), (instance) => {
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
        ) => { state: ReturnType<typeof emptyState> };
        payload: unknown;
        state: unknown;
        snapshot: () => { state: string | null };
      };
      live.engine = engine;
      const result = live.advance(emptyState(), null, START, {});
      expect(live.payload).not.toBeNull();
      // The advanced fleet is what the twin holds and what its next checkpoint saves.
      expect(live.state).toBe(result.state);
      expect(live.snapshot().state?.length).toBeGreaterThan(0);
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
  it('counts dropped deliveries and bounds the backlog while remote history fails', async () => {
    const store = new TransitHistoryStore(options, salts()),
      dropped: string[] = [];
    store.onDropped = (month) => dropped.push(month);
    // One episode in each of HISTORY_UNACKED_CAP + 10 windows, never acknowledged.
    for (let i = 0; i < HISTORY_UNACKED_CAP + 10; i++) {
      const offsetSec = (i * WINDOW) / 1000;
      store.consumeFrame(
        [{ streamKey: transitStreamKey(`backlog-${i}`), reports: reports(offsetSec) }],
        lookupOf(),
        START + (offsetSec + 60) * 1000,
      );
    }
    store.beginTick(START + (HISTORY_UNACKED_CAP + 10) * WINDOW);
    expect(store.pendingDeliveries()).toHaveLength(HISTORY_UNACKED_CAP);
    expect(store.pendingDeliveries()[0].sequence).toBe(deliveryWindowOf(START) + 10);
    expect(store.pendingDeliveries().every((d) => d.cells.length === 1)).toBe(true);
    expect(store.counter('history-dropped-deliveries')).toBe(10);
    expect(dropped).toEqual(Array.from({ length: 10 }, () => '2026-11'));
    let calls = 0;
    const now = START + (HISTORY_UNACKED_CAP + 10) * WINDOW;
    await store.sendPending(async () => {
      calls++;
      throw new Error('unavailable');
    }, now);
    await store.sendPending(async () => {
      calls++;
      return ack;
    }, now + 1000);
    expect(calls).toBe(1);
    expect(store.pendingDeliveries()).toHaveLength(HISTORY_UNACKED_CAP);
    expect(store.counter('history-delivery-failures')).toBe(1);
  });
  it('a stalled RPC cannot create more concurrent work or block local extraction', async () => {
    const store = new TransitHistoryStore(options, salts());
    store.consumeFrame([], lookupOf(), START - WINDOW + 20000, [slice(START - WINDOW)]);
    store.beginTick(START);
    expect(store.pendingDeliveries()).toHaveLength(1);
    let calls = 0,
      release!: (ack: HistoryDeliveryAck) => void;
    const pending = new Promise<HistoryDeliveryAck>((r) => (release = r)),
      send = () => {
        calls++;
        return pending;
      };
    const a = store.sendPending(send, START),
      b = store.sendPending(send, START + 10000);
    expect(a).toBe(b);
    expect(calls).toBe(1);
    expect(store.consumeFrame([{ streamKey: key, reports: reports() }], lookupOf(), START + 60000).episodes).toBe(1);
    release(ack);
    await a;
    expect(calls).toBe(1);
    expect(store.pendingDeliveries()).toHaveLength(0);
  });
  it('keeps the processing salts across lives and no episode tables in SQLite', async () => {
    const stub = twin();
    const read = () =>
      runInDurableObject(stub, (instance) =>
        (instance as unknown as { observationSalts: () => ObservationSalts }).observationSalts(),
      );
    const a = await read();
    await runInDurableObject(stub, (instance) => instance.forgetForTest());
    const b = await read();
    expect(b).toEqual(a);
    expect(a.salt).toMatch(/^[0-9a-f]{64}$/);
    expect(a.rootSalt).toMatch(/^[0-9a-f]{64}$/);
    expect(transitStreamKey('v', a.salt)).not.toBe(transitStreamKey('v', 'another-deployment'));
    await runInDurableObject(stub, (_instance, ctx) => {
      expect(
        ctx.storage.sql.exec("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'transit_%'").toArray(),
      ).toEqual([]);
    });
  });
});

describe('HistoryDO', () => {
  it('deduplicates batches, rejects conflicting retries and wrong months', async () => {
    const h = history();
    expect(await h.ingest(batch())).toEqual({ duplicate: false });
    expect(await h.ingest(batch())).toEqual({ duplicate: true });
    await expect(Promise.resolve(h.ingest({ ...batch(), cells: [] }))).rejects.toThrow('conflicting');
    await expect(Promise.resolve(h.ingest({ ...batch(2), month: '2026-12' }))).rejects.toThrow('wrong shard');
  });
  it('S3 indexes a ninety-day selection without scanning unrelated cells', async () => {
    await runInDurableObject(history(), (_i, ctx) => {
      const archive = new HistoryArchive(ctx.storage),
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
          archive.add({ ...row, entityId: 'wanted' } as typeof base);
          // 100001 unrelated rows reproduce the rejected whole-range scan.
          for (let n = 0; n < 47; n++)
            ctx.storage.sql.exec(
              'INSERT INTO history_cells VALUES (?,?,?,?,?,?,?,?,?,?)',
              `other-${n}`,
              row.bucketStartMs,
              '2026-11-23',
              'stop-dwell',
              `other-${n}`,
              '3',
              0,
              'tram',
              '',
              '{}',
            );
        }
      });
      const start = performance.now(),
        result = archive.readCells(q);
      expect(result.cells).toHaveLength(1);
      expect(result.cells[0].observedBuckets).toHaveLength(2160);
      expect(result.rowsRead).toBeLessThan(10000);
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
      ctx.storage.sql.exec("UPDATE history_exports SET state='sealed' WHERE day='2026-11-23'");
    });
    expect(await h.exportDay('2026-11-23', at)).toBe(false);
    expect(await e.RECORDINGS!.head('private/history/2026-11-23.jsonl.gz')).not.toBeNull();
    expect(await h.ingest(batch(2))).toMatchObject({ rejected: 'sealed-day' });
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
      const archive = new HistoryArchive(ctx.storage);
      expect(archive.finalizeWait(scope, START, options)).toBe(true);
      expect(archive.finalizeWait(scope, START, options)).toBe(false);
      const c = archive.readCells({ ...query(), platformId: 'platform' }).cells[0];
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
      const archive = new HistoryArchive(ctx.storage);
      expect(archive.finalizeHours(START + 4 * HOUR_MS)).toBe(2);
      expect(archive.finalizeHours(START + 4 * HOUR_MS)).toBe(0);
      const cells = archive.readCells({ ...query(START, START + 2 * HOUR_MS), platformId: 'platform' }).cells;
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

it('rotates deployment pseudonyms while keeping the private source cursor', () => {
  const a = new TransitHistoryStore(options, salts('deployment-a')),
    old = a.streamKey('vehicle');
  a.consumeFrame([{ streamKey: old, reports: reports().slice(0, 3) }], lookupOf(), START + 20000);
  const b = restart(a, salts('deployment-b')),
    next = b.streamKey('vehicle');
  expect(next).not.toBe(old);
  expect(b.rootSalt).toBe(a.rootSalt);
  expect(checkpointOf(b, next).cursorMs).toBe(START + 20000);
  expect(
    b.consumeFrame([{ streamKey: next, reports: reports().slice(0, 3) }], lookupOf(), START + 25000).acceptedReports,
  ).toBe(0);
  b.prune(START + 2 * DAY_MS);
  expect(b.toJSON().aliases).toEqual([]);
});
it('closed-day rollups retain exact DST hours and use indexed selected reads', async () => {
  await runInDurableObject(history(), (_i, ctx) => {
    const archive = new HistoryArchive(ctx.storage),
      start = Date.parse('2026-10-24T22:00:00Z');
    for (let i = 0; i < 25; i++)
      archive.add({ ...cell(), bucketStartMs: start + i * HOUR_MS, bucketEndMs: start + (i + 1) * HOUR_MS });
    archive.rollupDay('2026-10-25');
    const result = archive.readCells({ ...query(start, start + 25 * HOUR_MS), crossingId: 'crossing' });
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
  const deliveries: HistoryDelivery[] = [],
    tasks: Promise<void>[] = [];
  const runtime = createTransitObservationRuntime(new TransitHistoryStore(options, salts()), lookupOf(), () => context(), {
    deliver: async (delivery) => {
      deliveries.push(delivery);
      return ack;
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
  // The first tick of the next window closes this one and delivers it.
  runtime.checkpoint(state, null, START + WINDOW, () => {});
  await Promise.all(tasks.splice(0));
  expect(deliveries).toHaveLength(1);
  expect(deliveries.flatMap((d) => d.coverage).find((c) => c.routeId === '3')).toMatchObject({
    fresh: true,
    joined: false,
  });
});

it('backfills expected opportunities without dropping deliveries, and resumes its cursor after restart', async () => {
  const configured = { ...options, releaseId: 'release' };
  const store = new TransitHistoryStore(configured, salts());
  const expected = Array.from({ length: 1000 }, (_, n) => ({
    key: `expected-${n}`, scope: { mode: 'tram' as const, routeId: '3', direction: 0 as const,
      platformId: 'platform', proxy: 'arrival' as const }, serviceSpellId: 'service', serviceDate: '2026-11-23',
    epoch: context().epoch, originalScheduledMs: START + n, eventId: null, eligibility: 'eligible' as const,
    observedService: false, trustedActiveTripNoService: false, genericCanceled: false,
  }));
  // A full backlog of unacknowledged live deliveries.
  for (let n = 0; n < HISTORY_UNACKED_CAP; n++) {
    const at = START - (HISTORY_UNACKED_CAP - n) * WINDOW;
    store.consumeFrame([], lookupOf(), at + 20000, [slice(at)]);
  }
  store.beginTick(START);
  expect(store.pendingDeliveries()).toHaveLength(HISTORY_UNACKED_CAP);
  expect(store.commitExpectedWindow(expected, START + 60_000)).toBe(false);
  expect(store.expectedThrough()).toBeNull();
  expect(store.counter('history-dropped-deliveries')).toBe(0);
  await store.sendPending(async () => ack, START);
  expect(store.pendingDeliveries()).toHaveLength(0);
  expect(store.commitExpectedWindow(expected, START + 60_000)).toBe(true);
  const restored = restart(store);
  expect(restored.expectedThrough()).toBe(START + 60_000);
  const delivered: string[] = [];
  restored.beginTick(START + WINDOW);
  await restored.sendPending(async (delivery) => {
    delivered.push(...delivery.expected.map(e => e.key));
    return ack;
  }, START + WINDOW);
  expect(delivered).toEqual(expected.map(e => e.key));
  expect(restored.counter('history-dropped-deliveries')).toBe(0);
  restored.transitionEpoch({ ...configured, releaseId: 'next-release' }, START + WINDOW);
  expect(restored.expectedThrough()).toBeNull();
});

it('a cold observation runtime continues the persisted minute window instead of replaying three hours', () => {
  const windows: number[][] = [];
  const runtime = (store: TransitHistoryStore) => createTransitObservationRuntime(store, lookupOf(), () => null, {
    expected: (from, to) => { windows.push([from, to]); return []; },
  });
  const store = new TransitHistoryStore(options, salts());
  runtime(store).checkpoint(emptyState(), null, START, () => {});
  runtime(restart(store)).checkpoint(emptyState(), null, START + 10_000, () => {});
  expect(windows).toEqual([[START - HOUR_MS, START - HOUR_MS + 60_000],
    [START - HOUR_MS + 60_000, START - HOUR_MS + 120_000]]);
});
