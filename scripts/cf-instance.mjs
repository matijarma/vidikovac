// Which `cf` CLI a VM script runs, and the environment each call gets. Two instances of the one `cf` binary live
// on this VM:
//
//   cf   the native instance. The account of a call is CLOUDFLARE_ACCOUNT_ID in its environment; the credential is
//        CLOUDFLARE_API_TOKEN when set, else cf's own login (the old account's).
//   cfa  ~/.local/bin/cfa, an isolated instance: its own config directory and OAuth login (the new account's). It
//        unsets every CLOUDFLARE_* variable itself and refreshes its login on each call, so it works unattended from
//        a systemd timer, with no wrapper and no token.
//
// The binary is `--cf <bin>`, else KAJIMA_CF_BIN, else `cf`. Any binary whose file name is not `cf` is treated as
// an isolated instance: its calls get no CLOUDFLARE_* variable and no token at all; the account is its own login's
// (scripts/install-transit-maintenance.py checks that login against the configured account).

/** The default binary: the native instance. */
export const DEFAULT_CF_BIN = 'cf';
/** A command name or an absolute path; nothing a shell or systemd would split, expand or quote. */
export const CF_BIN = /^(?:\/[A-Za-z0-9._/-]+\/)?[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** @param {string | null | undefined} flag @param {Record<string, string | undefined>} env */
export function resolveCfBin(flag, env = process.env) {
  const bin = flag ?? (env.KAJIMA_CF_BIN || DEFAULT_CF_BIN);
  if (!CF_BIN.test(bin)) throw new Error(`the cf binary is a command name or an absolute path, not ${JSON.stringify(bin)}`);
  return bin;
}

/** Whether `bin` is an isolated instance (cfa), not the native cf. @param {string} bin */
export function isolatedInstance(bin) {
  return bin.slice(bin.lastIndexOf('/') + 1) !== 'cf';
}

/** Every credential- or account-bearing variable a cf call could pick up from its caller. */
const CREDENTIAL = /^(?:CLOUDFLARE_|CF_(?:NEW_|OLD_)?API_TOKEN$|CF_NEW_ENV_FILE$)/;

/** The environment of one cf call: the caller's without any credential, plus the native instance's account.
 * @param {string} bin @param {string | null} account @param {Record<string, string | undefined>} base */
export function cfCallEnv(bin, account, base = process.env) {
  /** @type {Record<string, string>} */
  const env = {};
  for (const [key, value] of Object.entries(base)) if (value !== undefined && !CREDENTIAL.test(key)) env[key] = value;
  env.CF_QUIET = '1';
  env.NO_COLOR = '1';
  if (!isolatedInstance(bin) && account) env.CLOUDFLARE_ACCOUNT_ID = account;
  return env;
}

/**
 * A rejected credential in cf's stderr (cf 1.0.0-beta.28): the API's `401 Unauthorized` / `403 Forbidden` status
 * line (`… · HTTP /accounts/…`), its authentication error codes, or cf's own messages for a login it cannot use.
 * A bare 401 or 403 inside an object key or a path never matches.
 */
export const AUTH_FAILURE = new RegExp([
  String.raw`\b40[13] (?:Unauthorized|Forbidden)\b`,
  String.raw`\bHTTP 40[13]\b`,
  String.raw`\[(?:9103|9106|9109|10000|10001)\]`,
  'Authentication error',
  'Unable to authenticate',
  String.raw`Invalid (?:access |API )?token`,
  'your login was rejected',
  'Could not refresh your stored OAuth token',
  'No authentication token found',
].join('|'), 'i');

/** @param {string} stderr */
export const isAuthFailure = (stderr) => AUTH_FAILURE.test(String(stderr));
