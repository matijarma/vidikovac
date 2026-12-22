// "Od signala do karte": one recorded ride under one clock. The street view follows the tram, the drawing below shows the
// whole ride, and the readings say what the app knew and decided at that moment. Everything is computed from the ride's
// own reports and plans (ride-model.ts); nothing here is staged.
import { h, s } from './dom';
import { along, modelOf, type Moment, type Ride } from './ride-model';
import type { RideWords } from './ride-words';
import type { Format } from './words';

const WINDOW_M = 620, SPEEDS = [1, 5, 20];
const RAD = Math.PI / 180;

export function rideView(ride: Ride, w: RideWords, f: Format, reducedMotion: boolean): HTMLElement {
  const m = modelOf(ride), lat0 = ride.track[0][1], squeeze = 111_320 * Math.cos(lat0 * RAD), flat = ([lon, lat]: readonly [number, number]): [number, number] => [(lon - ride.track[0][0]) * squeeze, -(lat - lat0) * 110_540];
  const points = ride.track.map(flat), place = (metres: number): [number, number] => { const k = Math.max(0, Math.min(points.length - 1.001, (metres - ride.from) / ride.step)), i = Math.floor(k), r = k - i; return [points[i][0] + (points[i + 1][0] - points[i][0]) * r, points[i][1] + (points[i + 1][1] - points[i][1]) * r]; };
  let t = m.moments[0].at, playing = false, speed = 5, raw = false, frame = 0, last = 0, chosen: Moment['id'] | null = 'report';
  const text = (points2: [number, number][]): string => points2.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(' ');

  // The street view: a world in metres, moved under a fixed window.
  const planLine = s('polyline', { class: 'gs-ride-plan' }), dots = s('g'), world = s('g', null, ...ride.rails.map((rail) => s('polyline', { class: 'gs-ride-rail', points: text(rail.map(flat)) })), s('polyline', { class: 'gs-ride-track', points: text(points) }), planLine, dots);
  const stops = ride.stops.map(([name, at]) => { const [x, y] = place(at), g = s('g', { class: 'gs-ride-stop' }, s('circle', { cx: x, cy: y, r: 7 }), s('text', { x: x + 13, y: y - 11 }, name)); world.append(g); return g; });
  const badge = (cls: string, line: string): SVGGElement => s('g', { class: cls }, s('rect', { x: -17, y: -12, width: 34, height: 24, rx: 6 }), s('text', { x: 0, y: 5.5, 'text-anchor': 'middle' }, line));
  const link = s('line', { class: 'gs-ride-link' }), other = badge('gs-ride-other', ''), tram = badge('gs-ride-tram', ride.line);
  world.append(link, other, tram);
  const view = s('svg', { class: 'gs-ride-view', viewBox: `0 0 ${WINDOW_M} 400`, role: 'img', 'aria-label': w.map, preserveAspectRatio: 'xMidYMid slice' }, world);

  // The whole ride: time across, distance up.
  const low = ride.stops[0][1] - 120, high = m.drawn(m.length) + 120, W = 1000, H = 420, X = (sec: number): number => (sec / m.length) * W, Y = (metres: number): number => H - ((metres - low) / (high - low)) * H;
  const drawnPath = Array.from({ length: Math.floor(m.length / 3) }, (_, i): [number, number] => [X(i * 3), Y(m.drawn(i * 3))]), future = s('polyline', { class: 'gs-ride-future' }), head = s('line', { class: 'gs-ride-head', y1: 0, y2: H }), here = s('circle', { class: 'gs-ride-here', r: 7 });
  const graph = s('svg', { class: 'gs-ride-graph', viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': w.graph, preserveAspectRatio: 'none' }, ...ride.stops.filter(([, at]) => at < high).map(([, at]) => s('line', { class: 'gs-grid', x1: 0, x2: W, y1: Y(at), y2: Y(at) })),
    ...ride.ahead.flatMap((o) => {
      // A minute without a report is a gap, not a straight ride through it.
      const parts: [number, number][][] = [[]];
      o.at.filter(([sec]) => sec >= 0 && sec <= m.length).forEach(([sec, at], i, all) => { if (i && sec - all[i - 1][0] > 60) parts.push([]); parts[parts.length - 1].push([X(sec), Y(at)]); });
      return parts.filter((part) => part.length > 1).map((part) => s('polyline', { class: 'gs-ride-others', points: text(part) }));
    }), s('polyline', { class: 'gs-ride-drawn', points: text(drawnPath) }),
    ...ride.reports.filter((r) => r[0] >= 0).map((r) => s('circle', { class: 'gs-ride-dot', cx: X(r[0]), cy: Y(r[3]), r: 3 })), future, head, here);
  const names = h('div', { class: 'gs-ride-names', 'aria-hidden': 'true' }, ...ride.stops.filter(([, at], i, all) => at < high && (i === 0 || at - all[i - 1][1] > 180)).map(([name, at]) => { const e = h('span', null, name); e.style.insetBlockStart = `${(100 * Y(at)) / H}%`; return e; }));

  const readings = Object.fromEntries((['report', 'track', 'plan', 'ahead', 'error'] as const).map((id) => [id, h('dd')])) as Record<keyof RideWords['names'], HTMLElement>;
  const clock = h('output', { class: 'gs-ride-clock' }), slider = h('input', { type: 'range', min: 0, max: m.length, step: 1, 'aria-label': w.time }), play = h('button', { type: 'button', class: 'gs-ride-play' }), title = h('h4'), story = h('p');
  const speeds = SPEEDS.map((n) => { const b = h('button', { type: 'button' }, w.speed(n)); b.addEventListener('click', () => { speed = n; paint(); }); return b; });
  const modes = ([[false, w.ours], [true, w.raw]] as const).map(([value, name]) => { const b = h('button', { type: 'button' }, name); b.addEventListener('click', () => { raw = value; paint(); }); return b; });
  const chips = m.moments.map((moment, i) => { const b = h('button', { type: 'button' }, h('b', null, String(i + 1)), h('span', null, w.moments[moment.id][0])); b.addEventListener('click', () => { chosen = moment.id; go(reducedMotion ? moment.at : moment.at - 2); run(!reducedMotion, 1); }); return b; });

  function paint(): void {
    const report = ride.reports[m.report(t)], plan = ride.plans[m.plan(t)], at = raw ? report[3] : m.drawn(t), [x, y] = place(at), ahead = m.headway(t), stop = ride.stops.find(([, sm]) => Math.abs(sm - at) < 28 && m.drawn(t + 5) - m.drawn(t) < 2);
    world.setAttribute('transform', `translate(${(WINDOW_M * 0.42 - x).toFixed(1)} ${(210 - y).toFixed(1)})`);
    tram.setAttribute('transform', `translate(${x.toFixed(1)} ${y.toFixed(1)})`);
    const end = plan[2][plan[2].length - 1][1], ahead90 = along(plan[2], t - plan[0] + 90), reach: [number, number][] = [];
    for (let sm = at; sm <= Math.min(end, ahead90); sm += 12) reach.push(place(sm));
    planLine.setAttribute('points', raw ? '' : text(reach));
    dots.replaceChildren(...ride.reports.filter((r) => r[5] <= t && t - r[5] < 100).map((r) => { const [gx, gy] = flat([r[1], r[2]]), c = s('circle', { class: 'gs-ride-dot', cx: gx, cy: gy, r: r === report ? 6 : 4 }); c.style.opacity = String(Math.max(0.2, 1 - (t - r[5]) / 110)); return c; }));
    const [gx, gy] = flat([report[1], report[2]]), [px, py] = place(report[3]);
    for (const [k, v] of [['x1', gx], ['y1', gy], ['x2', px], ['y2', py]] as const) link.setAttribute(k, v.toFixed(1));
    other.style.display = ahead && !raw ? '' : 'none';
    if (ahead) { const [ox, oy] = place(m.drawn(t) + ahead.metres); other.setAttribute('transform', `translate(${ox.toFixed(1)} ${oy.toFixed(1)})`); other.querySelector('text')!.textContent = ahead.line; }
    for (const [i, g] of stops.entries()) g.toggleAttribute('data-on', ride.stops[i] === stop);
    head.setAttribute('x1', String(X(t))); head.setAttribute('x2', String(X(t))); here.setAttribute('cx', String(X(t))); here.setAttribute('cy', String(Y(at)));
    future.setAttribute('points', raw ? '' : text(plan[2].filter(([sec]) => sec > t - plan[0]).slice(0, 8).map(([sec, sm]) => [X(plan[0] + sec), Y(sm)])));
    const until = Math.min(90, plan[2][plan[2].length - 1][0] - (t - plan[0])), error = m.errors.filter((e) => e.at <= t).pop();
    readings.report.textContent = w.now.report(Math.max(0, Math.round(t - report[0]))); readings.track.textContent = w.now.track(Math.round(report[4]));
    readings.plan.textContent = stop ? w.now.stands(stop[0]) : w.now.plan(f, Math.max(0, until), Math.max(0, Math.round(along(plan[2], t - plan[0] + until) - m.drawn(t))));
    readings.ahead.textContent = ahead ? w.now.ahead(ahead.line, Math.round(ahead.metres)) : w.now.free; readings.error.textContent = error ? w.now.error(Math.round(error.metres)) : '–';
    clock.textContent = f.time((ride.start + t) * 1000); slider.value = String(Math.round(t)); slider.setAttribute('aria-valuetext', clock.textContent);
    play.textContent = playing ? w.pause : w.play;
    speeds.forEach((b, i) => b.setAttribute('aria-pressed', String(SPEEDS[i] === speed))); modes.forEach((b, i) => b.setAttribute('aria-pressed', String(raw === (i === 1)))); chips.forEach((b, i) => b.setAttribute('aria-pressed', String(m.moments[i].id === chosen)));
    const told = raw ? [w.raw, w.rawNote] : chosen ? w.moments[chosen] : null;
    if (told && title.textContent !== told[0]) { title.textContent = told[0]; story.textContent = told[1]; }
  }
  const go = (to: number): void => { t = Math.max(0, Math.min(m.length, to)); paint(); };
  function run(on: boolean, at = speed): void {
    playing = on; speed = at; cancelAnimationFrame(frame); last = 0;
    if (on && t >= m.length) t = 0;
    const step = (now: number): void => { if (!root.isConnected) return; if (last) t = Math.min(m.length, t + Math.min(0.25, (now - last) / 1000) * speed); last = now; if (t >= m.length) playing = false; paint(); if (playing) frame = requestAnimationFrame(step); };
    if (on) frame = requestAnimationFrame(step);
    paint();
  }
  play.addEventListener('click', () => run(!playing));
  slider.addEventListener('input', () => { const to = Number(slider.value); run(false); go(to); }); // read first: stopping paints the old moment into it
  const drag = (e: PointerEvent): void => { if (e.type === 'pointerdown') graph.setPointerCapture(e.pointerId); else if (!graph.hasPointerCapture(e.pointerId)) return; run(false); const b = graph.getBoundingClientRect(); go(((e.clientX - b.left) / b.width) * m.length); };
  graph.addEventListener('pointerdown', drag); graph.addEventListener('pointermove', drag);

  const off = m.errors.map((e) => Math.abs(e.metres)).sort((a, b) => a - b), group = (name: string, buttons: HTMLElement[]): HTMLElement => h('div', { class: 'gs-ride-group', role: 'group', 'aria-label': name }, ...buttons);
  const root = h('div', { class: 'gs-ride' },
    h('div', { class: 'gs-ride-moments', role: 'group', 'aria-label': w.time }, ...chips),
    h('div', { class: 'gs-ride-stage' }, h('div', { class: 'gs-ride-window' }, view, h('ul', { class: 'gs-key' }, ...([['tram', w.ours1], ['dot', w.dot], ['plan', w.planned], ['other', w.other]] as const).map(([id, name]) => h('li', { 'data-ride': id }, name)))),
      h('div', { class: 'gs-ride-side' }, h('div', { class: 'gs-ride-story' }, title, story), h('dl', null, ...(Object.keys(readings) as (keyof typeof readings)[]).map((id) => h('div', null, h('dt', null, w.names[id]), readings[id]))))),
    h('div', { class: 'gs-ride-controls' }, play, clock, slider, group(w.speed(1), speeds), group(w.mode, modes)),
    h('figure', { class: 'gs-ride-whole' }, h('figcaption', null, w.graph), h('div', { class: 'gs-ride-plot' }, names, graph), h('p', { class: 'gs-note' }, w.graphNote)),
    h('p', { class: 'gs-text' }, w.score(f, Math.round(off[off.length >> 1]), off.filter((e) => e <= 50).length / off.length, off.length)));
  paint();
  return root;
}
export const rideLead = (ride: Ride, w: RideWords, f: Format): HTMLElement => h('p', { class: 'gs-text' }, w.p(ride.line, ride.stops[0][0], ride.stops[ride.stops.length - 1][0], f.day(new Date(ride.start * 1000).toISOString().slice(0, 10))));
