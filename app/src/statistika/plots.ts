// The page's figures: columns around a zero line, plain columns, ranges on one axis, and the map of crossings. Each is
// drawn for the width it gets, answers the pointer and the arrow keys with one readout, and has its numbers in a table.
import { h, s } from './dom';

export interface Column { label: string; value: number | null; tone: 'early' | 'even' | 'late'; readout: [string, string] }
export interface ColumnsOptions {
  label: string;
  columns: Column[];
  height: number;
  /** Column index to its axis text; the others stay bare. */
  ticks: Map<number, string>;
  /** Highest value of the axis; the lowest too when values go under zero. */
  max?: number;
  min?: number;
  /** Values to draw a hairline at, with their text. */
  lines?: [number, string][];
  /** A vertical mark before this column, with its name. */
  mark?: { at: number; name: string };
}

/** Draws now and again whenever the width changes. */
export function sized(className: string, draw: (width: number) => Element): HTMLElement {
  const box = h('div', { class: className });
  let last = 0;
  new ResizeObserver(([entry]) => {
    const width = Math.floor(entry.contentRect.width);
    if (width < 40 || width === last) return;
    last = width;
    box.replaceChildren(draw(width));
  }).observe(box);
  return box;
}

/** One readout for a row of slots: the pointer finds the nearest, the arrow keys walk. */
function readout(svg: SVGSVGElement, count: number, slotAt: (x: number) => number, place: (index: number) => { x: number; top: number }, text: (index: number) => [string, string] | null): HTMLElement {
  const tip = h('div', { class: 'gs-tip', role: 'status' }), box = h('div', { class: 'gs-plot' }, svg, tip), hair = s('line', { class: 'gs-hair', visibility: 'hidden' });
  svg.append(hair);
  tip.hidden = true;
  let shown = -1;
  const show = (index: number): void => {
    const content = index < 0 || index >= count ? null : text(index);
    if (!content) { hide(); return; }
    shown = index;
    const { x, top } = place(index), width = svg.width.baseVal.value;
    tip.replaceChildren(h('strong', null, content[0]), h('span', null, content[1]));
    tip.hidden = false;
    tip.style.insetInlineStart = `${Math.max(0, Math.min(width - tip.offsetWidth, x - tip.offsetWidth / 2))}px`;
    for (const [name, value] of [['x1', x], ['x2', x], ['y1', top], ['y2', svg.height.baseVal.value - 22]] as const) hair.setAttribute(name, String(value));
    hair.setAttribute('visibility', 'visible');
  };
  const hide = (): void => { shown = -1; tip.hidden = true; hair.setAttribute('visibility', 'hidden'); };
  svg.addEventListener('pointermove', (e) => show(slotAt(e.clientX - svg.getBoundingClientRect().left)));
  svg.addEventListener('pointerdown', (e) => show(slotAt(e.clientX - svg.getBoundingClientRect().left)));
  svg.addEventListener('pointerleave', hide);
  svg.addEventListener('blur', hide);
  svg.addEventListener('keydown', (e) => {
    const step = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
    if (e.key === 'Escape') hide();
    if (!step) return;
    e.preventDefault();
    let next = shown < 0 ? (step > 0 ? 0 : count - 1) : shown + step;
    while (next >= 0 && next < count && !text(next)) next += step;
    if (next >= 0 && next < count) show(next);
  });
  return box;
}

export function columns(o: ColumnsOptions): HTMLElement {
  return sized('gs-sized', (width) => {
    const known = o.columns.flatMap((c) => (c.value === null ? [] : [c.value]));
    const max = o.max ?? Math.max(...known, 0), min = o.min ?? Math.min(...known, 0), top = o.mark ? 20 : 8, bottom = o.height - 22;
    const y = (v: number): number => bottom - ((v - min) / (max - min || 1)) * (bottom - top);
    const slot = width / o.columns.length, thick = Math.min(24, Math.max(2, slot - 2)), x = (i: number): number => slot * (i + 0.5);
    const svg = s('svg', { width, height: o.height, viewBox: `0 0 ${width} ${o.height}`, role: 'img', 'aria-label': o.label, tabindex: 0 });
    for (const [value, text] of o.lines ?? []) {
      svg.append(s('line', { class: 'gs-grid', x1: 0, x2: width, y1: y(value), y2: y(value) }), s('text', { class: 'gs-axis', x: 0, y: y(value) - 4 }, text));
    }
    svg.append(s('line', { class: 'gs-base', x1: 0, x2: width, y1: y(0), y2: y(0) }));
    o.columns.forEach((c, i) => {
      if (c.value === null || c.value === 0) return;
      const end = y(c.value), base = y(0), up = end < base, length = Math.abs(end - base), r = Math.min(4, thick / 2, length), left = x(i) - thick / 2, d = up ? 1 : -1;
      svg.append(s('path', { class: 'gs-column', 'data-tone': c.tone, d: `M${left} ${base}V${end + d * r}Q${left} ${end} ${left + r} ${end}H${left + thick - r}Q${left + thick} ${end} ${left + thick} ${end + d * r}V${base}Z` }));
    });
    for (const [i, text] of o.ticks) {
      const at = x(i), anchor = at < 24 ? 'start' : at > width - 24 ? 'end' : 'middle';
      svg.append(s('text', { class: 'gs-axis', x: anchor === 'start' ? 0 : anchor === 'end' ? width : at, y: o.height - 5, 'text-anchor': anchor }, text));
    }
    if (o.mark) {
      const at = slot * o.mark.at, end = at > width - 70;
      svg.append(s('line', { class: 'gs-mark', x1: at, x2: at, y1: 4, y2: bottom }), s('text', { class: 'gs-mark-name', x: at + (end ? -6 : 6), y: 13, 'text-anchor': end ? 'end' : 'start' }, o.mark.name));
    }
    return readout(svg, o.columns.length, (px) => Math.max(0, Math.min(o.columns.length - 1, Math.floor(px / slot))), (i) => ({ x: x(i), top }), (i) => (o.columns[i].value === null ? null : o.columns[i].readout));
  });
}

