// /stats views for the browser spec, built from synthetic counter rows through
// the same reference functions the store's SQL is pinned against
// (summarizeRows, observationOf), with the operations evidence for four
// states the owner must be able to tell apart at a glance:
//   ok                   every check passes;
//   backoff              ZET has answered HTTP 429 for minutes: the collector
//                        is in a long backoff, data is old, the newest hours
//                        are measured zeros;
//   converging           a deploy is still reaching the Durable Objects;
//   missing-maintenance  the base as deployed before lanes A/B: no release
//                        identity, no learning epoch, no timetable check yet,
//                        and the timetable problems the audit found.
// Deterministic (a small LCG). The page is server-rendered, so the spec loads
// renderStatsPage's HTML directly.
import type { CollectorHealth } from '../shared/collector-health';
import { observationOf, summarizeRows, type MetricsDailyRow } from '../worker/metrics-rows';
import { parseTransitHealth, type DeparturesRead, type MaintenanceRead } from '../worker/stats/ops';
import { renderStatsPage, type StatsView } from '../worker/stats/page';

export const OPS_STATES = ['ok', 'backoff', 'converging', 'missing-maintenance'] as const;
export type OpsState = (typeof OPS_STATES)[number];

const TODAY = '2026-11-27';
const HOUR = 14;
/** 14:20 in Zagreb (CET). */
export const OPS_NOW = Date.parse('2026-11-27T13:20:00Z');
const SINCE = '2026-10-29';
const S = 1000;
const RELEASE = '000398-4f1c2a9be07d3165';

function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

function days(since: string, until: string): string[] {
  const out: string[] = [];
  for (let t = Date.parse(`${since}T00:00:00Z`); t <= Date.parse(`${until}T00:00:00Z`); t += 86_400_000) out.push(new Date(t).toISOString().slice(0, 10));
  return out;
}

const PROFILE = [0.1, 0.05, 0.05, 0.05, 0.1, 0.3, 0.8, 1.5, 1.7, 1.3, 1.2, 1.4, 1.8, 1.6, 1.5, 1.8, 2.2, 2.6, 2.4, 1.9, 1.4, 0.9, 0.5, 0.3];

type HourKind = 'healthy' | 'legacy' | 'throttled' | 'none';

/** Counter rows for one window: use (public page openings, sources) and the engine's own counters. */
function rows(state: OpsState): MetricsDailyRow[] {
  const r = rng(state.length * 7919);
  const out: MetricsDailyRow[] = [];
  const push = (day: string, hour: number, event: string, dim1: string, dim2: string, count: number): void => {
    if (count > 0) out.push({ day, hour, event, dim1, dim2, count: Math.round(count) });
  };
  for (const day of days('2026-10-20', TODAY)) {
    for (let hour = 0; hour < 24; hour++) {
      if (day === TODAY && hour > HOUR) break;
      const p = PROFILE[hour]!;
      // Use, from the first of November.
      if (day >= '2026-11-01') {
        push(day, hour, 'source_fetch', 'zet-rt', 'ok', 110 + 10 * r());
        push(day, hour, 'source_fetch', 'dhmz-now', 'ok', 12);
        push(day, hour, 'source_fetch', 'dhmz-now', 'stale', r() < 0.1 ? 1 : 0);
      }
      if (day >= '2026-11-24') {
        push(day, hour, 'page_visible', 'statistika', 'public', p * 5 * r());
        push(day, hour, 'page_visible', 'dashboard', 'public', p * 9 * r());
        push(day, hour, 'page_visible', 'about', 'public', p * 2 * r());
        push(day, hour, 'page_engaged', 'statistika', 'public', p * 2 * r());
        push(day, hour, 'page_engaged', 'dashboard', 'public', p * 3 * r());
      }
      // The engine.
      const kind = engineHour(state, day, hour);
      if (kind === 'legacy') {
        push(day, hour, 'twin_tick', 'ok', 'warm', 300 + 30 * r());
        push(day, hour, 'twin_tick', 'unchanged', 'warm', 30 * r());
        push(day, hour, 'twin_tick', 'error', 'warm', state === 'missing-maintenance' && day >= '2026-11-20' ? 200 + 100 * r() : 4 * r());
      } else if (kind === 'healthy') {
        push(day, hour, 'twin_acquisition', 'http_success', '200', 300 + 20 * r());
        push(day, hour, 'twin_acquisition', 'not_modified', '304', 40 * r());
        push(day, hour, 'twin_acquisition', 'rate_limited', '429', r() < 0.15 ? 1 + 3 * r() : 0);
        push(day, hour, 'twin_processing', 'accepted', '', 260 + 20 * r());
        push(day, hour, 'twin_processing', 'unchanged', '', 40 * r());
        push(day, hour, 'twin_tick', 'ok', 'warm', 260 + 20 * r());
        push(day, hour, 'twin_tick', 'unchanged', 'warm', 40 * r());
      } else if (kind === 'throttled') {
        push(day, hour, 'twin_acquisition', 'rate_limited', '429', 12 + 4 * r());
        push(day, hour, 'twin_processing', 'aged', '', 340);
        push(day, hour, 'twin_tick', 'error', 'warm', 12 + 4 * r());
        push(day, hour, 'twin_tick', 'deferred', 'warm', 330);
      }
      if (kind === 'healthy' || kind === 'legacy') {
        push(day, hour, 'twin_hindsight', '30s', 'lt25', 80 * r());
        push(day, hour, 'twin_hindsight', '30s', 'lt50', 30 * r());
        push(day, hour, 'twin_hindsight', '30s', 'ge200', 20 * r());
      }
    }
  }
  return out;
}

