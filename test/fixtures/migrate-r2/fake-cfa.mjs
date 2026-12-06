#!/usr/bin/env node
// A fake `cfa` (~/.local/bin/cfa, the isolated cf instance with its own OAuth login)
// for the scripts' tests: it runs the fake `cf` beside it (copied there as `cf`) on
// the account of its own login, $FAKE_CFA_ACCOUNT, as the real wrapper runs cf with
// its own config directory. The real cfa silently unsets every CLOUDFLARE_*
// variable; this one refuses a call that carries any (exit 5), so a test proves the
// scripts never hand cfa an account or a token. Calls are logged with via: "cfa".
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';

const leaked = Object.keys(process.env).filter((key) => key.startsWith('CLOUDFLARE_') || /^CF_(NEW_|OLD_)?API_TOKEN$/.test(key));
if (leaked.length) {
  process.stderr.write(`fake cfa: ${leaked.join(', ')} reached cfa\n`);
  process.exit(5);
}
if (!process.env.FAKE_CFA_ACCOUNT) {
  process.stderr.write('✘ No authentication token found.\n');
  process.exit(1);
}
const result = spawnSync(join(dirname(process.argv[1]), 'cf'), process.argv.slice(2), {
  stdio: 'inherit',
  env: { ...process.env, CLOUDFLARE_ACCOUNT_ID: process.env.FAKE_CFA_ACCOUNT, FAKE_CF_VIA: 'cfa' },
});
process.exit(result.status ?? 1);