export interface Range { low: number; high: number; dot?: number }
/** A bar from `low` to `high` on the axis `from`..`to`, both in the figure's unit; plain HTML, so it scales with the text. */
export function range({ low, high, dot }: Range, from: number, to: number, strong = false): HTMLElement {
  const at = (v: number): string => `${(100 * (Math.max(from, Math.min(to, v)) - from)) / (to - from)}%`;
  const width = `${(100 * (Math.min(to, high) - Math.max(from, low))) / (to - from)}%`;
  const track = h('span', { class: 'gs-range', 'aria-hidden': 'true', 'data-strong': strong || null });
  if (from < 0) { const zero = h('i', { class: 'gs-zero' }); zero.style.insetInlineStart = at(0); track.append(zero); }
  const bar = h('b');
  bar.style.insetInlineStart = at(low);
  bar.style.inlineSize = width;
  track.append(bar);
  if (dot !== undefined) { const point = h('em'); point.style.insetInlineStart = at(dot); track.append(point); }
  return track;
}

export interface Bubble { id: string; name: string; at: [number, number]; size: number; readout: [string, string]; named: boolean }
/** Circles by area over the rails; `rails` are lon/lat polylines. */
export function bubbles(label: string, marks: Bubble[], rails: () => Promise<[number, number][][]>): HTMLElement {
  return sized('gs-sized gs-map', (width) => {
    const squeeze = Math.cos((45.8 * Math.PI) / 180), lons = marks.map((m) => m.at[0]), lats = marks.map((m) => m.at[1]), pad = 26;
    const west = Math.min(...lons), east = Math.max(...lons), south = Math.min(...lats), north = Math.max(...lats);
    const scale = (width - 2 * pad) / ((east - west) * squeeze), height = Math.round((north - south) * scale + 2 * pad);
    const x = (lon: number): number => pad + (lon - west) * squeeze * scale, y = (lat: number): number => pad + (north - lat) * scale;
    const largest = Math.max(...marks.map((m) => m.size)), radius = (size: number): number => Math.max(3, Math.sqrt(size / largest) * Math.min(26, width / 18));
    const net = s('g', { class: 'gs-rails' }), svg = s('svg', { width, height, viewBox: `0 0 ${width} ${height}`, role: 'img', 'aria-label': label }, net);
    void rails().then((lines) => net.append(...lines.map((line) => s('polyline', { points: line.map(([lon, lat]) => `${x(lon).toFixed(1)},${y(lat).toFixed(1)}`).join(' ') })))).catch(() => undefined);
    const tip = h('div', { class: 'gs-tip', role: 'status' }), box = h('div', { class: 'gs-plot' }, svg, tip), sorted = [...marks].sort((a, b) => b.size - a.size);
    tip.hidden = true;
    const dots = sorted.map((m) => s('circle', { class: 'gs-bubble', cx: x(m.at[0]), cy: y(m.at[1]), r: radius(m.size) }));
    svg.append(...dots);
    for (const m of sorted.filter((mark) => mark.named)) {
      const end = x(m.at[0]) > width * 0.6;
      svg.append(s('text', { class: 'gs-name', x: x(m.at[0]) + (end ? -1 : 1) * (radius(m.size) + 5), y: y(m.at[1]) + 4, 'text-anchor': end ? 'end' : 'start' }, m.name));
    }
    const show = (e: PointerEvent): void => {
      const box = svg.getBoundingClientRect(), px = e.clientX - box.left, py = e.clientY - box.top;
      let best = -1, near = 28;
      sorted.forEach((m, i) => { const d = Math.max(0, Math.hypot(x(m.at[0]) - px, y(m.at[1]) - py) - radius(m.size)); if (d < near || (d === 0 && near === 0)) { near = d; best = i; } });
      dots.forEach((dot, i) => dot.toggleAttribute('data-on', i === best));
      tip.hidden = best < 0;
      if (best < 0) return;
      const m = sorted[best];
      tip.replaceChildren(h('strong', null, m.readout[0]), h('span', null, m.readout[1]));
      tip.style.insetInlineStart = `${Math.max(0, Math.min(width - tip.offsetWidth, x(m.at[0]) - tip.offsetWidth / 2))}px`;
      tip.style.insetBlockStart = `${Math.max(0, y(m.at[1]) - radius(m.size) - tip.offsetHeight - 8)}px`;
    };
    svg.addEventListener('pointermove', show);
    svg.addEventListener('pointerdown', show);
    svg.addEventListener('pointerleave', () => { tip.hidden = true; dots.forEach((dot) => dot.removeAttribute('data-on')); });
    return box;
  });
}

/** The figure's numbers, folded away: the way to them without a pointer. */
export function numbers(summary: string, caption: string, head: string[], rows: string[][]): HTMLElement {
  return h('details', { class: 'gs-numbers' }, h('summary', null, summary),
    h('div', { class: 'gs-scroll', tabindex: 0, role: 'region', 'aria-label': caption },
      h('table', null, h('caption', { class: 'visually-hidden' }, caption), h('thead', null, h('tr', null, ...head.map((t) => h('th', { scope: 'col' }, t)))),
        h('tbody', null, ...rows.map(([first, ...rest]) => h('tr', null, h('th', { scope: 'row' }, first), ...rest.map((t) => h('td', null, t))))))));
}

export const figure = (caption: string, ...content: (Node | null)[]): HTMLElement => h('figure', { class: 'gs-figure' }, h('figcaption', null, caption), ...content);
