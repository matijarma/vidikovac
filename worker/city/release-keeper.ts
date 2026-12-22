// Keeps ZET's timetable current with nobody's help. Woken by the cron through CatalogueDO, it compares what is live
// with what ZET publishes and what the vehicles do, and when they part it asks Cloudflare for a build
// (scripts/ci-release.mjs), which picks, cuts, checks and deploys the timetable. Then it watches the new release work:
// one that does is confirmed (the file a later build falls back to), one that clearly made things worse is rejected and
// replaced. Everything it decides is in `decide`, a pure function of what was seen.
import type { BuildStatus, ConfirmedRelease, RejectedSources, UpstreamDecision } from '../../shared/transit-builds';
import type { AlertsView } from './alerts';
import type { RetainedReleases, TransitRelease } from '../../shared/transit-release';

const MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
/** Over half of the live trips unknown for this long: the vehicles run another timetable than ours. */
export const UNMATCHED_MS = 15 * MINUTE;
export const UNMATCHED_SHARE = 0.5;
/** Fewer trips on the road than this say nothing about the timetable (the small hours). */
export const MIN_TRIPS = 20;
/** Departures are cut for two weeks; with less than this left they are cut again. */
export const MIN_DEPARTURE_DAYS = 7;
/** A build asked for is waited on this long; then it is taken for lost. */
export const BUILD_WAIT_MS = 40 * MINUTE;
/** A build that ended well is live within this long, or its deploy failed. */
export const DEPLOY_WAIT_MS = 20 * MINUTE;
export const MAX_BUILDS_A_DAY = 8;
/** Known share of trips a release needs, on two looks in a row, to be confirmed. */
export const CONFIRM_SHARE = 0.9;
/** Looks in a row a new release must be clearly worse than the one before it to be rejected. */
export const REJECT_LOOKS = 3;
/** Departure files of releases older than this are deleted, never the live, confirmed or newest ones. */
export const KEEP_RELEASES_MS = 14 * DAY;

export type BuildReason = 'new-archive' | 'timetable-starts' | 'archive-again' | 'trips-unmatched' | 'departures-short' | 'not-deployed' | 'release-rejected' | 'files-missing';

export interface KeeperState {
  /** The archive's Last-Modified at the last hourly look, ISO. */
  archiveModified: string | null;
  unmatchedSince: number | null;
  /** The build asked for and not yet heard of. */
  pending: { at: number; reason: BuildReason } | null;
  /** When builds were asked for, the last day's. */
  asked: number[];
  /** Per cause: how often a build was asked for and when last; a cause that stays waits longer each time. */
  causes: Record<string, { times: number; at: number }>;
  /** The live release's first looks, until it is confirmed or rejected. */
  watch: { releaseId: string; since: number; good: number; bad: number; before: number | null } | null;
  /** The known share of live trips at the last look that could tell. */
  share: number | null;
  /** The last time a build could not be asked for, and why. */
  hookError: string | null;
  checkedAt: number | null;
  /** When the live release's departure files were last found in R2, and old ones last cleaned up. */
  filesAt: number;
  cleanedAt: number;
}
export const EMPTY_STATE: KeeperState = {
  archiveModified: null, unmatchedSince: null, pending: null, asked: [], causes: {}, watch: null, share: null, hookError: null, checkedAt: null, filesAt: 0, cleanedAt: 0,
};

export interface KeeperSight {
  now: number;
  /** Today in Zagreb, YYYY-MM-DD. */
  today: string;
  live: TransitRelease | null;
  build: BuildStatus | null;
  confirmed: ConfirmedRelease | null;
  rejected: RejectedSources['sources'];
  /** Trips on the road and how many of them the live timetable lacks; null when the live data is not current. */
  trips: { total: number; unknown: number } | null;
  /** Whether every departure file of the live release is in R2; null when not looked at or not known. */
  departuresStored: boolean | null;
}
export interface KeeperDecision {
  state: KeeperState;
  build: BuildReason | null;
  confirm: ConfirmedRelease | null;
  reject: RejectedSources['sources'][number] | null;
}

