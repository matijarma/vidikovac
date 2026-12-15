// "U blizini" on the phone (companion WP4 step 3, §11, probes §15.6): the
// wall's own list, drawn in the phone's feed. The rows are WP1's selection
// (city/nearby.ts selectNearby) and every row is the wall's markup
// (common/timeline.ts rowMarkup: li.nearby-row[data-id][data-kind]
// [data-when|data-always][data-live][data-source] with .nearby-when,
// .nearby-title and .nearby-sub), so one probe reads both surfaces. What the
// phone adds is a hand to hold it with: a row whose subject has a page (an
// event, a closure, a stop, a street) carries the link that opens it, inside
// its li, and the list is capped as the §12 bounds cap it (whole rows, the
// timeless row kept) rather than fitted to a box.
//
// This module is the phone's heavy half (the selection, the external-text
// policy, the kiosk helpers, the sentence templates): city/feed.ts loads it
// once, after the first paint, so the first screen stays inside its budget.
import { positionsUnavailable } from '../../../shared/city/service-state';
import type { ExternalTextKind } from '../../../shared/kiosk/external-text';
import type { LayerId } from '../../../shared/layers';
import type { PublicSelection } from '../core/contracts';
import { selectionHref } from '../experience/blocks';
import type { I18n } from '../i18n/i18n';
import { dayLabel, fitRows, isTimeless, rowMarkup, rowTextKinds, timeLabel, vettedTimelineRow } from '../common/timeline';
import { escapeAttribute as a, escapeHtml as e } from '../ui/dom/escape';
import { nearbyHead, nearbyPill, selectNearby, type NearbyInput, type NearbyRow } from './nearby';
import { sentenceFacts, templateSentences, type SentenceFact, type WrittenSentence } from './sentence';
import { ct } from './strings';

// The page reads the selection, the head's circle and the sentence tools through this chunk alone (city/feed.ts):
// the rotation (createSentenceSequence, the wall's own, which applies the header's strict acceptance to every
// candidate), the wire shape of a request (modelSentenceFacts), the reading of an answer (readWrittenSentences)
// and the templates, so dashboard.ts never imports city/sentence.ts on /d/.
export { nearbyHead, nearbyPill, selectNearby };
export { selectNow, presentNow } from './now';
import type { NowRow, NowSelection } from './now';
import { zagrebDateTime, zagrebTime } from '../format';

const NOW_PUBLISHERS = new Set(['kulturpunkt', 'etnografski', 'kvartovske', 'skupstina', 'komunalne', 'zet-novosti', 'zet-promet', 'kultura-zagreb', 'kgz']);

/** Machine identities stay in data attributes; the reader sees the existing publisher names. */
function nowSourceName(i18n: I18n, row: NowRow): string {
  if (NOW_PUBLISHERS.has(row.source)) return i18n.t(`events.sources.${row.source}`);
  if (row.module.startsWith('dhmz-')) return 'DHMZ';
  if (row.module === 'prometnice') return 'Grad Zagreb';
  if (row.module === 'kultura-zg') return i18n.t('events.sources.kultura-zagreb');
  if (row.module === 'programi') return i18n.t('events.sources.kgz');
  return i18n.t('events.source');
}

/** Source-backed answers reuse the row/detail action contract, without borrowing proximity headings. */
export function nowRowMarkup(i18n: I18n, row: NowRow): string {
  const layer = row.kind === 'weather' || row.kind === 'warning' ? 'zrak-i-nebo' : row.selection ? rowLayer(row.selection) : undefined;
  const clock = row.atMs === null ? '' : row.kind === 'event' ? zagrebTime(row.atMs) : zagrebDateTime(row.atMs);
  const timeText = row.kind === 'weather' ? i18n.t('weather.observedAt', { time: clock })
    : row.kind === 'notice' ? i18n.t('now.publishedAt', { time: clock })
    : row.kind === 'closure' ? i18n.t('panels.until', { time: clock }) : clock;
  const ongoing = (row.kind === 'event' && row.ongoing) || (row.kind === 'closure' && row.endKnown === false);
  const when = ongoing ? e(i18n.t('now.ongoing'))
    : row.kind === 'event' && row.precision !== 'time' ? e(i18n.t('now.today'))
    : row.atMs === null ? '' : `<time datetime="${a(new Date(row.atMs).toISOString())}">${e(timeText)}</time>`;
  const body = `<span class="nearby-when">${when}</span><span class="nearby-main"><strong class="nearby-title">${e(row.title)}</strong>${row.sub ? `<span class="nearby-sub">${e(row.sub)}</span>` : ''}<span class="city-meta">${e(nowSourceName(i18n, row))}${row.state === 'stale' ? ` · ${e(i18n.t('city.stale'))}` : ''}${row.distanceM !== undefined ? ` · ${e(String(Math.round(row.distanceM)))} m` : ''}</span></span>`;
  const link = row.kind === 'notice' && row.href ? `<a class="nearby-link" href="${a(row.href)}" rel="noopener noreferrer" target="_blank">${body}</a>`
    : layer ? `<a class="nearby-link" href="${a(selectionHref(layer, row.selection))}" data-action="nav" data-layer="${layer}"${row.selection ? ` data-selection="${a(JSON.stringify(row.selection))}"` : ''}>${body}</a>` : body;
  return `<li class="nearby-row now-row" data-key="${a(row.id)}" data-id="${a(row.id)}" data-kind="${row.kind}" data-source="${a(row.source)}" data-module="${row.module}" data-state="${row.state}">${link}</li>`;
}

