import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import type { Env } from '../../worker/env';
import { archivesToRemove, KEEP_ARCHIVES, STORAGE_FREE_BYTES, STORAGE_GUARD_BYTES, STORAGE_TARGET_BYTES, UNSEEN_BYTES } from '../../worker/city/storage-guard';
import { guardStorage } from '../../worker/city/storage-sweep';

const { MAPS, RECORDINGS } = env as unknown as Env;
const archives = (count: number, size: number) => Array.from({ length: count }, (_, i) => ({
  key: `private/history/${new Date(Date.UTC(2026, 10, 28 + i)).toISOString().slice(0, 10)}.jsonl.gz`, size }));

describe('the storage guard', () => {
  it('leaves everything while the stored bytes are under it', () => {
    expect(archivesToRemove(STORAGE_GUARD_BYTES, archives(365, 17e6))).toEqual({ keys: [], bytes: STORAGE_GUARD_BYTES });
    expect(STORAGE_GUARD_BYTES).toBeLessThan(STORAGE_FREE_BYTES);
  });
  it('removes the oldest archives, just enough, whatever order they are listed in', () => {
    const all = archives(365, 20e6), { keys, bytes } = archivesToRemove(8_010_000_000, [...all].reverse());
    expect(keys).toEqual(all.slice(0, 26).map((a) => a.key));
    expect(bytes).toBeLessThanOrEqual(STORAGE_TARGET_BYTES);
  });
  it('never touches the newest three months, however full it is', () => {
    expect(archivesToRemove(20e9, archives(KEEP_ARCHIVES, 50e6)).keys).toEqual([]);
    expect(archivesToRemove(20e9, archives(KEEP_ARCHIVES + 3, 50e6)).keys).toHaveLength(3);
  });
  it('adds up both buckets page after page and deletes nothing it need not', async () => {
    await MAPS!.put('city/v1/x.json', 'x'.repeat(100));
    await RECORDINGS!.put('private/history/2026-12-01.jsonl.gz', 'y'.repeat(50));
    const paged = { list: (options: R2ListOptions) => RECORDINGS!.list({ ...options, limit: 1 }), delete: () => { throw new Error('nothing to delete'); } } as unknown as R2Bucket;
    await RECORDINGS!.put('zet-rt/v2/a', 'z'.repeat(25));
    const size = async (bucket: R2Bucket) => (await bucket.list()).objects.reduce((n, o) => n + o.size, 0);
    expect(await guardStorage(MAPS!, paged)).toEqual({ bytes: UNSEEN_BYTES + await size(MAPS!) + await size(RECORDINGS!), removed: 0 });
  });
  it('deletes only when it may, and until then tells how much there is', async () => {
    const deleted: string[] = [], full = { list: async () => ({ objects: archives(KEEP_ARCHIVES + 40, 80e6), truncated: false }), delete: async (keys: string[]) => { deleted.push(...keys); } } as unknown as R2Bucket;
    const empty = { list: async () => ({ objects: [], truncated: false }) } as unknown as R2Bucket;
    expect(await guardStorage(empty, full, false)).toEqual({ bytes: UNSEEN_BYTES + (KEEP_ARCHIVES + 40) * 80e6, removed: 0 });
    expect(deleted).toEqual([]);
    expect((await guardStorage(empty, full)).removed).toBe(deleted.length);
    expect(deleted.length).toBeGreaterThan(0);
  });
});
