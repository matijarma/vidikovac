// The state of the app for the public statistics page, once an hour: stats/now.json in R2 (kajima-maps). CatalogueDO
// writes it from its ten-minute look; the page reads the file, so no visitor's request reaches a database.
import type { NowFacts } from '../../shared/stats/now-facts';
import type { SourceState } from '../city/alerts';
import type { TransitReleaseState } from '../city/transit-release';

export const STATS_NOW = 'stats/now.json';
const EVERY_MS = 55 * 60_000; // a look comes every ten minutes, a little early or late

export async function nowIsDue(bucket: R2Bucket, now: number): Promise<boolean> {
  const kept = await bucket.head(STATS_NOW);
  return !kept || now - kept.uploaded.getTime() >= EVERY_MS;
}

export function nowFacts(now: number, release: TransitReleaseState, sources: readonly SourceState[]): NowFacts {
  const live = release.mode === 'release' ? release.release : null;
  return { version: 1, at: new Date(now).toISOString(),
    timetable: live && { version: live.feedVersion, publishedAt: live.builtAt, validUntil: live.departures.validUntil },
    sources: sources.map(({ id, live, at }) => ({ id, live, at: at ?? null })) };
}

export async function putNow(bucket: R2Bucket, facts: NowFacts): Promise<void> {
  await bucket.put(STATS_NOW, JSON.stringify(facts), { httpMetadata: { contentType: 'application/json; charset=utf-8' } });
}
