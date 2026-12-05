// app/public/_redirects: the screen-era addresses go to the app at / for good. The static-asset layer keeps the
// #fragment across a redirect (spike S8), so a /d/#layer=... bookmark still opens its view.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

interface Rule {
  from: string;
  to: string;
  status: number;
}

/** The Workers static-assets `_redirects` format: `from to [status]` per line, `#` comments, status 302 by default. */
function parseRedirects(text: string): Rule[] {
  const rules: Rule[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) continue;
    const [from, to, status, ...rest] = line.split(/\s+/);
    if (from === undefined || to === undefined || rest.length > 0) throw new Error(`bad _redirects line: ${raw}`);
    rules.push({ from, to, status: status === undefined ? 302 : Number(status) });
  }
  return rules;
}

describe('app/public/_redirects', () => {
  const rules = parseRedirects(readFileSync(fileURLToPath(new URL('../../app/public/_redirects', import.meta.url)), 'utf8'));

  it('sends the eight screen-era paths to / with a permanent redirect, and nothing else', () => {
    expect(rules).toEqual(
      ['/d', '/d/', '/s', '/s/*', '/kiosk', '/kiosk/*', '/hitno', '/hitno/*'].map((from) => ({ from, to: '/', status: 301 })),
    );
  });
});
