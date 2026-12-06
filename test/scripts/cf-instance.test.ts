// scripts/cf-instance.mjs: which cf CLI a VM script runs (cf, or the isolated cfa instance of the new account),
// the environment of each call, and how a refused credential reads in cf's stderr.
import { describe, expect, it } from 'vitest';
import { cfCallEnv, isAuthFailure, isolatedInstance, resolveCfBin } from '../../scripts/cf-instance.mjs';

describe('cf-instance', () => {
  it('resolves --cf, then KAJIMA_CF_BIN, then cf; only a command name or an absolute path', () => {
    expect(resolveCfBin(null, {})).toBe('cf');
    expect(resolveCfBin(null, { KAJIMA_CF_BIN: 'cfa' })).toBe('cfa');
    expect(resolveCfBin('/home/u/.local/bin/cfa', { KAJIMA_CF_BIN: 'cf' })).toBe('/home/u/.local/bin/cfa');
    for (const bad of ['cfa --profile x', 'relative/cfa', '$HOME/cfa', '']) expect(() => resolveCfBin(bad, {})).toThrow();
    expect([isolatedInstance('cf'), isolatedInstance('/opt/node/bin/cf'), isolatedInstance('cfa'), isolatedInstance('/h/.local/bin/cfa')])
      .toEqual([false, false, true, true]);
  });

  it('hands the native cf the account and no credential, and an isolated instance neither', () => {
    const caller = { PATH: '/usr/bin', HOME: '/h', CLOUDFLARE_ACCOUNT_ID: 'f'.repeat(32), CLOUDFLARE_API_TOKEN: 't', CLOUDFLARE_EMAIL: 'e',
      CF_NEW_API_TOKEN: 't', CF_OLD_API_TOKEN: 't', CF_API_TOKEN: 't', CF_NEW_ENV_FILE: '/tmp/x', CF_NEW_ACCOUNT_ID: 'kept-as-id' };
    const native = cfCallEnv('cf', 'a'.repeat(32), caller);
    expect(native).toMatchObject({ PATH: '/usr/bin', HOME: '/h', CLOUDFLARE_ACCOUNT_ID: 'a'.repeat(32), CF_QUIET: '1', NO_COLOR: '1' });
    expect(Object.keys(native).filter((k) => /TOKEN|EMAIL|ENV_FILE/.test(k))).toEqual([]);
    const isolated = cfCallEnv('cfa', 'a'.repeat(32), caller);
    expect(Object.keys(isolated).filter((k) => k.startsWith('CLOUDFLARE_') || /TOKEN|ENV_FILE/.test(k))).toEqual([]);
  });

  it('reads a refused credential from cf\'s stderr, not a 401 or 403 inside a key', () => {
    for (const refused of [
      '✘ [10000] Authentication error\n  401 Unauthorized · HTTP /accounts/x/r2/buckets/kajima-maps/objects',
      '✘ APIError: [10000] Authentication error (403 Forbidden): the token is not valid for account x',
      '[9109] Invalid access token',
      'your login was rejected; run cf auth login --force to log in again',
      "Could not refresh your stored OAuth token. Check your connection and retry, or run 'cf auth login' to authenticate again.",
      'No authentication token found.',
    ]) expect(isAuthFailure(refused), refused).toBe(true);
    for (const other of [
      '✘ APIError: [10007] The specified key does not exist. (GET /accounts/x/r2/buckets/b/objects/zet-rt/v2/2026/12/14/0401-403.kjr.gz: 404 Not Found)',
      '500 Internal Server Error · HTTP /accounts/x/r2/buckets/b/objects/transit/403.json',
      'spawn cf ENOENT',
    ]) expect(isAuthFailure(other), other).toBe(false);
  });
});
