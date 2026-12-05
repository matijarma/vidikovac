// @vitest-environment happy-dom
// The breadth on the phone and the desktop (R0): Vrijeme shows DHMZ's hourly strip. Their words are the wall's own (kiosk.nearby.road.*, kiosk.nearby.cut.*),
// their states the layers' (listState), their credits in the provenance block; no caveat word in a row.
import { describe, expect, it } from 'vitest';
import type { FeedItem, ModuleId, ModuleSnapshot } from '../../worker/feed/schema';
import { createDefaultI18n } from '../../app/src/i18n/create-default-i18n';
import { renderLayer } from '../../app/src/layers';
import type { LayerContext } from '../../app/src/layers/types';
import { hourCell } from '../../app/src/layers/zrak-i-nebo';

const NOW = Date.parse('2026-09-22T10:20:00Z'); // Tue 12:20 in Zagreb
const hr = createDefaultI18n('hr');
const FORBIDDEN = /registra|nije provjera|Obuhvat|Dohvaćeno|zastarjelo|nepotvrđeno|uživo|vozni red|Procjena|nedostupn|…/i;
const snap = (module: ModuleId, items: FeedItem[], status: ModuleSnapshot['status'] = 'live'): ModuleSnapshot => ({
  module, tier: 'open', status, fetchedAt: new Date(NOW - 60_000).toISOString(),
  attribution: { text: `Izvor: ${module}`, url: 'https://example.test/', licence: 'Otvorena dozvola (NN 67/17)' }, items,
});
const item = (module: ModuleId, id: string, kind: string, title: string, extra: Partial<FeedItem> = {}): FeedItem =>
  ({ id, module, kind: kind as FeedItem['kind'], tier: 'open', title, ...extra });
const ctx = (snapshots: LayerContext['snapshots'], over: Partial<LayerContext> = {}): LayerContext => ({ i18n: hr, snapshots, now: NOW, ...over });
const text = (el: Element | null): string => (el?.textContent ?? '').replace(/\s+/g, ' ').trim();

const ROADS = snap('hak', [
  item('hak', 'hak:a', 'road', 'Ulica grada Vukovara', { at: '2026-09-21T06:00:00Z', until: '2026-09-23T16:00:00Z', data: { state: 'privremena regulacija' } }),
  item('hak', 'hak:b', 'road', 'Slavonska avenija', { at: '2026-09-20T06:00:00Z', until: '2026-09-22T08:00:00Z', data: { state: 'radovi' } }), // ended
]);
const CUTS = snap('prekidi', Array.from({ length: 10 }, (_, i) => item('prekidi', `prekidi:hep:2026-09-23:u${i}`, 'cut', `Ulica ${String.fromCharCode(65 + i)}`, {
  at: `2026-09-2${3 + (i % 2)}T06:00:00Z`, until: `2026-09-2${3 + (i % 2)}T12:00:00Z`,
  data: { utility: i === 9 ? 'voda' : 'struja', houseNumbers: '12-20', district: 'Donji grad', precision: 'time' },
})));

