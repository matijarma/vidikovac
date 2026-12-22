// The evening of 22 December 2026: the account's free reads were spent, and every statement in every Durable Object
// threw until 00:00 UTC. Weather, events, road closures and /open/ went dark with it, because FeedDO could not even
// start. The refusal here is the platform's own message, thrown by the object's real storage handle.
import { env, runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../../worker/env';
import { FeedDO } from '../../worker/do/feed-do';
import { TwinDO, twinStub } from '../../worker/do/twin-do';
import { MODULES, clearFetcherOverrides, setFetcherForTest } from '../../worker/feed/registry';
import type { ModuleId } from '../../worker/feed/schema';
import { FEED_ORIGIN } from '../../worker/feed/feed-stub';
import { allowanceBackAt, isStorageLimit, STORAGE_RETRY_MS } from '../../worker/storage-limit';
import { emptyCollectorState } from '../../worker/twin/collector-state';
import { emptyAggregates, type LearnedAggregates } from '../../shared/motion/learn';
import { writePartitions, allPartitions } from '../../worker/twin/learned-store';

const testEnv = env as unknown as Env;
const REFUSAL = 'Exceeded allowed rows read in Durable Objects free tier.';

/** Makes the object's storage refuse everything until the returned function is called. */
function refuse(state: DurableObjectState): () => void {
  const refused = () => { throw new Error(REFUSAL); };
  const spies = [vi.spyOn(state.storage.sql, 'exec').mockImplementation(refused),
    vi.spyOn(state.storage, 'getAlarm').mockImplementation(async () => refused()),
    vi.spyOn(state.storage, 'setAlarm').mockImplementation(async () => refused())];
  return () => spies.forEach((spy) => spy.mockRestore());
}

beforeEach(() => { vi.spyOn(console, 'error').mockImplementation(() => undefined); });
afterEach(() => { vi.useRealTimers(); clearFetcherOverrides(); vi.restoreAllMocks(); });

describe('the platform refusal', () => {
  it('is told from other failures', () => {
    expect(isStorageLimit(new Error(REFUSAL))).toBe(true);
    expect(isStorageLimit(new Error('Exceeded allowed rows written in Durable Objects free tier.'))).toBe(true);
    expect(isStorageLimit(new Error('no such table: snapshot'))).toBe(false);
    expect(isStorageLimit(REFUSAL)).toBe(false);
  });
  it('ends at one in the morning in winter and at two in summer', () => {
    expect(allowanceBackAt(Date.parse('2026-12-22T20:00:00Z'))).toBe(1);
    expect(allowanceBackAt(Date.parse('2027-07-22T20:00:00Z'))).toBe(2);
  });
});

describe('FeedDO started while its storage refuses', () => {
  const answer = (id: ModuleId) => setFetcherForTest(id, async (ctx) => ({ module: id, tier: MODULES[id].tier, fetchedAt: ctx.now().toISOString(),
    attribution: MODULES[id].attribution, items: [{ id: 'x', module: id, kind: 'poi' as const, tier: MODULES[id].tier, title: 'Stavka' }] }));

  it('serves its modules from the sources, then keeps copies again once the storage answers', async () => {
    answer('emsc'); answer('glasnik');
    const stub = testEnv.FEED_DO.get(testEnv.FEED_DO.idFromName('refused')) as DurableObjectStub<FeedDO>;
    await runInDurableObject(stub, async (_running: FeedDO, state) => {
      state.storage.sql.exec('DELETE FROM snapshot');
      const allow = refuse(state);
      const started = new FeedDO(state, testEnv);
      const get = async (id: string) => (await started.fetch(new Request(`${FEED_ORIGIN}/api/data/${id}`)));
      const first = await get('emsc');
      expect(first.status).toBe(200);
      expect(await first.json()).toMatchObject({ status: 'live', items: [{ title: 'Stavka' }] });
      expect((await started.fetch(new Request(`${FEED_ORIGIN}/open/`))).status).toBe(200);
      allow();
      const later = Date.now() + STORAGE_RETRY_MS + 1;
      vi.spyOn(Date, 'now').mockReturnValue(later);
      expect((await get('glasnik')).status).toBe(200);
      expect(state.storage.sql.exec<{ module: string }>('SELECT module FROM snapshot').toArray().map((row) => row.module)).toContain('glasnik');
    });
  });
});

describe('TwinDO started while its storage refuses', () => {
  type Inside = { collector: ReturnType<typeof emptyCollectorState>; acquisitionOn: boolean; learned: LearnedAggregates; learnedLoaded: boolean; engine: object | null;
    storageOpen: boolean; loadLearnedOnce(): void; adoptCheckpoint(saved: unknown, fresh: boolean): void; catchUp(): void; now(): number };
  const NOW = Date.parse('2026-12-22T20:00:00Z');
  const checkpoint = (heardAt: number) => ({ version: 1, savedAtMs: NOW - 60_000, deploymentId: null, releaseId: null, collector: { ...emptyCollectorState(), lastReceivedAtMs: heardAt },
    state: null, forecast: null, observation: null, counters: null });

  it('carries on polling if it was, and joins the learned partitions once the storage answers', async () => {
    const stub = twinStub(testEnv, 'refused-twin');
    await runInDurableObject(stub, async (_running: TwinDO, state) => {
      const stored = { ...emptyAggregates(), nodePasses: { 'n|1|0': 5 } };
      writePartitions(state.storage, stored, allPartitions(stored));
      const rows = () => JSON.stringify(state.storage.sql.exec('SELECT * FROM learned').toArray());
      const before = rows();
      const allow = refuse(state);
      const twinEnv = { ...testEnv, ZET_ACQUISITION_SOURCE: 'fixture' } as Env;
      const started = new TwinDO(state, twinEnv), inside = started as unknown as Inside;
      // The constructor's own storage step runs once the object's input gate lets it.
      await vi.waitFor(() => expect(started.storageHealth().failing).toBe(true));
      let now = NOW;
      vi.spyOn(started, 'now').mockImplementation(() => now);
      expect(inside.storageOpen).toBe(false);
      expect(started.storageHealth()).toMatchObject({ failing: true, reason: 'sql' });

      // Heard from ZET a minute ago: on. The learned tables cannot be read, and nothing is claimed about them.
      inside.adoptCheckpoint(checkpoint(NOW - 60_000), true);
      expect(inside.acquisitionOn).toBe(true);
      inside.loadLearnedOnce();
      expect(inside.learnedLoaded).toBe(false);

      // Meanwhile it learns; the engine holds the tables by reference.
      inside.engine = {};
      const held = inside.learned.nodePasses;
      held['n|1|0'] = 2;
      allow();
      expect(rows()).toBe(before);
      now += STORAGE_RETRY_MS;
      inside.catchUp();
      expect(inside.storageOpen).toBe(true);
      expect(inside.learnedLoaded).toBe(true);
      expect(inside.learned.nodePasses).toBe(held);
      expect(held['n|1|0']).toBe(7);
      expect(started.storageHealth().failing).toBe(false);
      // The switch itself, now readable, has the last word: nobody ever turned this one on.
      expect(inside.acquisitionOn).toBe(false);
    });
  });

  it('polls again also when it was silent for hours, and stays off when it heard nothing for a day', async () => {
    const stub = twinStub(testEnv, 'refused-silent');
    await runInDurableObject(stub, async (_running: TwinDO, state) => {
      refuse(state);
      const started = new TwinDO(state, { ...testEnv, ZET_ACQUISITION_SOURCE: 'fixture' } as Env), inside = started as unknown as Inside;
      await vi.waitFor(() => expect(started.storageHealth().failing).toBe(true));
      vi.spyOn(started, 'now').mockReturnValue(NOW);
      inside.adoptCheckpoint(checkpoint(NOW - 25 * 3_600_000), false);
      expect(inside.acquisitionOn).toBe(false);
      inside.adoptCheckpoint(checkpoint(NOW - 5 * 3_600_000), false);
      expect(inside.acquisitionOn).toBe(true);
    });
  });
});
