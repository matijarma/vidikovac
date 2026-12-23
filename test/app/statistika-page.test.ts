// @vitest-environment happy-dom
// /statistika/ over a page file the real fold made from hand-made days (e2e/statistika-fixtures.ts), without the map.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appFixture, codeFixture, nowFixture, pageFixture } from '../../e2e/statistika-fixtures';
import type { PageFacts } from '../../shared/stats/page-facts';
import { alongPlan } from '../../app/src/statistika/live';
import { MORE } from '../../app/src/statistika/more-words';
import { startPage } from '../../app/src/statistika/page';
import { formatOf, WORDS, type Lang } from '../../app/src/statistika/words';

const APP = join(dirname(fileURLToPath(import.meta.url)), '../../app');
const file = (path: string) => readFileSync(join(APP, path), 'utf8');
/** Everything but what needs the rail network: the lightweight page loads none. */
const CITY = ['tocnost', 'krizanja', 'ritam', 'linije', 'stajalista', 'dani'], ENGINE = ['put', 'pogreska', 'ucenje', 'pracenje', 'izvori', 'sam', 'otvaranja', 'repozitorij', 'podaci'], FINDINGS = [...CITY, ...ENGINE];
const shown = () => FINDINGS.filter((id) => !document.getElementById(id)!.hidden);
const text = (id: string): string => document.getElementById(id)!.textContent!.replace(/\s+/g, ' ');

function serve(page: PageFacts | null, { now = nowFixture as unknown, app = appFixture() as unknown } = {}): void {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/api/statistika') return page ? Response.json(page) : new Response('{}', { status: 404 });
    if (url === '/api/statistika/aplikacija') return app ? Response.json(app) : new Response('{}', { status: 404 });
    if (url === '/data/code.json') return Response.json(codeFixture);
    if (url === '/api/statistika/sada') return now ? Response.json(now) : new Response('{}', { status: 404 });
    if (url.startsWith('/data/')) return new Response(file(`public${url}`));
    return new Response('{}', { status: 503 });
  }));
}
async function open(lang: Lang = 'hr'): Promise<void> {
  document.body.innerHTML = file('statistika/index.html').split(/<body[^>]*>/)[1].split('</body>')[0].replace(/<script[^>]*><\/script>/g, '');
  startPage(document.querySelector('main')!, { lightweight: true, reducedMotion: true, lang, onLang: vi.fn() });
  await vi.waitFor(() => { if (document.querySelector<HTMLElement>('[data-gs=lead]')!.textContent === WORDS[lang].loading) throw new Error('still loading'); });
}

