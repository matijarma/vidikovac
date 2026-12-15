// Useful now: supported changes, optional boarding, then today's city programme.
// No default personal origin, rotating sentence, place hero or permanent map preview.
import { aboutExpected, serviceNumbers, serviceStateOf } from '../../../shared/city/service-state';
import { askNow, nowInput, NEARBY_DESK_ROWS, NEARBY_PHONE_ROWS, sadaFeed } from '../city/feed';
import { nowDeparturesBlock, trainsShown } from '../city/next-departures';
import { provenanceBlock, SADA_CREDITS } from '../experience/status';
import { createElementFromHTML, escapeHtml as e } from '../ui/dom/escape';
import type { LayerContext } from './types';

/** Kept for historical consumers; personal Sada no longer mounts this slot. */
export const SADA_MAP_SLOT_ID = 'grad-sada-map';
export const SADA_MAP_BAND = Object.freeze({ width: 390, height: 112 });
const RAIL_TIMETABLE_CREDIT = Object.freeze({
  key: 'hz-schedule', text: 'Izvor: HŽ Putnički prijevoz',
  licence: 'Uvjeti ponovne uporabe nisu navedeni; izvor: HŽPP, informativni vozni red',
  url: 'https://data.gov.hr/ckan/dataset/vozni-red-h-putni-kog-prijevoza-u-gtfs-obliku',
});

/** Evidence note beside an actual boarding answer, never a sentence about an invented location. */
export function sadaStateNote(ctx: Pick<LayerContext, 'i18n' | 'snapshots'>, now: number): string | null {
  const zet = ctx.snapshots['zet-rt'];
  const kind = serviceStateOf(zet, now).kind;
  if (kind === 'down' || kind === 'unconfirmed') return ctx.i18n.t('city.nearby.outageNote');
  const numbers = kind === 'silent' || kind === 'reduced' ? serviceNumbers(zet) : null;
  if (!numbers) return null;
  const vars = { seen: ctx.i18n.t('city.sentence.vehicles', { count: numbers.seen }), expected: aboutExpected(numbers.expected) };
  return kind === 'silent' ? ctx.i18n.t('city.nearby.silentNote', vars) : ctx.i18n.t('city.transit.serviceLine', vars);
}

export function renderGradSada(ctx: LayerContext): HTMLElement {
  const { i18n } = ctx;
  const feed = sadaFeed(ctx.onLocalData);
  const input = nowInput(ctx, ctx.screen?.surface === 'desktop' ? NEARBY_DESK_ROWS : NEARBY_PHONE_ROWS);
  if (typeof feed === 'object') askNow(ctx);
  const answer = ctx.nowAnswer ?? (typeof feed === 'object' ? feed.selectNow(input) : null);
  const boarding = answer?.boarding;
  const note = boarding ? sadaStateNote(ctx, ctx.now) : null;
  const credits = boarding ? [SADA_CREDITS.find(credit => credit.key === 'zet-gtfs')!, ...(trainsShown(ctx, boarding.place) ? [RAIL_TIMETABLE_CREDIT] : [])] : [];
  return createElementFromHTML(`<section class="layer ws ws-sada" id="layer-grad-sada" data-layer="grad-sada" data-reconcile aria-labelledby="layer-title-grad-sada">`
    + `<h2 class="visually-hidden" id="layer-title-grad-sada" tabindex="-1">${e(i18n.t('layers.grad-sada'))}</h2>`
    + (answer && typeof feed === 'object' ? feed.nowConditionsMarkup(i18n, answer) : '')
    + (answer ? `${note ? `<p class="sada-note" data-testid="sada-note" data-key="sada-note">${e(note)}</p>` : ''}${nowDeparturesBlock(ctx, answer)}` : '')
    + (ctx.nowPending ? `<button type="button" class="btn-quiet" data-action="refresh-location-suggestions">${e(i18n.t('location.refresh'))}</button>` : '')
    + (answer && typeof feed === 'object' ? feed.nowOpportunitiesMarkup(i18n, answer) : `<p class="city-meta" role="status">${e(i18n.t(feed === 'loading' ? 'status.loading' : 'now.eventsUnavailable'))}</p>`)
    + provenanceBlock(i18n, Object.values(ctx.snapshots), 'provenance', credits) + '</section>');
}