export function nowConditionsMarkup(i18n: I18n, answer: NowSelection): string {
  const warning = answer.sources['dhmz-cap'];
  const unavailable = warning !== 'live';
  if (!answer.conditions.length && !unavailable) return '';
  return `<section class="now-conditions" data-key="now-conditions" data-testid="now-conditions"><h3 class="visually-hidden">${e(i18n.t('now.conditions'))}</h3><ol class="nearby-rows">${answer.conditions.map(row => nowRowMarkup(i18n, row)).join('')}</ol>${unavailable ? `<p class="city-meta" data-testid="now-warning-status">${e(i18n.t(warning === 'stale' ? 'now.warningsUnconfirmed' : 'now.warningsUnavailable'))} <a href="#layer=zrak-i-nebo" data-action="nav" data-layer="zrak-i-nebo">${e(i18n.t('layers.zrak-i-nebo'))}</a></p>` : ''}</section>`;
}

export function nowOpportunitiesMarkup(i18n: I18n, answer: NowSelection): string {
  const responding = CULTURE_MODULES.some(module => answer.sources[module] === 'live' || answer.sources[module] === 'stale');
  return `<section class="now-opportunities" data-key="now-opportunities" data-testid="now-opportunities" data-scope="${answer.scope.kind}"><h3>${e(i18n.t('now.today'))}</h3>${answer.opportunities.length ? `<ol class="nearby-rows" data-testid="now-rows">${answer.opportunities.map(row => nowRowMarkup(i18n, row)).join('')}</ol>` : `<p class="city-meta">${e(i18n.t(responding ? 'now.noEvents' : 'now.eventsUnavailable'))}</p>`}<a class="btn-quiet" href="#layer=kultura" data-action="nav" data-layer="kultura">${e(i18n.t('now.allEvents'))}</a><a class="btn-quiet" href="#layer=uprava-i-pravo" data-action="nav" data-layer="uprava-i-pravo">${e(i18n.t('now.cityInfo'))}</a></section>`;
}

export function nowSectionMarkup(i18n: I18n, answer: NowSelection): string {
  return nowConditionsMarkup(i18n, answer) + nowOpportunitiesMarkup(i18n, answer);
}
export { createSentenceSequence, modelSentenceFacts, templateSentences, SENTENCE_HOLD_MS, SENTENCE_NO_REPEAT_MS, SENTENCE_REFRESH_MS } from './sentence';
export { readWrittenSentences } from '../../../shared/kiosk/sentence';

/** The phone's sentence runs to the header's own length (companion §12, step 12). */
export const PHONE_SENTENCE_BUDGET = 80;

/** The modules whose items the phone's Kultura layer opens: dogadanja and, since U3, the City's programme and the libraries'. */
const CULTURE_MODULES = ['dogadanja', 'kultura-zg', 'programi'] as const;

/** Where a row's subject opens on the phone: an event in Događanja, everything else on Karta. */
export function rowLayer(selection: PublicSelection): LayerId {
  return selection.kind === 'item' && CULTURE_MODULES.some(module => module === selection.module) ? 'kultura' : 'u-pokretu';
}

/**
 * A closure row whose feed brief is empty says what it is: the feed's own summary ("zatvoreno zbog radova, oba
 * smjera"), else the plain words of the wall's sentence ("do 21:45 Gundulićeva" alone said nothing of a closure;
 * round 1 phone F8, kiosk round 2 F11). Since kiosk round 4 the row's own sub already carries them (city/nearby.ts
 * closureRows, one key for both surfaces: city.nearby.closed); this stays for a row that reaches the phone without
 * one (a relayed selection from an older wall).
 */