/** 1, 2, 4 … 24 hours after the first, second, third … build for the same cause. */
export const waitAfter = (times: number): number => Math.min(DAY, HOUR * 2 ** Math.max(0, times - 1));

export function decide(before: KeeperState, sight: KeeperSight): KeeperDecision {
  const { now, live, build, confirmed } = sight;
  const state: KeeperState = { ...before, asked: before.asked.filter((at) => now - at < DAY),
    causes: Object.fromEntries(Object.entries(before.causes).filter(([, c]) => now - c.at < 7 * DAY)) };
  const known = sight.trips !== null && sight.trips.total >= MIN_TRIPS ? 1 - sight.trips.unknown / sight.trips.total : null;

  if (known === null) state.unmatchedSince = sight.trips === null ? null : state.unmatchedSince;
  else state.unmatchedSince = known < 1 - UNMATCHED_SHARE ? state.unmatchedSince ?? now : null;
  if (state.pending && ((build !== null && Date.parse(build.startedAt) >= state.pending.at - MINUTE) || now - state.pending.at > BUILD_WAIT_MS)) state.pending = null;

  // A new release on the road: does it work?
  let confirm: ConfirmedRelease | null = null, reject: KeeperDecision['reject'] = null;
  const newer = isNewer(state.archiveModified, build);
  if (live === null || live.releaseId === confirmed?.releaseId) state.watch = null;
  else {
    const watch = state.watch?.releaseId === live.releaseId ? { ...state.watch } : { releaseId: live.releaseId, since: now, good: 0, bad: 0, before: state.share };
    if (known !== null) {
      const good = known >= CONFIRM_SHARE;
      const worse = known < 1 - UNMATCHED_SHARE && watch.before !== null && watch.before >= 0.8;
      watch.good = good ? watch.good + 1 : 0;
      watch.bad = worse ? watch.bad + 1 : 0;
    }
    state.watch = watch;
    if (watch.good >= 2 && sight.departuresStored === true) {
      confirm = { schema: 1, releaseId: live.releaseId, sourceSha256: live.sourceZipSha256, feedVersion: live.feedVersion, builtAt: live.builtAt, at: new Date(now).toISOString() };
      state.watch = null;
    } else if (watch.bad >= REJECT_LOOKS && !newer && confirmed !== null && confirmed.sourceSha256 !== live.sourceZipSha256
      && !sight.rejected.some((r) => r.sha256 === live.sourceZipSha256)) {
      reject = { sha256: live.sourceZipSha256, releaseId: live.releaseId, at: new Date(now).toISOString(),
        reason: `${Math.round(known! * 100)} % of live trips known, ${Math.round(watch.before! * 100)} % before it` };
    }
  }
  if (known !== null) state.share = known;

  let ask: BuildReason | null = null;
  if (state.pending === null && state.asked.length < MAX_BUILDS_A_DAY) {
    // The first cause whose turn it is: one still waiting for its retry never holds up another.
    const due = causesOf(state, sight, newer, reject !== null).find(({ key, notBefore }) => {
      const tried = state.causes[key];
      return tried ? now - tried.at >= waitAfter(tried.times) : now >= notBefore;
    });
    if (due) {
      ask = due.reason;
      state.causes[due.key] = { times: (state.causes[due.key]?.times ?? 0) + 1, at: now };
      state.asked.push(now);
      state.pending = { at: now, reason: due.reason };
    }
  }
  return { state, build: ask, confirm, reject };
}

/** ZET has a file no build has looked at. */
function isNewer(archiveModified: string | null, build: BuildStatus | null): boolean {
  return archiveModified !== null && archiveModified !== (build?.upstream.lastModified ?? null);
}

