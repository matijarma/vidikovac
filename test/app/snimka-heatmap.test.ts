// The heatmap "Sve linije, svaki sat" (app/src/snimka/heatmap.ts): an hour's
// cell is the mean of its ratios min(1, seen/expected), the same rule as
// route-series.ts hourMeans; v3: an hour with nothing scheduled is the plain
// page (no rect), an hour with nothing recorded hatched (never a zero); trams,
// then the bus lines that ran in the strike (at least six samples with a
// vehicle), then one aggregate row of the rest; the table twin has one row per
// line and one column per day; a row's button sets the subject; the ramp's
// tokens are the validated ones and the phone fit is in the sheet.
import { readFileSync } from 'node:fs';
import { Window } from 'happy-dom';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { RoutesFile } from '../../shared/snimka';
import { encodeBase64, ROUTES_MISSING } from '../../shared/snimka-codec';
import { createReplayClock } from '../../app/src/snimka/clock';
import { createViewStore, type SnimkaContext } from '../../app/src/snimka/context';
import { STRIKE_MIN_SAMPLES, cellText, dayTable, heatmapModel, hourCells, mountHeatmap, rampStep } from '../../app/src/snimka/heatmap';
import { hourMeans } from '../../app/src/snimka/route-series';
import { MARKS, buildRoutes } from '../../e2e/snimka-fixtures';

const routes = buildRoutes();

/** A two-route file of `hours` hours from the window start, rows given as byte arrays. */
function file(rows: { id: string; type: 0 | 3; seen: number[]; expected: number[] }[]): RoutesFile {
  return {
    v: 2, t0: routes.t0, step: 300, n: rows[0]!.seen.length, net: '396+395',
    routes: rows.map((r) => ({ id: r.id, shortName: r.id, type: r.type })),
    seen: rows.map((r) => encodeBase64(Uint8Array.from(r.seen))),
    expected: rows.map((r) => encodeBase64(Uint8Array.from(r.expected))),
  };
}
const twelve = (v: number): number[] => new Array<number>(12).fill(v);

describe('hourCells', () => {
  it('means the ratios capped at one, hatches an hour with nothing scheduled, leaves an hour with nothing recorded blank', () => {
    const seen = [...twelve(2), ...twelve(0), ...twelve(ROUTES_MISSING), ...[5, 5, 5, 5, 5, 5, 0, 0, 0, 0, 0, 0]];
    const expected = [...twelve(4), ...twelve(0), ...twelve(ROUTES_MISSING), ...twelve(4)];
    const f = file([{ id: '6', type: 0, seen, expected }]);
    const cells = hourCells(f.n, (j) => (seen[j] === ROUTES_MISSING || expected[j] === ROUTES_MISSING ? null : { s: seen[j]!, e: expected[j]! }));
    expect(cells.cells).toEqual([0.5, 'off', null, 0.5]);
    expect(cells.seen).toEqual([2, 0, null, 2.5]);
    expect(cells.expected).toEqual([4, 0, null, 4]);
    // The numbers agree with V2's hourMeans wherever a ratio exists.
    expect(hourMeans(f, '6')).toEqual([0.5, null, null, 0.5]);
  });
  it('agrees with hourMeans on every line of the fixture', () => {
    const model = heatmapModel(routes);
    for (const row of [...model.trams, ...model.strike, ...model.others]) {
      const means = hourMeans(routes, row.id);
      row.cells.forEach((c, h) => {
        if (typeof c === 'number') expect(c).toBeCloseTo(means[h]!, 10);
        else expect(means[h]).toBeNull();
      });
    }
  });
});