function withClosureSub(i18n: I18n, row: NearbyRow): NearbyRow {
  if (row.kind !== 'closure' || row.sub) return row;
  const { subShort: _short, ...rest } = row;
  return { ...rest, sub: row.summary ?? i18n.t('city.nearby.closed') };
}

/**
 * One row as the wall draws it; a row with a subject holds, inside its li, the link that opens it, a row whose page is a
 * layer (a sunrise, a sunset, rain: `layer`) the link to that layer, and a ZET notice (no subject, an `href`) the link
 * to ZET's own page, which opens in a new tab and takes no in-app action.
 */
export function nearbyRowMarkup(i18n: I18n, row: NearbyRow, now: number): string {
  const html = rowMarkup(withClosureSub(i18n, row), now, i18n);
  if (!html) return html;
  // The li's own tag ends at its first '>': every attribute value is escaped, so none carries one.
  const open = html.indexOf('>') + 1;
  if (!row.selection) {
    if (row.layer !== undefined) {
      const link = `<a class="nearby-link" href="${a(selectionHref(row.layer))}" data-action="nav" data-layer="${a(row.layer)}">`;
      return `${html.slice(0, open)}${link}${html.slice(open, html.length - '</li>'.length)}</a></li>`;
    }
    if (row.href === undefined) return html;
    const external = `<a class="nearby-link" href="${a(row.href)}" rel="noopener noreferrer" target="_blank">`;
    return `${html.slice(0, open)}${external}${html.slice(open, html.length - '</li>'.length)}</a></li>`;
  }
  const layer = rowLayer(row.selection);
  const link = `<a class="nearby-link" href="${a(selectionHref(layer, row.selection))}" data-action="nav" data-layer="${layer}" data-selection="${a(JSON.stringify(row.selection))}">`;
  return `${html.slice(0, open)}${link}${html.slice(open, html.length - '</li>'.length)}</a></li>`;
}

/**
 * A breadth row as Karta's sheet opens it when its mark is tapped (F5): the row's own day word, time and sub on one
 * line, its whole title as the heading, under the back button the place detail has. A row whose subject lives on another
 * page (an exhibition in Događanja) carries the same link its list row does. The texts are the list row's, under the
 * same check (vettedTimelineRow), so the sheet says nothing the list would refuse; null for a row the check refuses.
 */
export function nearbyRowDetail(i18n: I18n, row: NearbyRow, now: number): string | null {
  const shown = withClosureSub(i18n, row);
  if (!vettedTimelineRow(shown)) return null;
  const when = e(timeLabel(shown, now, i18n));
  const day = dayLabel(shown, now, i18n);
  const moment = isTimeless(shown) ? `<span>${when}</span>` : `<time datetime="${a(new Date(shown.atMs!).toISOString())}">${when}</time>`;
  let link = '';
  if (shown.selection && shown.selection.kind === 'item') {
    const layer = rowLayer(shown.selection);
    const label = i18n.t(layer === 'kultura' ? 'sada.openInEvents' : 'sada.openOnMap');
    link = `<div class="city-actions"><a class="btn-ghost" href="${a(selectionHref(layer, shown.selection))}" data-action="nav" data-layer="${layer}" data-selection="${a(JSON.stringify(shown.selection))}">${e(label)}</a></div>`;
  }
  return `<article class="city-detail" data-testid="nearby-detail" data-kind="${a(shown.kind)}" data-id="${a(shown.id)}">`
    + `<button type="button" class="btn-quiet" data-action="clear-selection">${e(ct(i18n, 'back'))}</button>`
    // The time and the sub share the kicker's line, so the sheet at half says when and what above the name (the
    // half detent ends under the heading on a 844 px phone; a sub under it was out of sight).
    + `<p class="city-kicker">${day ? `${e(day)} ` : ''}${moment}${shown.sub ? ` · <span class="nearby-detail-sub">${e(shown.sub)}</span>` : ''}</p>`
    + `<h3 tabindex="-1">${e(shown.title)}</h3>`
    + link
    + '</article>';
}

/** The text kind a row's title was vetted under (common/timeline.ts rowTextKinds), for a surface that prints it again. */
export function nearbyTitleKind(row: NearbyRow): ExternalTextKind {
  return rowTextKinds(row).title;
}

/** The rows the list shows: selectNearby's order, at most `cap`, the reserved rows kept and then the most valuable
 *  (common/timeline.ts fitRows, the value order), a row whose text fails the check left out whole. */
export function nearbyShownRows(rows: readonly NearbyRow[], cap: number, now?: number): NearbyRow[] {
  return fitRows(rows.filter(vettedTimelineRow), cap, now);
}

