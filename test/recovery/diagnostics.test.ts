import { describe, expect, it } from 'vitest';
import { recoveryDiagnostic } from '../../worker/recovery/diagnostics';

describe('bounded recovery failure diagnostics', () => {
  it('classifies runtime and SQL failures with useful method context', () => {
    expect(recoveryDiagnostic(new TypeError("Cannot read properties of undefined (reading 'get')"))).toMatchObject({ name: 'TypeError', messageKind: 'runtime-type', message: "Cannot read properties of undefined (reading 'get')" });
    expect(recoveryDiagnostic(new Error('Cannot perform I/O on behalf of a different request.')).messageKind).toBe('io-context');
    expect(recoveryDiagnostic(new Error('SQLITE_AUTH: not authorized')).messageKind).toBe('sql-not-authorized');
    expect(recoveryDiagnostic(new Error('database table is locked')).messageKind).toBe('sql-locked');
  });

  it('never logs supplied credentials, row JSON, URLs or oversized values', () => {
    const secret = 'SECRET_VALUE_that_must_never_appear_1234567890';
    for (const message of [`authorization: Bearer ${secret}`, `secret=${secret}`, `failed row ${JSON.stringify({ secret })}`, `failed \"${secret}\"`, `https://example.test/?token=${secret}`, secret]) {
      const diagnostic = recoveryDiagnostic(new Error(message));
      expect(diagnostic.message).not.toContain(secret);
      expect(diagnostic.message.length).toBeLessThanOrEqual(240);
      expect(diagnostic.fingerprint).toMatch(/^[a-f0-9]{16}$/);
    }
    expect(recoveryDiagnostic(null).name).toBe('UnknownError');
  });
});
