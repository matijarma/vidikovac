// The timetable keeper's side of R2 (worker/city/release-keeper.ts decides, this reads, checks and cleans up).
import { BUILD_STATUS_KEY, CONFIRMED_KEY, decodeBuildStatus, decodeConfirmed, decodeRejected, REJECTED_KEY } from '../../shared/transit-builds';
import { decodeRetainedReleases, type TransitRelease } from '../../shared/transit-release';
import { CITY_PREFIX } from './catalogue';
import { expireReleases, type KeeperSight } from './release-keeper';
import { RETAINED_RELEASES_KEY } from './transit-release';

/** A JSON object of this bucket: null when there is none. Throws when R2 does not answer, which is not the same. */
async function readJson(bucket: R2Bucket, key: string, maxBytes = 1_000_000): Promise<unknown> {
  const object = await bucket.get(key);
  if (object === null) return null;
  if (object.size > maxBytes) { await object.body.cancel(); return null; }
  try { return JSON.parse(await object.text()); } catch { return null; }
}
export async function readBuilds(bucket: R2Bucket): Promise<Pick<KeeperSight, 'build' | 'confirmed' | 'rejected'>> {
  const [status, confirmed, rejected] = await Promise.all([readJson(bucket, BUILD_STATUS_KEY), readJson(bucket, CONFIRMED_KEY), readJson(bucket, REJECTED_KEY)]);
  return { build: decodeBuildStatus(status), confirmed: decodeConfirmed(confirmed), rejected: decodeRejected(rejected) };
}

/** Whether R2 holds every departure file of the release at its size; null when R2 does not answer. */
export async function departuresStored(bucket: R2Bucket, release: TransitRelease): Promise<boolean | null> {
  const files = [...new Map(release.zet.chunks.map((c) => [c.hash, c.bytes]))];
  try {
    const heads = await Promise.all(files.map(([hash]) => bucket.head(`${CITY_PREFIX}chunks/${hash}.json`)));
    return heads.every((head, i) => head !== null && head.size === files[i][1]);
  } catch { return null; }
}

/** Deletes what only expired releases used. `inUse` are chunks other catalogues name. The files go first: a cleanup cut
 *  short is then repeated from the registry, which still names them. Returns the releases removed. */
export async function cleanReleases(bucket: R2Bucket, now: number, needed: readonly (string | null | undefined)[], inUse: ReadonlySet<string>): Promise<string[]> {
  const object = await bucket.get(RETAINED_RELEASES_KEY);
  if (object === null) return [];
  const { registry, gone, chunks } = expireReleases(decodeRetainedReleases(JSON.parse(await object.text())), now, needed);
  if (gone.length === 0) return [];
  const keys = chunks.filter((hash) => !inUse.has(hash)).map((hash) => `${CITY_PREFIX}chunks/${hash}.json`);
  for (const id of gone) {
    keys.push(`transit/releases/manifests/${id}.json`);
    keys.push(...(await bucket.list({ prefix: `transit/releases/artefacts/${id}/` })).objects.map((o) => o.key));
  }
  for (let i = 0; i < keys.length; i += 1000) await bucket.delete(keys.slice(i, i + 1000));
  // A build may have registered a release meanwhile; then the registry is left for the next cleanup.
  await bucket.put(RETAINED_RELEASES_KEY, JSON.stringify(registry, null, 1) + '\n', { onlyIf: { etagMatches: object.etag }, httpMetadata: { contentType: 'application/json' } });
  return gone;
}
