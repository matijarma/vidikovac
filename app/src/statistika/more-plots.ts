// More figures in the same hand as plots.ts: a grid of days and hours, floating columns, a tiny row of days, and the
// tracks coloured by speed.
import { h, s } from './dom';
import { sized } from './plots';

export interface Cell { tone: 'early' | 'even' | 'late'; /** 0 to 1: how much of the tone. */ weight: number; readout: [string, string] }
export interface GridOptions { label: string; rows: { name: string; cells: (Cell | null)[] }[]; ticks: Map<number, string>; rowHeight: number; gutter: number; /** Every how many rows a name is written. */ nameEvery?: number }

/** Rows of cells, a readout for the one under the pointer or reached with the arrow keys. */
export function grid(o: GridOptions): HTMLElement {
  return sized('gs-sized', (width) => {
    const across = o.rows[0]?.cells.length ?? 0, slot = (width - o.gutter) / across, height = o.rows.length * o.rowHeight + 22, gap = slot > 9 ? 2 : 1;
    const svg = s('svg', { width, height, viewBox: `0 0 ${width} ${height}`, role: 'img', 'aria-label': o.label, tabindex: 0 });
    o.rows.forEach((row, r) => {
      const y = r * o.rowHeight;
      if (r % (o.nameEvery ?? 1) === 0) svg.append(s('text', { class: 'gs-axis', x: 0, y: y + o.rowHeight / 2 + 4 }, row.name));
      row.cells.forEach((cell, c) => {
        const rect = s('rect', { class: 'gs-cell', x: o.gutter + c * slot, y, width: Math.max(1, slot - gap), height: o.rowHeight - gap, rx: Math.min(3, slot / 5) });
        if (cell) { rect.dataset.tone = cell.tone; rect.style.setProperty('--w', `${Math.round(100 * Math.max(0, Math.min(1, cell.weight)))}%`); }
        svg.append(rect);
      });
    });
    for (const [c, text] of o.ticks) svg.append(s('text', { class: 'gs-axis', x: o.gutter + c * slot, y: height - 5 }, text));
    const ring = s('rect', { class: 'gs-ring', width: Math.max(1, slot - gap), height: o.rowHeight - gap, rx: 3, visibility: 'hidden' }), tip = h('div', { class: 'gs-tip', role: 'status' }), box = h('div', { class: 'gs-plot' }, svg, tip);
    svg.append(ring);
    tip.hidden = true;
    let at: [number, number] | null = null;
    const hide = (): void => { at = null; tip.hidden = true; ring.setAttribute('visibility', 'hidden'); };
    const show = (r: number, c: number): void => {
      const cell = o.rows[r]?.cells[c];
      if (r < 0 || c < 0 || !o.rows[r] || c >= across) return;
      at = [r, c];
      const x = o.gutter + c * slot, y = r * o.rowHeight;
      ring.setAttribute('x', String(x)); ring.setAttribute('y', String(y)); ring.setAttribute('visibility', 'visible');
      tip.hidden = !cell;
      if (!cell) return;
      tip.replaceChildren(h('strong', null, cell.readout[0]), h('span', null, cell.readout[1]));
      tip.style.insetInlineStart = `${Math.max(0, Math.min(width - tip.offsetWidth, x + slot / 2 - tip.offsetWidth / 2))}px`;
      tip.style.insetBlockStart = y > tip.offsetHeight + 6 ? `${y - tip.offsetHeight - 6}px` : `${y + o.rowHeight + 6}px`;
    };
    const point = (e: PointerEvent): void => { const b = svg.getBoundingClientRect(), r = Math.floor((e.clientY - b.top) / o.rowHeight), c = Math.floor((e.clientX - b.left - o.gutter) / slot); if (r < 0 || r >= o.rows.length || c < 0) hide(); else show(r, Math.min(across - 1, c)); };
    svg.addEventListener('pointermove', point);
    svg.addEventListener('pointerdown', point);
    svg.addEventListener('pointerleave', hide);
    svg.addEventListener('blur', hide);
    svg.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { hide(); return; }
      const move = ({ ArrowRight: [0, 1], ArrowLeft: [0, -1], ArrowDown: [1, 0], ArrowUp: [-1, 0] } as Record<string, [number, number]>)[e.key];
      if (!move) return;
      e.preventDefault();
      const [r, c] = at ?? [0, -1];
      show(Math.max(0, Math.min(o.rows.length - 1, r + move[0])), Math.max(0, Math.min(across - 1, c + move[1])));
    });
    return box;
  });
}

/** A row of days a few pixels high: full is all, empty is none. Its numbers stand beside it as text. */
export function spark(label: string, shares: (number | null)[]): SVGSVGElement {
  const step = 5, height = 20;
  return s('svg', { class: 'gs-spark', width: shares.length * step, height, viewBox: `0 0 ${shares.length * step} ${height}`, role: 'img', 'aria-label': label },
    ...shares.map((v, i) => (v === null ? s('rect', { class: 'gs-spark-none', x: i * step, y: height - 2, width: 4, height: 2 }) : s('rect', { class: 'gs-spark-day', 'data-low': v < 0.9, x: i * step, y: height - Math.max(2, v * height), width: 4, height: Math.max(2, v * height), rx: 1 }))));
}

