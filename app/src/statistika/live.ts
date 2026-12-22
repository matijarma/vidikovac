// The parts of the page that are happening now: how many vehicles are out, the diagram they run on, and one tram taken
// apart from its GPS report to the point it is drawn at. The same feed as the app's (/api/data/zet-rt), asked for only
// while one of these is on the screen.
import type { FeedItem, ModuleSnapshot } from '../../../worker/feed/schema';
import type { CityLive } from '../../../shared/city/types';
import { toPlane } from '../../../shared/motion/geo';
import type { GraphNetwork } from '../../../shared/motion/network';
import { isPathMotion, type PathKnot } from '../../../shared/motion/wire';
import type { CityMapHandle } from '../map/city-map';
import { vehicleFixes } from '../motion/fixes';
import { nextPollDelay } from '../motion/loop';
import { h, lineBadge, s } from './dom';
import { railNetwork } from './network';
import type { More } from './more-words';
import type { Format, Words } from './words';

const TRAM = 0, BUS = 3, OLD_MS = 180_000, WINDOW_M = 900, KEEP_MS = 90_000;

export interface Live {
  counts: HTMLElement;
  map: HTMLElement;
  demo: HTMLElement;
  /** Readings of the engine as this browser gets them. */
  vitals: HTMLElement;
  speak(words: Words, format: Format, more: More): void;
}
export interface LiveOptions { lightweight: boolean; reducedMotion: boolean }

const tramsOf = (snapshot: ModuleSnapshot): FeedItem[] => snapshot.items.filter((i) => i.id.startsWith('vehicle:') && i.data?.routeType === TRAM);

/** Metres along the path at `t`, seconds after the snapshot's source time. */
export function alongPlan(plan: readonly PathKnot[], t: number): number {
  if (t <= plan[0][0]) return plan[0][1];
  for (let i = 1; i < plan.length; i++) if (t <= plan[i][0]) {
    const [fromT, from] = plan[i - 1], [toT, to] = plan[i];
    return toT === fromT ? to : from + ((to - from) * (t - fromT)) / (toT - fromT);
  }
  return plan[plan.length - 1][1];
}

interface Followed {
  id: string; since: number; line: string; headsign: string; plan: readonly PathKnot[]; sourceAt: number; reportedAt: number;
  /** Where it was at its last report, metres along a track this long. */
  reported: number; length: number;
  stops: { name: string; s: number }[];
  /** The stretch drawn, metres. */
  from: number;
}

/** The tram to show: the one already followed while it lasts, else the one that will go furthest in the next 45 seconds. */
export function follow(snapshot: ModuleSnapshot, net: GraphNetwork, before: Followed | null, now: number): Followed | null {
  const sourceAt = Date.parse(snapshot.sourceUpdatedAt ?? snapshot.fetchedAt);
  const t = (now - sourceAt) / 1000, paths = new Map(net.paths.map((path, i) => [path.id, i]));
  const candidates = tramsOf(snapshot).flatMap((item) => {
    const { motion, geo } = item;
    if (!motion || !isPathMotion(motion) || motion.plan.length < 2 || geo?.type !== 'Point' || !item.at || typeof item.data?.headsign !== 'string' || !item.data.routeShortName) return [];
    const path = paths.get(motion.path);
    return path === undefined ? [] : [{ item, path, plan: motion.plan, ahead: alongPlan(motion.plan, t + 45) - alongPlan(motion.plan, t) }];
  }).sort((a, b) => b.ahead - a.ahead);
  const kept = before && now - before.since < KEEP_MS ? candidates.find((c) => c.item.id === before.id) : undefined;
  const chosen = kept ?? candidates.find((c) => c.item.id !== before?.id);
  if (!chosen) return null;
  const { item, path, plan } = chosen, [lon, lat] = item.geo!.coordinates as [number, number], hit = net.projectOntoPath(path, toPlane(lon, lat));
  const here = alongPlan(plan, t), same = kept && before ? before : null;
  const from = same && here > same.from + 60 && here < same.from + WINDOW_M * 0.75 ? same.from : Math.min(hit.s, here) - 90;
  return { id: item.id, since: same?.since ?? now, line: String(item.data!.routeShortName), headsign: String(item.data!.headsign), plan, sourceAt, reportedAt: Date.parse(item.at!),
    reported: hit.s, length: net.paths[path].len, stops: net.stopsOnPath(path).map(({ stop, s: at }) => ({ name: stop.name, s: at })), from };
}

