import { env, runInDurableObject } from 'cloudflare:test';
import { expect, it } from 'vitest';
import { twinStub } from '../../worker/do/twin-do';
import type { Env } from '../../worker/env';
import { TransitHistoryStore, transitStreamKey } from '../../worker/twin/transit-history-store';
import { activateLearningBaseline, kvMarker, reconcileLearningEpoch, BASELINE_KEY } from '../../worker/twin/learning-baseline';
import { FORECAST_DETAIL_KEEP_MS, FORECAST_SAMPLE_MS, collectForecasts } from '../../worker/twin/forecast-store';
import { emptyState } from '../../worker/twin/state';
import { DAY_MS, HOUR_MS } from '../../shared/motion/transit-history';
import { START, report, lookupOf } from '../motion/episode-fixture';

it('rolls episode cleanup back with a failed activation marker and clears it on a successful retry', async () => {
  await runInDurableObject(twinStub(env as unknown as Env, 'w3-activation-rollback'), (_instance, ctx) => {
    const store = new TransitHistoryStore(ctx.storage, { learningVersion: 'history-only', catalogueVersion: 'cat', learningEpoch: null });
    const key = transitStreamKey('pending-before-activation');
    store.consumeFrame([{ streamKey: key, reports: [report(0, 80), report(10, 140)] }], lookupOf(), START + 10_000);
    ctx.storage.sql.exec("INSERT INTO transit_episode_learning VALUES ('quarantined-input', '{}')");
    const before = store.readCheckpoint(key);
    expect(before.checkpoint.pending).toHaveLength(1);
    const marker = kvMarker(ctx.storage);
    const request = { receipt: '{}', requestKey: 'test' };
    expect(() => activateLearningBaseline(ctx.storage, { get: marker.get, put: () => { throw new Error('marker failure'); } }, START + 20_000, request))
      .toThrow('marker failure');
    expect(store.readCheckpoint(key)).toEqual(before);
    expect(ctx.storage.sql.exec('SELECT * FROM transit_episode_learning').toArray()).toHaveLength(1);
    expect(ctx.storage.sql.exec('SELECT * FROM learning_epochs').toArray()).toHaveLength(0);
    activateLearningBaseline(ctx.storage, marker, START + 20_000, request);
    expect(ctx.storage.sql.exec('SELECT * FROM transit_episode_learning').toArray()).toEqual([]);
    expect(store.readCheckpoint(key).checkpoint).toMatchObject({ cursorMs: before.checkpoint.cursorMs, sequence: before.checkpoint.sequence, previous: null, pending: [] });
  });
});

it('bounds retained history and planner days, compacts checkpoints and retains replay cursors', async () => {
  await runInDurableObject(twinStub(env as unknown as Env, 'w3-history-retention'), (_instance, ctx) => {
    const baseline = activateLearningBaseline(ctx.storage, kvMarker(ctx.storage), START - 1000, { receipt: '{}', requestKey: 'test' }).identity;
    const options = { learningVersion: '1/transit-episodes-v1', catalogueVersion: 'cat',
      learningEpoch: { baselineEpoch: baseline.epoch, method: 'transit-episodes-v1' as const, activatedAtMs: baseline.activatedAt, catalogueVersion: 'cat' } };
    const store = new TransitHistoryStore(ctx.storage, options);
    const key = transitStreamKey('retention-test');
    const batch = [{ streamKey: key, reports: [report(0, 80), report(10, 140), report(50, 140), report(60, 220)] }];
    store.consumeFrame(batch, lookupOf(), START + 60_000);
    expect(Object.keys(store.readLearning()!.cells)).toHaveLength(1);
    store.prune(START + 29 * DAY_MS);
    expect(store.readLearning()!.cells).toEqual({});
    expect(store.readCheckpoint(key).checkpoint).toMatchObject({ cursorMs: START + 60_000, previous: null, pending: [] });
    expect(store.consumeFrame(batch, lookupOf(), START + 29 * DAY_MS)).toEqual({ episodes: 0, acceptedReports: 0 });

    // Strict cutoff: the boundary bucket stays; the immediately older one goes.
    const now = START + 1000 * DAY_MS;
    for (const [table, cutoff] of [
      ['transit_history_hourly', Math.floor(now / HOUR_MS) * HOUR_MS - 90 * DAY_MS],
      ['transit_history_daily', Math.floor(now / DAY_MS) * DAY_MS - 730 * DAY_MS],
    ] as const) {
      ctx.storage.sql.exec(`INSERT INTO ${table} VALUES ('before', ?, '{}'), ('boundary', ?, '{}')`, cutoff - 1, cutoff);
    }
    store.prune(now);
    for (const table of ['transit_history_hourly', 'transit_history_daily']) {
      expect(ctx.storage.sql.exec<{ cell: string }>(`SELECT cell FROM ${table}`).toArray()).toEqual([{ cell: 'boundary' }]);
    }
  });
});