describe('Vrijeme: the hourly grid (R0, rebuilt in the irritation pass)', () => {
  const step = (station: 'gric' | 'maksimir', hour: number, temp: number | null, prob: number): FeedItem => {
    const at = new Date(Date.parse('2026-09-22T09:00:00Z') + hour * 3_600_000).toISOString();
    return item('dhmz-hourly', `dhmz-hourly:${station}:${at}`, 'forecast', station === 'gric' ? 'Zagreb-Grič' : 'Zagreb-Maksimir', {
      at, until: new Date(Date.parse(at) + 3_600_000).toISOString(),
      data: { station, prob, ...(temp === null ? {} : { temp }) },
    });
  };
  const HOURLY = snap('dhmz-hourly', [
    ...Array.from({ length: 20 }, (_, i) => step('gric', i - 2, 14 + i, i === 3 ? 70 : 10)),
    ...Array.from({ length: 20 }, (_, i) => step('maksimir', i - 2, 30, 90)),
  ]);

  it('the hourly grid is a named list that does not scroll, so it needs no focus stop of its own (irritation pass; DR1 gave the old strip one)', () => {
    const section = renderLayer('zrak-i-nebo', ctx({ 'dhmz-hourly': HOURLY }));
    const grid = section.querySelector<HTMLElement>('ol[data-testid=weather-hourly]')!;
    expect(grid.classList.contains('wx-hourly')).toBe(true);
    expect(grid.hasAttribute('tabindex')).toBe(false);
    expect(grid.getAttribute('aria-labelledby')).toBe('wx-hourly-title');
  });

  it('prints twelve cells from the current hour, Grič before Maksimir, the chance of rain from 30 %', () => {
    const section = renderLayer('zrak-i-nebo', ctx({ 'dhmz-hourly': HOURLY }));
    const cells = section.querySelectorAll('[data-testid=weather-hourly] > li.wx-hour');
    expect(cells).toHaveLength(12);
    // 12:20 now: the step of the current hour (12:00, begun at most an hour ago) is the first.
    expect(text(cells[0]!.querySelector('time'))).toBe('12:00');
    expect(text(cells[0]!.querySelector('.wx-hour-temp'))).toBe('17°');
    expect(text(section.querySelector('[data-testid=weather-hourly]'))).not.toContain('30°'); // Maksimir's steps are not used
    // Every cell keeps its rain line so the rows line up; only the step at 70 % says anything in it.
    const wet = [...cells].filter((c) => c.getAttribute('data-wet') === '1');
    expect(wet).toHaveLength(1);
    expect(text(wet[0]!.querySelector('.wx-hour-rain'))).toBe('vjerojatnost oborine 70 %');
    expect(wet[0]!.querySelector('.wx-hour-rain .visually-hidden')?.textContent).toBe('vjerojatnost oborine ');
    expect([...cells].filter((c) => text(c.querySelector('.wx-hour-rain')) !== '')).toHaveLength(1);
    expect(text(section.querySelector('#wx-hourly-title'))).toContain('Po satima');
    expect(text(section.querySelector('.provenance'))).toContain('Izvor: dhmz-hourly');
  });

  it('takes Maksimir where Grič has no step, skips a step without a temperature, and waits while the module is absent', () => {
    const maksimir = snap('dhmz-hourly', [step('maksimir', 1, 18, 0), step('maksimir', 2, null, 0), step('maksimir', 3, 19, 0)]);
    const cells = renderLayer('zrak-i-nebo', ctx({ 'dhmz-hourly': maksimir })).querySelectorAll('[data-testid=weather-hourly] > li.wx-hour');
    expect([...cells].map((c) => text(c.querySelector('time')))).toEqual(['12:00', '14:00']);
    expect(renderLayer('zrak-i-nebo', ctx({})).querySelector('[data-testid=weather-hourly]')).toBeNull();
    expect(text(renderLayer('zrak-i-nebo', ctx({})).querySelector('#wx-hourly'))).toContain(hr.t('status.loading'));
  });

  it('draws each cell as hour, glyph, whole degrees and the chance of rain; a dry step draws no sky, only the slot', () => {
    const cell = (data: Record<string, unknown>, i18n = hr): HTMLElement => {
      const host = document.createElement('ol');
      host.innerHTML = hourCell(i18n, item('dhmz-hourly', 'dhmz-hourly:gric:x', 'forecast', 'Zagreb-Grič', {
        at: '2026-09-22T13:00:00Z', until: '2026-09-22T14:00:00Z', data: { station: 'gric', ...data },
      }));
      return host.firstElementChild as HTMLElement;
    };
    const glyph = (li: HTMLElement) => li.querySelector('svg.wx-hour-icon');
    // Dry, 10 %: the hour, an empty glyph slot, the temperature, an empty rain line; nothing tinted.
    const dry = cell({ temp: 18.4, prob: 10 });
    expect([...dry.children].map((c) => c.className || c.tagName.toLowerCase())).toEqual(['time', 'wx-hour-icon', 'wx-hour-temp', 'wx-hour-rain']);
    expect(text(dry.querySelector('time'))).toBe('15:00');
    expect(dry.querySelector('time')!.getAttribute('datetime')).toBe('2026-09-22T13:00:00Z');
    expect(glyph(dry)).toBeNull();
    expect(dry.querySelector('span.wx-hour-icon')!.getAttribute('aria-hidden')).toBe('true');
    expect(text(dry.querySelector('.wx-hour-temp'))).toBe('18°');
    expect(text(dry.querySelector('.wx-hour-rain'))).toBe('');
    expect(dry.hasAttribute('data-wet')).toBe(false);
    // The worker's rain word picks the glyph and names it; a chance of 30 % or more tints the cell and is printed.
    const light = cell({ temp: 16, prob: 45, precip: 0.4, weather: 'slaba kiša' });
    expect(glyph(light)!.querySelector('use')!.getAttribute('href')).toBe('#icon-cloud-drizzle');
    expect(glyph(light)!.getAttribute('aria-label')).toBe('slaba kiša');
    expect(light.getAttribute('data-wet')).toBe('1');
    expect(text(light.querySelector('.wx-hour-rain'))).toBe('vjerojatnost oborine 45 %');
    const heavy = cell({ temp: 16, prob: 90, precip: 5, weather: 'jaka kiša' });
    expect(glyph(heavy)!.querySelector('use')!.getAttribute('href')).toBe('#icon-cloud-rain');
    expect(glyph(heavy)!.getAttribute('aria-label')).toBe('jaka kiša');
    // Wet near freezing has no word (it may be snow): the plain drops, named as precipitation.
    const cold = cell({ temp: -0.6, prob: 20, precip: 0.5 });
    expect(glyph(cold)!.querySelector('use')!.getAttribute('href')).toBe('#icon-droplets');
    expect(glyph(cold)!.getAttribute('aria-label')).toBe('oborine');
    expect(text(cold.querySelector('.wx-hour-temp'))).toBe('−1°');
    expect(cold.hasAttribute('data-wet')).toBe(false);
    // English words for the same cell.
    const en = cell({ temp: 16, prob: 45, weather: 'kiša' }, createDefaultI18n('en'));
    expect(glyph(en)!.getAttribute('aria-label')).toBe('rain');
    expect(text(en.querySelector('.wx-hour-rain'))).toBe('chance of precipitation 45 %');
    // A grid with no wet step and no chance to print leaves both slots out: the hour over the temperature.
    const host = document.createElement('ol');
    host.innerHTML = hourCell(hr, item('dhmz-hourly', 'dhmz-hourly:gric:y', 'forecast', 'Zagreb-Grič', { at: '2026-09-22T13:00:00Z', until: '2026-09-22T14:00:00Z', data: { station: 'gric', temp: 21, prob: 0 } }), false);
    expect([...host.firstElementChild!.children].map((c) => c.className || c.tagName.toLowerCase())).toEqual(['time', 'wx-hour-temp']);
  });

  it('draws the rain slots in every cell once any step of the grid needs them, and none on a dry day', () => {
    const slots = (snapshot: ModuleSnapshot) => [...renderLayer('zrak-i-nebo', ctx({ 'dhmz-hourly': snapshot })).querySelectorAll('[data-testid=weather-hourly] > li.wx-hour')]
      .map((cell) => [cell.querySelectorAll('.wx-hour-icon').length, cell.querySelectorAll('.wx-hour-rain').length].join(''));
    expect(new Set(slots(HOURLY))).toEqual(new Set(['11']));
    const dry = snap('dhmz-hourly', Array.from({ length: 6 }, (_, i) => step('gric', i, 15 + i, 5)));
    expect(new Set(slots(dry))).toEqual(new Set(['00']));
  });

  it('R0 review: starts the hourly grid at the current step on an exact hour boundary', () => {
    const section = renderLayer('zrak-i-nebo', ctx({ 'dhmz-hourly': HOURLY }, { now: Date.parse('2026-09-22T10:00:00Z') }));
    const cells = section.querySelectorAll('[data-testid=weather-hourly] > li.wx-hour');
    expect(cells).toHaveLength(12);
    expect(text(cells[0]!.querySelector('time'))).toBe('12:00');
  });
});
