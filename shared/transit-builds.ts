// What the Cloudflare build (scripts/ci-release.mjs) and the Worker (worker/do/catalogue-do.ts) tell each other about
// ZET timetables, as small JSON objects in the private R2 bucket (MAPS). Each object has one writer, so neither side can
// lose the other's news:
//   transit/builds/last.json       the build: what it looked at, what it decided and what it released
//   transit/source/index.json      the build: the ZET archives kept in transit/source/<sha256>.zip
//   transit/builds/confirmed.json  the Worker: the last release it watched work in production
//   transit/builds/rejected.json   the Worker: archives whose release made live matching clearly worse

export const BUILD_STATUS_KEY = 'transit/builds/last.json';
export const SOURCE_INDEX_KEY = 'transit/source/index.json';
export const CONFIRMED_KEY = 'transit/builds/confirmed.json';
export const REJECTED_KEY = 'transit/builds/rejected.json';
export const sourceKey = (sha256: string): string => `transit/source/${sha256}.zip`;
/** ZET archives kept, so a build works while ZET is down or its newest file is bad. */
export const KEPT_SOURCES = 5;

/** What the build made of ZET's newest archive:
 *  same: it is the one already live; used: it is this build's release; waiting: its timetable has not started;
 *  unproven: too few vehicles on the road to compare; worse: live trips match it worse than the live release;
 *  rejected: the Worker turned it down before; failed: no release could be cut from it; unavailable: ZET did not answer. */
export const UPSTREAM_DECISIONS = ['same', 'used', 'waiting', 'unproven', 'worse', 'rejected', 'failed', 'unavailable'] as const;
export type UpstreamDecision = (typeof UPSTREAM_DECISIONS)[number];

export interface UpstreamLook {
  decision: UpstreamDecision;
  sha256: string | null;
  feedVersion: string | null;
  /** The archive's Last-Modified, ISO; what the Worker's hourly look compares with. */
  lastModified: string | null;
  /** The first Zagreb day it is meant for (YYYY-MM-DD). */
  startsOn: string | null;
  reason: string | null;
}
export interface BuiltRelease {
  releaseId: string;
  feedVersion: string;
  sourceSha256: string;
  builtAt: string;
  /** The clock the departures were cut at. */
  cutAt: string;
  validUntil: string;
  origin: 'upstream' | 'kept';
}
export interface BuildStatus {
  schema: 1;
  buildId: string | null;
  commit: string | null;
  startedAt: string;
  finishedAt: string;
  outcome: 'released' | 'failed';
  upstream: UpstreamLook;
  release: BuiltRelease | null;
  /** Hand-kept fixes that did not fit and what else was let pass. */
  relaxed: { kind: string; detail: string }[];
  errors: string[];
}
export interface KeptSource { sha256: string; feedVersion: string; builtAt: string; bytes: number; firstSeenAt: string }
export interface ConfirmedRelease { schema: 1; releaseId: string; sourceSha256: string; feedVersion: string; builtAt: string; at: string }
export interface RejectedSources { schema: 1; sources: { sha256: string; releaseId: string; reason: string; at: string }[] }

type Fields = Record<string, unknown>;
const isObject = (v: unknown): v is Fields => typeof v === 'object' && v !== null && !Array.isArray(v);
const isText = (v: unknown): v is string => typeof v === 'string' && v.length > 0;
const isTextOrNull = (v: unknown): v is string | null => v === null || typeof v === 'string';
const isTime = (v: unknown): v is string => typeof v === 'string' && Number.isFinite(Date.parse(v));
const isSha = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);

/** Null for anything that is not a build status: a reader then knows it knows nothing. */
export function decodeBuildStatus(raw: unknown): BuildStatus | null {
  if (!isObject(raw) || raw.schema !== 1 || !isTime(raw.startedAt) || !isTime(raw.finishedAt)) return null;
  if (raw.outcome !== 'released' && raw.outcome !== 'failed') return null;
  if (!isTextOrNull(raw.buildId) || !isTextOrNull(raw.commit)) return null;
  const u = raw.upstream;
  if (!isObject(u) || !UPSTREAM_DECISIONS.includes(u.decision as UpstreamDecision)) return null;
  if (!isTextOrNull(u.sha256) || !isTextOrNull(u.feedVersion) || !isTextOrNull(u.lastModified) || !isTextOrNull(u.startsOn) || !isTextOrNull(u.reason)) return null;
  const r = raw.release;
  if (r !== null && !(isObject(r) && isText(r.releaseId) && isText(r.feedVersion) && isSha(r.sourceSha256) && isTime(r.builtAt) && isTime(r.cutAt)
    && isTime(r.validUntil) && (r.origin === 'upstream' || r.origin === 'kept'))) return null;
  if ((raw.outcome === 'released') !== (r !== null)) return null;
  if (!Array.isArray(raw.relaxed) || !raw.relaxed.every((x) => isObject(x) && isText(x.kind) && isText(x.detail))) return null;
  if (!Array.isArray(raw.errors) || !raw.errors.every((x) => typeof x === 'string')) return null;
  return raw as unknown as BuildStatus;
}
export function decodeKeptSources(raw: unknown): KeptSource[] {
  if (!isObject(raw) || raw.schema !== 1 || !Array.isArray(raw.sources)) return [];
  return raw.sources.filter((s): s is KeptSource => isObject(s) && isSha(s.sha256) && isText(s.feedVersion) && isTime(s.builtAt) && typeof s.bytes === 'number' && isTime(s.firstSeenAt));
}
export function decodeConfirmed(raw: unknown): ConfirmedRelease | null {
  return isObject(raw) && raw.schema === 1 && isText(raw.releaseId) && isSha(raw.sourceSha256) && isText(raw.feedVersion) && isTime(raw.builtAt) && isTime(raw.at)
    ? (raw as unknown as ConfirmedRelease) : null;
}
export function decodeRejected(raw: unknown): RejectedSources['sources'] {
  if (!isObject(raw) || raw.schema !== 1 || !Array.isArray(raw.sources)) return [];
  return raw.sources.filter((s): s is RejectedSources['sources'][number] => isObject(s) && isSha(s.sha256) && isText(s.releaseId) && isText(s.reason) && isTime(s.at));
}
