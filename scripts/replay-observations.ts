// Offline qualification replay. Input paths are supplied by the operator;
// source recordings and the generated report stay outside the public repo.
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, basename } from 'node:path';
import { decodeCrossings } from '../shared/motion/crossings';
import {
  emptyEpisodeCheckpoint,
  extractEpisodeStep,
  censorEpisodeCheckpoint,
  closeEpisodeCheckpoint,
  type EpisodeCheckpoint,
  type FinalEpisode,
} from '../shared/motion/episodes';
import { recordEvidence } from '../shared/motion/learn';
import { pushDwellRecent, trimDwellRecent } from '../shared/motion/dwell';
import { emptyState } from '../worker/twin/state';
import { decodeFeed } from '../worker/twin/feed-decode';
import { runTick } from '../worker/twin/tick';
import { nextTickAt } from '../worker/twin/clock';
import { matchedTransitFrames } from '../worker/twin/transit-frames';
import { createProductionContext, observationCrossings } from '../worker/twin/transit-context';
import { loadRealEngine, joinsFor } from './replay-core';
import type { ObservationTimetable } from '../shared/motion/observation-timetable';
const [corpus, catalogue, timetablePath, output] = process.argv.slice(2);
if (!output) throw new Error('usage: replay-observations corpus-day catalogue.json timetable.json output.json');
const releaseDir = join(corpus, 'release'),
  day = basename(corpus),
  directory = join(corpus, 'objects', 'zet-rt', ...day.split('-'));
const engine = await loadRealEngine(
  join(releaseDir, 'zet-network.json'),
  join(releaseDir, 'zet-trips.json'),
  join(releaseDir, 'stop-dwell-overrides.json'),
);
const catalogueIndex = decodeCrossings(JSON.parse(readFileSync(catalogue, 'utf8')), engine.net),
  lookup = observationCrossings(catalogueIndex);
const manifest = JSON.parse(readFileSync(join(releaseDir, 'transit-release.json'), 'utf8')) as {
  releaseId: string;
  sourceZipSha256: string;
};
const timetable = JSON.parse(readFileSync(timetablePath, 'utf8')) as ObservationTimetable;
if (timetable.sourceSha256 !== manifest.sourceZipSha256) throw new Error('timetable source mismatch');
const salt = 'qualification-replay',
  contextOf = createProductionContext(
    engine.net,
    engine.index,
    { releaseId: manifest.releaseId, physicalVersion: 'platform-windows-25m-v1', continuityId: 'replay', timetable },
    salt,
  );
const files = readdirSync(directory)
  .filter((n) => /^\d{6}-\d+\.pb$/.test(n))
  .map((n) => ({ n, header: Number(n.split('-')[1].replace('.pb', '')) }))
  .sort((a, b) => a.header - b.header);
let state = emptyState(),
  ticks = 0,
  reports = 0,
  accepted = 0,
  thrown = 0;
const checkpoints = new Map<string, EpisodeCheckpoint>(),
  finals: FinalEpisode[] = [];
for (const file of files) {
  const feed = decodeFeed(new Uint8Array(readFileSync(join(directory, file.n))));
  if (feed.headerTs === null || (state.headerTs !== null && feed.headerTs <= state.headerTs)) continue;
  const nowMs = (feed.headerTs + 2) * 1000,
    receivedAtMs = (feed.headerTs + 6) * 1000;
  const tripIds = new Set([
    ...Object.values(state.tracks).flatMap((t) => (t.tripId ? [t.tripId] : [])),
    ...feed.vehicles.flatMap((v) => (v.tripId ? [v.tripId] : [])),
  ]);
  const result = runTick({
    state,
    feed,
    nowMs,
    joins: joinsFor(engine.index, tripIds, engine.patternPathIds),
    routes: {},
    engine,
    validUntilMs: nextTickAt(feed.headerTs, nowMs),
  });
  state = result.state;
  recordEvidence(engine.learned, result.learned);
  for (const dwell of result.learned.dwells)
    pushDwellRecent(engine.dwellRecent, dwell.stopId, dwell.atSec, dwell.seconds);
  trimDwellRecent(engine.dwellRecent, feed.headerTs);
  ticks++;
  for (const frame of matchedTransitFrames(state, feed, receivedAtMs, contextOf, salt)) {
    let cp = checkpoints.get(frame.streamKey) ?? emptyEpisodeCheckpoint();
    for (const report of frame.reports) {
      reports++;
      try {
        const step = extractEpisodeStep(cp, report, lookup, frame.streamKey);
        cp = step.checkpoint;
        finals.push(...step.finalized);
        if (step.accepted) accepted++;
      } catch {
        thrown++;
      }
    }
    checkpoints.set(frame.streamKey, cp);
  }
  for (const [key, cp] of checkpoints) {
    const step = censorEpisodeCheckpoint(cp, receivedAtMs, key);
    if (step.accepted) {
      checkpoints.set(key, step.checkpoint);
      finals.push(...step.finalized);
    }
  }
}
const unfinished = [...checkpoints.values()].reduce((n, c) => n + c.pending.length, 0);
// End-of-corpus is a real observation boundary, not an invented departure.
for (const [key, cp] of checkpoints) finals.push(...closeEpisodeCheckpoint(cp, key).finalized);
const duration = (f: FinalEpisode) => (f.episode.kind === 'stop' ? f.episode.dwell : f.episode.wait);
const kinds = Object.fromEntries(
  ['stop', 'crossing'].map((kind) => {
    const list = finals.filter((f) => f.episode.kind === kind),
      censored = list.filter((f) => f.episode.status === 'censored').length;
    return [
      kind,
      {
        episodes: list.length,
        censored,
        censoredShare: list.length ? censored / list.length : null,
        bands: [
          [0, 1],
          [1, 40],
          [40, 80],
          [80, Infinity],
        ].map(([from, to]) => {
          const band = list.filter((f) => duration(f).lowerSec >= from && duration(f).lowerSec < to),
            n = band.filter((f) => f.episode.status === 'censored').length;
          return {
            lowerSecondsFrom: from,
            lowerSecondsTo: Number.isFinite(to) ? to : null,
            visits: band.length,
            censored: n,
            share: band.length ? n / band.length : null,
          };
        }),
      },
    ];
  }),
);
const crossings = catalogueIndex.crossings
  .map((c) => {
    const list = finals.filter((f) => f.episode.kind === 'crossing' && f.episode.canonicalCrossingId === c.id),
      waits = list.filter(
        (f) => f.episode.kind === 'crossing' && f.episode.stopped === true && f.classification !== 'terminal-layover',
      );
    return {
      id: c.id,
      name: c.name,
      passages: list.length,
      waits: waits.length,
      lowerWaitSeconds: waits.reduce((n, f) => n + duration(f).lowerSec, 0),
      layovers: list.filter((f) => f.classification === 'terminal-layover').length,
    };
  })
  .sort((a, b) => b.lowerWaitSeconds - a.lowerWaitSeconds);
const report = {
  frames: ticks,
  reports,
  accepted,
  thrown,
  endOfCorpusOpenVisits: unfinished,
  receiptClock: 'header + 6 seconds (same assumption as independent review; not captured receipts)',
  kinds,
  crossings,
};
writeFileSync(output, JSON.stringify(report, null, 2) + '\n');
console.log(JSON.stringify(report, null, 2));
