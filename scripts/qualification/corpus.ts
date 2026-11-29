import Gtfs from 'gtfs-realtime-bindings';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { isAbsolute, resolve, sep } from 'node:path';
import { decodeFeed, type DecodedFeed, type RawFix } from '../../worker/twin/feed-decode';
import { warmupListing } from './warmup-corpus.mjs';

export interface ManifestFrame {
  receiptKey: string; rawKey: string; processingKey: string; receivedAtMs: number;
  headerSec: number; accepted: boolean; fresh: boolean; releaseId: string;
}
export interface CorpusManifest {
  schema: number; serviceDate: string; complete: boolean; qualified: boolean; reasons: string[];
  releaseId: string; feedVersion: string; sourceZipSha256: string;
  serviceWindow: { start: string; end: string };
  freshFeedCoverage: number; tripJoinFraction: number | null;
  receiptCount: number; evidenceIssues?: string[]; incompleteFrames?: { count: number; share: number | null };
  sha256ListDigest: string; objectCount: number; bytes: number;
  objects: Array<{ key: string; file: string; bytes: number; sha256: string; status: string }>;
  releaseArtifacts: Array<{ file: string; bytes: number; sha256: string }>;
  frames: ManifestFrame[];
}
export interface ReplayFrame extends ManifestFrame {
  feed: DecodedFeed; rawVehicles: RawFix[]; updateServiceDates: Array<string | null>;
}
export function privateFile(root: string, relative: string): string {
  const path = resolve(root, relative);
  if (isAbsolute(relative) || !path.startsWith(resolve(root) + sep)) throw new Error('unsafe-corpus-file');
  return path;
}
export const digest = (bytes: Uint8Array | string): string => createHash('sha256').update(bytes).digest('hex');

function incompleteReceiptKeys(manifest: CorpusManifest): Set<string> {
  return new Set((manifest.evidenceIssues ?? []).map(issue => issue.slice(issue.indexOf(':') + 1)));
}

// Apply the same exclusions to the clocks used for learner cutoffs and to
// the frames replayed by the planners. Inventory hashes still cover all objects.
export function withoutIncompleteFrames(manifest: CorpusManifest): CorpusManifest {
  const keys = incompleteReceiptKeys(manifest);
  if (!keys.size) return manifest;
  return { ...manifest, frames: manifest.frames.filter(f => !keys.has(f.receiptKey)) };
}

export function incompleteFrameAudit(manifest: CorpusManifest) {
  if (manifest.incompleteFrames) return manifest.incompleteFrames;
  if (!manifest.evidenceIssues) return null;
  const count = incompleteReceiptKeys(manifest).size;
  return { count, share: manifest.receiptCount > 0 ? count / manifest.receiptCount : null };
}
/** Position truth uses the original wire coordinates; the production engine
 * still gets its normal five-decimal decoded input. */