it('re-quarantines restored episode learning and pending visits while preserving measured history and cursors', async () => {
  await runInDurableObject(twinStub(env as unknown as Env, 'w3-restored-episodes'), (_instance, ctx) => {
    const sql = ctx.storage.sql;
    const marker = kvMarker(ctx.storage);
    activateLearningBaseline(ctx.storage, marker, START - 1000, { receipt: '{}', requestKey: 'test' });
    const store = new TransitHistoryStore(ctx.storage, { learningVersion: '1/transit-episodes-v1', catalogueVersion: 'cat',
      learningEpoch: { baselineEpoch: 1, method: 'transit-episodes-v1', activatedAtMs: START - 1000, catalogueVersion: 'cat' } });
    const key = transitStreamKey('restored-test');
    store.consumeFrame([{ streamKey: key, reports: [report(0, 80), report(10, 140)] }], lookupOf(), START + 10_000);
    sql.exec("INSERT INTO transit_episode_learning VALUES ('old', '{}')");
    sql.exec("INSERT INTO transit_history_hourly VALUES ('history', ?, '{}')", START);
    sql.exec('DELETE FROM meta WHERE key = ?', BASELINE_KEY);
    reconcileLearningEpoch(ctx.storage, marker, START + 20_000);
    expect(sql.exec('SELECT * FROM transit_episode_learning').toArray()).toEqual([]);
    expect(sql.exec('SELECT * FROM transit_history_hourly').toArray()).toHaveLength(1);
    expect(store.readCheckpoint(key).checkpoint).toMatchObject({ cursorMs: START + 10_000, previous: null, pending: [] });
  });
});

it('enforces forecast detail, truth and civil-day cutoffs on a null-frame outage tick', async () => {
  await runInDurableObject(twinStub(env as unknown as Env, 'w3-forecast-retention'), (_instance, ctx) => {
    const clock = Date.parse('2026-11-27T12:00:00Z');
    const slot = Math.floor((clock - FORECAST_DETAIL_KEEP_MS) / FORECAST_SAMPLE_MS);
    // Already graded rows need no issue body parsing; they exercise SQL cutoffs.
    for (const s of [slot - 1, slot]) {
      ctx.storage.sql.exec("INSERT INTO forecast_issues VALUES (?, 0, '{}')", s);
      for (const h of [10, 30, 60]) ctx.storage.sql.exec("INSERT INTO forecast_grades VALUES (?, ?, '[]')", h, s);
    }
    for (const t of [clock - 425_001, clock - 425_000]) ctx.storage.sql.exec("INSERT INTO forecast_truth VALUES (?, '{}')", t);
    for (const day of ['2026-08-29', '2026-08-30']) ctx.storage.sql.exec("INSERT INTO forecast_daily VALUES ('tram', ?, 30, '{}', '[]')", day);
    collectForecasts(ctx.storage, { issuedAtMs: clock, frame: null, state: emptyState(), published: new Set(), engine: null,
      routes: {}, releaseId: null, deploymentId: null });
    expect(ctx.storage.sql.exec('SELECT slot FROM forecast_issues').toArray()).toEqual([{ slot }]);
    expect(ctx.storage.sql.exec('SELECT slot FROM forecast_grades').toArray()).toHaveLength(3);
    expect(ctx.storage.sql.exec('SELECT received_at FROM forecast_truth').toArray()).toEqual([{ received_at: clock - 425_000 }]);
    expect(ctx.storage.sql.exec('SELECT day FROM forecast_daily').toArray()).toEqual([{ day: '2026-08-30' }]);
  });
});
