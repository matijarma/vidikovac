// The line badge: a line's number on its mode's colour, the one badge every
// departures row draws. A pure string builder: no DOM, no fetch, no clock.
import { vetExternal } from '../../../shared/kiosk/external-text-boundary';
import { isDepotCode } from '../../../shared/city/depot-run';
import { escapeAttribute, escapeHtml } from './dom/escape';

/** The one line badge (signage.css `.line`) at the kiosk's k size; `.k-line-badge` keeps the kiosk's geometry, `.line` paints the mode. */
export function kBadge(label: string, kind: 'tram' | 'bus' | 'other', ariaLabel = ''): string {
  if (vetExternal('headsign', label, 'row') === null || (ariaLabel && vetExternal('name', ariaLabel, 'row') === null)) return '';
  // ST and SD on a tram are pull-ins (shared/city/depot-run.ts): the neutral badge, as lineBadge draws it.
  const depot = kind === 'tram' && isDepotCode(label) ? ` data-depot="${label}"` : '';
  return `<span class="k-line-badge line" data-kind="${kind}" data-size="k"${depot}${ariaLabel ? ` aria-label="${escapeAttribute(ariaLabel)}"` : ''}>${escapeHtml(label)}</span>`;
}