export interface Stretch { id: number; line: [number, number][]; /** Step of the ramp, 0 the weakest. */ step: number; readout: [string, string] }
/** Tracks in a few strengths of one colour. */
export function tracks(label: string, stretches: Stretch[]): HTMLElement {
  return sized('gs-sized gs-map', (width) => {
    const squeeze = Math.cos((45.8 * Math.PI) / 180), all = stretches.flatMap((t) => t.line), pad = 12;
    const west = Math.min(...all.map((p) => p[0])), east = Math.max(...all.map((p) => p[0])), south = Math.min(...all.map((p) => p[1])), north = Math.max(...all.map((p) => p[1]));
    const scale = (width - 2 * pad) / ((east - west) * squeeze), height = Math.round((north - south) * scale + 2 * pad);
    const to = ([lon, lat]: [number, number]): [number, number] => [pad + (lon - west) * squeeze * scale, pad + (north - lat) * scale];
    const placed = [...stretches].sort((a, b) => a.step - b.step).map((t) => { const points = t.line.map(to); return { ...t, points, path: s('polyline', { class: 'gs-stretch', 'data-step': t.step, points: points.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(' ') }) }; });
    const svg = s('svg', { width, height, viewBox: `0 0 ${width} ${height}`, role: 'img', 'aria-label': label }, ...placed.map((t) => t.path)), tip = h('div', { class: 'gs-tip', role: 'status' });
    tip.hidden = true;
    let on: SVGElement | null = null;
    const hide = (): void => { on?.removeAttribute('data-on'); on = null; tip.hidden = true; };
    const show = (e: PointerEvent): void => {
      const b = svg.getBoundingClientRect(), px = e.clientX - b.left, py = e.clientY - b.top;
      let best: (typeof placed)[number] | null = null, near = 18;
      for (const t of placed) for (let i = 1; i < t.points.length; i++) {
        const [ax, ay] = t.points[i - 1], [bx, by] = t.points[i], len = (bx - ax) ** 2 + (by - ay) ** 2, k = len ? Math.max(0, Math.min(1, ((px - ax) * (bx - ax) + (py - ay) * (by - ay)) / len)) : 0;
        const d = Math.hypot(px - ax - k * (bx - ax), py - ay - k * (by - ay));
        if (d < near) { near = d; best = t; }
      }
      if (!best) { hide(); return; }
      if (on !== best.path) { on?.removeAttribute('data-on'); on = best.path; on.setAttribute('data-on', ''); }
      tip.replaceChildren(h('strong', null, best.readout[0]), h('span', null, best.readout[1]));
      tip.hidden = false;
      tip.style.insetInlineStart = `${Math.max(0, Math.min(width - tip.offsetWidth, px - tip.offsetWidth / 2))}px`;
      tip.style.insetBlockStart = `${Math.max(0, py - tip.offsetHeight - 16)}px`;
    };
    svg.addEventListener('pointermove', show);
    svg.addEventListener('pointerdown', show);
    svg.addEventListener('pointerleave', hide);
    return h('div', { class: 'gs-plot' }, svg, tip);
  });
}

export interface Floating { value: [number, number]; strong: boolean; readout: [string, string] }
/** Columns that float between a lowest and a highest value. */
export function floating(label: string, items: Floating[], ticks: Map<number, string>, height: number): HTMLElement {
  return sized('gs-sized', (width) => {
    const max = Math.max(...items.map((i) => i.value[1])), bottom = height - 22, slot = width / items.length, thick = Math.min(24, Math.max(3, slot - 2)), y = (v: number): number => bottom - (v / (max || 1)) * (bottom - 8);
    const svg = s('svg', { width, height, viewBox: `0 0 ${width} ${height}`, role: 'img', 'aria-label': label, tabindex: 0 }, s('line', { class: 'gs-base', x1: 0, x2: width, y1: bottom, y2: bottom })), tip = h('div', { class: 'gs-tip', role: 'status' });
    items.forEach((item, i) => { if (item.value[1] > 0) svg.append(s('rect', { class: 'gs-float', 'data-strong': item.strong, x: i * slot + (slot - thick) / 2, y: y(item.value[1]), width: thick, height: Math.max(3, y(item.value[0]) - y(item.value[1])), rx: Math.min(4, thick / 2) })); });
    for (const [i, text] of ticks) svg.append(s('text', { class: 'gs-axis', x: i * slot + (i ? slot / 2 : 0), y: height - 5, 'text-anchor': i ? 'middle' : 'start' }, text));
    tip.hidden = true;
    let shown = -1;
    const hide = (): void => { shown = -1; tip.hidden = true; };
    const show = (i: number): void => {
      shown = Math.max(0, Math.min(items.length - 1, i));
      tip.replaceChildren(h('strong', null, items[shown].readout[0]), h('span', null, items[shown].readout[1]));
      tip.hidden = false;
      tip.style.insetInlineStart = `${Math.max(0, Math.min(width - tip.offsetWidth, (shown + 0.5) * slot - tip.offsetWidth / 2))}px`;
    };
    const point = (e: PointerEvent): void => show(Math.floor((e.clientX - svg.getBoundingClientRect().left) / slot));
    svg.addEventListener('pointermove', point);
    svg.addEventListener('pointerdown', point);
    svg.addEventListener('pointerleave', hide);
    svg.addEventListener('blur', hide);
    svg.addEventListener('keydown', (e) => { const step = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0; if (e.key === 'Escape') hide(); if (step) { e.preventDefault(); show(shown < 0 ? (step > 0 ? 0 : items.length - 1) : shown + step); } });
    return h('div', { class: 'gs-plot' }, svg, tip);
  });
}
