// Old links keep working (rework 2026-12, review focus 1): a bookmarked /d/#room=… link or a printed /s/ QR is
// redirected to / with its fragment, and the app reads that fragment once at boot. The session's own keys go; the
// layer and the selection stay, in their order; the retired Sigurnost layer opens Sada instead.
import { describe, expect, it } from 'vitest';
import { mapLegacyFragment } from '../../app/src/core/legacy-fragment';

describe('mapLegacyFragment', () => {
  it('strips room, ticket and label and keeps every other key in order', () => {
    expect(mapLegacyFragment('#room=AB&ticket=x&layer=kultura&kind=event&id=7')).toBe('#layer=kultura&kind=event&id=7');
  });

  it('maps the retired Sigurnost layer to Sada', () => {
    expect(mapLegacyFragment('#layer=sigurnost')).toBe('#layer=grad-sada');
  });

  it('leaves an empty fragment empty', () => {
    expect(mapLegacyFragment('')).toBe('');
    expect(mapLegacyFragment('#')).toBe('');
  });

  it('answers no fragment when nothing but session keys was in it', () => {
    expect(mapLegacyFragment('#room=0000000000000000&ticket=fixture-ticket')).toBe('');
    expect(mapLegacyFragment('#room=AB&label=Kavana%20Velebit')).toBe('');
  });

  it('drops a printed /s/ code, bare or as code=, so an old QR lands on Sada', () => {
    expect(mapLegacyFragment('#ABCD-EFGH')).toBe('');
    expect(mapLegacyFragment('#ABCDEFGH')).toBe('');
    expect(mapLegacyFragment('#code=ABCD-EFGH')).toBe('');
  });

  it('keeps the encoding of the pairs it keeps, and Još’s own mark', () => {
    expect(mapLegacyFragment('#room=AB&layer=u-pokretu&kind=stop&id=106_1&jos=1')).toBe('#layer=u-pokretu&kind=stop&id=106_1&jos=1');
    expect(mapLegacyFragment('#layer=kultura&kind=place&id=a%2Fb')).toBe('#layer=kultura&kind=place&id=a%2Fb');
  });

  it('leaves a current fragment untouched', () => {
    expect(mapLegacyFragment('#layer=zrak-i-nebo')).toBe('#layer=zrak-i-nebo');
    expect(mapLegacyFragment('layer=kultura')).toBe('#layer=kultura');
  });
});