interface Cause { reason: BuildReason; /** What its retries are counted under. */ key: string; /** The first build for it waits until then. */ notBefore: number }
/** Every reason a build is needed now, the most pressing first. */
function causesOf(state: KeeperState, sight: KeeperSight, newer: boolean, justRejected: boolean): Cause[] {
  const { now, live, build } = sight, causes: Cause[] = [];
  const add = (reason: BuildReason, key: string, notBefore = 0): void => { causes.push({ reason, key, notBefore }); };
  if (live !== null && (justRejected || sight.rejected.some((r) => r.sha256 === live.sourceZipSha256))) add('release-rejected', `rejected:${live.sourceZipSha256}`);
  if (live !== null && sight.departuresStored === false) add('files-missing', `files:${live.releaseId}`);
  if (newer) add('new-archive', `archive:${state.archiveModified}`);
  if (build?.release && live !== null && build.release.releaseId !== live.releaseId) add('not-deployed', `deploy:${build.release.releaseId}`, Date.parse(build.finishedAt) + DEPLOY_WAIT_MS);
  const upstream = build?.upstream;
  if (upstream?.decision === 'waiting' && upstream.startsOn !== null && upstream.startsOn <= sight.today) add('timetable-starts', `starts:${upstream.sha256}`);
  if (state.unmatchedSince !== null) add('trips-unmatched', `unmatched:${live?.sourceZipSha256 ?? ''}:${state.archiveModified ?? ''}`, state.unmatchedSince + UNMATCHED_MS);
  if (live !== null && Date.parse(live.departures.validUntil) - now < MIN_DEPARTURE_DAYS * DAY) add('departures-short', `short:${live.releaseId}`);
  if (build !== null && upstream !== undefined) {
    // The vehicles or ZET's server may tell another story in an hour; the same bytes fail the same way until the code changes.
    const wait = ({ unproven: HOUR, worse: HOUR, unavailable: HOUR, failed: DAY } as Partial<Record<UpstreamDecision, number>>)[upstream.decision];
    if (wait !== undefined) add('archive-again', `again:${upstream.decision}:${upstream.sha256 ?? ''}`, Date.parse(build.finishedAt) + wait);
  }
  return causes;
}

// ---------------------------------------------------------------------------
// What /stats and the alerts read.

/** What the keeper last saw, for the status page: facts, no judgement. */
export interface KeeperView {
  checkedAtMs: number | null;
  live: { releaseId: string; feedVersion: string; validUntil: string } | null;
  confirmedReleaseId: string | null;
  build: BuildStatus | null;
  pending: KeeperState['pending'];
  buildsToday: number;
  hookError: string | null;
  alerts: AlertsView;
}

// ---------------------------------------------------------------------------
// Old departure files.

/** The registry without the releases nothing can need again, and the chunk hashes only they used. Entries whose date
 *  cannot be read, and the pre-release catalogue's (legacy-*), are left alone. */
export function expireReleases(registry: RetainedReleases, now: number, needed: readonly (string | null | undefined)[]): { registry: RetainedReleases; gone: string[]; chunks: string[] } {
  const age = (r: RetainedReleases['releases'][number]): number => now - Date.parse(r.createdAt);
  const newest = [...registry.releases].filter((r) => !r.releaseId.startsWith('legacy-')).sort((a, b) => age(a) - age(b)).slice(0, 2).map((r) => r.releaseId);
  const stays = (r: RetainedReleases['releases'][number]): boolean => r.releaseId.startsWith('legacy-') || needed.includes(r.releaseId) || newest.includes(r.releaseId) || !(age(r) > KEEP_RELEASES_MS);
  const kept = registry.releases.filter(stays), gone = registry.releases.filter((r) => !stays(r));
  const used = new Set(kept.flatMap((r) => r.chunks));
  return { registry: { ...registry, releases: kept }, gone: gone.map((r) => r.releaseId), chunks: [...new Set(gone.flatMap((r) => r.chunks))].filter((hash) => !used.has(hash)) };
}

// ---------------------------------------------------------------------------
// Asking.

/** Asks Cloudflare for a build. The address is the secret: it is never logged. Null when asked, else why not. */
export async function askForBuild(hook: string | undefined, fetchImpl: typeof fetch = fetch): Promise<string | null> {
  if (!hook) return 'no-deploy-hook';
  try {
    const response = await fetchImpl(hook, { method: 'POST', signal: AbortSignal.timeout(15_000) });
    await response.body?.cancel();
    return response.ok ? null : `deploy-hook-http-${response.status}`;
  } catch { return 'deploy-hook-unreachable'; }
}
