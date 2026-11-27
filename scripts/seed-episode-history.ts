// Local-only seeding from preserved protobuf recordings. The input manifest
// names each approved date's recording directory and its pinned release.
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { decodeCrossings } from '../shared/motion/crossings';
import { zagrebDate } from '../shared/motion/episode-learning';
import type { ObservationTimetable } from '../shared/motion/observation-timetable';
import { recordEvidence } from '../shared/motion/learn';
import { pushDwellRecent, trimDwellRecent } from '../shared/motion/dwell';
import { emptyState } from '../worker/twin/state';
import { decodeFeed } from '../worker/twin/feed-decode';
import { nextTickAt } from '../worker/twin/clock';
import { runTick } from '../worker/twin/tick';
import { createProductionContext, observationCrossings } from '../worker/twin/transit-context';
import { loadRealEngine, joinsFor } from './replay-core';
import { EpisodeReplay, REPLAY_SALT } from './qualification/episode-adapter';
import { assertHistorySeedDate, emptyHistorySeed, teachHistorySeed, sealHistorySeed } from './qualification/history-seed';

interface SeedDay { date: string; recordings: string; release: string; catalogue: string; timetable: string }
const [input, output] = process.argv.slice(2);
if (!input || !output) throw new Error('usage: seed-episode-history manifest.json output.json');
const days = JSON.parse(readFileSync(input, 'utf8')) as SeedDay[];
if (!Array.isArray(days) || days.length === 0 || days.length > 2) throw new Error('expected one or two warm-up days');
const dates = new Set<string>();
for (const day of days) {
  assertHistorySeedDate(day.date);
  if (dates.has(day.date)) throw new Error('duplicate warm-up day');
  dates.add(day.date);
  for (const key of ['recordings', 'release', 'catalogue', 'timetable'] as const)
    if (typeof day[key] !== 'string' || !day[key]) throw new Error('invalid seed input path');
}
days.sort((a, b) => a.date.localeCompare(b.date));
let learning: ReturnType<typeof emptyHistorySeed> | undefined;
const counts: { date: string; frames: number; finalEpisodes: number; serviceUnmatched: number }[] = [];
for (const day of days) {
  const engine = await loadRealEngine(join(day.release, 'zet-network.json'), join(day.release, 'zet-trips.json'), join(day.release, 'stop-dwell-overrides.json'));
  const catalogue = decodeCrossings(JSON.parse(readFileSync(day.catalogue, 'utf8')), engine.net);
  const manifest = JSON.parse(readFileSync(join(day.release, 'transit-release.json'), 'utf8')) as { releaseId: string; sourceZipSha256: string };
  const timetable = JSON.parse(readFileSync(day.timetable, 'utf8')) as ObservationTimetable;
  if (timetable.sourceSha256 !== manifest.sourceZipSha256 || timetable.feedVersion !== engine.index.feedVersion)
    throw new Error('seed timetable does not match pinned release');
  learning ??= emptyHistorySeed(catalogue.graphHash);
  if (learning.epoch.catalogueVersion !== catalogue.graphHash) throw new Error('seed physical catalogue changed');
  const replay = new EpisodeReplay(createProductionContext(engine.net, engine.index, {
    releaseId: manifest.releaseId, physicalVersion: 'platform-windows-25m-v1', continuityId: 'replay', timetable,
  }, REPLAY_SALT), observationCrossings(catalogue));
  const count = { date: day.date, frames: 0, finalEpisodes: 0, serviceUnmatched: 0 };
  const finalized = (final: Parameters<typeof teachHistorySeed>[1]) => {
    count.finalEpisodes++;
    if (!final.episode.serviceMatched) count.serviceUnmatched++;
    teachHistorySeed(learning!, final);
  };
  const files = readdirSync(day.recordings).filter(n => /^\d{6}-\d+\.pb$/.test(n))
    .sort((a, b) => Number(a.split('-')[1].replace('.pb', '')) - Number(b.split('-')[1].replace('.pb', '')));
  if (!files.length) throw new Error('no preserved recordings for seed day');
  let state = emptyState();
  for (const file of files) {
    const feed = decodeFeed(new Uint8Array(readFileSync(join(day.recordings, file))));
    if (feed.headerTs === null) continue;
    // Preserved object directories use UTC dates; keep only the declared
    // Zagreb day, without allowing their neighbouring civil day into seed.
    if (zagrebDate(feed.headerTs * 1000) !== day.date) continue;
    if (state.headerTs !== null && feed.headerTs <= state.headerTs) continue;
    const nowMs = (feed.headerTs + 2) * 1000, receipt = (feed.headerTs + 6) * 1000;
    const trips = new Set([...Object.values(state.tracks).flatMap(t => t.tripId ? [t.tripId] : []), ...feed.vehicles.flatMap(v => v.tripId ? [v.tripId] : [])]);
    const result = runTick({ state, feed, nowMs, joins: joinsFor(engine.index, trips, engine.patternPathIds), routes: {}, engine,
      validUntilMs: nextTickAt(feed.headerTs, nowMs) });
    state = result.state;
    recordEvidence(engine.learned, result.learned);
    for (const dwell of result.learned.dwells) pushDwellRecent(engine.dwellRecent, dwell.stopId, dwell.atSec, dwell.seconds);
    trimDwellRecent(engine.dwellRecent, feed.headerTs);
    replay.consume(state, feed, receipt, finalized);
    count.frames++;
  }
  replay.close(finalized);
  if (!count.frames) throw new Error('no recordings in declared warm-up civil day');
  counts.push(count);
}
const result = { ...sealHistorySeed(learning!), counts, receiptClock: 'header + 6 seconds; preserved recordings have no captured receipt clock' };
writeFileSync(output, JSON.stringify(result) + '\n');
console.log(JSON.stringify({ ...result, learning: { epoch: result.learning.epoch, cells: Object.keys(result.learning.cells).length } }));