/** The rows in selectNearby's order, at most `cap`, the timeless row kept; a row whose text fails the check is left out whole. */
export function nearbyRowsMarkup(i18n: I18n, rows: readonly NearbyRow[], cap: number, now: number): string {
  return nearbyShownRows(rows, cap, now).map((row) => nearbyRowMarkup(i18n, row, now)).join('');
}

export interface NearbySectionOptions {
  /** How many rows at most (NEARBY_PHONE_ROWS on a phone, NEARBY_DESK_ROWS on a desk). */
  cap: number;
  /** The section's id prefix, so two lists on one page (the desk's Sada and Karta) never share an id. */
  id: string;
  /**
   * Draw this many reserved rows instead of `rows`, the section busy (city/feed.ts nearbyHeld): the head stands as
   * it will, and the rows arrive into the room they take rather than one source at a time.
   */
  reserve?: number;
}

/** One reserved row: the height of a row, nothing to read. */
export const RESERVED_NEARBY_ROW = '<li class="nearby-row-empty" aria-hidden="true"><span class="skeleton"></span></li>';

/**
 * The list with its head, "U blizini · 2 km · ~15 min" (nearbyHead, the
 * wall's words), the title and the pill in two spans so a phone can set the
 * pill as a chip while the head's text stays the wall's exactly.
 */
export function nearbySectionMarkup(i18n: I18n, rows: readonly NearbyRow[], radiusM: number, now: number, o: NearbySectionOptions): string {
  const head = nearbyHead(i18n, radiusM);
  const cut = head.indexOf(' · ');
  const headHtml = cut === -1
    ? `<span class="nearby-head-title">${e(head)}</span>`
    : `<span class="nearby-head-title">${e(head.slice(0, cut))}</span><span class="visually-hidden"> · </span><span class="nearby-pill">${e(head.slice(cut + 3))}</span>`;
  const headId = `${o.id}-nearby-head`;
  const held = o.reserve !== undefined;
  return `<section class="nearby" data-testid="nearby" data-key="nearby" aria-labelledby="${a(headId)}"${held ? ' aria-busy="true"' : ''}>`
    + `<h3 class="nearby-head" id="${a(headId)}" data-testid="nearby-head">${headHtml}</h3>`
    + `<ol class="nearby-rows" data-testid="nearby-rows">${held ? RESERVED_NEARBY_ROW.repeat(o.reserve!) : nearbyRowsMarkup(i18n, rows, o.cap, now)}</ol></section>`;
}

/**
 * The facts Sada's own note says while their state lasts (layers/grad-sada.ts sadaStateNote): ZET sending no
 * positions (`outage:zet`, down or unconfirmed) and its fleet off the timetable (`service:zet`, silent or reduced,
 * with the two numbers). Both are judged from the same snapshot and clock as the note, so whenever one of them holds
 * the note stands above the departures and says it.
 */
export const SADA_NOTE_FACTS: ReadonlySet<string> = new Set(['outage:zet', 'service:zet']);

/**
 * The facts Sada's sentence is written from: the same ones the wall writes
 * from (city/sentence.ts sentenceFacts over the rows selectNearby chose), for
 * the templates below and the page's rotation (city/sentence-api.ts), less the
 * state the note above the departures already says: the card takes the next
 * fact of its rotation instead of saying it twice (F6; RUN.md D-run-10 had the
 * header say it once in its rotation as well).
 */
export function sadaSentenceFacts(input: NearbyInput, rows: readonly NearbyRow[], { noted = false }: { noted?: boolean } = {}): SentenceFact[] {
  const facts = sentenceFacts({
    place: input.place, radiusM: input.radiusM, rows, snapshots: input.snapshots, city: input.city,
    now: input.now, outage: positionsUnavailable(input.snapshots['zet-rt'], input.now), locale: input.locale, i18n: input.i18n,
  });
  // `noted`: every fact, the note's included, for the card's last resort (sadaSentences, city/sentence-api.ts).
  return noted ? facts : facts.filter((fact) => !SADA_NOTE_FACTS.has(fact.id));
}

/**
 * What Sada can say from these rows without the network: WP1's template
 * sentences over those facts, in the writer's order. The page's own rotation
 * (fetchSentences, falling back to these) replaces them through ctx.sentence;
 * without one Sada prints the first.
 */
export function sadaSentences(input: NearbyInput, rows: readonly NearbyRow[], budget = PHONE_SENTENCE_BUDGET): WrittenSentence[] {
  const said = templateSentences(sadaSentenceFacts(input, rows), input.i18n, budget, input.now);
  // The card never empties because the note took the ZET fact: with nothing else to say it says that fact after all.
  return said.length ? said : templateSentences(sadaSentenceFacts(input, rows, { noted: true }), input.i18n, budget, input.now);
}
