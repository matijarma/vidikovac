import { env, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import type { Env } from '../../worker/env';
import { twinStub } from '../../worker/do/twin-do';
import { TransitHistoryStore, transitStreamKey, type TransitStoreOptions } from '../../worker/twin/transit-history-store';
import { TRANSIT_TABLE_SPECS, transitSnapshotProfile } from '../../worker/twin/transit-schema';
import { SNAPSHOT_PROFILES } from '../../worker/recovery/store';
import { buildTransitReport } from '../../worker/twin/transit-report';
import { DAY_MS, HOUR_MS } from '../../shared/motion/transit-history';
import type { TransitReportQuery } from '../../shared/statistika-v2';
import type { WaitPartitionInput } from '../../shared/passenger-wait';
import { context, lookupOf, report, START } from '../motion/episode-fixture';
import { createTransitObservationRuntime } from '../../worker/twin/transit-runtime';
import { emptyState } from '../../worker/twin/state';
import { newTrack } from '../../shared/motion/track';

const options: TransitStoreOptions = { learningVersion: '2/transit-episodes-v1', catalogueVersion: 'catalogue', learningEpoch: null };
const key = transitStreamKey('private-vehicle');
const reports = () => [report(0, 80), report(10, 140), report(50, 140), report(60, 220)];
const query = (fromMs = START, toMs = START + HOUR_MS): TransitReportQuery => ({ fromMs, toMs, windows: [{ fromMs, toMs }], resolution: 'hour' });
const stub = () => twinStub(env as unknown as Env, `transit-history-${crypto.randomUUID()}`);
const names = { platform: (id: string) => id, crossing: (id: string) => id, approach: (id: string) => id };
const waiting = (fromMs = START): WaitPartitionInput => ({
  scope: { mode: 'tram', platformId: 'platform', routeId: '3', direction: 0, proxy: 'arrival' },
  methodVersion: 'transit-episodes-v1', compatibilityKey: 'physical-v1', query: { fromMs, toMs: fromMs + HOUR_MS },
  exposure: [{ fromMs, toMs: fromMs + HOUR_MS, epoch: context().epoch, serviceSpellId: 'service' }],
  guaranteed: [], possible: [], coverage: [], schedule: { complete: false, times: [] },
});

describe('Twin-owned transit history transactions', () => {
  it('v2 RPC is read-only before activation and does not echo unknown private query fields', async () => {
    const object = stub();
    const q = { ...query(), tripId: 'private-query' };
    const result = await object.transitHistory(q);
    expect(result.rows).toEqual([]);
    expect(result.completeness.unknownBuckets).toBe(1);
    expect(JSON.stringify(result)).not.toContain('private-query');
    await runInDurableObject(object, (_instance, ctx) => {
      for (const spec of TRANSIT_TABLE_SPECS) expect(ctx.storage.sql.exec<{ n: number }>('SELECT count(*) AS n FROM ' + spec.name).one().n).toBe(0);
    });
  });
  it('commits episodes and cursor exactly once across retries, delayed reports and cold constructors', async () => {
    await runInDurableObject(stub(), (_instance, ctx) => {
      const store = new TransitHistoryStore(ctx.storage, options);
      const batch = [{ streamKey: key, reports: reports() }];
      expect(store.consumeFrame(batch, lookupOf(), START + 60_000)).toEqual({ episodes: 1, acceptedReports: 4 });
      expect(new TransitHistoryStore(ctx.storage, options).consumeFrame(batch, lookupOf(), START + 65_000)).toEqual({ episodes: 0, acceptedReports: 0 });
      store.consumeFrame([{ streamKey: key, reports: [report(20, 150)] }], lookupOf(), START + 70_000);
      const cells = store.readCells(query());
      expect(cells).toHaveLength(1);
      expect(cells[0]).toMatchObject({ samples: 1, lowerDurationSumSec: 40, finiteUpperDurationSumSec: 60 });
      expect(cells[0].releaseIds).toEqual([]);
      expect(JSON.parse(ctx.storage.sql.exec<{ value: string }>("SELECT value FROM transit_observation_meta WHERE key = 'configuration'").one().value).releaseId).toBeNull();
      const serialized = JSON.stringify(cells);
      for (const forbidden of ['private-vehicle', key, 'eventId', 'serviceSpellId', 'continuityId', 'tripId', 'vehicleId', 'learningEpoch']) expect(serialized).not.toContain(forbidden);
    });
  });
  it('rolls history and source checkpoint back together when engine state persistence fails', async () => {
    await runInDurableObject(stub(), (_instance, ctx) => {
      const store = new TransitHistoryStore(ctx.storage, options);
      store.consumeFrame([{ streamKey: key, reports: reports().slice(0, 2) }], lookupOf(), START + 10_000);
      expect(() => store.consumeFrame([{ streamKey: key, reports: reports().slice(2) }], lookupOf(), START + 60_000, () => {
        ctx.storage.sql.exec("INSERT INTO meta VALUES ('transit-test-state', 'new')");
        throw new Error('simulated process failure');
      })).toThrow('simulated process failure');
      const cold = new TransitHistoryStore(ctx.storage, options);
      expect(cold.readCells(query())).toEqual([]);
      expect(cold.readCheckpoint(key).checkpoint.cursorMs).toBe(START + 10_000);
      expect(ctx.storage.sql.exec("SELECT * FROM meta WHERE key = 'transit-test-state'").toArray()).toEqual([]);
      cold.consumeFrame([{ streamKey: key, reports: reports().slice(2) }], lookupOf(), START + 60_000);
      expect(cold.readCells(query())[0]).toMatchObject({ samples: 1 });
    });
  });
  it('outages censor pending observations once and do not reopen that traversal on return', async () => {
    await runInDurableObject(stub(), (_instance, ctx) => {
      const store = new TransitHistoryStore(ctx.storage, options);
      store.consumeFrame([{ streamKey: key, reports: reports().slice(0, 3) }], lookupOf(), START + 50_000);
      expect(store.consumeFrame([], lookupOf(), START + 120_000).episodes).toBe(1);
      expect(new TransitHistoryStore(ctx.storage, options).consumeFrame([], lookupOf(), START + 130_000).episodes).toBe(0);
      store.consumeFrame([{ streamKey: key, reports: [report(140, 140), report(150, 220)] }], lookupOf(), START + 150_000);
      expect(store.readCells(query())).toHaveLength(1);
      expect(store.readCells(query())[0]).toMatchObject({ samples: 1, counts: { censored: 1 }, histogram: { unbounded: 1 } });
    });
  });
  it('atomically teaches only the active new namespace and refuses absent/changed A baseline', async () => {
    await runInDurableObject(stub(), (_instance, ctx) => {
      const configured: TransitStoreOptions = { ...options, learningEpoch: { baselineEpoch: 2, method: 'transit-episodes-v1', activatedAtMs: START, catalogueVersion: 'catalogue' } };
      expect(() => new TransitHistoryStore(ctx.storage, configured)).toThrow('active learning baseline');
      ctx.storage.sql.exec("INSERT INTO meta VALUES ('learning:baseline:v1', ?)", JSON.stringify({ epoch: 2, activatedAt: START }));
      const store = new TransitHistoryStore(ctx.storage, configured);
      const frame = [{ streamKey: key, reports: reports() }];
      expect(() => store.consumeFrame(frame, lookupOf(), START + 60_000, () => { throw new Error('failure'); })).toThrow();
      expect(store.readLearning()!.cells).toEqual({});
      store.consumeFrame(frame, lookupOf(), START + 60_000);
      expect(Object.values(store.readLearning()!.cells)[0].days['2026-11-23'].passages).toBe(1);
      new TransitHistoryStore(ctx.storage, configured).consumeFrame(frame, lookupOf(), START + 60_000);
      expect(Object.values(store.readLearning()!.cells)[0].days['2026-11-23'].passages).toBe(1);
      ctx.storage.sql.exec("UPDATE meta SET value = ? WHERE key = 'learning:baseline:v1'", JSON.stringify({ epoch: 3, activatedAt: START + 70_000 }));
      expect(() => store.consumeFrame([], lookupOf(), START + 80_000)).toThrow('active learning baseline');
      expect(() => store.readLearning()).toThrow('active learning baseline');
      const cold = new TransitHistoryStore(ctx.storage, configured);
      expect(() => cold.readLearning()).toThrow('active learning baseline');
      const next = cold.transitionEpoch({ ...configured, learningVersion: '3/transit-episodes-v1',
        learningEpoch: { ...configured.learningEpoch!, baselineEpoch: 3, activatedAtMs: START + 70_000 } });
      expect(next.readLearning()!.cells).toEqual({});
      expect(next.readCells(query())[0]).toMatchObject({ samples: 1 });
      expect(() => cold.consumeFrame([], lookupOf(), START + 80_000)).toThrow('stale configuration');
    });
  });
  it('connects matched raw frames, private cursor, history and live planner learning through the runtime hook', async () => {
    await runInDurableObject(stub(), (_instance, ctx) => {
      ctx.storage.sql.exec("INSERT INTO meta VALUES ('learning:baseline:v1', ?)", JSON.stringify({ epoch: 2, activatedAt: START }));
      const configured: TransitStoreOptions = { ...options, learningEpoch: { baselineEpoch: 2, method: 'transit-episodes-v1', activatedAtMs: START, catalogueVersion: 'catalogue' } };
      const runtime = createTransitObservationRuntime(ctx.storage, configured, lookupOf(), () => context());
      const state = emptyState();
      const track = newTrack('private-vehicle', '3', 'private-trip', 'tram');
      state.tracks[track.id] = track;
      let saved = 0;
      for (const r of reports()) {
        track.fixes.push({ x: 0, y: 0, lon: 16, lat: 45.8, atSec: r.sourceAtMs / 1000, arc: { key: 'p0', s: r.alongM, atStop: false } });
        runtime.checkpoint(state, { headerTs: r.sourceAtMs / 1000, vehicles: [{ vehicleId: track.id, tripId: track.tripId!, routeId: '3',
          startDate: '20261123', atSec: r.sourceAtMs / 1000, lon: 16, lat: 45.8 }], tripUpdates: [] }, r.receivedAtMs, () => { saved++; });
      }
      expect(saved).toBe(4);
      expect(Object.values(runtime.learning!.cells)[0].days['2026-11-23'].passages).toBe(1);
      expect(new TransitHistoryStore(ctx.storage, configured).readCells(query())[0]).toMatchObject({ samples: 1 });
    });
  });
  it('keeps missing hours unknown and leaves fresh/join exposure null when absent', async () => {
    await runInDurableObject(stub(), (_instance, ctx) => {
      const store = new TransitHistoryStore(ctx.storage, options);
      store.consumeFrame([{ streamKey: key, reports: reports() }], lookupOf(), START + 60_000);
      const q = query(START - HOUR_MS, START + 2 * HOUR_MS);
      const report = buildTransitReport(store.readCells(q), q, START + 3 * HOUR_MS, store.retainedBounds(), names);
      expect(report.completeness).toEqual({ expectedBuckets: 3, availableBuckets: 1, unknownBuckets: 2, provisionalBuckets: 0, truncated: false });
      expect(report.rows[0].coverage).toBeNull();
      expect(report.rows[0]).toMatchObject({ mean: { lowerSec: 40, upperSec: 60 }, reasons: ['missing-hourly-evidence', 'insufficient-qualified-episodes'] });
    });
  });
  it('an explicit catalogue transition preserves history and cursors while closing pending evidence', async () => {
    await runInDurableObject(stub(), (_instance, ctx) => {
      const store = new TransitHistoryStore(ctx.storage, options);
      store.consumeFrame([{ streamKey: key, reports: reports().slice(0, 3) }], lookupOf(), START + 50_000);
      const nextOptions = { ...options, catalogueVersion: 'catalogue-next' };
      const next = store.transitionEpoch(nextOptions);
      expect(next.readCells(query())[0]).toMatchObject({ catalogueVersion: 'catalogue', samples: 1, counts: { censored: 1 } });
      expect(next.readCheckpoint(key).checkpoint.cursorMs).toBe(START + 50_000);
      expect(() => store.consumeFrame([], lookupOf(), START + 60_000)).toThrow('stale configuration');
      next.transitionEpoch(nextOptions);
      expect(next.readCells(query())[0]).toMatchObject({ samples: 1 });
    });
  });
  it('persists unknown waiting exposure, idempotent final hours, and daily additive rollups', async () => {
    await runInDurableObject(stub(), (_instance, ctx) => {
      const store = new TransitHistoryStore(ctx.storage, options);
      expect(store.commitWaitHour(waiting(), START + HOUR_MS)).toBe(true);
      expect(store.commitWaitHour(waiting(), START + HOUR_MS + 10)).toBe(false);
      expect(() => store.commitWaitHour({ ...waiting(), schedule: { complete: true, times: [] } }, START + HOUR_MS)).toThrow('conflicting');
      store.commitWaitHour(waiting(START + HOUR_MS), START + 2 * HOUR_MS);
      const cells = store.readCells(query(START, START + 2 * HOUR_MS));
      const report = buildTransitReport(cells, query(START, START + 2 * HOUR_MS), START + 3 * HOUR_MS, store.retainedBounds(), names);
      expect(report.rows[0]).toMatchObject({ kind: 'passenger-wait', coverage: { exposureMs: 2 * HOUR_MS, freshMs: null,
        joinedMs: null, freshJoinedMs: 0, unknownMs: 2 * HOUR_MS, unboundedMs: 2 * HOUR_MS },
        summary: { whole: { meanLowerSec: 0, meanUpperSec: null } } });
      const day = Math.floor(START / DAY_MS) * DAY_MS;
      expect(store.readDailyArchive(day, day + DAY_MS)).toHaveLength(1);
      expect(JSON.stringify(cells)).not.toContain('serviceSpellId');
    });
  });
  it('retains 90 days hourly and 730 days daily and never resurrects pruned waits on replay', async () => {
    await runInDurableObject(stub(), (_instance, ctx) => {
      const store = new TransitHistoryStore(ctx.storage, options);
      store.commitWaitHour(waiting(), START + HOUR_MS);
      store.prune(START + 91 * DAY_MS);
      expect(store.readCells(query())).toEqual([]);
      const day = Math.floor(START / DAY_MS) * DAY_MS;
      expect(store.readDailyArchive(day, day + DAY_MS)).toHaveLength(1);
      expect(() => store.commitWaitHour(waiting(), START + 92 * DAY_MS)).toThrow('delayed');
      store.prune(START + 731 * DAY_MS);
      expect(store.readDailyArchive(day, day + DAY_MS)).toEqual([]);
    });
  });
  it('stores both DST repeated hours separately and reads selected UTC windows exactly', async () => {
    await runInDurableObject(stub(), (_instance, ctx) => {
      const store = new TransitHistoryStore(ctx.storage, options);
      const from = Date.parse('2026-10-25T00:00:00Z');
      store.commitWaitHour(waiting(from), from + HOUR_MS);
      store.commitWaitHour(waiting(from + HOUR_MS), from + 2 * HOUR_MS);
      expect(store.readCells(query(from, from + 2 * HOUR_MS))).toHaveLength(2);
      expect(store.readCells({ ...query(from, from + 2 * HOUR_MS), windows: [{ fromMs: from + HOUR_MS, toMs: from + 2 * HOUR_MS }] })).toHaveLength(1);
      expect(() => store.readDailyArchive(from + HOUR_MS, from + DAY_MS)).toThrow('whole UTC days');
    });
  });
  it('rejects oversized or overlapping reads instead of silently truncating', async () => {
    await runInDurableObject(stub(), (_instance, ctx) => {
      const store = new TransitHistoryStore(ctx.storage, options);
      expect(() => store.readCells(query(START, START + 92 * DAY_MS))).toThrow('invalid query');
      expect(() => store.readCells({ ...query(), windows: [query().windows[0], query().windows[0]] })).toThrow('invalid windows');
    });
  });
  it('pins every new persistent layout for the profile-3 extension without changing older specs', async () => {
    await runInDurableObject(stub(), (_instance, ctx) => {
      new TransitHistoryStore(ctx.storage, options);
      for (const spec of TRANSIT_TABLE_SPECS) {
        const columns = ctx.storage.sql.exec<{ name: string; type: string; notnull: number; pk: number }>(`PRAGMA table_info(${spec.name})`).toArray()
          .map((c) => [c.name, c.type, c.notnull, c.pk]);
        expect(columns).toEqual(spec.columns);
      }
      const extended = transitSnapshotProfile(SNAPSHOT_PROFILES[2]);
      expect(extended.twin).toEqual([...SNAPSHOT_PROFILES[2].twin, ...TRANSIT_TABLE_SPECS]);
      expect(extended.metrics).toEqual(SNAPSHOT_PROFILES[3].metrics);
      expect(SNAPSHOT_PROFILES[3].twin.slice(0, extended.twin.length)).toEqual(extended.twin);
    });
  });
});
