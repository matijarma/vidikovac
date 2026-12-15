// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';
import type { ModuleSnapshot } from '../../worker/feed/schema';
import { createDefaultI18n } from '../../app/src/i18n/create-default-i18n';
import { coverageText, listState, statusBadge, statusLine } from '../../app/src/experience/status';
import { renderDirectory } from '../../app/src/experience/directory';
import { renderZrakINebo } from '../../app/src/layers/zrak-i-nebo';
import type { LayerContext } from '../../app/src/layers/types';

const NOW = Date.parse('2026-09-11T12:32:00Z');
const attr = { text: 'Izvor: DHMZ, Otvorena dozvola, {vrijeme}', url: 'https://example.test/', licence: 'Otvorena dozvola (NN 67/17)' };
const snap = (over: Partial<ModuleSnapshot> = {}): ModuleSnapshot =>
  ({ module: 'dhmz-now', tier: 'open', status: 'live', fetchedAt: new Date(NOW - 60_000).toISOString(), attribution: attr, items: [], ...over });
const hr = createDefaultI18n('hr');
const text = (html: string): string => { const el = document.createElement('div'); el.innerHTML = html; return (el.textContent ?? '').replace(/\s+/g, ' ').trim(); };

describe('statusBadge', () => {
  it('shows no pill for a live source: a successful fetch is neither freshness nor an observation time', () => {
    expect(statusBadge(hr, snap({ sourceUpdatedAt: '2026-09-11T10:00:00Z' }))).toBe('');
  });
  it('names reference material as such instead of calling a gazette live', () => {
    expect(text(statusBadge(hr, snap({ module: 'glasnik' })))).toBe('Referenca');
    expect(text(statusBadge(hr, snap({ module: 'ckan-geo' })))).toBe('Referenca');
  });
  it('names the moment a stale copy stopped being confirmed, and says unavailable when down', () => {
    expect(text(statusBadge(hr, snap({ status: 'stale', staleSince: '2026-09-11T12:00:00Z' })))).toBe('zastarjelo od 14:00');
    expect(text(statusBadge(hr, snap({ status: 'down' })))).toBe('izvor nedostupan');
    expect(text(statusBadge(hr, undefined))).toBe('učitavanje podataka');
    expect(text(statusBadge(hr, undefined, 'request-failed'))).toBe('izvor nedostupan');
  });
});

describe('statusLine', () => {
  it('uses the source’s own time when it has one and says fetched otherwise', () => {
    expect(statusLine(hr, snap({ sourceUpdatedAt: '2026-09-11T12:30:00Z' }))).toBe('podaci od 14:30');
    expect(statusLine(hr, snap())).toBe('dohvaćeno 14:31');
    expect(statusLine(hr, snap({ status: 'stale', sourceUpdatedAt: '2026-09-11T12:30:00Z', sources: { 'HRT vijesti': { status: 'down', itemCount: 0 } } }))).toBe('podaci od 14:30 · izvor trenutačno ne odgovara · Bez odgovora: HRT vijesti');
  });
});

describe('listState and coverage', () => {
  it('distinguishes loading, unavailable with retry, a stale empty list, and a confirmed empty list', () => {
    expect(text(listState(hr, undefined, 'emsc', 0, 'Nema.'))).toBe('učitavanje podataka');
    expect(listState(hr, undefined, 'emsc', 0, 'Nema.', 'boom')).toContain('data-action="retry"');
    expect(listState(hr, snap({ status: 'stale' }), 'emsc', 0, 'Nema.')).toContain('Stanje nije potvrđeno');
    expect(text(listState(hr, snap(), 'emsc', 0, 'Nema.'))).toBe('Nema. Potvrđeno 14:31.');
    expect(listState(hr, snap(), 'emsc', 3, 'Nema.')).toBe('');
  });
  it('states coverage only when the shown set is a limited part of the dataset', () => {
    expect(coverageText(hr, snap())).toBe('');
    expect(coverageText(hr, snap({ coverage: { shown: 40, total: 700, limited: true } }))).toBe('prikazano 40 od 700');
    expect(coverageText(hr, snap({ coverage: { shown: 40, limited: true } }))).toBe('prikazano 40');
  });
});

