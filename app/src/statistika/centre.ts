// Every tram on one street in one picture: time across, distance up, a line for each (app/public/data/centre.json, cut
// from the same recording as the ride). A line can be singled out by its number, a tram by pointing or the arrow keys.
import { h, lineBadge, s } from './dom';
import { heading, note, paragraph, type Part } from './parts';

export interface Centre { start: number; length: number; stops: [name: string, metres: number][]; /** Line, 1 when towards the last stop, points between reports. */ trams: [string, 0 | 1, [sec: number, metres: number][]][] }

export const centre: Part = {
  id: 'centar', nav: ({ m }) => m.centre.nav,
  draw({ centre: c }, { m, f, o }) {
    if (!c || o.lightweight) return null;
    const t = m.centre, W = 1000, H = 560, low = c.stops[0][1] - 100, high = c.stops[c.stops.length - 1][1] + 100, X = (sec: number): number => (sec / c.length) * W, Y = (at: number): number => H - ((at - low) / (high - low)) * H;
    const passages = c.trams.map(([line, on, at]) => ({ line, on, at: at.map(([sec, d]): [number, number] => [X(sec), Y(d)]), from: at[0], to: at[at.length - 1] })).sort((a, b) => a.from[0] - b.from[0]);
    const lines = passages.map((p) => s('polyline', { class: 'gs-centre-tram', 'data-on': String(p.on), points: p.at.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(' ') }));
    const graph = s('svg', { class: 'gs-ride-graph gs-centre', viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: 'none', role: 'img', tabindex: 0, 'aria-label': `${t.figure}. ${t.h(f, passages.length, Math.round(c.length / 60))}` }, ...c.stops.map(([, d]) => s('line', { class: 'gs-grid', x1: 0, x2: W, y1: Y(d), y2: Y(d) })), ...lines);
    const names = h('div', { class: 'gs-ride-names', 'aria-hidden': 'true' }, ...c.stops.filter(([, d], i, all) => i === 0 || d - all[i - 1][1] > 180).map(([name, d]) => { const e = h('span', null, name); e.style.insetBlockStart = `${(100 * Y(d)) / H}%`; return e; }));
    const said = h('p', { class: 'gs-centre-said', role: 'status' }, t.hint);
    let only: string | null = null, shown = -1;
    const nearest = (d: number): string => c.stops.reduce((a, b) => (Math.abs(b[1] - d) < Math.abs(a[1] - d) ? b : a))[0];
    const paint = (): void => {
      lines.forEach((e, i) => { e.toggleAttribute('data-dim', (only !== null && passages[i].line !== only) || (shown >= 0 && shown !== i)); e.toggleAttribute('data-strong', shown === i || (shown < 0 && only !== null && passages[i].line === only)); });
      const p = passages[shown], own = passages.filter((q) => q.line === only);
      said.textContent = p ? t.tram(f, p.line, nearest(p.from[1]), nearest(p.to[1]), f.time((c.start + p.from[0]) * 1000), p.to[0] - p.from[0], Math.abs(p.to[1] - p.from[1])) : only ? t.line(f, only, own.length) : t.hint;
      buttons.forEach(([line, b]) => b.setAttribute('aria-pressed', String(line === only)));
    };
    const all = [...new Set(passages.map((p) => p.line))].sort((a, b) => Number(a) - Number(b)), buttons = all.map((line): [string, HTMLButtonElement] => { const b = h('button', { type: 'button', 'aria-label': t.pick(line) }, lineBadge(line)); b.addEventListener('click', () => { only = only === line ? null : line; shown = -1; paint(); }); return [line, b]; });
    const point = (e: PointerEvent): void => {
      const b = graph.getBoundingClientRect(), px = e.clientX - b.left, py = e.clientY - b.top, kx = b.width / W, ky = b.height / H;
      let best = -1, near = 14;
      passages.forEach((p, i) => { if (only !== null && p.line !== only) return; for (let k = 1; k < p.at.length; k++) { const ax = p.at[k - 1][0] * kx, ay = p.at[k - 1][1] * ky, bx = p.at[k][0] * kx, by = p.at[k][1] * ky, len = (bx - ax) ** 2 + (by - ay) ** 2, r = len ? Math.max(0, Math.min(1, ((px - ax) * (bx - ax) + (py - ay) * (by - ay)) / len)) : 0, d = Math.hypot(px - ax - r * (bx - ax), py - ay - r * (by - ay)); if (d < near) { near = d; best = i; } } });
      if (best !== shown) { shown = best; paint(); }
    };
    graph.addEventListener('pointermove', point); graph.addEventListener('pointerdown', point);
    graph.addEventListener('pointerleave', () => { shown = -1; paint(); });
    graph.addEventListener('blur', () => { shown = -1; paint(); });
    graph.addEventListener('keydown', (e) => { const step = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0; if (e.key === 'Escape') { shown = -1; paint(); } if (!step) return; e.preventDefault(); let i = shown; do i = (i + step + passages.length) % passages.length; while (only !== null && passages[i].line !== only); shown = i; paint(); });
    return [heading('centar', t.h(f, passages.length, Math.round(c.length / 60))), paragraph(t.p(c.stops[0][0], c.stops[c.stops.length - 1][0], f.day(new Date(c.start * 1000).toISOString().slice(0, 10)), f.time(c.start * 1000))),
      h('div', { class: 'gs-centre-lines', role: 'group', 'aria-label': t.pickLabel }, ...buttons.map(([, b]) => b)), said, h('ul', { class: 'gs-key' }, h('li', { 'data-tone': 'early' }, t.towards(c.stops[c.stops.length - 1][0])), h('li', { 'data-tone': 'even' }, t.towards(c.stops[0][0]))),
      h('figure', { class: 'gs-ride-whole' }, h('figcaption', null, t.figure), h('div', { class: 'gs-ride-plot' }, names, graph), note(t.read))];
  },
};
