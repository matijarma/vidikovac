// The city, continued: how fast trams run on every stretch of track, which stops stand out, and every day on its own.
import type { PageStop } from '../../../shared/stats/page-facts';
import { h } from './dom';
import { stretches, type Direction } from './network';
import { tracks } from './more-plots';
import { columns, figure, numbers } from './plots';
import { dayTicks, dayTone, heading, paragraph, type Part, type Tools } from './parts';

/** Steps of the ramp, km/h; the slowest is drawn strongest. */
const SPEEDS = [10, 15, 20, 30];
const stepOf = (kmh: number): number => SPEEDS.length - SPEEDS.filter((limit) => kmh >= limit).length;
/** Shorter pieces lie inside crossings: their speed says little about a street. */
const MIN_RANKED_M = 120;

export const speed: Part = {
  id: 'brzina', nav: ({ m }) => m.speed.nav,
  draw({ model }, { m, w, f, o }) {
    if (!model?.speeds.length || o.lightweight) return null;
    const w1 = m.speed, box = h('div', { class: 'gs-pair' }), lead = h('div', { class: 'gs-lead-of' });
    lead.append(heading('brzina', w1.nav));
    void stretches(model).then((all) => {
      if (!all.length) { lead.closest('section')?.setAttribute('hidden', ''); return; }
      const metres = all.reduce((n, s) => n + s.len * s.passages, 0), hours = all.reduce((n, s) => n + (s.len * s.passages) / s.kmh, 0);
      lead.replaceChildren(heading('brzina', w1.h(f, metres / hours)), paragraph(w1.p(f, model.learned.stretches, f.round(model.learned.passages))));
      const place = (s: (typeof all)[number]): string => (s.names.length === 2 ? w1.near(s.names[0], s.names[1]) : w1.at(s.names[0] ?? '?'));
      const ranked: typeof all = [];
      for (const s of [...all].filter((one) => one.len >= MIN_RANKED_M && one.names.length).sort((a, b) => a.kmh - b.kmh)) if (!ranked.some((r) => place(r) === place(s))) ranked.push(s);
      const list = (name: string, rows: typeof all): HTMLElement => figure(name, h('ol', { class: 'gs-rows gs-plain' }, ...rows.map((s) => h('li', null, h('span', { class: 'gs-row-name' }, place(s)), h('span', { class: 'gs-row-value' }, `${f.n(s.kmh)} km/h`)))));
      const limits = [null, ...SPEEDS, null];
      box.replaceChildren(
        figure(w1.figure, h('ul', { class: 'gs-key' }, ...limits.slice(0, -1).map((from, i) => h('li', { 'data-step': SPEEDS.length - i }, w1.key(from, limits[i + 1])))),
          tracks(w1.map, all.map((s) => ({ id: s.id, line: s.line, step: stepOf(s.kmh), readout: [`${f.n(s.kmh)} km/h`, `${place(s)} · ${w1.passages(f, s.passages)}`] })))),
        h('div', { class: 'gs-stack' }, list(w1.slow, ranked.slice(0, 6)), list(w1.fast, ranked.slice(-6).reverse()),
          numbers(w.numbers, w1.figure, [w1.stretch, 'km/h', m.learn.stretches], ranked.map((s) => [place(s), f.n(s.kmh), f.n(s.passages)]))));
    }).catch(() => { lead.closest('section')?.setAttribute('hidden', ''); });
    return [lead, box];
  },
};

/** Four short lists of stops; a tap opens the stop in the search above them. */
export function rankings(measured: readonly PageStop[], names: ReadonlyMap<string, { name: string }>, towards: ReadonlyMap<string, Direction>, { m, f }: Tools, open: (name: string) => void): HTMLElement {
  const timed = measured.filter((s) => s.median !== undefined), stood = measured.filter((s) => s.dwell);
  const list = (title: string, rows: PageStop[], value: (s: PageStop) => string): HTMLElement => h('div', { class: 'gs-rank' }, h('h4', null, title), h('ol', null, ...rows.slice(0, 5).map((s) => {
    const name = names.get(s.id)!.name, next = towards.get(s.id)?.next, button = h('button', { type: 'button' }, h('span', null, name, next ? h('small', null, `→ ${next}`) : null), h('b', null, value(s)));
    button.addEventListener('click', () => open(name));
    return h('li', null, button);
  })));
  const standing = (s: PageStop): number => s.dwell![0] + s.dwell![1];
  return figure(m.ranks.figure, h('div', { class: 'gs-ranks' },
    list(m.ranks.busy, [...measured].sort((a, b) => b.seen - a.seen), (s) => m.ranks.perDay(f, s.seen)),
    list(m.ranks.early, [...timed].sort((a, b) => a.median! - b.median!), (s) => f.signed(s.median!)),
    list(m.ranks.late, [...timed].sort((a, b) => b.median! - a.median!), (s) => f.signed(s.median!)),
    list(m.ranks.stand, [...stood].sort((a, b) => standing(b) - standing(a)), (s) => `${s.dwell![0]}–${s.dwell![1]} s`)));
}

export const days: Part = {
  id: 'dani', nav: ({ m }) => m.days.nav,
  draw({ page }, { m, w, f }) {
    if (page.days.length < 2) return null;
    const all = page.days, whole = all.filter((d) => d.complete), best = (whole.length ? whole : all).reduce((a, b) => (b.seen > a.seen ? b : a)), t = m.days, ticks = dayTicks(all.map((d) => d.day), f);
    const chart = (name: string, value: (d: (typeof all)[number]) => number | null, say: (v: number) => string, tone: (v: number, day: string) => 'early' | 'even' | 'late', signed = false): HTMLElement =>
      figure(name, columns({ label: name, height: 140, ...(signed ? { lines: [[0, w.late.timetable]] as [number, string][] } : { min: 0 }), ticks,
        columns: all.map((d) => { const v = value(d); return { label: d.day, value: v, tone: tone(v ?? 0, d.day), readout: [v === null ? t.broken : say(v), f.day(d.day)] }; }) }));
    return [heading('dani', t.h(f, f.day(best.day), best.seen)), paragraph(t.p),
      h('div', { class: 'gs-four' },
        chart(t.seen, (d) => d.seen, (v) => f.n(v), (_v, day) => (day === best.day ? 'early' : 'even')),
        chart(t.middle, (d) => d.median, (v) => f.signed(v), dayTone, true),
        chart(t.wait, (d) => d.wait?.[0] ?? null, (v) => `${f.n(v)} h`, () => 'even'),
        chart(t.covered, (d) => (d.timetabled ? d.seen / d.timetabled : null), (v) => f.percent(v), () => 'even')),
      numbers(w.numbers, t.p, [t.day, t.seen, t.middle, t.wait, t.covered], [...all].reverse().map((d) => [f.day(d.day), f.n(d.seen), d.median === null ? t.broken : f.signed(d.median), d.wait ? `${f.n(d.wait[0])}–${f.n(d.wait[1])} h` : '–', d.timetabled ? f.percent(d.seen / d.timetabled) : '–']))];
  },
};
