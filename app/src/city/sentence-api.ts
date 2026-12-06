// Sada's header sentence, written on the phone (rework 2026-12): the deterministic templates over the page's own
// facts, read through the wall's sequence (a 20 s hold, no verbatim repeat within ten minutes). There is no model and
// no request any more: POST /api/kiosk/sentences went with Workers AI, and the templates are what the page always
// fell back to when the model had nothing to say. The functions come from the lazily loaded feed chunk (city/feed.ts
// SadaFeedModule), so this file adds nothing to the page's first load; it holds only the sequence's memory.
import type { WrittenSentence } from '../../../shared/kiosk/sentence';
import type { I18n } from '../i18n/i18n';
import type { SadaFeedModule } from './feed';

type NearbyInput = Parameters<SadaFeedModule['sadaSentenceFacts']>[0];
type NearbyRows = Parameters<SadaFeedModule['sadaSentenceFacts']>[1];

/** One page's sentence writer: each call is one draw's pick over the facts Sada's rows were chosen from. */
export type LocalSentences = (feed: SadaFeedModule, input: NearbyInput, rows: NearbyRows, i18n: I18n) => WrittenSentence | null;

export function createLocalSentences(): LocalSentences {
  let sequence: ReturnType<SadaFeedModule['createSentenceSequence']> | null = null;
  return (feed, input, rows, i18n) => {
    const at = input.now;
    const facts = feed.sadaSentenceFacts(input, rows);
    sequence ??= feed.createSentenceSequence({ rhythmMs: feed.SENTENCE_HOLD_MS, noRepeatMs: feed.SENTENCE_NO_REPEAT_MS });
    const pool = feed.templateSentences(facts, i18n, feed.PHONE_SENTENCE_BUDGET, at);
    const said = sequence.read(pool, at);
    if (said) return said;
    // F6: the note above the departures says ZET's state, so its facts left the card's pool (city/nearby-markup.ts
    // SADA_NOTE_FACTS). Before, that fact was the fresh one the rotation fell back on; without it the rotation can run
    // out of unshown sentences and the card would empty. It never empties for that reason: the writer's first other
    // sentence stands (deterministic, the same draw after draw until the rotation has a fresh one), and only when there
    // is none does the card say the state the note says. Without a note the rotation's null stands, as it always did.
    const all = feed.sadaSentenceFacts(input, rows, { noted: true });
    if (all.length === facts.length) return null;
    return pool[0] ?? feed.templateSentences(all, i18n, feed.PHONE_SENTENCE_BUDGET, at)[0] ?? null;
  };
}
