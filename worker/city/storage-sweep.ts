// The storage guard's side of R2 (storage-guard.ts decides what goes).
import { ARCHIVE, archivesToRemove, MAY_DELETE, UNSEEN_BYTES, type StorageSight } from './storage-guard';

/** Adds up both buckets (a list call per thousand objects, about seven a day) and keeps them under the guard. */
export async function guardStorage(maps: R2Bucket, recordings: R2Bucket, mayDelete = MAY_DELETE): Promise<StorageSight> {
  const archives: { key: string; size: number }[] = [];
  let stored = UNSEEN_BYTES;
  for (const bucket of [maps, recordings]) {
    let cursor: string | undefined;
    do {
      const page: R2Objects = await bucket.list({ cursor });
      for (const { key, size } of page.objects) {
        stored += size;
        if (bucket === recordings && ARCHIVE.test(key)) archives.push({ key, size });
      }
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor);
  }
  const { keys, bytes } = archivesToRemove(stored, mayDelete ? archives : []);
  for (let i = 0; i < keys.length; i += 1000) await recordings.delete(keys.slice(i, i + 1000));
  return { bytes, removed: keys.length };
}
