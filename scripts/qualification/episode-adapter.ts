import {
  censorEpisodeCheckpoint, closeEpisodeCheckpoint, emptyEpisodeCheckpoint, EPISODE_METHOD, extractEpisodeStep,
  type CrossingTraversalLookup, type EpisodeCheckpoint, type FinalEpisode,
} from '../../shared/motion/episodes';
import {
  emptyEpisodeLearning, episodeLearningKeys, learnEpisode, trimEpisodeLearning, type EpisodeLearning,
} from '../../shared/motion/episode-learning';
import { matchedTransitFrames, type EpisodeContextResolver } from '../../worker/twin/transit-frames';
import type { DecodedFeed } from '../../worker/twin/feed-decode';
import type { TwinState } from '../../worker/twin/state';

export const REPLAY_SALT = 'qualification-replay-v2';
export const BASELINE_EPOCH = 1;

/** Storage adapter only. The cursor, censor, classifier and learner are the
 * same functions as the production checkpoint transaction. No outbox/SQL. */
export class EpisodeReplay {
  private checkpoints = new Map<string, EpisodeCheckpoint>();
  private pending = new Set<string>();
  constructor(private readonly contextOf: EpisodeContextResolver, private readonly crossings: CrossingTraversalLookup) {}
  consume(state: TwinState, feed: DecodedFeed | null, receipt: number, finalized: (final: FinalEpisode) => void) {
    for (const { streamKey, reports } of matchedTransitFrames(state, feed, receipt, this.contextOf, REPLAY_SALT, () => {
      throw new Error('replay-observation-context-failed');
    })) {
      let checkpoint = this.checkpoints.get(streamKey) ?? emptyEpisodeCheckpoint();
      for (const report of [...reports].sort((a, b) => a.sourceAtMs - b.sourceAtMs)) {
        const step = extractEpisodeStep(checkpoint, report, this.crossings, streamKey);
        checkpoint = step.checkpoint;
        for (const final of step.finalized) finalized(final);
      }
      this.checkpoints.set(streamKey, checkpoint);
      if (checkpoint.pending.length) this.pending.add(streamKey);
      else this.pending.delete(streamKey);
    }
    for (const key of this.pending) {
      const step = censorEpisodeCheckpoint(this.checkpoints.get(key)!, receipt, key);
      if (!step.accepted) continue;
      this.checkpoints.set(key, step.checkpoint);
      for (const final of step.finalized) finalized(final);
      if (!step.checkpoint.pending.length) this.pending.delete(key);
    }
  }
  close(finalized: (final: FinalEpisode) => void) {
    for (const key of this.pending) {
      for (const final of closeEpisodeCheckpoint(this.checkpoints.get(key)!, key).finalized) finalized(final);
    }
    this.pending.clear();
    this.checkpoints.clear();
  }
}

export class ReplayLearning {
  readonly learning: EpisodeLearning;
  private readonly scopes = new Map<string, Set<string>>();
  constructor(graphHash: string, activatedAtMs: number, prior?: ReplayLearning, asOfMs = activatedAtMs) {
    this.learning = emptyEpisodeLearning({ baselineEpoch: BASELINE_EPOCH, method: EPISODE_METHOD,
      catalogueVersion: graphHash, activatedAtMs });
    if (prior) this.learning.cells = structuredClone(prior.learning.cells);
    trimEpisodeLearning(this.learning, asOfMs);
    for (const key of Object.keys(this.learning.cells)) this.index(key);
    this.learning.recentCells = (prefix, nowMs) => [...(this.scopes.get(prefix) ?? [])]
      .map(key => this.learning.cells[key]).filter(c => c.latestAtMs > nowMs - 90 * 60_000);
  }
  private readonly indexed = new Set<string>();
  private index(key: string) {
    if (this.indexed.has(key)) return;
    this.indexed.add(key);
    const prefix = JSON.stringify((JSON.parse(key) as unknown[]).slice(0, 7));
    const keys = this.scopes.get(prefix) ?? new Set<string>();
    keys.add(key); this.scopes.set(prefix, keys);
  }
  teach(final: FinalEpisode) {
    if (final.classification === 'terminal-layover') return;
    learnEpisode(this.learning, final.episode);
    for (const key of episodeLearningKeys(final.episode)) if (this.learning.cells[key]) this.index(key);
  }
}
