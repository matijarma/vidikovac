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

const MANIFESTS = 'transit/releases/manifests/';
/** Manifests older than this were copied here in the move of December 2026: their dates say nothing about ZET's timetable. */
const OWN_SINCE = Date.parse('2026-12-10T00:00:00Z');
/** The timetables taken over, one entry per number with the first date seen. Old manifests are cleaned away and every build
 *  writes a new one, so a date already published is kept. */
export async function renewals(bucket: R2Bucket): Promise<NonNullable<NowFacts['renewals']>> {
  const first = new Map<string, number>();
  const published = await bucket.get(STATS_NOW).then((o) => o?.json<NowFacts>()).catch(() => null);
  for (const { version, at } of published?.renewals ?? []) first.set(version, Date.parse(at));
  for (const { key, uploaded } of (await bucket.list({ prefix: MANIFESTS })).objects) {
    const version = /^(\d{6})-/.exec(key.slice(MANIFESTS.length))?.[1];
    if (version && uploaded.getTime() >= OWN_SINCE && uploaded.getTime() < (first.get(version) ?? Infinity)) first.set(version, uploaded.getTime());
  }
  return [...first].sort((a, b) => a[1] - b[1]).slice(-20).map(([version, at]) => ({ version, at: new Date(at).toISOString() }));
}

export function nowFacts(now: number, release: TransitReleaseState, sources: readonly SourceState[], more: Pick<NowFacts, 'renewals' | 'checks'> = {}): NowFacts {
  const live = release.mode === 'release' ? release.release : null;
  return { version: 1, at: new Date(now).toISOString(),
    timetable: live && { version: live.feedVersion, publishedAt: live.builtAt, validUntil: live.departures.validUntil },
    sources: sources.map(({ id, live, at }) => ({ id, live, at: at ?? null })), ...more };
}

export async function putNow(bucket: R2Bucket, facts: NowFacts): Promise<void> {
  await bucket.put(STATS_NOW, JSON.stringify(facts), { httpMetadata: { contentType: 'application/json; charset=utf-8' } });
}
