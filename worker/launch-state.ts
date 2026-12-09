import type { Env } from './env';

type LaunchEnv = Pick<Env, 'DEPLOYMENT_MODE' | 'HISTORY_CANONICAL_FROM'>;

/** Reject normalized impossible dates such as 30 February, as well as missing configuration. */
export function canonicalHistoryDay(env: Pick<Env, 'HISTORY_CANONICAL_FROM'>): string | null {
  const day = env.HISTORY_CANONICAL_FROM;
  if (typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  const at = Date.parse(day + 'T00:00:00Z');
  return Number.isFinite(at) && new Date(at).toISOString().slice(0, 10) === day ? day : null;
}

/** A deployment must explicitly leave bootstrap with a valid statistics boundary.
 * APP_ENV is deliberately irrelevant: test mode is not a production activation path. */
export function producersEnabled(env: LaunchEnv): boolean {
  return env.DEPLOYMENT_MODE === 'live' && canonicalHistoryDay(env) !== null;
}