describe('heatmapModel', () => {
  const model = heatmapModel(routes);
  it('has 112 hour columns, the 19 trams, the three strike buses and the aggregate of the other ten', () => {
    expect(model.hours).toBe(112);
    expect(model.trams.map((r) => r.id)).toEqual(['1', '2', '3', '4', '5', '6', '7', '8', '9', '11', '12', '13', '14', '15', '17', '31', '32', '33', '34']);
    expect(model.trams.every((r) => r.kind === 'tram')).toBe(true);
    expect(model.strike.map((r) => r.id).sort()).toEqual(['116', '217', '228']);
    expect(model.others.map((r) => r.id)).toEqual(['101', '102', '103', '104', '105', '106', '107', '108', '109', '110']);
    expect(model.aggregate!.label).toBe('Ostale autobusne linije (10), zajedno');
    expect(model.aggregate!.cells).toHaveLength(112);
  });
  it('keeps an archived tram row when the recording has no observations for it', () => {
    const missing = encodeBase64(new Uint8Array(routes.n).fill(ROUTES_MISSING));
    const seen = routes.seen.map((row, i) => routes.routes[i]!.id === '31' ? missing : row);
    expect(heatmapModel({ ...routes, seen }).trams.find((r) => r.id === '31')?.cells).toEqual(Array(112).fill(null));
  });
  it('the frame gap of Tuesday 03:00 is not a zero, and the night is hatched for the day trams', () => {
    const h = (sec: number): number => Math.floor((sec - model.t0) / 3600);
    const tram = model.trams.find((r) => r.id === '6')!;
    // The gap is five minutes of a twelve-sample hour: the hour keeps a value from its other samples.
    expect(typeof tram.cells[h(MARKS.frameGapFrom)] === 'number' || tram.cells[h(MARKS.frameGapFrom)] === 'off').toBe(true);
    expect(tram.cells[h(MARKS.monday0745 - 5 * 3600)]).toBe('off'); // Monday 02:45: no day tram scheduled
    expect(tram.cells[h(MARKS.thursday0745)]).toBeGreaterThan(0.9);
    expect(tram.cells[h(MARKS.monday0745)]).toBe(0);
  });
  it('the aggregate sums the other lines per sample before the ratio', () => {
    const f = file([
      { id: '6', type: 0, seen: twelve(1), expected: twelve(1) },
      { id: '300', type: 3, seen: twelve(0), expected: twelve(4) },
      { id: '301', type: 3, seen: twelve(0), expected: twelve(0) },
    ]);
    const m = heatmapModel(f, { from: f.t0 + 7200, to: f.t0 + 9000 });
    expect(m.strike).toHaveLength(0);
    expect(m.aggregate!.cells).toEqual([0]);
    expect(m.aggregate!.expected).toEqual([4]);
  });
  it('a bus line gets its own row only with a vehicle in at least six samples of the strike (a stray run folds into the aggregate)', () => {
    expect(STRIKE_MIN_SAMPLES).toBe(6);
    const row = (n: number): number[] => [...new Array<number>(n).fill(1), ...new Array<number>(12 - n).fill(0)];
    const f = file([
      { id: '6', type: 0, seen: twelve(0), expected: twelve(1) },
      { id: '300', type: 3, seen: row(6), expected: twelve(1) },
      { id: '301', type: 3, seen: row(5), expected: twelve(1) },
      { id: '302', type: 3, seen: [ROUTES_MISSING, ...row(5).slice(1)], expected: twelve(1) },
    ]);
    const m = heatmapModel(f, { from: f.t0, to: f.t0 + 3600 });
    expect(m.strike.map((r) => r.id)).toEqual(['300']);
    expect(m.others.map((r) => r.id)).toEqual(['301', '302']);
  });
});

describe('ramp, tip and table twin', () => {
  it('steps by quarters and keeps a sliver of service off the empty step', () => {
    expect([0, 0.01, 0.25, 0.26, 0.5, 0.75, 0.76, 1].map(rampStep)).toEqual([0, 1, 1, 2, 2, 3, 4, 4]);
  });
  it('a cell tip names the line, the day and the hour with its counts, or the word for a hatched or blank hour', () => {
    const model = heatmapModel(routes);
    const row = model.strike.find((r) => r.id === '228')!;
    const h = Math.floor((MARKS.line228 + 2.5 * 3600 - model.t0) / 3600);
    expect(cellText(model, row, h)).toMatch(/^linija 228, uto 29\. 9\. u 12 h: \d+ od \d+ vozila$/);
    const hatched = { ...row, cells: row.cells.map(() => 'off' as const) };
    expect(cellText(model, hatched, h)).toBe('linija 228, uto 29. 9. u 12 h: u to doba ne vozi');
    const blank = { ...row, cells: row.cells.map(() => null) };
    expect(cellText(model, blank, h)).toBe('linija 228, uto 29. 9. u 12 h: bez podatka');
  });
  it('the twin is one row per line and one column per Zagreb day', () => {
    const model = heatmapModel(routes);
    const t = dayTable(model, [...model.trams, ...model.strike]);
    expect(t.head).toEqual(['Linija', 'ned 27. 9.', 'pon 28. 9.', 'uto 29. 9.', 'sri 30. 9.', 'čet 1. 10.', 'pet 2. 10.']);
    expect(t.body).toHaveLength(22);
    expect(t.body[0]![0]).toBe(model.trams[0]!.label);
    expect(t.body.every((r) => r.slice(1).every((c) => /^\d+ %$|^u to doba ne vozi$|^bez podatka$/.test(c)))).toBe(true);
  });
});