describe('rendered conditions with incomplete source evidence', () => {
  const reading = snap({ items: [{ id: 'o1', module: 'dhmz-now', tier: 'session', kind: 'observation', title: 'Maksimir',
    at: '2026-09-11T09:32:00Z', data: { temp: 21, weather: 'vedro' } }] });
  const forecast = snap({ module: 'dhmz-forecast', items: [{ id: 'f1', module: 'dhmz-forecast', tier: 'session',
    kind: 'forecast', title: 'Zagreb', at: '2026-09-11T00:00:00Z', data: { tmin: 17, tmax: 25 } }] });
  const context = (observation = reading, now = NOW): LayerContext => ({ i18n: hr, now,
    snapshots: { 'dhmz-now': observation, 'dhmz-forecast': forecast } });

  it.each(['stale', 'down'] as const)('does not turn a %s, empty CAP into an all-clear when weather works', status => {
    const ctx = context(reading, NOW - 1);
    ctx.snapshots['dhmz-cap'] = snap({ module: 'dhmz-cap', status });
    const page = renderZrakINebo(ctx);
    const warnings = page.querySelector('#wx-warnings')!;
    expect(warnings.querySelector(`[data-kind=${status}] [data-action=retry]`)).not.toBeNull();
    expect(warnings.querySelector('[data-kind=empty]')).toBeNull();
    expect(page.querySelector('[data-testid=temp-now]')?.textContent).toBe('21 °C');
  });

  it('shows a retained warning with a stale label when just CAP fails', () => {
    const ctx = context(reading, NOW - 1);
    ctx.snapshots['dhmz-cap'] = snap({ module: 'dhmz-cap', status: 'stale', items: [
      { id: 'rain', module: 'dhmz-cap', tier: 'open', kind: 'warning', title: 'Obilna kiša', severity: 'severe' },
    ] });
    const warnings = renderZrakINebo(ctx).querySelector('#wx-warnings')!;
    expect(warnings.querySelector('[data-testid=warning-row]')?.textContent).toContain('Obilna kiša');
    expect(warnings.querySelector('[data-status=stale]')).not.toBeNull();
    expect(warnings.querySelector('[data-kind=empty]')).toBeNull();
  });

  it('marks a held reading stale on the weather page and in Još without drawing it as current on the forecast', () => {
    expect(renderZrakINebo(context(reading, NOW - 1)).querySelector('#wx-range .g-marker')).not.toBeNull();
    const page = renderZrakINebo(context());
    const observed = page.querySelector('#wx-now');
    expect(observed?.querySelector('[data-testid=temp-now]')?.textContent).toBe('21 °C');
    expect(observed?.querySelector('[data-status=stale]')?.textContent).toBe('zastarjelo od 11:32');
    expect(page.querySelector('#wx-range [data-testid=forecast-range]')?.textContent).toBe('od 17 do 25 °C');
    expect(page.querySelector('#wx-range .g-marker')).toBeNull();
    const row = renderDirectory(context()).querySelector('[data-testid=dir-zrak-i-nebo] .row-sub');
    expect(row?.textContent).toContain('zastarjelo od 11:32');
  });

  it('does not display a measurement or a current range marker for a future observation', () => {
    const ctx = context(reading, Date.parse('2026-09-11T09:31:59Z'));
    const page = renderZrakINebo(ctx);
    expect(page.querySelector('#wx-now [data-kind=down] [data-action=retry]')).not.toBeNull();
    expect(page.querySelector('[data-testid=temp-now]')).toBeNull();
    expect(page.querySelector('#wx-range .g-marker')).toBeNull();
    const row = renderDirectory(ctx).querySelector('[data-testid=dir-zrak-i-nebo] .row-sub');
    expect(row?.textContent).toBe(hr.t('directory.noSummary'));
  });
});
