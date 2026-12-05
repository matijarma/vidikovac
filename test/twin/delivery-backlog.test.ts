// worker/twin/transit-history-store.ts when the history object does not
// answer, or answers no (rework L5, review findings 2, 3 and 5):
// - the deliveries waiting are capped by their bytes as well as their number,
//   because every one rides in each 2-minute checkpoint;
// - a delivery dropped past the cap takes its cells, visits and coverage with
//   it, but not its expected boardings, which nothing would generate again;
// - the expected-boarding backfill waits while a backlog builds;
// - a definitive refusal is dropped and counted, never retried; a failed call is.
import { describe, expect, it } from 'vitest';
import { BACKFILL_PAUSE_WINDOWS, TransitHistoryStore, type ObservationSnapshot } from '../../worker/twin/transit-history-store';
import { createTransitObservationRuntime } from '../../worker/twin/transit-runtime';
import { HISTORY_DELIVERY_MS, HISTORY_UNACKED_CAP, HISTORY_UNACKED_MAX_BYTES, type HistoryDelivery, type HistoryDeliveryAck } from '../../worker/twin/history-delivery';
import { deliverySource } from '../../worker/twin/delivery';
import { emptyState } from '../../worker/twin/state';
import type { ExpectedBoardingOccurrence } from '../../shared/motion/arrival-opportunities';

const WINDOW = HISTORY_DELIVERY_MS;
const T = Math.floor(Date.UTC(2026, 11, 14, 6, 0, 0) / WINDOW) * WINDOW;
const HOUR = 3_600_000;
const OPTIONS = { learningVersion: 'restored', catalogueVersion: 'cat', releaseId: 'r', learningEpoch: null };
const SALTS = { rootSalt: 'a'.repeat(64), salt: 'b'.repeat(64) };
const LOOKUP = { traversalsOnPath: () => [], traversalAt: () => null, traversalsBetween: () => [] } as never;
const ACK: HistoryDeliveryAck = { accepted: true, duplicate: false };
const slice = (fromMs: number) => ({ fromMs, toMs: fromMs + 10_000, fresh: true, joined: true, sourceThroughMs: fromMs + 9_000 });

function occurrence(key: string, scheduledMs: number, pad = 0): ExpectedBoardingOccurrence {
  return {
    key,
    scope: { mode: 'tram', routeId: '3', direction: 0, platformId: 'platform', proxy: 'arrival' },
    serviceSpellId: 'p'.repeat(pad) || 'service',
    serviceDate: '2026-12-14',
    epoch: { releaseId: 'r', methodVersion: 'transit-episodes-v1', compatibilityKey: 'platform-windows-25m-v1', continuityId: 'transit-episodes-v1' },
    originalScheduledMs: scheduledMs,
    eventId: null,
    eligibility: 'eligible',
    observedService: false,
    trustedActiveTripNoService: false,
    genericCanceled: false,
  } as ExpectedBoardingOccurrence;
}

/** A closed delivery of about `bytes` JSON bytes (one big coverage slice's routeId), with the given expectations. */
function bigDelivery(sequence: number, bytes: number, expected: ExpectedBoardingOccurrence[] = []): HistoryDelivery {
  const fromMs = sequence * WINDOW;
  return {
    version: 2, source: deliverySource(SALTS.rootSalt), sequence, month: '2026-12', fromMs, throughMs: fromMs + WINDOW,
    cells: [], visits: [], expected,
    coverage: [{ fromMs, toMs: fromMs + 10_000, fresh: true, joined: true, sourceThroughMs: null, routeId: 'r'.repeat(bytes) }],
  };
}

function snapshotWith(unacked: HistoryDelivery[], windowIndex: number): ObservationSnapshot {
  const store = new TransitHistoryStore(OPTIONS, SALTS);
  store.beginTick(windowIndex * WINDOW);
  const saved = JSON.parse(JSON.stringify(store.toJSON())) as ObservationSnapshot;
  return { ...saved, unacked, unackedClosedAt: unacked.map((d) => d.throughMs) };
}