/** Which kind of engine hour a state has at (day, hour). */
function engineHour(state: OpsState, day: string, hour: number): HourKind {
  // The collector repair reached production on 24 November at noon: ticks only before that.
  const legacy = day < '2026-11-24' || (day === '2026-11-24' && hour < 12);
  if (day === '2026-11-24' && (hour === 12 || hour === 13)) return 'none'; // the deploy itself
  if (state === 'backoff') {
    if (day === TODAY && hour >= 11) return 'throttled'; // the incident: three complete hours and the current one
    if (day === '2026-11-26' && hour >= 2 && hour <= 4) return 'throttled';
  }
  if (state === 'missing-maintenance' && day === '2026-11-26' && hour >= 7 && hour <= 9) return 'throttled';
  return legacy ? 'legacy' : 'healthy';
}

function collector(over: Partial<CollectorHealth> = {}): CollectorHealth {
  return {
    version: 1, deploymentId: 'a1b2c3d4-version', sampledAtMs: OPS_NOW, state: 'fresh', requestInFlight: false, sequence: 81234,
    lastAttemptAtMs: OPS_NOW - 6 * S, lastResponseAtMs: OPS_NOW - 6 * S, lastReceivedAtMs: OPS_NOW - 6 * S, lastHttpSuccessAtMs: OPS_NOW - 6 * S,
    lastHttpStatus: 200, lastAcquisitionOutcome: 'http_success', consecutiveFailures: 0, nextFetchAtMs: OPS_NOW + 4 * S,
    backoffUntilMs: null, retryAfterAtMs: null, lastObservedHeaderSec: OPS_NOW / S - 9, lastAcceptedHeaderSec: OPS_NOW / S - 9,
    lastGoodProcessingAtMs: OPS_NOW - 5 * S, lastPublishedAtMs: OPS_NOW - 5 * S, lastProcessingOutcome: 'accepted', lastProcessingError: null,
    rawRecording: 'stored', receiptRecording: 'stored', recordingIssue: null, tripCount: 231, unknownTripCount: 2,
    acceptedDataAgeSeconds: 9, metadataInvalid: false, hindsightMethod: 'legacy-v0-mixed-mode-feed-clock',
    ...over,
  };
}

function deployment(converging: boolean) {
  const ready = { state: 'ready', deploymentId: 'a1b2c3d4-version' };
  return {
    state: converging ? 'updating' : 'ready', expectedDeploymentId: 'a1b2c3d4-version', settleWithinSeconds: 360,
    twin: converging ? { state: 'updating', deploymentId: '9f8e7d6c-version', reason: 'runtime-version-updating' } : ready,
    metrics: ready,
    catalogue: converging ? { state: 'updating', deploymentId: '9f8e7d6c-version', reason: 'runtime-version-updating' } : ready,
  };
}

function readiness(converging: boolean) {
  const component = (version: string) => ({ version, releaseId: RELEASE });
  const old = converging ? '9f8e7d6c-version' : 'a1b2c3d4-version';
  return {
    schema: 1,
    ready: true,
    components: { front: component('a1b2c3d4-version'), twin: component(old), metrics: component('a1b2c3d4-version'), catalogue: component(old) },
    capabilities: Object.fromEntries(['transit-release', 'catalogue', 'departures', 'twin', 'metrics'].map((n) => [n, { ok: true, releaseId: RELEASE }])),
  };
}

