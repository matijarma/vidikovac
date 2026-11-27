// Pure source adapter shared by the Worker and offline qualification replay.
import { createHash } from 'node:crypto';
import { gtfsServiceDate, type EpisodeContext, type EpisodeReport } from '../../shared/motion/episodes';
import type { Track } from '../../shared/motion/track';
import type { DecodedFeed, RawFix } from './feed-decode';
import type { TwinState } from './state';
export type ResolvedEpisodeContext = Omit<EpisodeContext, 'runKey' | 'pathIdx' | 'serviceDate'>;
export type EpisodeContextResolver = (raw: RawFix, track: Track, pathIdx: number) => ResolvedEpisodeContext | null;
export interface TransitFrame {
  streamKey: string;
  reports: readonly EpisodeReport[];
}
export function transitStreamKey(vehicleId: string, salt = ''): string {
  return createHash('sha256')
    .update('transit-processing-v1\0')
    .update(salt)
    .update('\0')
    .update(vehicleId)
    .digest('hex');
}
function episodeRunKey(salt: string, raw: RawFix) {
  return createHash('sha256').update(JSON.stringify([salt, raw.tripId ?? null, raw.startDate ?? null])).digest('hex');
}
export function matchedTransitFrames(
  state: TwinState,
  feed: DecodedFeed | null,
  receivedAtMs: number,
  contextOf: EpisodeContextResolver,
  salt = '',
  failure?: () => void,
  keyOf?: (id: string) => string,
  continuitySalt = salt,
): TransitFrame[] {
  const byStream = new Map<string, EpisodeReport[]>();
  for (const raw of feed?.vehicles ?? []) {
    if (raw.atSec === null || !Number.isSafeInteger(raw.atSec * 1000)) continue;
    const track = state.tracks[raw.vehicleId];
    if (!track || track.tripId !== (raw.tripId ?? null)) continue;
    const fix = track.fixes.find((f) => f.atSec === raw.atSec);
    if (!fix?.arc || !fix.arc.key.startsWith('p') || fix.lon !== raw.lon || fix.lat !== raw.lat) continue;
    const pathIdx = Number(fix.arc.key.slice(1));
    let resolved: ResolvedEpisodeContext | null;
    try {
      resolved = contextOf(raw, track, pathIdx);
    } catch {
      failure?.();
      continue;
    }
    if (!resolved) continue;
    const key = keyOf?.(raw.vehicleId) ?? transitStreamKey(raw.vehicleId, salt),
      reports = byStream.get(key) ?? [];
    const runKey = episodeRunKey(salt, raw);
    reports.push({
      sourceAtMs: raw.atSec * 1000,
      receivedAtMs,
      alongM: fix.arc.s,
      context: {
        ...resolved,
        pathIdx,
        serviceDate: gtfsServiceDate(raw.startDate),
        continuityKey: continuitySalt === salt ? runKey : episodeRunKey(continuitySalt, raw),
        runKey,
      },
    });
    byStream.set(key, reports);
  }
  return [...byStream].map(([streamKey, reports]) => ({ streamKey, reports }));
}
