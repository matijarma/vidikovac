// worker/twin/transit-history-store.ts: in production a closed 15-minute
// window waits for a checkpoint that holds it closed before it is sent, so a
// restore from the checkpoint before can never re-send a smaller copy under
// the same (source, sequence).
import { describe, expect, it } from 'vitest';
import { TransitHistoryStore } from '../../worker/twin/transit-history-store';
import { HISTORY_DELIVERY_MS, type HistoryDelivery } from '../../worker/twin/history-delivery';

const T = Math.floor(Date.UTC(2026, 11, 14, 6, 0, 0) / HISTORY_DELIVERY_MS) * HISTORY_DELIVERY_MS;
const OPTIONS = { learningVersion: 'restored', catalogueVersion: 'cat', releaseId: 'r', learningEpoch: null };
const SALTS = { rootSalt: 'a'.repeat(64), salt: 'b'.repeat(64) };
const slice = (fromMs: number) => ({ fromMs, toMs: fromMs + 10_000, fresh: true, joined: true, sourceThroughMs: fromMs + 9_000 });

function storeWithClosedWindow(hold: boolean) {
  const store = new TransitHistoryStore(OPTIONS, SALTS);
  store.holdUntilCheckpointed = hold;
  store.consumeFrame([], { traversalsOnPath: () => [], traversalAt: () => null, traversalsBetween: () => [] } as never, T + 10_000, [slice(T)]);
  store.beginTick(T + HISTORY_DELIVERY_MS + 7_000);
  return store;
}

describe('the history delivery hold', () => {
  it('sends a closed window at once when not held', async () => {
    const store = storeWithClosedWindow(false);
    const sent: HistoryDelivery[] = [];
    await store.sendPending(async (d) => { sent.push(d); return { accepted: true, duplicate: false }; }, T + HISTORY_DELIVERY_MS + 7_000);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ version: 2, sequence: T / HISTORY_DELIVERY_MS, source: store.deliverySource });
  });

  it('holds it until a checkpoint holds it closed, then sends it', async () => {
    const store = storeWithClosedWindow(true);
    const sent: HistoryDelivery[] = [];
    const deliver = async (d: HistoryDelivery) => { sent.push(d); return { accepted: true, duplicate: false }; };
    const closedAt = T + HISTORY_DELIVERY_MS + 7_000;
    await store.sendPending(deliver, closedAt + 10_000);
    expect(sent).toHaveLength(0);
    store.markCheckpointed(closedAt - 1);
    await store.sendPending(deliver, closedAt + 20_000);
    expect(sent).toHaveLength(0);
    store.markCheckpointed(closedAt + 50_000);
    await store.sendPending(deliver, closedAt + 60_000);
    expect(sent).toHaveLength(1);
    expect(store.pendingDeliveries()).toHaveLength(0);
  });

  it('sends without a checkpoint once no restorable checkpoint could re-open the window', async () => {
    const store = storeWithClosedWindow(true);
    const sent: HistoryDelivery[] = [];
    const closedAt = T + HISTORY_DELIVERY_MS + 7_000;
    await store.sendPending(async (d) => { sent.push(d); return { accepted: true, duplicate: false }; }, closedAt + 15 * 60_000 + 1);
    expect(sent).toHaveLength(1);
  });

  it('counts a restored waiting delivery as checkpointed: it was in the checkpoint', async () => {
    const store = storeWithClosedWindow(true);
    const restored = TransitHistoryStore.fromJSON(JSON.parse(JSON.stringify(store.toJSON())), SALTS);
    restored.holdUntilCheckpointed = true;
    const sent: HistoryDelivery[] = [];
    await restored.sendPending(async (d) => { sent.push(d); return { accepted: true, duplicate: false }; }, T + HISTORY_DELIVERY_MS + 20_000);
    expect(sent).toHaveLength(1);
    // A store with no open window declines the expected backfill instead of throwing.
    expect(new TransitHistoryStore(OPTIONS, SALTS).commitExpectedWindow([], T)).toBe(false);
  });
});
