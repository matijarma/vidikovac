// Seam S6: app/src/city/sentence.ts (signatures; WP1 fills the facts, the
// templates and the sequence) and app/src/city/sentence-api.ts, which writes
// Sada's sentence on the phone from the templates alone (rework 2026-12: the
// model route /api/kiosk/sentences is gone).
import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import { emptyCity } from '../../shared/city/types';
import type { SentenceRequest, WrittenSentence } from '../../shared/kiosk/sentence';
import { createLocalSentences } from '../../app/src/city/sentence-api';
import { loadSadaFeed } from '../../app/src/city/feed';
import {
  SENTENCE_NO_REPEAT_MS,
  createSentenceSequence,
  sentenceFacts,
  templateSentences,
  type SentenceFactsInput,
  type SentenceSequence,
  type SentenceSequenceOptions,
} from '../../app/src/city/sentence';
import { createDefaultI18n } from '../../app/src/i18n/create-default-i18n';

const i18n = createDefaultI18n('hr');
const NOW = Date.parse('2026-09-22T15:45:00Z');
const REQUEST: SentenceRequest = {
  locale: 'hr',
  budget: 80,
  facts: [{ id: 'closure:1', kind: 'radovi', text: 'Ilica: zatvoreno za promet do 18:00.', validUntil: NOW + 3_600_000 }],
};

describe('sentence client seam', () => {
  it('exposes the facts, templates and sequence signatures', () => {
    const input: SentenceFactsInput = {
      place: { kind: 'tram', name: 'Trg bana J. Jelačića', lon: 15.97726, lat: 45.81286, stopId: '106_1' },
      rows: [], snapshots: {}, city: emptyCity(), now: NOW, outage: false, locale: 'hr', i18n,
    };
    expect(Array.isArray(sentenceFacts(input))).toBe(true);
    expect(Array.isArray(templateSentences(REQUEST.facts, i18n))).toBe(true);
    const options: SentenceSequenceOptions = { rhythmMs: 20_000, noRepeatMs: SENTENCE_NO_REPEAT_MS };
    const sequence: SentenceSequence = createSentenceSequence(options);
    expect(typeof sequence.read).toBe('function');
    expectTypeOf(sequence.read).returns.toEqualTypeOf<WrittenSentence | null>();
    expect(SENTENCE_NO_REPEAT_MS).toBe(600_000);
  });
});

describe('createLocalSentences (rework 2026-12)', () => {
  beforeEach(() => vi.spyOn(Date, 'now').mockReturnValue(NOW));
  afterEach(() => vi.restoreAllMocks());
  it('picks a template sentence over the page\'s facts, holds it through the sequence, and asks the network nothing', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const feed = await loadSadaFeed();
    expect(feed).not.toBeNull();
    const facts = [{ id: 'closure:1', kind: 'radovi' as const, text: 'Ilica: zatvoreno za promet do 18:00.', validUntil: NOW + 3_600_000 }];
    const module = { ...feed!, sadaSentenceFacts: () => facts };
    const write = createLocalSentences();
    const input = { now: NOW } as Parameters<typeof write>[1];
    const first = write(module, input, [], i18n);
    expect(first).toEqual(templateSentences(facts, i18n, feed!.PHONE_SENTENCE_BUDGET, NOW)[0]);
    expect(first?.origin).not.toBe('model');
    expect(write(module, { ...input, now: NOW + 1_000 }, [], i18n)).toEqual(first);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('answers null when there is nothing to say', async () => {
    const feed = await loadSadaFeed();
    const write = createLocalSentences();
    expect(write({ ...feed!, sadaSentenceFacts: () => [] }, { now: NOW } as Parameters<typeof write>[1], [], i18n)).toBeNull();
  });
});

// F6-fix (G-INT W3, companion-phone "the sentence card keeps its kicker"): the note above the departures says ZET's
// state, so its facts leave the card's pool; the card must never empty for that reason.
describe('the card while the note says ZET\'s state', () => {
  const H = 3_600_000;
  const c1 = { id: 'closure:1', kind: 'radovi' as const, text: 'Ilica: zatvoreno za promet do 18:00.', validUntil: NOW + H };
  const c2 = { id: 'closure:2', kind: 'radovi' as const, text: 'Vlaška: zatvoreno za promet do 18:30.', validUntil: NOW + H };
  const zet = { id: 'outage:zet', kind: 'promet' as const, text: 'ZET ne šalje položaje vozila; polasci iz voznog reda, bez potvrde.', validUntil: NOW + H };
  // The page's facts beat by beat: Ilica, then Vlaška alone, then Ilica again, shown 25 s ago: nothing fresh is left and
  // the sentence on screen (Vlaška) has left the pool, so the rotation itself has nothing to say on the third beat.
  const page = (withNote: boolean) => (input: { now: number }, _rows: unknown, o: { noted?: boolean } = {}) => {
    const shown = input.now < NOW + 20_000 ? [c1] : input.now < NOW + 45_000 ? [c2] : [c1];
    return withNote && o.noted ? [...shown, zet] : shown;
  };
  const beats = async (sadaSentenceFacts: ReturnType<typeof page> | (() => readonly unknown[])) => {
    const feed = (await loadSadaFeed())!;
    const write = createLocalSentences();
    const module = { ...feed, sadaSentenceFacts } as unknown as Parameters<typeof write>[0];
    return [NOW, NOW + 25_000, NOW + 50_000].map((now) => write(module, { now } as Parameters<typeof write>[1], [], i18n)?.text ?? null);
  };

  it('takes the writer\'s other sentence when the rotation runs out, never the note\'s state and never an empty card', async () => {
    expect(await beats(page(true))).toEqual([c1.text, c2.text, c1.text]);
  });

  it('says the state after all only when nothing else is left to say', async () => {
    const feed = (await loadSadaFeed())!;
    const write = createLocalSentences();
    const module = { ...feed, sadaSentenceFacts: (_i: unknown, _r: unknown, o: { noted?: boolean } = {}) => (o.noted ? [zet] : []) } as unknown as Parameters<typeof write>[0];
    expect(write(module, { now: NOW } as Parameters<typeof write>[1], [], i18n)?.text).toBe(zet.text);
  });

  it('leaves the rotation\'s own null alone when no note took a fact (as before F6)', async () => {
    expect(await beats(page(false))).toEqual([c1.text, c2.text, null]);
  });
});