function maintenance(state: OpsState): MaintenanceRead {
  if (state === 'missing-maintenance') return { checkedAtMs: null, live: null, confirmedReleaseId: null, build: null, pending: null, buildsToday: 0, hookError: null, alerts: { on: true, lastSentAt: null, failure: null } };
  const at = '2026-11-27T12:07:41Z', sha256 = 'a'.repeat(64), builtAt = '2026-11-26T08:50:29Z', validUntil = '2026-12-11T02:30:00.000Z';
  return {
    checkedAtMs: OPS_NOW - 240 * S, live: { releaseId: RELEASE, feedVersion: '000398', validUntil }, confirmedReleaseId: RELEASE, pending: null, buildsToday: 1, hookError: null, alerts: { on: true, lastSentAt: null, failure: null },
    build: { schema: 1, buildId: 'b', commit: 'c', startedAt: '2026-11-27T12:05:03Z', finishedAt: at, outcome: 'released', relaxed: [], errors: [],
      upstream: { decision: 'same', sha256, feedVersion: '000398', lastModified: builtAt, startsOn: '2026-11-26', reason: null },
      release: { releaseId: RELEASE, feedVersion: '000398', sourceSha256: sha256, builtAt, cutAt: at, validUntil, origin: 'upstream' } },
  };
}

function departures(state: OpsState): DeparturesRead {
  return state === 'missing-maintenance'
    ? { kind: 'read', readAtMs: OPS_NOW, sourceStatus: 'stale', fetchedAt: '2026-09-18T19:34:10.700Z', generatedAt: '2026-09-18T19:34:10.700Z', firstDay: '2026-09-18', lastDay: '2026-10-01', validUntil: '2026-10-02T01:00:00.000Z' }
    : { kind: 'read', readAtMs: OPS_NOW, sourceStatus: 'live', fetchedAt: '2026-11-26T18:02:11.000Z', generatedAt: '2026-11-26T18:02:11.000Z', firstDay: '2026-11-26', lastDay: '2026-12-10', validUntil: '2026-12-11T02:30:00.000Z' };
}

function health(state: OpsState): unknown {
  const learning = { epoch: 1, method: 'witnessed-shadow-v1', activatedAt: Date.parse('2026-11-25T09:12:00Z'), checkpointAtMs: OPS_NOW - 540 * S };
  switch (state) {
    case 'ok':
      return { deployment: deployment(false), collector: collector(), ...readiness(false), learning };
    case 'converging':
      return { deployment: deployment(true), collector: collector(), ...readiness(true), learning };
    case 'backoff':
      return {
        deployment: deployment(false), ...readiness(false), learning,
        collector: collector({
          state: 'backoff', consecutiveFailures: 7, lastHttpStatus: 429, lastAcquisitionOutcome: 'rate_limited',
          lastAttemptAtMs: OPS_NOW - 95 * S, lastResponseAtMs: OPS_NOW - 95 * S, lastHttpSuccessAtMs: OPS_NOW - 2 * 3600 * S - 23 * 60 * S,
          lastReceivedAtMs: OPS_NOW - 2 * 3600 * S - 23 * 60 * S, backoffUntilMs: OPS_NOW + 805 * S, nextFetchAtMs: OPS_NOW + 805 * S,
          retryAfterAtMs: OPS_NOW + 600 * S, lastObservedHeaderSec: OPS_NOW / S - 8590, lastAcceptedHeaderSec: OPS_NOW / S - 8590,
          lastGoodProcessingAtMs: OPS_NOW - 3 * S, lastProcessingOutcome: 'aged', acceptedDataAgeSeconds: 8590,
        }),
      };
    case 'missing-maintenance':
      return {
        deployment: deployment(false),
        collector: collector({ tripCount: 236, unknownTripCount: 236, lastProcessingOutcome: 'accepted' }),
      };
  }
}

export function opsView(state: OpsState): StatsView {
  const all = rows(state);
  return {
    days: 30,
    since: SINCE,
    today: TODAY,
    hour: HOUR,
    summary: summarizeRows(all, SINCE, TODAY),
    twin: null,
    engagementMeter: { day: TODAY, rows: 3_412, pausedDay: null },
    ops: {
      nowMs: OPS_NOW,
      health: parseTransitHealth({ status: state === 'converging' ? 503 : 200, body: health(state) }),
      maintenance: maintenance(state),
      departures: departures(state),
      observation: observationOf(all, SINCE, TODAY),
      observationSince: SINCE,
    },
  };
}

export function opsPage(state: OpsState): string {
  return renderStatsPage(opsView(state));
}