beforeEach(() => { vi.spyOn(console, 'error').mockImplementation(() => undefined); });
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('what the page says', () => {
  it('shows every finding, each headed and named by its heading', async () => {
    serve(pageFixture());
    await open();
    expect(shown()).toEqual(FINDINGS);
    for (const section of document.querySelectorAll<HTMLElement>('main section:not([hidden])')) expect(document.getElementById(section.getAttribute('aria-labelledby')!)?.textContent, section.id).toBeTruthy();
    expect(text('linije')).toContain('Najčešće kasni linija 11');
    expect(text('krizanja')).toContain('Savska / Vukovarska');
    expect(text('krizanja')).toContain('35–83 s');
    expect(text('ritam')).toContain('oko 8 sati');
  });
  it('says the same in English and switches without another read', async () => {
    serve(pageFixture());
    await open();
    const reads = vi.mocked(fetch).mock.calls.filter(([url]) => String(url).startsWith('/api/statistika')).length;
    document.querySelector<HTMLButtonElement>('[data-gs=lang]')!.click();
    expect(document.documentElement.lang).toBe('en');
    expect(shown()).toEqual(FINDINGS);
    expect(text('linije')).toContain('Line 11 is late most often');
    expect(vi.mocked(fetch).mock.calls.filter(([url]) => String(url).startsWith('/api/statistika')).length).toBe(reads);
  });
  it('makes no finding from fewer than seven whole days, and still shows the days', async () => {
    serve(pageFixture(7)); // one of the seven has a gap
    await open();
    expect(shown()).toEqual(['dani', 'pracenje', 'put', 'izvori', 'sam', 'ucenje', 'pogreska', 'otvaranja', 'repozitorij', 'podaci'].sort((a, b) => FINDINGS.indexOf(a) - FINDINGS.indexOf(b)));
    expect(document.querySelectorAll('.gs-days li')).toHaveLength(7);
    expect(document.querySelectorAll('.gs-days li[data-whole=false]')).toHaveLength(1);
  });
  it('without the file says so once and offers another try; without the hourly file only its lines are missing', async () => {
    serve(null);
    await open();
    expect(shown()).toEqual([]);
    expect(text('sada')).toContain(WORDS.hr.missing);
    const again = document.querySelector<HTMLButtonElement>('[data-gs=again]')!;
    expect(again.hidden).toBe(false);
    serve(pageFixture(), { now: null });
    again.click();
    await vi.waitFor(() => { expect(shown()).toEqual(FINDINGS.filter((id) => id !== 'izvori')); });
    expect(again.hidden).toBe(true);
    expect(text('sam')).not.toContain('Polasci su izračunati');
  });
  it('tells how the app did, how often it was opened and what the code holds', async () => {
    serve(pageFixture());
    await open();
    expect(text('put')).toContain('8.640');
    expect(text('pogreska')).toContain('Nakon 30 sekundi promaši za 21 m');
    expect(text('pracenje')).toContain('ZET je odgovorio na 98,6 % upita');
    expect(text('ucenje')).toContain('2.400 na dan');
    expect(text('izvori')).toContain('Odgovara 1 od 2 izvora');
    expect(text('otvaranja')).toContain('Stranice su otvorene 36 puta'); // 24 to 27 December, nine a day
    expect(text('otvaranja')).toContain('Od 16. prosinca do 23. prosinca bilo ih je oko 15.');
    expect(text('repozitorij')).toContain('2.289 izmjena od 11. rujna');
  });
  it('keeps the city when only the app\'s own numbers are missing', async () => {
    serve(pageFixture(), { app: null });
    await open();
    expect(shown()).toEqual([...CITY, 'izvori', 'sam', 'repozitorij', 'podaci']);
  });
  it('lists in each chapter only what is there', async () => {
    serve(pageFixture());
    await open();
    for (const link of document.querySelectorAll<HTMLAnchorElement>('.gs-index a, [data-gs=nav] a:not([hidden])')) expect(document.querySelector<HTMLElement>(link.getAttribute('href')!)?.hidden, link.href).toBe(false);
    expect([...document.querySelectorAll('#grad .gs-index a')].map((a) => a.getAttribute('href'))).toEqual(CITY.map((id) => `#${id}`));
  });
  it('finds a stop without accents and answers an unknown one', async () => {
    serve(pageFixture());
    await open();
    const input = document.querySelector<HTMLInputElement>('#gs-stop')!, type = (value: string) => { input.value = value; input.dispatchEvent(new Event('input')); };
    type('jelacica');
    expect(document.querySelectorAll('.gs-stop li')).toHaveLength(2);
    type('qqqq');
    expect(document.querySelector('.gs-stops')!.textContent).toBe(WORDS.hr.stops.none);
  });
  it('gives every figure its numbers in a table a keyboard can reach', async () => {
    serve(pageFixture());
    await open();
    for (const wrapper of document.querySelectorAll('.gs-numbers .gs-scroll')) {
      expect(wrapper.getAttribute('tabindex')).toBe('0');
      expect(wrapper.getAttribute('role')).toBe('region');
      expect(wrapper.querySelectorAll('tbody tr').length).toBeGreaterThan(0);
    }
  });
});

describe('the words', () => {
  const keys = (value: unknown, path = ''): string[] => (value && typeof value === 'object' ? Object.entries(value).flatMap(([k, v]) => keys(v, `${path}.${k}`)) : [path]);
  it('has the same entries in both languages', () => { expect(keys(WORDS.en)).toEqual(keys(WORDS.hr)); expect(keys(MORE.en)).toEqual(keys(MORE.hr)); });
  it('turns its headline with the data', () => {
    for (const lang of ['hr', 'en'] as const) expect(new Set([-60, 0, 90].map((s) => WORDS[lang].late.h(s))).size, lang).toBe(3);
  });
  it('writes a time off the timetable with its sign', () => { expect(formatOf('hr').signed(-122)).toBe('−2 min 2 s'); expect(formatOf('hr').signed(-46)).toBe('−46 s'); });
});

it('reads a plan between its points and holds at its ends', () => {
  const plan: [number, number][] = [[0, 100], [10, 200], [20, 200]];
  expect([-5, 0, 5, 15, 60].map((t) => alongPlan(plan, t))).toEqual([100, 100, 150, 200, 200]);
});

it('starts the watching at the first counted day, and keeps a day past the limit inside its chart', async () => {
  const app = appFixture() as { hours: unknown[]; zet: Record<string, unknown[]>; days: string[] };
  for (const i of [0, 1, 2]) { app.hours[i] = null; for (const list of Object.values(app.zet)) list[i] = null; }
  serve(pageFixture(), { app });
  await open();
  const rows = [...document.querySelectorAll('#pracenje tbody tr')];
  expect(rows).toHaveLength(app.days.length - 3);
});
