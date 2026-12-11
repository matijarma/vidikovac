// The things the twin reaches outside itself for, each behind a test seam
// in the style of worker/feed/registry.ts's setFetcherForTest: the realtime
// upstream (a conditional GET of ZET's feed), the static trip index, the
// network artefact, the owner's dwell overrides and the declared expectation
// (upgrade U2). Production never calls the setters; a test in
// the workers project runs in the same isolate as the Durable Object, so a
// module-level override here is what the object sees.

import type { ExpectIndex } from '../../shared/motion/expect';
import type { GraphNetwork } from '../../shared/motion/network';
import type { TripIndex } from '../../shared/motion/trips';
import type { Env } from '../env';
import { upstreamFetchConditional } from '../feed/http';
import { ZET_RT_URL } from '../feed/modules/zet-rt';
import { acquisitionSource } from './acquisition-source';
import { loadZetRoutes, type ZetRoutes } from '../feed/modules/zet-routes';
import { fetchDwellOverrides, fetchExpectIndex, fetchNetwork, fetchTripIndex, type DwellOverridesResult } from './assets';
import { loadTransitRelease, type TransitReleaseState } from '../city/transit-release';

/** Fetches the feed, sending `If-None-Match` when an ETag is known; resolves
 *  to a 200 with bytes or a 304, throws on anything else. */
export type TwinUpstream = (etag: string | null) => Promise<Response>;

/** Resolves to the decoded trip index, or null when it cannot be read. */
export type TwinIndexSource = () => Promise<TripIndex | null>;

/** Resolves to the decoded network artefact, or null when it cannot be read. */
export type TwinNetworkSource = () => Promise<GraphNetwork | null>;

/** Resolves to the owner's dwell overrides (F11); an empty list when the
 *  file is missing or unreadable, with the parser's complaint beside it in
 *  the second case so /stats can say so. */
export type TwinOverridesSource = () => Promise<DwellOverridesResult>;

/** Resolves to the decoded expectation (upgrade U2), or null when it cannot be read. */
export type TwinExpectSource = () => Promise<ExpectIndex | null>;

let upstreamOverride: TwinUpstream | null = null;
let indexOverride: TwinIndexSource | null = null;
let networkOverride: TwinNetworkSource | null = null;
let overridesOverride: TwinOverridesSource | null = null;
let expectOverride: TwinExpectSource | null = null;
let recordingOverride: R2Bucket | null = null;
let routesOverride: (() => Promise<ZetRoutes>) | null = null;
let transitReleaseOverride: (() => Promise<TransitReleaseState>) | null = null;
/** The deployed transit release as the twin's own ASSETS hold it (worker/city/transit-release.ts). */
export function setTwinTransitReleaseForTest(source: (() => Promise<TransitReleaseState>) | null): void { transitReleaseOverride = source; }
export function twinTransitRelease(env: Env): Promise<TransitReleaseState> { return transitReleaseOverride ? transitReleaseOverride() : loadTransitRelease(env); }
export function setTwinRecordingBucketForTest(bucket: R2Bucket | null): void { recordingOverride = bucket; }
export function twinRecordingBucket(env: Env): R2Bucket | undefined { return recordingOverride ?? env.RECORDINGS; }
export function setTwinRoutesSourceForTest(source: (() => Promise<ZetRoutes>) | null): void { routesOverride = source; }
export function twinRoutes(): Promise<ZetRoutes> { return routesOverride ? routesOverride() : loadZetRoutes(); }

export function setTwinUpstreamForTest(upstream: TwinUpstream | null): void {
  upstreamOverride = upstream;
}

export function setTwinIndexSourceForTest(source: TwinIndexSource | null): void {
  indexOverride = source;
}

export function setTwinNetworkSourceForTest(source: TwinNetworkSource | null): void {
  networkOverride = source;
}

export function setTwinOverridesSourceForTest(source: TwinOverridesSource | null): void {
  overridesOverride = source;
}

export function setTwinExpectSourceForTest(source: TwinExpectSource | null): void {
  expectOverride = source;
}

/** Fixture overrides never influence production. The explicit production source uses only ZET. */
export function twinUpstream(env: Pick<Env, 'APP_ENV' | 'ZET_ACQUISITION_SOURCE'> & { ZET_RT_URL?: string }): TwinUpstream {
  if (env.APP_ENV === 'test') {
    return upstreamOverride ?? ((etag) => upstreamFetchConditional(env.ZET_RT_URL?.trim() || 'http://127.0.0.1:9/gtfs-rt-protobuf', etag));
  }
  if (acquisitionSource(env) !== 'direct-zet') throw new Error('direct realtime acquisition is disabled');
  return (etag) => upstreamFetchConditional(ZET_RT_URL, etag, { redirect: 'manual' });
}

export function twinIndexSource(env: Env): TwinIndexSource {
  return indexOverride ?? (() => fetchTripIndex(env));
}

export function twinNetworkSource(env: Env): TwinNetworkSource {
  return networkOverride ?? (() => fetchNetwork(env));
}

export function twinOverridesSource(env: Env): TwinOverridesSource {
  return overridesOverride ?? (() => fetchDwellOverrides(env));
}

export function twinExpectSource(env: Env): TwinExpectSource {
  return expectOverride ?? (() => fetchExpectIndex(env));
}
