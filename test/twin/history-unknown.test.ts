import { describe, expect, it } from 'vitest';
import { PassengerWaitInputError } from '../../shared/passenger-wait';
import { knownHistoryRefusal, countHistoryRefusal, describeHistoryRefusal,
  type HistoryRefusalCounter } from '../../worker/twin/history-unknown';

describe('typed operational WAIT-estimate refusal boundary',()=>{
  it.each([
    'input: evidence of different service spells overlaps in time',
    'evidence: evidence of different service spells overlaps in time',
    'evidence: a null-time possible opportunity lies in a service spell with no bounded evidence',
    'accounting observed count exceeds witnesses',
    'evidence.scope must be valid',
  ])('recognizes typed refusal: %s',message=>{
    expect(knownHistoryRefusal(new PassengerWaitInputError(message))).toBe(true);
  });
  it('does not swallow storage/programming failures or an Error spoofing the class name',()=>{
    const message='evidence: evidence of different service spells overlaps in time';
    expect(knownHistoryRefusal(new Error(message))).toBe(false);
    expect(knownHistoryRefusal(new TypeError(message))).toBe(false);
    expect(knownHistoryRefusal(new Error('storage unavailable'))).toBe(false);
    const forged=new Error(message);forged.name='PassengerWaitInputError';
    expect(knownHistoryRefusal(forged)).toBe(false);
    expect(knownHistoryRefusal(message)).toBe(false);
  });
  it('keeps many distinct refusal messages in a fixed-size diagnostic, with no raw identities',()=>{
    let audit:HistoryRefusalCounter|null=null;
    for(let n=0;n<128;n++) {
      const refusal=describeHistoryRefusal(new PassengerWaitInputError('private-trip-'+n+': '+'x'.repeat(2048)));
      expect(refusal.subtype).toBe('other-input-refusal');
      expect(refusal.fingerprint).toMatch(/^[a-f0-9]{64}$/);
      audit=countHistoryRefusal(audit,refusal,1000+n);
    }
    expect(audit).toMatchObject({reason:'waiting-estimate-refused',count:128,firstHourMs:1000,lastHourMs:1127,
      bySubtype:{'overlapping-service-spells':0,'unbounded-service-spell':0,'other-input-refusal':128},lastSubtype:'other-input-refusal'});
    expect(Object.keys(audit!.bySubtype!)).toHaveLength(3);
    const encoded=JSON.stringify(audit);expect(encoded.length).toBeLessThan(1024);expect(encoded).not.toContain('private-trip-');
  });
  it('rejects an inconsistent persisted diagnostic instead of silently losing prior counts',()=>{
    const refusal=describeHistoryRefusal(new PassengerWaitInputError('other refusal'));
    expect(()=>countHistoryRefusal({reason:'waiting-estimate-refused',count:4,firstHourMs:1000,lastHourMs:1000,
      bySubtype:{'overlapping-service-spells':1,'unbounded-service-spell':0,'other-input-refusal':0}},refusal,2000)).toThrow('invalid refusal diagnostic');
  });
});
