// worker/crypto.ts: the byte, hash and HMAC helpers the engagement tokens and the Access check rest on.
import { describe, expect, it } from 'vitest';
import {
  base64UrlDecode,
  base64UrlEncode,
  constantTimeEqual,
  hexDecode,
  hexEncode,
  hmacSha256,
  sha256,
  utf8,
} from '../../worker/crypto';

describe('base64url and hex', () => {
  it('round-trips bytes without padding', () => {
    const bytes = new Uint8Array([0, 1, 2, 250, 251, 252, 253, 254, 255]);
    const text = base64UrlEncode(bytes);
    expect(text).not.toMatch(/[+/=]/);
    expect(base64UrlDecode(text)).toEqual(bytes);
  });
  it('rejects non-base64url input', () => {
    expect(base64UrlDecode('ab$c')).toBeNull();
    expect(base64UrlDecode('a')).toBeNull();
  });
  it('hex round-trips and rejects odd or foreign input', () => {
    expect(hexEncode(new Uint8Array([0, 15, 255]))).toBe('000fff');
    expect(hexDecode('000fff')).toEqual(new Uint8Array([0, 15, 255]));
    expect(hexDecode('abc')).toBeNull();
    expect(hexDecode('zz')).toBeNull();
  });
});

describe('sha256 and hmacSha256', () => {
  it('matches the known SHA-256 of "abc"', async () => {
    expect(hexEncode(await sha256('abc'))).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
  });
  it('matches RFC 4231 test case 2', async () => {
    const mac = await hmacSha256('Jefe', 'what do ya want for nothing?');
    expect(hexEncode(mac)).toBe(
      '5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843',
    );
  });
});

describe('constantTimeEqual', () => {
  it('compares equal and unequal arrays, and length mismatch is false', () => {
    expect(constantTimeEqual(utf8('abc'), utf8('abc'))).toBe(true);
    expect(constantTimeEqual(utf8('abc'), utf8('abd'))).toBe(false);
    expect(constantTimeEqual(utf8('abc'), utf8('abcd'))).toBe(false);
  });
});
