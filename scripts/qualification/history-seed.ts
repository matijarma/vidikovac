// Pre-calibration warm-up only. These dates are inside feed 000398's calendar;
// replay never overrides service matching and emits no forecast scores.
import { EPISODE_METHOD, type FinalEpisode } from '../../shared/motion/episodes';
import { emptyEpisodeLearning, learnEpisode, trimEpisodeLearning, zagrebDate, type EpisodeLearning } from '../../shared/motion/episode-learning';

export const HISTORY_SEED_DATES = ['2026-11-26', '2026-11-27'] as const;
export const HISTORY_SEED_START_MS = Date.parse('2026-11-25T23:00:00Z');
export const HISTORY_SEED_AS_OF_MS = Date.parse('2026-11-27T23:00:00Z');
export function assertHistorySeedDate(date: string): void {
  if (!(HISTORY_SEED_DATES as readonly string[]).includes(date)) throw new Error('history seed date outside approved warm-up');
}
export function emptyHistorySeed(catalogueVersion: string): EpisodeLearning {
  return emptyEpisodeLearning({ baselineEpoch: 1, method: EPISODE_METHOD, activatedAtMs: HISTORY_SEED_START_MS, catalogueVersion });
}
export function teachHistorySeed(learning: EpisodeLearning, final: FinalEpisode): void {
  const e = final.episode;
  if (e.evidenceThroughMs < HISTORY_SEED_START_MS || e.evidenceThroughMs >= HISTORY_SEED_AS_OF_MS ||
    !(HISTORY_SEED_DATES as readonly (string | null)[]).includes(e.serviceDate) || final.classification === 'terminal-layover') return;
  // learnEpisode checks the production resolver's serviceMatched flag.
  learnEpisode(learning, e);
}
export function sealHistorySeed(learning: EpisodeLearning) {
  trimEpisodeLearning(learning, HISTORY_SEED_AS_OF_MS);
  // Only prior-day history is seeded. Recent precedence starts with actual
  // in-calibration reports, preserving the independent 90-minute window.
  for (const [key, cell] of Object.entries(learning.cells)) {
    cell.recent = [];
    if (!Object.keys(cell.days).length) delete learning.cells[key];
    if (cell.latestAtMs >= HISTORY_SEED_AS_OF_MS || Object.keys(cell.days).some(date => date >= zagrebDate(HISTORY_SEED_AS_OF_MS)))
      throw new Error('history seed contains calibration evidence');
  }
  return { version: 1 as const, purpose: 'warm-up-only' as const, scored: false as const,
    allowedDates: HISTORY_SEED_DATES, asOfMs: HISTORY_SEED_AS_OF_MS, learning };
}