export function decodeWire(bytes: Uint8Array): { rawVehicles: RawFix[]; updateServiceDates: Array<string | null> } {
  const rawVehicles: RawFix[] = [];
  const updateServiceDates: Array<string | null> = [];
  const protobuf = Gtfs.transit_realtime.FeedMessage.decode(bytes);
  for (const entity of protobuf.entity) {
    const v = entity.vehicle, p = v?.position;
    if (v && p && Object.hasOwn(p, 'longitude') && Object.hasOwn(p, 'latitude')) {
      const at = Object.hasOwn(v, 'timestamp') ? Number(v.timestamp) : NaN;
      rawVehicles.push({ vehicleId: v.vehicle?.id || entity.id, tripId: v.trip?.tripId || undefined,
        routeId: v.trip?.routeId || undefined, startDate: v.trip?.startDate || undefined,
        lon: p.longitude, lat: p.latitude, atSec: Number.isSafeInteger(at) && at > 0 ? at : null });
    }
    const u = entity.tripUpdate;
    if (u) updateServiceDates.push(u.trip?.startDate || null);
  }
  return { rawVehicles, updateServiceDates };
}
export async function loadCorpus(root: string): Promise<{ manifest: CorpusManifest; frames: AsyncIterable<ReplayFrame>; hasObservationRelease: boolean }> {
  const manifest = withoutIncompleteFrames(JSON.parse(await readFile(resolve(root, 'manifest.json'), 'utf8')) as CorpusManifest);
  if (manifest.schema !== 1) throw new Error('unsupported-corpus-schema');
  const rows = manifest.objects.filter(o => o.status === 'preserved');
  if (rows.length !== manifest.objectCount || new Set(rows.map(o => o.key)).size !== rows.length ||
    rows.reduce((s, o) => s + o.bytes, 0) !== manifest.bytes) throw new Error('corpus-inventory-mismatch');
  const listing = rows.map(r => `${r.sha256}  ${r.key}\n`).join('');
  if (digest(listing) !== manifest.sha256ListDigest) throw new Error('corpus-list-digest-mismatch');
  const names = ['source.zip', 'stop-dwell-overrides.json', 'transit-release.json', 'zet-expect.json', 'zet-network.json', 'zet-trips.json'];
  const optional = ['zet-crossings.json', 'zet-observation-timetable.json'];
  const verified = async (row: { file: string; bytes: number; sha256: string }) => {
    const bytes = await readFile(privateFile(root, row.file));
    if (bytes.length !== row.bytes || digest(bytes) !== row.sha256) throw new Error('corpus-object-hash-mismatch:' + row.file);
    return bytes;
  };
  for (const row of [...rows, ...manifest.releaseArtifacts]) {
    await verified(row);
  }
  const byKey = new Map(rows.map(r => [r.key, r]));
  const release = JSON.parse((await verified(manifest.releaseArtifacts.find(x => x.file === 'release/transit-release.json')!)).toString('utf8'));
  const artifactHash = (name: string) => manifest.releaseArtifacts.find(x => x.file === `release/${name}`)?.sha256;
  const observationHashes = [release.motion.crossingsSha256, release.motion.observationTimetableSha256];
  const hasObservationRelease = observationHashes.every(Boolean);
  if (hasObservationRelease) names.push(...optional);
  if (observationHashes.some(Boolean) !== hasObservationRelease ||
      JSON.stringify(manifest.releaseArtifacts.map(x => x.file).sort()) !== JSON.stringify(names.map(n => 'release/' + n).sort()))
    throw new Error('corpus-release-inventory-mismatch');
  if (release.releaseId !== manifest.releaseId || release.feedVersion !== manifest.feedVersion ||
    release.sourceZipSha256 !== manifest.sourceZipSha256 || artifactHash('source.zip') !== manifest.sourceZipSha256 ||
    release.motion.networkSha256 !== artifactHash('zet-network.json') || release.motion.tripsSha256 !== artifactHash('zet-trips.json') ||
    release.motion.expectSha256 !== artifactHash('zet-expect.json') ||
    observationHashes.some((hash, i) => hash !== artifactHash(optional[i]))) throw new Error('corpus-release-descriptor-mismatch');
  if (new Set(manifest.frames.map(f => f.receiptKey)).size !== manifest.frames.length) throw new Error('duplicate-frame-receipt');
  async function* iterate(): AsyncGenerator<ReplayFrame> {
    for (const frame of [...manifest.frames].sort((a,b) => a.receivedAtMs-b.receivedAtMs || a.receiptKey.localeCompare(b.receiptKey))) {
      const raw = byKey.get(frame.rawKey);
      if (!raw) throw new Error('corpus-frame-raw-missing');
      const bytes = await verified(raw);
      const receiptRow = byKey.get(frame.receiptKey), processingRow = byKey.get(frame.processingKey);
      if (!receiptRow || !processingRow) throw new Error('corpus-frame-receipt-missing');
      const receipt = JSON.parse((await verified(receiptRow)).toString('utf8')) as { receivedAtMs: number; rawKey: string; rawSha256: string; rawBytes: number };
      const processing = JSON.parse((await verified(processingRow)).toString('utf8')) as { accepted: boolean; headerSec: number };
      const feed = decodeFeed(bytes);
      if (receipt.receivedAtMs !== frame.receivedAtMs || receipt.rawKey !== frame.rawKey || receipt.rawSha256 !== raw.sha256 || receipt.rawBytes !== raw.bytes
        || feed.headerTs !== frame.headerSec || processing.headerSec !== frame.headerSec || processing.accepted !== frame.accepted
        || frame.releaseId !== manifest.releaseId) throw new Error('corpus-frame-metadata-mismatch');
      if (frame.fresh !== (frame.receivedAtMs / 1000 >= frame.headerSec && frame.receivedAtMs / 1000 - frame.headerSec <= 30)) throw new Error('corpus-frame-freshness-mismatch');
      const { rawVehicles, updateServiceDates } = decodeWire(bytes);
      yield { ...frame, feed, rawVehicles, updateServiceDates };
    }
  }
  return { manifest, frames: iterate(), hasObservationRelease };
}

