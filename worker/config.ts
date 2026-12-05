import type { Env } from './env';

export const VERSION = '0.1.0';

/** Security defaults to production: only an explicit APP_ENV=test enables a test seam. */
export function isTestEnvironment(env: Env): boolean {
  return env.APP_ENV === 'test';
}
