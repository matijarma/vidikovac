// @vitest-environment happy-dom
// D3 replaces the global nearby hold/map-band contract: partial city answers arrive independently,
// while keyed source rows and focus survive unrelated late catalogue/source responses.
import '../../shared/kiosk/external-text';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import type { ModuleSnapshot } from '../../worker/feed/schema';
import { emptyCity } from '../../shared/city/types';
import { loadSadaFeed, NEARBY_HOLD_MS } from '../../app/src/city/feed';
import { createDefaultI18n } from '../../app/src/i18n/create-default-i18n';
import { renderGradSada } from '../../app/src/layers/grad-sada';
import type { LayerContext } from '../../app/src/layers/types';
import { createMapSlots } from '../../app/src/map/map-slots';
import { reconcile } from '../../app/src/ui/dom/reconcile';

const NOW = Date.parse('2026-09-11T12:32:00Z');
const snap = (module: ModuleSnapshot['module'], items: ModuleSnapshot['items']): ModuleSnapshot => ({
  module, tier: 'open', status: 'live', fetchedAt: new Date(NOW).toISOString(),
  attribution: { text: 'Izvor', url: 'https://example.test/', licence: 'Otvorena dozvola' }, items,
});
const events = snap('dogadanja', [{ id: 'concert', module: 'dogadanja', tier: 'open', kind: 'event', title: 'Koncert večeras', at: '2026-09-11T18:00:00Z', dateBasis: 'event', data: { source: 'kulturpunkt', precision: 'time', venue: 'Dvorana' } }]);
const closures = snap('prometnice', [{ id: 'road', module: 'prometnice', tier: 'open', kind: 'closure', title: 'Ilica', until: '2026-09-11T20:00:00Z' }]);
const ctx = (extra: Partial<LayerContext> = {}): LayerContext => ({
  i18n: createDefaultI18n('hr'), now: NOW, snapshots: { dogadanja: events, prometnice: closures },
  city: { ...emptyCity(), loading: true }, locationSnapshot: { choice: { mode: 'none' }, device: null }, ...extra,
});
const rows = (root: ParentNode) => root.querySelectorAll('[data-testid=now-opportunities] .now-row');
beforeAll(async () => { expect(await loadSadaFeed()).not.toBeNull(); });

describe('independent source settling', () => {
  it('shows an unlocated programme immediately while the city catalogue is still loading', () => {
    const root = renderGradSada(ctx());
    expect(rows(root)).toHaveLength(1);
    expect(root.textContent).toContain('Koncert večeras');
    expect(root.querySelector('.nearby-row-empty, [data-testid=sada-place]')).toBeNull();
  });
  it('does not wait for ZET or roads before showing an answered programme', () => {
    const root = renderGradSada(ctx({ snapshots: { dogadanja: events } }));
    expect(rows(root)).toHaveLength(1);
    expect(root.querySelector('[data-testid=day-departures]')).toBeNull();
  });
  it('a failed programme leaves supported road changes standing and offers complete-list access', () => {
    const root = renderGradSada(ctx({ snapshots: { dogadanja: { ...events, status: 'down' }, prometnice: closures } }));
    expect(rows(root)).toHaveLength(0);
    expect(root.querySelector('[data-testid=now-conditions]')?.textContent).toContain('Ilica');
    expect(root.querySelector('[data-testid=now-opportunities]')?.textContent).toContain('nije dostupan');
    expect(root.querySelector('a[data-layer=kultura]')).not.toBeNull();
  });
  it('never retracts answered rows when an unrelated catalogue starts loading again', () => {
    const first = renderGradSada(ctx({ city: { ...emptyCity(), loading: false } }));
    const later = renderGradSada(ctx({ city: { ...emptyCity(), loading: true } }));
    expect(rows(first)[0]?.getAttribute('data-id')).toBe(rows(later)[0]?.getAttribute('data-id'));
  });
  it('does not gate useful city facts on the old nearby hold timer', () => {
    for (const elapsed of [0, NEARBY_HOLD_MS - 1, NEARBY_HOLD_MS]) expect(rows(renderGradSada(ctx({ now: NOW + elapsed })))).toHaveLength(1);
  });
  it('distinguishes absent warnings from an answered empty warning source without all-clear filler', () => {
    const unknown = renderGradSada(ctx({ snapshots: {} }));
    expect(unknown.querySelector('[data-testid=now-warning-status]')).not.toBeNull();
    const empty = renderGradSada(ctx({ snapshots: { 'dhmz-cap': snap('dhmz-cap', []) } }));
    expect(empty.querySelector('[data-testid=now-warning-status]')).toBeNull();
    expect(empty.querySelector('[data-testid=now-conditions]')).toBeNull();
    const stale = renderGradSada(ctx({ snapshots: { 'dhmz-cap': { ...snap('dhmz-cap', []), status: 'stale' } } }));
    expect(stale.querySelector('[data-testid=now-warning-status]')?.textContent).toContain('potvrđena');
  });
  it('keeps a focused programme link through unrelated source arrival', () => {
    const host = document.createElement('div'); document.body.append(host);
    host.append(renderGradSada(ctx({ snapshots: { dogadanja: events } })));
    const link = host.querySelector<HTMLAnchorElement>('[data-kind=event] a')!; link.focus();
    const next = document.createElement('div'); next.append(renderGradSada(ctx())); reconcile(host, next);
    expect(host.querySelector('[data-kind=event] a')).toBe(link);
    expect(document.activeElement).toBe(link);
    host.remove();
  });
});

describe('optional boarding and no preview allocation', () => {
  it('never starts a map library on Sada before or after catalogue settlement', () => {
    const factory = vi.fn(); const maps = createMapSlots(factory);
    for (const loading of [true, false]) {
      const root = renderGradSada(ctx({ maps, city: { ...emptyCity(), loading } }));
      expect(root.querySelector('[data-testid=sada-map-band], .map-canvas')).toBeNull();
    }
    expect(factory).not.toHaveBeenCalled(); maps.destroy();
  });
  it('reserves the actual selected-stop board while its source is pending, never a guessed board', () => {
    const stop = { id: '118_1', name: 'Frankopanska', lon: 15.97, lat: 45.81, routes: ['6'] };
    const root = renderGradSada(ctx({ stops: [stop], locationSnapshot: { choice: { mode: 'fixed', point: stop, stopId: stop.id }, device: null }, boards: { get: () => undefined, ensure: vi.fn(), destroy: vi.fn() } }));
    expect(root.querySelector('[data-testid=day-departures]')?.getAttribute('aria-busy')).toBe('true');
    expect(root.querySelectorAll('.sada-departure-empty')).toHaveLength(1);
    expect(root.querySelector('.sada-departures-title')?.textContent).toBe('Frankopanska');
    expect(rows(root)).toHaveLength(0); // unlocated events never become nearby by guesswork
  });
  it('keeps the same semantic reading order without the retired title/sentence/landscape grid slots', () => {
    const root = renderGradSada(ctx());
    expect(root.querySelector('h2')?.classList.contains('visually-hidden')).toBe(true);
    expect(root.querySelector('.sada-place, .sada-sentence, .sada-map')).toBeNull();
    const conditions = root.querySelector('[data-testid=now-conditions]')!;
    const programme = root.querySelector('[data-testid=now-opportunities]')!;
    expect(conditions.compareDocumentPosition(programme) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});