/** Learner warm-up input (decision D8). Never scored: it carries no receipt
 * metadata beyond one clock per frame, and the evaluator refuses to score it. */
export interface WarmupFrame {
  key: string; file: string; bytes: number; sha256: string;
  headerSec: number; receivedAtMs: number; clock: 'receipt' | 'r2-upload';
}
export interface WarmupManifest {
  schema: 'warmup-v1'; serviceDate: string; purpose: string; scored: false; builtAt: string;
  release: { releaseId: string; feedVersion: string; sourceZipSha256: string; descriptorSha256: string };
  overrides: { file: string; sha256: string };
  window: { start: string; end: string };
  sources: unknown[]; receiptClock: Record<string, number>; excluded: Record<string, number>;
  frameCount: number; bytes: number; framesDigest: string; frames: WarmupFrame[];
}
export async function loadWarmup(root: string): Promise<{ manifest: WarmupManifest & { frames: Array<WarmupFrame & { accepted: true; fresh: true }> }; frames: AsyncIterable<ReplayFrame> }> {
  const manifest = JSON.parse(await readFile(resolve(root, 'manifest.json'), 'utf8')) as WarmupManifest;
  if (manifest.schema !== 'warmup-v1' || manifest.scored !== false) throw new Error('unsupported-warmup-schema');
  const frames = manifest.frames.map(f => ({ ...f, accepted: true as const, fresh: true as const }));
  if (frames.length !== manifest.frameCount || frames.reduce((n, f) => n + f.bytes, 0) !== manifest.bytes ||
      digest(warmupListing(manifest.frames)) !== manifest.framesDigest) throw new Error('warmup-inventory-mismatch');
  const overrides = await readFile(privateFile(root, manifest.overrides.file));
  if (digest(overrides) !== manifest.overrides.sha256) throw new Error('warmup-overrides-hash-mismatch');
  for (let i = 0; i < frames.length; i++) {
    const f = frames[i], prior = frames[i - 1];
    // Fresh, causal and strictly ordered by receipt and header, as accepted live.
    if (f.receivedAtMs < f.headerSec * 1000 || f.receivedAtMs - f.headerSec * 1000 > 30_000 ||
        (prior && (f.receivedAtMs < prior.receivedAtMs || f.headerSec <= prior.headerSec))) throw new Error('warmup-frame-order-or-freshness:' + f.key);
  }
  async function* iterate(): AsyncGenerator<ReplayFrame> {
    for (const f of frames) {
      const bytes = await readFile(privateFile(root, f.file));
      if (bytes.length !== f.bytes || digest(bytes) !== f.sha256) throw new Error('warmup-object-hash-mismatch:' + f.file);
      const feed = decodeFeed(bytes);
      if (feed.headerTs !== f.headerSec) throw new Error('warmup-frame-header-mismatch:' + f.file);
      yield { receiptKey: f.key, rawKey: f.key, processingKey: '', receivedAtMs: f.receivedAtMs, headerSec: f.headerSec,
        accepted: true, fresh: true, releaseId: manifest.release.releaseId, feed, ...decodeWire(bytes) };
    }
  }
  return { manifest: { ...manifest, frames }, frames: iterate() };
}