export function createLive({ lightweight, reducedMotion }: LiveOptions): Live {
  const counts = h('div', { class: 'gs-now', 'aria-live': 'off' }), map = h('div', { class: 'gs-live-map' }), demo = h('div', { class: 'gs-demo' });
  let words: Words | null = null, format: Format | null = null, snapshot: ModuleSnapshot | null = null, bikes: number | null = null;
  const pause = h('button', { type: 'button', class: 'gs-pause' }), vitals = h('dl', { class: 'gs-facts gs-vitals' }), picture = h('div', { class: 'gs-live-picture' });
  map.append(picture);
  let more: More | null = null, paused = false, answer: { ms: number; bytes: number } | null = null;
  let diagram: CityMapHandle | null = null, net: GraphNetwork | null = null, followed: Followed | null = null, failed = false;

  const points = () => (snapshot ? vehicleFixes(snapshot, Date.now()).map((fix) => ({ ...fix, title: '' })) : []);

  function paintCounts(): void {
    if (!words || !format) return;
    if (!snapshot) { counts.replaceChildren(h('p', { class: 'gs-note' }, failed ? words.missing : words.loading)); return; }
    const vehicles = snapshot.items.filter((i) => i.id.startsWith('vehicle:')), of = (type: number) => vehicles.filter((i) => i.data?.routeType === type).length;
    const at = Date.parse(snapshot.sourceUpdatedAt ?? snapshot.fetchedAt), old = Date.now() - at > OLD_MS;
    const one = (n: number, name: string): HTMLElement => h('p', null, h('strong', null, format!.n(n)), ` ${name}`);
    counts.replaceChildren(...(old ? [h('p', { class: 'gs-note' }, words.hero.old(format.time(at)))] : vehicles.length === 0 ? [h('p', { class: 'gs-note' }, words.hero.quiet)]
      : [one(of(TRAM), words.hero.trams(of(TRAM))), one(of(BUS), words.hero.buses(of(BUS)))]), ...(bikes === null ? [] : [one(bikes, words.hero.bikes(bikes))]));
  }

  function paintVitals(): void {
    if (!format || !more || !snapshot) return;
    const vehicles = snapshot.items.filter((i) => i.id.startsWith('vehicle:')), age = Math.max(0, Math.round((Date.now() - Date.parse(snapshot.sourceUpdatedAt ?? snapshot.fetchedAt)) / 1000)), t = more.vitals;
    const planned = vehicles.filter((i) => ((i as { motion?: { plan?: unknown[] } }).motion?.plan?.length ?? 0) > 1).length;
    const rows: [string, string][] = [[format.span(age), t.age], [format.n(planned), t.planned], ...(answer ? [[`${format.n(answer.ms)} ms`, t.answer], [`${format.n(Math.round(answer.bytes / 1024))} KB`, t.size]] as [string, string][] : [])];
    vitals.replaceChildren(...rows.map(([value, name]) => h('div', null, h('dt', null, name), h('dd', null, value))));
  }

  // The tram taken apart.
  let moving: { dot: SVGElement; age: HTMLElement; width: number } | null = null, frame = 0;
  function paintDemo(): void {
    if (!words || !format) return;
    const w = words.signal;
    moving = null;
    if (lightweight) { demo.replaceChildren(); return; }
    if (!followed) { demo.replaceChildren(h('p', { class: 'gs-note' }, snapshot && net ? w.none : failed ? words.missing : words.loading)); return; }
    const f = followed, width = demo.clientWidth || 320, height = 118, track = 62, x = (m: number): number => ((m - f.from) / WINDOW_M) * width;
    const svg = s('svg', { width, height, viewBox: `0 0 ${width} ${height}`, role: 'img', 'aria-label': `${w.strip}. ${w.line(f.line, f.headsign)}` }, s('line', { class: 'gs-track', x1: 0, x2: width, y1: track, y2: track }));
    let free = 0;
    for (const stop of f.stops.filter((one) => one.s > f.from && one.s < f.from + WINDOW_M)) {
      const at = x(stop.s), wide = stop.name.length * 6.6, left = Math.max(0, Math.min(width - wide, at - wide / 2));
      svg.append(s('line', { class: 'gs-stop', x1: at, x2: at, y1: track - 7, y2: track + 7 }));
      if (left < free) continue;
      free = left + wide + 10;
      svg.append(s('text', { class: 'gs-axis', x: left, y: track + 26 }, stop.name));
    }
    const reported = x(f.reported), dot = s('g', { class: 'gs-tram' }, s('rect', { x: -15, y: track - 11, width: 30, height: 22, rx: 5 }), s('text', { x: 0, y: track + 5, 'text-anchor': 'middle' }, f.line));
    svg.append(s('circle', { class: 'gs-report', cx: reported, cy: track, r: 6 }), s('text', { class: 'gs-axis', x: Math.max(0, Math.min(width - 100, reported - 40)), y: 34 }, w.last), dot);
    const age = h('p', null, ''), [endT] = f.plan[f.plan.length - 1], halt = f.stops.find((stop) => f.plan.some(([, m], i) => i > 0 && f.plan[i - 1][1] === m && Math.abs(m - stop.s) < 25 && f.plan[i][0] > (Date.now() - f.sourceAt) / 1000));
    const texts = [age, h('p', null, w.track(format, Math.round(f.reported), Math.round(f.length))), h('p', null, w.plan(f.plan.length, Math.max(0, Math.round(endT)), halt?.name ?? null)), h('p', null, w.draw)];
    demo.replaceChildren(h('p', { class: 'gs-demo-line' }, lineBadge(f.line, 'm'), h('span', null, w.line(f.line, f.headsign))), h('div', { class: 'gs-strip' }, svg),
      h('ol', { class: 'gs-steps' }, ...w.steps.map(([name], i) => h('li', null, h('h4', null, name), texts[i]))));
    moving = { dot, age, width };
    move();
  }
  function move(): void {
    if (!moving || !followed || !words) return;
    const now = Date.now(), here = alongPlan(followed.plan, (now - followed.sourceAt) / 1000);
    moving.dot.setAttribute('transform', `translate(${(((here - followed.from) / WINDOW_M) * moving.width).toFixed(1)} 0)`);
    const text = words.signal.read(Math.max(0, Math.round((now - followed.reportedAt) / 1000)));
    if (moving.age.textContent !== text) moving.age.textContent = text;
  }
  const inView = new Set<Element>();
  function run(): void {
    cancelAnimationFrame(frame);
    if (reducedMotion || paused || !inView.has(demo) || document.hidden) return;
    const step = (): void => { move(); frame = requestAnimationFrame(step); };
    frame = requestAnimationFrame(step);
  }
  if (reducedMotion) setInterval(() => { if (inView.has(demo) && !document.hidden) move(); }, 1000);

  // One request at a time, and none while nothing of this can be seen.
  let timer: ReturnType<typeof setTimeout> | undefined, busy = false;
  const wanted = (): boolean => inView.size > 0 && !document.hidden;
  async function ask(): Promise<void> {
    clearTimeout(timer);
    if (busy || !wanted()) return;
    busy = true;
    try {
      const asked = performance.now(), response = await fetch('/api/data/zet-rt', { cache: 'no-store' });
      const text = await response.text();
      if (!response.ok) throw new Error(String(response.status));
      answer = { ms: Math.round(performance.now() - asked), bytes: text.length };
      snapshot = JSON.parse(text) as ModuleSnapshot;
      failed = false;
      diagram?.update(points(), []);
      if (net) followed = follow(snapshot, net, followed, Date.now());
      paintDemo();
    } catch { failed = true; if (!snapshot) paintDemo(); } finally { busy = false; }
    paintCounts();
    paintVitals();
    if (wanted()) timer = setTimeout(() => void ask(), failed ? 30_000 : nextPollDelay(snapshot?.sourceUpdatedAt, Date.now(), snapshot?.validUntil));
  }
  const watch = new IntersectionObserver((entries) => {
    const before = wanted();
    for (const e of entries) if (e.isIntersecting) inView.add(e.target); else inView.delete(e.target);
    if (inView.has(map) && !paused) diagram?.resume(); else diagram?.pause();
    run();
    if (wanted() && !before) void ask();
  }, { rootMargin: '80px' });
  document.addEventListener('visibilitychange', () => { run(); if (wanted()) void ask(); });

  async function draw(): Promise<void> {
    const [{ createSchemaMap }, loaded] = await Promise.all([import('../motion/schema-map'), railNetwork()]);
    net = loaded;
    diagram = createSchemaMap({ container: picture, ariaLabel: words?.hero.map ?? '', interactive: false, reducedMotion, modes: new Set([TRAM]), symbolScale: picture.clientWidth < 500 ? 0.55 : 0.75, loadNetwork: railNetwork, points: points() });
    if (snapshot && net) { followed = follow(snapshot, net, followed, Date.now()); paintDemo(); }
  }

  pause.addEventListener('click', () => {
    paused = !paused;
    pause.textContent = paused ? more!.play : more!.pause;
    if (paused || !inView.has(map)) diagram?.pause(); else diagram?.resume();
    run();
  });
  if (!reducedMotion) map.append(pause);
  watch.observe(counts);
  watch.observe(vitals);
  if (!lightweight) { watch.observe(map); watch.observe(demo); void draw().catch(() => { map.hidden = true; }); } else map.hidden = true;
  void fetch('/api/city/live').then(async (r) => { const body = await r.json() as CityLive; return r.ok ? body.bikes.reduce((n, b) => n + (b.renting && b.bikes ? b.bikes : 0), 0) : null; }).then((n) => { bikes = n || null; paintCounts(); }).catch(() => undefined);

  return { counts, map, demo, vitals, speak(w, f, m) { words = w; format = f; more = m; pause.textContent = paused ? m.play : m.pause; paintVitals(); paintCounts(); paintDemo(); } };
}
