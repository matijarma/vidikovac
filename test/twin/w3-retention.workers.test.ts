import { env, runInDurableObject } from 'cloudflare:test';
import { expect, it } from 'vitest';
import { twinStub } from '../../worker/do/twin-do';
import type { Env } from '../../worker/env';
import { TransitHistoryStore, transitStreamKey } from '../../worker/twin/transit-history-store';
import { FORECAST_DETAIL_KEEP_MS, FORECAST_SAMPLE_MS, ForecastStore } from '../../worker/twin/forecast-store';
import { emptyState } from '../../worker/twin/state';
import { DAY_MS } from '../../shared/motion/transit-history';
import type { EpisodeCheckpoint } from '../../shared/motion/episodes';
import { START, report, lookupOf } from '../motion/episode-fixture';

it('deletes inactive cursors without accepting ancient replays', () => {
  const store = new TransitHistoryStore({ learningVersion: 'history-only', catalogueVersion: 'cat', learningEpoch: null },
    { rootSalt: 'c'.repeat(64), salt: 'd'.repeat(64) });
  const key = transitStreamKey('retention-test');
  const batch = [{ streamKey: key, reports: [report(0,80),...Array.from({length:5},(_,i)=>report(10+i*10,140)),report(60,220)] }];
  store.consumeFrame(batch, lookupOf(), START + 60_000);
  store.prune(START + 29 * DAY_MS);
  expect(store.toJSON().cursors).toEqual([]);
  expect(store.consumeFrame(batch, lookupOf(), START + 29 * DAY_MS)).toEqual({ episodes: 0, acceptedReports: 0 });
  const [[, row]] = store.toJSON().cursors;
  expect((JSON.parse(row.body) as { checkpoint: EpisodeCheckpoint }).checkpoint).toMatchObject({ cursorMs: 0, previous: null, pending: [] });
});

it('enforces forecast detail, truth and civil-day cutoffs on a null-frame outage tick', async () => {
  await runInDurableObject(twinStub(env as unknown as Env, 'w3-forecast-retention'), (_instance, ctx) => {
    const clock = Date.parse('2026-11-27T12:00:00Z');
    const slot = Math.floor((clock - FORECAST_DETAIL_KEEP_MS) / FORECAST_SAMPLE_MS);
    // Issues not yet due at any horizon need no body parsing; grading cursors
    // on both sides of the cutoff exercise the detail retention alone.
    const store = ForecastStore.fromJSON(ctx.storage.sql, {
      truth: [clock - 425_001, clock - 425_000].map((receivedAtMs) => ({ receivedAtMs, body: '{}' })),
      issues: [slot - 1, slot].map((s) => ({ slot: s, issuedAtMs: clock, body: '{}' })),
      graded: [[10, slot - 1], [30, slot], [60, slot]],
      latest: { slot, issuedAtMs: clock },
      daily: [],
      prunedBefore: null,
    });
    for (const day of ['2026-08-29', '2026-08-30']) ctx.storage.sql.exec("INSERT INTO forecast_daily VALUES ('tram', ?, 30, '{}', '[]')", day);
    store.collect({ issuedAtMs: clock, frame: null, state: emptyState(), published: new Set(), engine: null,
      routes: {}, releaseId: null, deploymentId: null });
    const kept = store.toJSON();
    expect(kept.issues.map((i) => i.slot)).toEqual([slot]);
    expect(kept.graded).toEqual([[30, slot], [60, slot]]);
    expect(kept.truth.map((t) => t.receivedAtMs)).toEqual([clock - 425_000]);
    // The rollups' civil-day cutoff reaches SQLite with the hourly flush.
    store.flush(ctx.storage, clock);
    expect(ctx.storage.sql.exec('SELECT day FROM forecast_daily').toArray()).toEqual([{ day: '2026-08-30' }]);
  });
});
