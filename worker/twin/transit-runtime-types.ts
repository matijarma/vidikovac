// The engine/replay interface must stay free of Cloudflare storage globals.
import type { EpisodeLearning } from '../../shared/motion/episode-learning';
import type { TwinState } from './state';
import type { DecodedFeed } from './feed-decode';

export interface TransitObservationRuntime {
  /** Live identity for EngineOptions.episodePlanning.learning. */
  learning: EpisodeLearning | null;
  checkpoint(state: TwinState, feed: DecodedFeed | null, receivedAtMs: number, saveState: () => void): void;
}
