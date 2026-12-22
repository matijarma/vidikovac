// The app must never cost anything. Everything it runs on stops at its free limit, except R2: past 10 GB stored,
// Cloudflare bills. (Its reads and writes cannot get there: only the Worker reaches the buckets, and the Worker's own
// 100,000 free requests a day stay far below R2's ten million free reads a month.) So once a day the stored bytes are
// added up (storage-sweep.ts), and above the guard the oldest raw daily archives go, never the newest three months.
export const STORAGE_FREE_BYTES = 10_000_000_000;
export const STORAGE_GUARD_BYTES = 8_000_000_000;
/** Cleaning goes a little below the guard, so it does not run again the next day. */
export const STORAGE_TARGET_BYTES = 7_500_000_000;
/** What the account stores outside the two buckets this Worker sees (the leftover test bucket, 0.14 GB on 22 December 2026). */
export const UNSEEN_BYTES = 200_000_000;
export const KEEP_ARCHIVES = 90;
/** Whether the guard may delete. Off until the owner agrees: above the guard it only writes an email. */
export const MAY_DELETE = false;
export const ARCHIVE = /^private\/history\/\d{4}-\d{2}-\d{2}\.jsonl\.gz$/;

export interface StorageSight { bytes: number; /** Daily archives deleted just now. */ removed: number }

/** Which archives to delete, oldest first, for `bytes` stored to come down to the target. */
export function archivesToRemove(bytes: number, archives: readonly { key: string; size: number }[]): { keys: string[]; bytes: number } {
  const keys: string[] = [];
  if (bytes <= STORAGE_GUARD_BYTES) return { keys, bytes };
  const removable = [...archives].sort((a, b) => a.key.localeCompare(b.key)).slice(0, -KEEP_ARCHIVES);
  for (const archive of removable) {
    if (bytes <= STORAGE_TARGET_BYTES) break;
    keys.push(archive.key);
    bytes -= archive.size;
  }
  return { keys, bytes };
}