describe('the waiting deliveries, capped by bytes', () => {
  it('drops the oldest past HISTORY_UNACKED_MAX_BYTES, counts it, and keeps the newest', () => {
    const seq = T / WINDOW;
    const quarter = Math.floor(HISTORY_UNACKED_MAX_BYTES / 4);
    const store = TransitHistoryStore.fromJSON(snapshotWith([bigDelivery(seq, quarter), bigDelivery(seq + 1, quarter), bigDelivery(seq + 2, quarter)], seq + 3), SALTS);
    const dropped: string[] = [];
    store.onDropped = (month) => dropped.push(month);
    expect(store.unackedBytes()).toBeLessThan(HISTORY_UNACKED_MAX_BYTES);
    // The open window closes with a fourth quarter: past the byte cap, far below the count cap.
    store.consumeFrame([], LOOKUP, (seq + 3) * WINDOW + 20_000, [{ ...slice((seq + 3) * WINDOW), routeId: 'r'.repeat(quarter) }]);
    store.beginTick((seq + 4) * WINDOW);
    expect(store.pendingDeliveries().map((d) => d.sequence)).toEqual([seq + 1, seq + 2, seq + 3]);
    expect(store.unackedBytes()).toBeLessThanOrEqual(HISTORY_UNACKED_MAX_BYTES);
    expect(store.counter('history-dropped-deliveries')).toBe(1);
    expect(dropped).toEqual(['2026-12']);
    // The cap is counted again after a restore: the bytes are recomputed.
    const restored = TransitHistoryStore.fromJSON(JSON.parse(JSON.stringify(store.toJSON())), SALTS);
    expect(restored.unackedBytes()).toBe(store.unackedBytes());
  });

  it('never drops the only waiting delivery, however large', () => {
    const seq = T / WINDOW;
    const store = TransitHistoryStore.fromJSON(snapshotWith([], seq), SALTS);
    store.consumeFrame([], LOOKUP, seq * WINDOW + 20_000, [{ ...slice(seq * WINDOW), routeId: 'r'.repeat(HISTORY_UNACKED_MAX_BYTES + 1) }]);
    store.beginTick((seq + 1) * WINDOW);
    expect(store.pendingDeliveries()).toHaveLength(1);
    expect(store.counter('history-dropped-deliveries')).toBe(0);
  });

  it('carries a dropped delivery\'s expected boardings into the open window, the newest body of a key winning', () => {
    const seq = T / WINDOW;
    const third = Math.floor(HISTORY_UNACKED_MAX_BYTES / 3);
    const older = occurrence('x-2', T + HOUR + 60_000);
    const newer = { ...older, observedService: true };
    const store = TransitHistoryStore.fromJSON(snapshotWith([
      bigDelivery(seq, third, [occurrence('x-1', T + HOUR), older]),
      bigDelivery(seq + 1, third, [newer]),
      bigDelivery(seq + 2, third),
    ], seq + 3), SALTS);
    // Closing a fourth third drops the two oldest at once.
    store.consumeFrame([], LOOKUP, (seq + 3) * WINDOW + 20_000, [{ ...slice((seq + 3) * WINDOW), routeId: 'r'.repeat(third) }]);
    store.beginTick((seq + 4) * WINDOW);
    expect(store.pendingDeliveries().map((d) => d.sequence)).toEqual([seq + 2, seq + 3]);
    expect(store.counter('history-dropped-deliveries')).toBe(2);
    const part = store.toJSON().window!.parts.find((p) => p.month === '2026-12')!;
    expect(part.expected).toEqual([occurrence('x-1', T + HOUR), newer]);
    // They leave with the next window.
    store.beginTick((seq + 5) * WINDOW);
    expect(store.pendingDeliveries().at(-1)).toMatchObject({ sequence: seq + 4, expected: [occurrence('x-1', T + HOUR), newer] });
  });
});

describe('the expected-boarding backfill under a backlog', () => {
  it(`waits while ${BACKFILL_PAUSE_WINDOWS} windows wait, and resumes when they are acknowledged`, async () => {
    const store = new TransitHistoryStore(OPTIONS, SALTS);
    store.consumeFrame([], LOOKUP, T + 20_000, [slice(T)]);
    store.beginTick(T + WINDOW);
    // One window waiting is the normal minute before the next checkpoint: the backfill goes on.
    expect(store.expectationsPaused()).toBe(false);
    expect(store.commitExpectedWindow([occurrence('a', T + HOUR)], T + 60_000)).toBe(true);
    store.consumeFrame([], LOOKUP, T + WINDOW + 20_000, [slice(T + WINDOW)]);
    store.beginTick(T + 2 * WINDOW);
    expect(store.expectationsPaused()).toBe(true);
    expect(store.commitExpectedWindow([occurrence('b', T + HOUR + 60_000)], T + 120_000)).toBe(false);
    expect(store.expectedThrough()).toBe(T + 60_000);
    await store.sendPending(async () => ACK, T + 2 * WINDOW);
    expect(store.expectationsPaused()).toBe(false);
    expect(store.commitExpectedWindow([occurrence('b', T + HOUR + 60_000)], T + 120_000)).toBe(true);
  });
});

