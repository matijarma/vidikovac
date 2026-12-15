// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';
import { nowRowMarkup } from '../../app/src/city/nearby-markup';
import type { NowRow } from '../../app/src/city/now';
import { createDefaultI18n } from '../../app/src/i18n/create-default-i18n';

const row = (patch: Partial<NowRow>): NowRow => ({
  id: 'answer', kind: 'event', title: 'Večer u gradu', sub: '', atMs: null,
  always: false, live: false, source: 'kulturpunkt', module: 'dogadanja', state: 'live', ...patch,
});
function render(value: NowRow, locale: 'hr' | 'en' = 'hr'): HTMLElement {
  const root = document.createElement('div');
  root.innerHTML = nowRowMarkup(createDefaultI18n(locale), value);
  return root;
}

describe('useful-now source metadata', () => {
  it.each([
    ['dhmz-now', 'dhmz-now', 'DHMZ'],
    ['dhmz-cap', 'dhmz-cap', 'DHMZ'],
    ['prometnice', 'prometnice', 'Grad Zagreb'],
    ['zet-promet', 'dogadanja', 'ZET promet'],
    ['kulturpunkt', 'dogadanja', 'Kulturpunkt'],
    ['etnografski', 'dogadanja', 'Etnografski muzej'],
    ['kgz', 'programi', 'Knjižnice grada Zagreba'],
    ['kultura-zagreb', 'kultura-zg', 'Guru za kulturu'],
  ] as const)('names %s for people while retaining source identity', (source, module, label) => {
    const root = render(row({ source, module }));
    expect(root.querySelector('.city-meta')?.textContent).toBe(label);
    expect(root.querySelector('li')?.dataset.source).toBe(source);
    expect(root.querySelector('li')?.dataset.module).toBe(module);
  });

  it.each([['hr', 'objavljeno'], ['en', 'published']] as const)('identifies the publication timestamp of a notice in %s', (locale, label) => {
    const root = render(row({
      kind: 'notice', source: 'zet-promet', module: 'dogadanja',
      atMs: Date.parse('2026-09-11T07:00:00Z'), href: 'https://www.zet.hr/aktualnosti/obavijesti/radovi/1',
    }), locale);
    const time = root.querySelector('time')!;
    expect(time.textContent).toMatch(new RegExp(`^${label} `));
    expect(time.textContent).toContain('09:00');
    expect(time.dateTime).toBe('2026-09-11T07:00:00.000Z');
    expect(root.querySelector('a')?.href).toBe('https://www.zet.hr/aktualnosti/obavijesti/radovi/1');
  });

  it('does not turn an unknown or prototype-shaped source key into visible technical text', () => {
    for (const source of ['unrecognised-internal-id', '__proto__', 'toString']) {
      expect(render(row({ source })).querySelector('.city-meta')?.textContent).toBe('Izvor');
    }
  });
});
