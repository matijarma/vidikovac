// A MetricsDO stand-in whose writes stay in flight until the test lets them land,
// for the routes that hand their counter write to ctx.waitUntil
// (worker/metrics.ts recordMetric). Plain promises only, so the same fake serves
// the node unit project and the workerd one. It replaces the METRICS_DO binding,
// so the code under test runs its real default path down to `stub.recordBatch`.
import type { Env } from '../../worker/env';

export interface PendingWrite {
  /** The Zagreb day and hour the one-row batch named. */
  day: string;
  hour: number;
  event: string;
  dim1: string;
  dim2: string;
  /** True once `land()` ran: the row a real MetricsDO would have written. */
  committed: boolean;
  /** The write succeeds. */
  land(): void;
  /** The write fails, as an overloaded or unreachable MetricsDO would. */
  fail(error: unknown): void;
}

/** A METRICS_DO binding whose `recordBatch` answers only when the test says so (one write per one-row batch). */
export function delayedMetrics(): { binding: Env['METRICS_DO']; writes: PendingWrite[] } {
  const writes: PendingWrite[] = [];
  const stub = {
    recordBatch(rows: readonly { day: string; hour: number; event: string; dim1: string; dim2: string; count: number }[]): Promise<{ stored: number; dropped: number; repeated: number }> {
      const [row] = rows;
      return new Promise((resolve, reject) => {
        const write: PendingWrite = {
          day: row!.day,
          hour: row!.hour,
          event: row!.event,
          dim1: row!.dim1,
          dim2: row!.dim2,
          committed: false,
          land: () => {
            write.committed = true;
            resolve({ stored: 1, dropped: 0, repeated: 0 });
          },
          fail: (error) => reject(error),
        };
        writes.push(write);
      });
    },
  };
  const binding = { idFromName: (name: string) => ({ name }), get: () => stub };
  return { binding: binding as unknown as Env['METRICS_DO'], writes };
}

/** A METRICS_DO binding that throws while the stub is being built. */
export function brokenMetrics(): Env['METRICS_DO'] {
  return {
    idFromName(): never {
      throw new Error('boom: METRICS_DO not configured');
    },
  } as unknown as Env['METRICS_DO'];
}

/** An ExecutionContext that keeps whatever it is handed and does nothing else. */
export function holdingContext(): { ctx: ExecutionContext; held: Promise<unknown>[] } {
  const held: Promise<unknown>[] = [];
  const ctx = {
    waitUntil: (promise: Promise<unknown>) => {
      held.push(promise);
    },
    passThroughOnException: () => undefined,
    props: {},
  } as unknown as ExecutionContext;
  return { ctx, held };
}

/** Whether `promise` settles within a few turns of the event loop (timers included). */
export async function settlesSoon(promise: Promise<unknown>, turns = 5): Promise<boolean> {
  let settled = false;
  promise.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  for (let turn = 0; turn < turns && !settled; turn += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  return settled;
}

/** How many of `promises` are still unsettled after a few turns of the event loop. */
export async function unsettledCount(promises: readonly Promise<unknown>[]): Promise<number> {
  const results = await Promise.all(promises.map((promise) => settlesSoon(promise)));
  return results.filter((settled) => !settled).length;
}
