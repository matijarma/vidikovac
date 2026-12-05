// Stateless data tokens, signing secrets and random ids. The byte and HMAC
// helpers live in worker/crypto.ts; they are re-exported here until L1 deletes
// this file.
import type { Env } from '../env';
import { base64UrlDecode, base64UrlEncode, constantTimeEqual, hmacSha256, randomBytes, utf8 } from '../crypto';
import { CODE_ALPHABET } from '../protocol';

export {
  base64UrlDecode,
  base64UrlEncode,
  constantTimeEqual,
  hexDecode,
  hexEncode,
  hmacSha256,
  randomBytes,
  sha256,
  utf8,
} from '../crypto';

const DECODER = new TextDecoder();

export type SecretName = 'SESSION_SECRET' | 'NET_KEY_SECRET';

/**
 * Every environment must configure signing keys explicitly. Changing pairing
 * policy can never enable a known development key.
 */
export function requireSecret(env: Env, name: SecretName): string {
  const value = env[name];
  if (typeof value === 'string' && value.length >= 16) return value;
  throw new Error(`${name} is not configured (set it with: wrangler secret put ${name}); refusing to run with a default`);
}

function tokenMessage(roomId: string, expiresAt: number): string {
  return `${roomId}|${expiresAt}`;
}

export async function signDataToken(env: Env, roomId: string, expiresAt: number): Promise<string> {
  if (!Number.isInteger(expiresAt) || expiresAt <= 0) throw new Error('signDataToken: expiresAt must be a positive integer (ms)');
  const mac = await hmacSha256(requireSecret(env, 'SESSION_SECRET'), tokenMessage(roomId, expiresAt));
  return `${base64UrlEncode(utf8(roomId))}.${expiresAt}.${base64UrlEncode(mac)}`;
}

export async function verifyDataToken(env: Env, token: string): Promise<{ roomId: string; expiresAt: number } | null> {
  try {
    if (typeof token !== 'string' || token.length > 256) return null;
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const [roomPart, expPart, macPart] = parts as [string, string, string];
    if (!/^\d{1,16}$/.test(expPart)) return null;
    const expiresAt = Number(expPart);
    const roomBytes = base64UrlDecode(roomPart);
    const mac = base64UrlDecode(macPart);
    if (roomBytes === null || mac === null || roomBytes.length === 0 || mac.length !== 32) return null;
    const roomId = DECODER.decode(roomBytes);
    const expected = await hmacSha256(requireSecret(env, 'SESSION_SECRET'), tokenMessage(roomId, expiresAt));
    if (!constantTimeEqual(expected, mac)) return null;
    if (Date.now() >= expiresAt) return null;
    return { roomId, expiresAt };
  } catch {
    return null;
  }
}

/** `bytes` random bytes as Crockford base32 with full 5-bit packing (no bias, no entropy loss). */
export function randomId(bytes: number): string {
  if (!Number.isInteger(bytes) || bytes <= 0) throw new Error('randomId: bytes must be a positive integer');
  return crockford(randomBytes(bytes));
}

/** Bytes as Crockford base32 with full 5-bit packing: randomId's alphabet, for ids derived rather than drawn (worker/routes/dev.ts). */
export function crockford(data: Uint8Array): string {
  let out = '';
  let buffer = 0;
  let bits = 0;
  for (const byte of data) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += CODE_ALPHABET[(buffer >>> (bits - 5)) & 31];
      bits -= 5;
    }
    buffer &= (1 << bits) - 1;
  }
  if (bits > 0) out += CODE_ALPHABET[(buffer << (5 - bits)) & 31];
  return out;
}
