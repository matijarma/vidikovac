import { describe, expect, it } from 'vitest';
import * as config from '../../worker/config';
import type { Env } from '../../worker/env';

const env = (overrides: Partial<Env> = {}): Env => ({ ...(overrides as Env) });

describe('config defaults (unit project smoke)', () => {
  it('is production unless APP_ENV is exactly "test"', () => {
    expect(config.isTestEnvironment(env())).toBe(false);
    expect(config.isTestEnvironment(env({ APP_ENV: 'Test' }))).toBe(false);
    expect(config.isTestEnvironment(env({ APP_ENV: 'test' }))).toBe(true);
  });
  it('has no session, peer, code-rotation or network settings left', () => {
    expect(Object.keys(config).sort()).toEqual(['VERSION', 'isTestEnvironment']);
  });
});
