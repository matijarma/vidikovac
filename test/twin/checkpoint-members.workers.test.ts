// The checkpoint in workerd (rework F9, risk R-2): a body of several gzip members (worker/twin/checkpoint.ts
// checkpointBody) is read back whole by the runtime's own node:zlib, and a checkpoint past
// CHECKPOINT_OVERSIZE_GZ_BYTES is counted, so a twin heading for its isolate's 128 MB shows on /stats before the
// platform's exceededMemoryErrors do.
import { env, runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Env } from '../../worker/env';
import { twinStub, type TwinDO } from '../../worker/do/twin-do';
import { CHECKPOINT_KEY, CHECKPOINT_MEMBER_CHARS, CHECKPOINT_OVERSIZE_GZ_BYTES, readCheckpointAtAnyAge, writeCheckpoint, type TwinCheckpoint } from '../../worker/twin/checkpoint';
import { setTwinRecordingBucketForTest } from '../../worker/twin/seams';
import { emptySinks, fakeBucket, type GoldenSinks } from './golden-harness';

const testEnv = env as unknown as Env;
let sinks: GoldenSinks;

/** A checkpoint whose fleet is `chars` characters of hex: random, so it gzips to about half of that. */
function snapshotOf(chars: number, savedAtMs: number): TwinCheckpoint {
  const hex = Array.from({ length: 256 }, (_, b) => b.toString(16).padStart(2, '0'));
  const parts: string[] = [];
  for (let left = chars / 2; left > 0; left -= 65_536) {
    const chunk = crypto.getRandomValues(new Uint8Array(Math.min(65_536, left)));
    let part = '';
    for (const b of chunk) part += hex[b];
    parts.push(part);
  }
  const state = parts.join('');
  return { version: 1, savedAtMs, deploymentId: null, releaseId: null, collector: { poll: { sequence: 1 } } as never, state,
    forecast: null, observation: null, counters: { day: null, hour: null, rows: [], unsent: [] } };
}

beforeEach(() => {
  sinks = emptySinks();
  setTwinRecordingBucketForTest(fakeBucket(sinks));
});

afterEach(() => setTwinRecordingBucketForTest(null));

describe('the checkpoint in workerd', () => {
  it('reads a body of several gzip members back whole', async () => {
    const snapshot = snapshotOf(3 * CHECKPOINT_MEMBER_CHARS + 1000, Date.now());
    const written = await writeCheckpoint(testEnv, snapshot);
    expect(written.rawBytes).toBe(JSON.stringify(snapshot).length);
    expect(sinks.objects.get(CHECKPOINT_KEY)!.byteLength).toBe(written.gzBytes);
    const read = await readCheckpointAtAnyAge(testEnv, snapshot.savedAtMs);
    expect(read?.fresh).toBe(true);
    expect(read?.checkpoint.state).toBe(snapshot.state);
    expect(read?.checkpoint).toEqual(snapshot);
  });

  it('counts a checkpoint past the oversize mark, and not one below it', async () => {
    const stub = twinStub(testEnv, 'checkpoint-oversize');
    const counted = await runInDurableObject(stub, async (instance: TwinDO) => {
      const self = instance as unknown as { snapshot: () => TwinCheckpoint };
      const oversize = (rows: ReturnType<TwinDO['countersForTest']>) =>
        rows.find((r) => r.event === 'twin_measurement' && r.dim1 === 'checkpoint' && r.dim2 === 'oversize')?.count ?? 0;
      self.snapshot = () => snapshotOf(1_000_000, instance.now());
      await instance.checkpointNow();
      const small = oversize(instance.countersForTest());
      // Hex gzips to a little over half its length: past the mark at 2.2 times it.
      self.snapshot = () => snapshotOf(Math.ceil(CHECKPOINT_OVERSIZE_GZ_BYTES * 2.2 / 2) * 2, instance.now());
      const receipt = await instance.checkpointNow();
      return { small, large: oversize(instance.countersForTest()), receipt };
    });
    expect(counted.small).toBe(0);
    expect(counted.large).toBe(1);
    expect(Object.keys(counted.receipt).sort()).toEqual(['key', 'releaseId', 'sha256']);
    const stored = [...sinks.objects.entries()].filter(([key]) => key === CHECKPOINT_KEY);
    expect(stored[0][1].byteLength).toBeGreaterThan(CHECKPOINT_OVERSIZE_GZ_BYTES);
  });
});
