import { describe, expect, it } from 'vitest';
import { PassengerWaitInputError } from '../../shared/passenger-wait';
import { knownHistoryRefusal } from '../../worker/twin/history-unknown';

describe('specific operational history refusal classification',()=>{
  it.each(['input','evidence'])('recognizes only the typed overlap at the %s stage',stage=>{
    expect(knownHistoryRefusal(new PassengerWaitInputError(`${stage}: evidence of different service spells overlaps in time`))).toBe(true);
  });
  it('does not swallow an arbitrary error with the same words, another stage, or another input error',()=>{
    expect(knownHistoryRefusal(new Error('evidence: evidence of different service spells overlaps in time'))).toBe(false);
    expect(knownHistoryRefusal(new PassengerWaitInputError('other: evidence of different service spells overlaps in time'))).toBe(false);
    expect(knownHistoryRefusal(new PassengerWaitInputError('evidence.scope must be valid'))).toBe(false);
    expect(knownHistoryRefusal('input: evidence of different service spells overlaps in time')).toBe(false);
  });
});
