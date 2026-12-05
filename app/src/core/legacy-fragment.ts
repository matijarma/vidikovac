// Old links keep working (rework 2026-12). /d/, /s/ and /kiosk/ redirect to / and the browser carries the
// fragment along, so a bookmarked `/d/#room=…&ticket=…&layer=kultura&kind=event&id=7` or a printed `/s/#ABCD-EFGH`
// QR arrives here with the keys of a session that no longer exists. The entry calls this once at boot, before the
// view store reads the fragment: the session's keys (room, ticket, label, a pairing code) go, the retired Sigurnost
// layer opens Sada, and every other pair is kept as written, in its order.

/** The keys only a session ever put in the fragment. */
const SESSION_KEYS: ReadonlySet<string> = new Set(['room', 'ticket', 'label', 'code']);
/** A pairing code as /s/ printed it: eight Crockford characters, with or without the dash. */
const BARE_CODE = /^[0-9A-Za-z]{4}-?[0-9A-Za-z]{4}$/;

function keyOf(pair: string): string {
  const at = pair.indexOf('=');
  const raw = at === -1 ? pair : pair.slice(0, at);
  try { return decodeURIComponent(raw.replace(/\+/g, ' ')); } catch { return raw; }
}

/** The fragment an old link should open: `''` when nothing of it is left, else `#` and the kept pairs. */
export function mapLegacyFragment(hash: string): string {
  const pairs = hash.replace(/^#/, '').split('&').filter(Boolean);
  const kept: string[] = [];
  for (const pair of pairs) {
    const key = keyOf(pair);
    if (SESSION_KEYS.has(key)) continue;
    if (!pair.includes('=') && BARE_CODE.test(key)) continue;
    kept.push(key === 'layer' && pair.slice(pair.indexOf('=') + 1) === 'sigurnost' ? 'layer=grad-sada' : pair);
  }
  return kept.length ? `#${kept.join('&')}` : '';
}