describe('a refusal and a failure', () => {
  it('drops and counts a definitive refusal, sends on, and retries only a failed call', async () => {
    const store = new TransitHistoryStore(OPTIONS, SALTS);
    const refusedMonths: string[] = [];
    store.onRefused = (month) => refusedMonths.push(month);
    for (let i = 0; i < 3; i++) {
      store.consumeFrame([], LOOKUP, T + i * WINDOW + 20_000, [slice(T + i * WINDOW)]);
      store.beginTick(T + (i + 1) * WINDOW);
    }
    const first = T / WINDOW;
    const calls: number[] = [];
    const answer = new Map<number, () => HistoryDeliveryAck>([
      [first, () => ({ accepted: false, duplicate: false })],
      [first + 1, () => { throw new Error('history: unavailable'); }],
    ]);
    const deliver = async (d: HistoryDelivery) => {
      calls.push(d.sequence);
      return (answer.get(d.sequence) ?? (() => ACK))();
    };
    const now = T + 3 * WINDOW;
    await store.sendPending(deliver, now);
    // Refused: gone and counted, and the round went on to the next, which failed and stays.
    expect(calls).toEqual([first, first + 1]);
    expect(store.pendingDeliveries().map((d) => d.sequence)).toEqual([first + 1, first + 2]);
    expect(store.counter('history-refused-deliveries')).toBe(1);
    expect(store.counter('history-delivery-failures')).toBe(1);
    expect(refusedMonths).toEqual(['2026-12']);
    // An answer that is neither an acknowledgement nor a refusal is retried too.
    answer.set(first + 1, () => ({}) as HistoryDeliveryAck);
    await store.sendPending(deliver, now + 600_000);
    expect(store.pendingDeliveries().map((d) => d.sequence)).toEqual([first + 1, first + 2]);
    answer.delete(first + 1);
    await store.sendPending(deliver, now + 1_200_000);
    expect(store.pendingDeliveries()).toHaveLength(0);
    // The refused delivery was asked once only.
    expect(calls.filter((s) => s === first)).toHaveLength(1);
  });
});

describe('a checkpoint too old to resume from', () => {
  it('still owes its closed deliveries and its open window, and nothing else', () => {
    const store = new TransitHistoryStore(OPTIONS, SALTS);
    store.consumeFrame([], LOOKUP, T + 20_000, [slice(T)]);
    store.beginTick(T + WINDOW);
    store.consumeFrame([], LOOKUP, T + WINDOW + 20_000, [slice(T + WINDOW)]);
    store.commitExpectedWindow([occurrence('a', T + HOUR)], T + 60_000);
    const saved = JSON.parse(JSON.stringify(store.toJSON())) as ObservationSnapshot;
    const reduced = TransitHistoryStore.closedOnly(saved);
    expect(reduced).toMatchObject({ cursors: [], aliases: [], window: null, expected: null, lastReceipt: null });
    const restored = TransitHistoryStore.fromJSON(reduced, SALTS);
    expect(restored.pendingDeliveries().map((d) => d.sequence)).toEqual([T / WINDOW, T / WINDOW + 1]);
    expect(restored.pendingDeliveries()[1].expected.map((e) => e.key)).toEqual(['a']);
    expect(restored.expectedThrough()).toBeNull();
  });
});

describe('a history object that does not answer for 5 hours', () => {
  /** Ticks every 10 s for `hours`, the history object failing in [outageFrom, outageTo); every expectation generated and every one delivered. */
  async function run(outage: { fromMs: number; toMs: number } | null, hours: number) {
    const store = new TransitHistoryStore(OPTIONS, SALTS);
    const generated: string[] = [];
    const delivered: string[] = [];
    let now = T;
    const tasks: Promise<void>[] = [];
    const runtime = createTransitObservationRuntime(store, LOOKUP, () => null, {
      expected: (from, to) => {
        const out: ExpectedBoardingOccurrence[] = [];
        for (let m = Math.ceil(from / 60_000) * 60_000; m < to; m += 60_000) out.push(occurrence(`e-${m}`, m, 400));
        generated.push(...out.map((o) => o.key));
        return out;
      },
      deliver: async (d) => {
        if (outage && now >= outage.fromMs && now < outage.toMs) throw new Error('history: unavailable');
        delivered.push(...d.expected.map((e) => e.key));
        return ACK;
      },
      background: (p) => { tasks.push(p); },
    });
    for (; now < T + hours * HOUR; now += 10_000) {
      runtime.checkpoint(emptyState(), null, now, () => {});
      await Promise.all(tasks.splice(0));
    }
    return { store, generated, delivered };
  }

  it('loses no expected boarding: the same ones reach it as without the outage', { timeout: 120_000 }, async () => {
    const outage = { fromMs: T + 30 * 60_000, toMs: T + 30 * 60_000 + 5 * HOUR };
    const broken = await run(outage, 9);
    const healthy = await run(null, 9);
    // The outage outlasted the cap: windows were dropped, and counted.
    expect(5 * HOUR / WINDOW).toBeGreaterThan(HISTORY_UNACKED_CAP);
    expect(broken.store.counter('history-dropped-deliveries')).toBeGreaterThan(0);
    expect(broken.store.pendingDeliveries()).toHaveLength(0);
    // Every expectation generated reached the history object once, and they are the healthy run's.
    expect(new Set(broken.delivered).size).toBe(broken.delivered.length);
    expect([...broken.delivered].sort()).toEqual([...broken.generated].sort());
    expect([...broken.delivered].sort()).toEqual([...healthy.delivered].sort());
    expect(broken.generated.length).toBeGreaterThan(9 * 60);
  });
});
