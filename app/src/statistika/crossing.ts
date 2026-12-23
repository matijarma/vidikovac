// One crossing at a time: drawn as a junction whose arms are as long as trams wait on them, then hour by hour and line
// by line (stats/crossings.json). The chooser holds every crossing with enough passages; the longest wait comes first.
import type { CrossingDetail } from '../../../shared/stats/crossing-facts';
import { h, lineBadge, s } from './dom';
import { floating } from './more-plots';
import { heading, HOURS, note, type Part } from './parts';
import { figure, numbers, range } from './plots';

const ANGLE: Record<string, number> = { N: 0, NE: 45, E: 90, SE: 135, S: 180, SW: 225, W: 270, NW: 315 };
let chosen: string | null = null;

export const crossing: Part = {
  id: 'krizanje', nav: ({ m }) => m.crossing.nav,
  draw({ details, crossings, page }, { m, w, f }) {
    const order = new Map(page.crossings.map((c, i) => [c.id, i])), known = (details?.crossings ?? []).filter((c) => crossings.has(c.id) && c.from.length).sort((a, b) => (order.get(a.id) ?? 99) - (order.get(b.id) ?? 99));
    if (!known.length) return null;
    const t = m.crossing, box = h('div', { class: 'gs-junction-all' }), head = heading('krizanje', ''), select = h('select', { id: 'gs-crossing' }, ...known.map((c) => h('option', { value: c.id }, crossings.get(c.id)!.name)));
    const side = (c: CrossingDetail, compass: string): string => t.side(crossings.get(c.id)!.approaches?.find((a) => a.compass === compass)?.street ?? null, compass);
    const show = (id: string): void => {
      const c = known.find((one) => one.id === id) ?? known[0], name = crossings.get(c.id)!.name, [worst] = c.from, most = Math.max(...c.from.map((a) => a[3])), widest = Math.max(...c.lines.map((l) => l[3])), S = 420, mid = S / 2, inner = 26, reach = mid - inner - 58;
      chosen = select.value = c.id;
      head.textContent = c.from.length > 1 ? t.h(name, side(c, worst[0])) : t.one(name);
      const arms = c.from.map(([compass, , low, high]) => {
        const a = ((ANGLE[compass] ?? 0) - 90) * (Math.PI / 180), at = (r: number): [number, number] => [mid + Math.cos(a) * r, mid + Math.sin(a) * r], line = (cls: string, r1: number, r2: number): SVGLineElement => { const [x1, y1] = at(r1), [x2, y2] = at(r2); return s('line', { class: cls, x1, y1, x2, y2 }); }, [lx, ly] = at(inner + (high / most) * reach + 26);
        return s('g', { 'data-worst': compass === worst[0] }, line('gs-arm-road', inner, mid - 8), line('gs-arm-high', inner, inner + (high / most) * reach), line('gs-arm-low', inner, inner + (low / most) * reach), s('text', { x: lx, y: ly + 5, 'text-anchor': Math.abs(lx - mid) < 40 ? 'middle' : lx < mid ? 'end' : 'start' }, `${low}–${high} s`));
      });
      const hours = HOURS.map((hour) => c.hours[hour]), peak = hours.reduce((best, x, i) => (x && (!hours[best] || x[1] + x[2] > hours[best]![1] + hours[best]![2]) ? i : best), 0);
      box.replaceChildren(
        h('div', { class: 'gs-pair' }, figure(t.figure, s('svg', { class: 'gs-junction', viewBox: `0 0 ${S} ${S}`, role: 'img', 'aria-label': `${name}. ${c.from.map(([k, , low, high]) => `${side(c, k)}: ${low}–${high} s`).join(', ')}` }, ...arms, s('circle', { class: 'gs-junction-heart', cx: mid, cy: mid, r: inner - 4 })) as unknown as HTMLElement, h('ul', { class: 'gs-key' }, h('li', { 'data-arm': 'low' }, t.low), h('li', { 'data-arm': 'high' }, t.high))),
          h('div', { class: 'gs-stack' },
            figure(t.sides, h('ol', { class: 'gs-rows' }, ...c.from.map(([k, n, low, high], i) => h('li', null, h('span', { class: 'gs-row-name' }, side(c, k)), h('span', { class: 'gs-row-value' }, `${low}–${high} s · ${t.passes(f, Math.round(n))}`), range({ low, high }, 0, most, i === 0))))),
            figure(t.lines, h('ol', { class: 'gs-rows gs-crossing-lines' }, ...c.lines.slice(0, 8).map(([line, n, low, high], i) => h('li', null, h('span', { class: 'gs-row-name' }, lineBadge(line)), h('span', { class: 'gs-row-value' }, `${low}–${high} s · ${t.passes(f, Math.round(n))}`), range({ low, high }, 0, widest, i === 0))))))),
        figure(t.hours, floating(`${t.hours}. ${name}`, hours.map((x, i) => ({ value: x ? [x[1], x[2]] : [0, 0], strong: i === peak, readout: [x ? `${x[1]}–${x[2]} s` : t.few, f.hour(HOURS[i])] })), new Map([0, 4, 8, 12, 16, 20].map((i) => [i, f.hour(HOURS[i])])), 170),
          numbers(w.numbers, t.hours, [w.late.hour, w.cross.wait, w.cross.passes], hours.map((x, i) => [f.hour(HOURS[i]), x ? `${x[1]}–${x[2]} s` : '–', x ? f.n(x[0]) : '–']))));
    };
    select.addEventListener('change', () => show(select.value));
    show(chosen ?? known[0].id);
    return [head, h('div', { class: 'gs-search' }, h('label', { for: 'gs-crossing' }, t.pick), select), box, note(t.note(f, details!.days))];
  },
};