describe('mountHeatmap', () => {
  const DOM = ['window', 'document', 'Element', 'HTMLElement', 'SVGElement', 'Node', 'Event', 'MouseEvent', 'PointerEvent', 'KeyboardEvent', 'DOMRect'] as const;
  let page: Window | null = null;
  beforeAll(() => {
    page = new Window({ url: 'http://localhost/snimka/', width: 1366, height: 900 });
    const g = globalThis as Record<string, unknown>;
    for (const key of DOM) g[key] = key === 'window' ? page : (page as unknown as Record<string, unknown>)[key];
  });
  afterAll(async () => {
    const g = globalThis as Record<string, unknown>;
    for (const key of DOM) delete g[key];
    await page?.happyDOM.close();
  });
  it('draws one rect per known cell, row buttons that set the route subject, the rest behind a disclosure, and one twin', () => {
    const subs = new Set<(t: number) => void>();
    const view = createViewStore();
    const ctx = {
      routes, view, doc: document, clock: createReplayClock({ start: routes.t0 * 1000, end: (routes.t0 + routes.n * 300) * 1000, at: MARKS.monday0745 * 1000, now: () => 0 }),
      frames: { subscribe: (fn: (t: number) => void) => { subs.add(fn); return () => subs.delete(fn); }, kick() {}, destroy() {} },
    } as unknown as SnimkaContext;
    const root = document.createElement('div');
    document.body.append(root);
    const off = mountHeatmap(ctx, root);
    const box = root.querySelector<HTMLElement>('[data-sn-heatmap]')!;
    expect(box.dataset.snHeatmap).toBe('23');
    const svgs = root.querySelectorAll('svg.sn-hm-svg');
    expect(svgs).toHaveLength(2);
    const model = heatmapModel(routes);
    const rows = [...model.trams, ...model.strike, model.aggregate!];
    // Not scheduled is the plain page (no rect); missing is the hatch; a zero is the pale silent wash (step 0).
    const drawn = rows.reduce((a, r) => a + r.cells.filter((c) => c !== 'off').length, 0);
    expect(svgs[0]!.querySelectorAll('rect:not(.sn-hm-hatch-bg)')).toHaveLength(drawn);
    expect(svgs[0]!.querySelectorAll('rect.sn-hm-off')).toHaveLength(0);
    expect(svgs[0]!.querySelectorAll('rect.sn-hm-none')).toHaveLength(rows.reduce((a, r) => a + r.cells.filter((c) => c === null).length, 0));
    expect(svgs[0]!.querySelectorAll('rect.sn-hm-c0')).toHaveLength(rows.reduce((a, r) => a + r.cells.filter((c) => c === 0).length, 0));
    expect(root.querySelector('.sn-hm-legend')!.textContent).toContain('udio voznog reda');
    expect(root.querySelectorAll('.sn-hm-more summary')[0]!.textContent).toBe('Prikaži sve autobusne linije');
    expect(root.querySelectorAll('details.st-table')).toHaveLength(1);
    root.querySelector<HTMLButtonElement>('.sn-hm-row[data-route="228"]')!.click();
    expect(view.get().subject).toEqual({ kind: 'route', id: '228' });
    for (const fn of subs) fn(MARKS.wednesday0745 * 1000);
    const x = Number(root.querySelector<HTMLElement>('.sn-hm-cursor')!.style.getPropertyValue('--x'));
    expect(x).toBeCloseTo((MARKS.wednesday0745 - routes.t0) / 3600 / 112, 4);
    off();
    expect(root.querySelector('[data-sn-heatmap]')).toBeNull();
  });
});

describe('the ramp and the phone fit in the sheet', () => {
  const css = readFileSync(new URL('../../app/src/ui/snimka-report.css', import.meta.url), 'utf8');
  const panels = readFileSync(new URL('../../app/src/ui/snimka-panels.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  it('lives in snimka-report.css (moved out of the panel sheet)', () => {
    expect(panels).not.toMatch(/\.sn-hm[\s{.-]/);
    expect(css).toContain('.sn-hm {');
  });
  it('0 is the silent tone washed at 30 %, 1 to 4 brand blue at 56 / 71 / 86 / 100 % over the page surface (the validated steps)', () => {
    expect(css).toContain('--sn-hm-c0: color-mix(in oklab, var(--tone-state-danger) 30%, var(--tone-surface-1))');
    for (const [i, p] of [[1, 56], [2, 71], [3, 86]] as const) expect(css).toContain(`--sn-hm-c${i}: color-mix(in oklab, var(--tone-action-brand) ${p}%, var(--tone-surface-1))`);
    expect(css).toContain('--sn-hm-c4: var(--tone-action-brand)');
  });
  it('on a phone the grid fits the width: a 36 px label column, 16 px rows, the plot shrinking to the rest', () => {
    const phone = /@container sn-hm \(max-width: 40rem\) \{([\s\S]*?)\n\}/.exec(css)![1]!;
    expect(phone).toContain('--sn-hm-label-w: 2.25rem; grid-template-columns: var(--sn-hm-label-w) minmax(0, 1fr)');
    expect(phone).toContain('grid-auto-rows: 1rem');
    expect(phone).toContain('.sn-hm-row { display: none; }');
    // Desktop rows stay 24 px (decision S-22).
    expect(css).toContain('--sn-hm-row-h: 1.5rem');
  });
});
