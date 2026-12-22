// /statistika/: what a few weeks of tram positions show about the city, and how the app that collected them works.
// Everything comes from two files made at night and once an hour (worker/stats/), and from the app's own live feed. A
// section whose finding the numbers don't support yet is left out.
import type { NowFacts } from '../../../shared/stats/now-facts';
import type { PageFacts, PageStop } from '../../../shared/stats/page-facts';
import { addHistogram, LATE_BINS, LATE_FROM_SEC, LATE_STEP_SEC } from '../../../shared/stats/day-facts';
import { h, lineBadge } from './dom';
import { createLive } from './live';
import { directions, rails, type Direction } from './network';
import { bubbles, columns, figure, numbers, range, type Column } from './plots';
import { formatOf, WORDS, type Format, type Lang, type Words } from './words';

interface Crossing { id: string; name: string; at: [number, number] }
interface Stop { id: string; name: string; routes: string[] }
interface Loaded { page: PageFacts; now: NowFacts | null; crossings: Map<string, Crossing>; stops: Map<string, Stop> }

export interface PageOptions { lightweight: boolean; reducedMotion: boolean; lang: Lang; onLang(lang: Lang): void }
interface Part { id: string; nav?: keyof Words['nav']; draw(d: Loaded, w: Words, f: Format, o: PageOptions): Node[] | null }

const get = async <T>(url: string): Promise<T> => { const r = await fetch(url); if (!r.ok) throw new Error(`${url} ${r.status}`); return await r.json() as T; };
/** ZET shortens and shouts its stop names in places; the search looks past accents and case. */
const plain = (text: string): string => text.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/gi, 'd').toLowerCase();
const toneOf = (seconds: number): Column['tone'] => (seconds < -60 ? 'early' : seconds >= 300 ? 'late' : 'even');
const dayTone = (seconds: number): Column['tone'] => (seconds < 0 ? 'early' : 'late');
const paragraph = (text: string): HTMLElement => h('p', { class: 'gs-text' }, text);
const heading = (id: string, text: string): HTMLElement => h('h2', { id: `${id}-h` }, text);

/** Hours from 4 in the morning: the night after belongs to the evening before it. */
const HOURS = Array.from({ length: 24 }, (_, i) => (i + 4) % 24);
const AXIS_FROM = -420, AXIS_TO = 540;

const late: Part = {
  id: 'tocnost', nav: 'tocnost',
  draw({ page }, w, f) {
    const p = page.punctuality;
    if (!p || !page.hours) return null;
    const counts = addHistogram(Array.from({ length: LATE_BINS }, () => 0), p.histogram), total = counts.reduce((a, b) => a + b, 0);
    // The first and the last column hold everything beyond the scale.
    const cells = counts.map((count, i) => ({ from: LATE_FROM_SEC + (i - 1) * LATE_STEP_SEC, share: count / total }));
    const cellName = (i: number): string => (i === 0 ? `< ${f.signed(LATE_FROM_SEC)}` : i === cells.length - 1 ? `> ${f.signed(cells[i].from)}` : `${f.signed(cells[i].from)} … ${f.signed(cells[i].from + LATE_STEP_SEC)}`);
    const one = new Intl.NumberFormat(document.documentElement.lang, { style: 'percent', maximumFractionDigits: 1 });
    const columnAt = (minutes: number): number => 1 + (minutes * 60 - LATE_FROM_SEC) / LATE_STEP_SEC;
    const known = HOURS.flatMap((hour) => (page.hours!.median[hour] === null ? [] : [[hour, page.hours!.median[hour]!] as [number, number]]));
    if (!known.length) return null;
    const earliest = known.reduce((a, b) => (b[1] < a[1] ? b : a)), best = known.reduce((a, b) => (Math.abs(b[1]) < Math.abs(a[1]) ? b : a));
    return [heading('tocnost', w.late.h(p.median)), paragraph(w.late.p(f, p.median, p.early, p.late)),
      figure(w.late.figure, h('ul', { class: 'gs-key' }, h('li', { 'data-tone': 'early' }, w.late.early), h('li', { 'data-tone': 'even' }, w.late.onTime), h('li', { 'data-tone': 'late' }, w.late.late)),
        columns({ label: `${w.late.figure}. ${w.late.p(f, p.median, p.early, p.late)}`, height: 230, min: 0, mark: { at: columnAt(0), name: w.late.timetable },
          columns: cells.map((c, i) => ({ label: cellName(i), value: c.share, tone: toneOf(c.from), readout: [one.format(c.share), cellName(i)] })),
          ticks: new Map([[columnAt(-5), w.late.before(5)], [columnAt(5), w.late.after(5)], [columnAt(15), w.late.after(15)]]) }),
        numbers(w.numbers, w.late.figure, [w.late.median, w.late.share], cells.map((c, i) => [cellName(i), one.format(c.share)]))),
      figure(w.late.hours, columns({ label: `${w.late.hours}. ${w.late.hoursNote(f, earliest, best)}`, height: 170, lines: [[0, w.late.timetable]], max: Math.max(30, ...known.map((k) => k[1])),
          columns: HOURS.map((hour) => { const v = page.hours!.median[hour]; return { label: f.hour(hour), value: v, tone: dayTone(v ?? 0), readout: [f.signed(v ?? 0), f.hour(hour)] }; }),
          ticks: new Map([0, 4, 8, 12, 16, 20].map((i) => [i, f.hour(HOURS[i])])) }),
        h('p', { class: 'gs-note' }, w.late.hoursNote(f, earliest, best)),
        numbers(w.numbers, w.late.hours, [w.late.hour, w.late.median], known.map(([hour, v]) => [f.hour(hour), f.signed(v)])))];
  },
};

const cross: Part = {
  id: 'krizanja', nav: 'krizanja',
  draw({ page, crossings }, w, f, o) {
    const waits = page.days.slice(-90).flatMap((d) => (d.wait ? [d.wait] : [])), known = page.crossings.filter((c) => crossings.has(c.id));
    if (!known.length || !waits.length) return null;
    const mean = (i: 0 | 1): number => Math.round(waits.reduce((a, b) => a + b[i], 0) / waits.length), name = (id: string): string => crossings.get(id)!.name;
    const top = known[0], shown = known.slice(0, 8), widest = Math.max(...shown.map((c) => c.wait[1]));
    const byHours = [...known].sort((a, b) => b.hours[0] + b.hours[1] - a.hours[0] - a.hours[1]);
    return [heading('krizanja', w.cross.h(f, mean(0))), paragraph(w.cross.p(f, mean(1), name(top.id), top.wait, top.passes)),
      h('div', { class: 'gs-pair' },
        // Without the rails under them the circles are not a map, and the lightweight page loads no rails.
        o.lightweight ? null : figure(w.cross.figure, bubbles(w.cross.map(name(top.id)), known.map((c) => ({ id: c.id, name: name(c.id), at: crossings.get(c.id)!.at, size: (c.hours[0] + c.hours[1]) / 2,
          readout: [`${f.n(c.hours[0])}–${f.n(c.hours[1])} h`, name(c.id)], named: byHours.indexOf(c) < (globalThis.innerWidth < 700 ? 1 : 2) })), rails)),
        figure(w.cross.list, h('ol', { class: 'gs-rows' }, ...shown.map((c, i) => h('li', null, h('span', { class: 'gs-row-name' }, name(c.id)), h('span', { class: 'gs-row-value' }, w.cross.perPass(f, ...c.wait)), range({ low: c.wait[0], high: c.wait[1] }, 0, widest, i === 0)))),
          numbers(w.numbers, w.cross.list, [w.cross.name, w.cross.wait, w.cross.passes, w.cross.total], known.map((c) => [name(c.id), w.cross.perPass(f, ...c.wait), f.n(c.passes), `${f.n(c.hours[0])}–${f.n(c.hours[1])}`]))))];
  },
};

const rhythm: Part = {
  id: 'ritam', nav: 'ritam',
  draw({ page }, w, f) {
    const kinds = (['workday', 'saturday', 'sunday'] as const).flatMap((kind) => (page.rhythm[kind] ? [{ kind, hours: page.rhythm[kind]! }] : []));
    if (!page.punctuality || !page.rhythm.workday) return null;
    const max = Math.max(...kinds.flatMap((k) => k.hours)), peak = (hours: number[]): number => hours.indexOf(Math.max(...hours));
    return [heading('ritam', w.rhythm.h(f, peak(page.rhythm.workday), page.rhythm.sunday ? peak(page.rhythm.sunday) : null)), paragraph(w.rhythm.p),
      h('div', { class: 'gs-triple' }, ...kinds.map(({ kind, hours }) => figure(`${w.rhythm.kind[kind]}: ${w.rhythm.perDay(f, hours.reduce((a, b) => a + b, 0))}`,
        columns({ label: w.rhythm.kind[kind], height: 150, max, min: 0, columns: HOURS.map((hour) => ({ label: f.hour(hour), value: hours[hour], tone: hour === peak(hours) ? 'early' : 'even', readout: [`${f.n(hours[hour])} ${w.rhythm.arrivals}`, f.hour(hour)] })),
          ticks: new Map([0, HOURS.indexOf(peak(hours)), 20].map((i) => [i, f.hour(HOURS[i])])) })))),
      numbers(w.numbers, w.rhythm.p, [w.late.hour, ...kinds.map((k) => w.rhythm.kind[k.kind])], HOURS.map((hour) => [f.hour(hour), ...kinds.map((k) => f.n(k.hours[hour]))]))];
  },
};

let chosenLine: string | null = null;
const lines: Part = {
  id: 'linije', nav: 'linije',
  draw({ page }, w, f) {
    if (!page.lines.length) return null;
    const latest = page.lines.reduce((a, b) => (b.late > a.late ? b : a)), detail = h('div', { class: 'gs-line-detail', 'aria-live': 'polite' }), buttons = new Map<string, HTMLButtonElement>();
    const choose = (id: string): void => {
      chosenLine = id;
      const line = page.lines.find((l) => l.line === id)!;
      for (const [other, button] of buttons) button.setAttribute('aria-pressed', String(other === id));
      const dated = page.days.map((d, i) => ({ day: d.day, value: line.days[i] })), known = dated.filter((d) => d.value !== null);
      detail.replaceChildren(h('h3', null, lineBadge(id, 'm'), h('span', null, w.lines.chosen(id))), paragraph(w.lines.facts(f, line.seen, line.timetabled, line.early, line.late)),
        figure(w.lines.days, columns({ label: `${w.lines.chosen(id)}. ${w.lines.days}`, height: 150, lines: [[0, w.late.timetable]], min: Math.min(-60, ...known.map((d) => d.value!)), max: Math.max(60, ...known.map((d) => d.value!)),
          columns: dated.map(({ day, value }) => ({ label: day, value, tone: dayTone(value ?? 0), readout: [f.signed(value ?? 0), f.day(day)] })), ticks: new Map([0, Math.floor((dated.length - 1) / 2), dated.length - 1].map((i) => [i, f.shortDay(dated[i].day)])) }),
          numbers(w.numbers, w.lines.days, [w.lines.day, w.lines.middle], dated.map(({ day, value }) => [f.day(day), value === null ? w.broken : f.signed(value)]))));
    };
    const list = h('ul', { class: 'gs-lines' }, ...page.lines.map((l) => {
      const button = h('button', { type: 'button', 'aria-label': `${w.lines.pick(l.line)}. ${w.lines.middle} ${f.signed(l.median)}` }, lineBadge(l.line), range({ low: l.p10, high: l.p90, dot: l.median }, AXIS_FROM, AXIS_TO, l === latest), h('span', { class: 'gs-row-value' }, f.signed(l.median)));
      button.addEventListener('click', () => choose(l.line));
      buttons.set(l.line, button);
      return h('li', null, button);
    }));
    choose(chosenLine !== null && buttons.has(chosenLine) ? chosenLine : latest.line);
    return [heading('linije', w.lines.h(latest.line)), paragraph(w.lines.p(f.percent(latest.late))),
      h('div', { class: 'gs-pair gs-pair-lines' }, figure(w.lines.figure, h('div', { class: 'gs-scale', 'aria-hidden': 'true' }, ...[-300, 0, 300].map((at) => { const tick = h('span', null, at === 0 ? w.late.timetable : f.signed(at)); tick.style.insetInlineStart = `${(100 * (at - AXIS_FROM)) / (AXIS_TO - AXIS_FROM)}%`; return tick; })), list, numbers(w.numbers, w.lines.figure, [w.lines.line, w.lines.middle, w.lines.spread, w.lines.late, w.lines.seen],
        page.lines.map((l) => [l.line, f.signed(l.median), `${f.signed(l.p10)} … ${f.signed(l.p90)}`, f.percent(l.late), f.n(l.seen)]))), detail)];
  },
};

let query = '';
const stops: Part = {
  id: 'stajalista', nav: 'stajalista',
  draw({ page, stops: known }, w, f, o) {
    const measured = page.stops.filter((s) => known.has(s.id));
    if (!measured.length) return null;
    const groups = new Map<string, PageStop[]>();
    for (const stop of measured) { const name = known.get(stop.id)!.name; groups.set(name, [...groups.get(name) ?? [], stop]); }
    const busiest = [...groups].sort((a, b) => b[1].reduce((n, s) => n + s.seen, 0) - a[1].reduce((n, s) => n + s.seen, 0)).slice(0, 4).map(([name]) => name);
    const results = h('div', { class: 'gs-stops' }), status = h('p', { class: 'visually-hidden', role: 'status' }), input = h('input', { type: 'search', id: 'gs-stop', autocomplete: 'off', spellcheck: 'false', value: query });
    let towards = new Map<string, Direction>();
    const card = (stop: PageStop): HTMLElement => {
      const { id, routes } = known.get(stop.id)!, to = towards.get(id);
      return h('li', null, h('p', { class: 'gs-platform' }, h('strong', null, to ? w.stops.towards(to.next) : w.stops.platform(id.split('_')[1] ?? id)), h('span', { class: 'gs-badges' }, ...routes.filter((r) => page.lines.some((l) => l.line === r)).map((r) => lineBadge(r, 'xs')))),
        to ? h('p', { class: 'gs-note' }, w.stops.ends(to.ends.join(', '))) : null,
        h('p', null, w.stops.seen(f, stop.seen, stop.timetabled)), stop.median === undefined ? null : h('p', null, w.stops.late(f, stop.median, stop.p10!, stop.p90!)), stop.dwell ? h('p', null, w.stops.dwell(...stop.dwell)) : null);
    };
    const search = (): void => {
      query = input.value;
      const wanted = plain(query.trim());
      if (!wanted) {
        status.textContent = '';
        results.replaceChildren(h('p', { class: 'gs-suggest' }, ...busiest.map((name) => { const b = h('button', { type: 'button', class: 'gs-chip' }, name); b.addEventListener('click', () => { input.value = name; search(); input.focus(); }); return b; })));
        return;
      }
      const found = [...groups].filter(([name]) => plain(name).includes(wanted)).sort(([a], [b]) => plain(a).indexOf(wanted) - plain(b).indexOf(wanted) || a.localeCompare(b, 'hr')).slice(0, 4);
      status.textContent = w.stops.results(found.length);
      results.replaceChildren(...(found.length ? found.map(([name, platforms]) => h('section', { class: 'gs-stop' }, h('h3', null, name), h('ul', null, ...platforms.map(card)))) : [h('p', { class: 'gs-note' }, w.stops.none)]));
    };
    input.addEventListener('input', search);
    search();
    if (!o.lightweight) void directions().then((names) => { towards = names; if (query) search(); }).catch(() => undefined);
    return [heading('stajalista', w.stops.h), h('div', { class: 'gs-search' }, h('label', { for: 'gs-stop' }, w.stops.p), input), status, results];
  },
};

const accuracy: Part = {
  id: 'pogreska',
  draw({ page }, w, f) {
    const lead = page.accuracy.find((a) => a.seconds === 30) ?? page.accuracy[0];
    if (!lead) return null;
    return [heading('pogreska', w.accuracy.h(f, lead.within50, 50, lead.seconds)), paragraph(w.accuracy.p),
      figure(w.accuracy.figure, h('div', { class: 'gs-scroll' }, h('table', { class: 'gs-accuracy' }, h('thead', null, h('tr', null, h('td'), ...[25, 50, 100].map((m) => h('th', { scope: 'col' }, w.accuracy.within(m))))),
        h('tbody', null, ...page.accuracy.map((a) => h('tr', null, h('th', { scope: 'row' }, w.accuracy.after(a.seconds)), ...[a.within25, a.within50, a.within100].map((share) => h('td', null, h('span', null, f.percent(share)), range({ low: 0, high: share }, 0, 1, true)))))))))];
  },
};

const self: Part = {
  id: 'sam',
  draw({ page, now }, w, f) {
    const whole = page.days.filter((d) => d.complete).length, e = page.engine;
    const fact = (value: string, name: string, per: string | null): HTMLElement => h('div', null, h('dt', null, name, per ? h('small', null, ` ${per}`) : null), h('dd', null, value));
    const main = now?.sources.filter((s) => !s.id.includes('/')) ?? [];
    return [heading('sam', w.self.h), paragraph(w.self.p),
      e ? h('dl', { class: 'gs-facts' }, fact(f.n(e.requests), w.self.requests, w.self.perDay), fact(f.n(e.frames), w.self.frames, w.self.perDay), e.sources[1] ? fact(f.percent(e.sources[0] / e.sources[1]), w.self.sources, null) : null) : null,
      now?.timetable ? paragraph(w.self.timetable(f, String(Number(now.timetable.version)), f.day(now.timetable.publishedAt.slice(0, 10)), f.day(now.timetable.validUntil.slice(0, 10)))) : null,
      figure(w.self.days, h('ol', { class: 'gs-days' }, ...page.days.map((d) => h('li', { 'data-whole': String(d.complete), title: `${f.day(d.day)}: ${d.complete ? w.self.whole : w.self.broken}` }, h('span', { class: 'visually-hidden' }, `${f.day(d.day)}: ${d.complete ? w.self.whole : w.self.broken}`)))),
        h('p', { class: 'gs-note' }, w.self.daysNote(whole, page.days.length))),
      now && main.length ? h('details', { class: 'gs-numbers' }, h('summary', null, `${w.self.sourcesHead} (${main.length})`), h('p', { class: 'gs-note' }, w.self.at(f.time(now.at))),
        h('ul', { class: 'gs-sources' }, ...main.map((s) => h('li', { 'data-live': String(s.live) }, h('span', null, w.self.names[s.id] ?? s.id), h('span', { class: 'gs-note' }, s.live && s.at ? w.self.read(f.time(s.at)) : w.self.silent))))) : null].filter((node) => node !== null);
  },
};

const data: Part = {
  id: 'podaci',
  draw({ page }, w, f) {
    const whole = page.days.filter((d) => d.complete), last = whole.at(-1), all = whole.reduce((n, d) => n + d.timetabled, 0), seen = whole.reduce((n, d) => n + d.seen, 0);
    return [heading('podaci', w.data.h),
      h('ul', { class: 'gs-links' }, ...w.data.files.map(([name, url]) => h('li', null, h('a', { href: url }, name), h('code', null, url))),
        last ? h('li', null, h('span', null, w.data.fileNote), h('a', { href: `/api/statistika/dan/${last.day}` }, h('code', null, `/api/statistika/dan/${last.day}`))) : null,
        h('li', null, h('a', { href: 'https://github.com/matijarma/vidikovac', rel: 'noopener noreferrer' }, w.data.code), h('span', null, w.data.codeText)),
        h('li', null, h('a', { href: '/o-aplikaciji/' }, w.data.author), h('span', null, w.data.authorText))),
      page.window && all ? h('details', { class: 'gs-numbers' }, h('summary', null, w.data.method), h('dl', { class: 'gs-method' }, ...w.data.notes(f, 1 - seen / all, page.window.days, f.day(page.window.from), f.day(page.window.to)).flatMap(([name, text]) => [h('dt', null, name), h('dd', null, text)]))) : null].filter((node) => node !== null);
  },
};

export function startPage(root: HTMLElement, o: PageOptions): void {
  const live = createLive(o), part = (id: string): HTMLElement => root.querySelector<HTMLElement>(`#${id}`)!;
  let lang = o.lang, loaded: Loaded | null = null, failed = false;

  function paint(): void {
    const w = WORDS[lang], f = formatOf(lang), text = (selector: string, value: string): void => { for (const e of document.querySelectorAll(selector)) e.textContent = value; };
    document.documentElement.lang = lang;
    document.title = w.title;
    live.speak(w, f);
    text('.skip-link', w.skip);
    text('[data-gs=h]', w.hero.h);
    text('[data-gs=open]', w.hero.open);
    text('[data-gs=how]', w.how);
    const toggle = document.querySelector<HTMLButtonElement>('[data-gs=lang]')!;
    toggle.textContent = w.other;
    toggle.lang = lang === 'hr' ? 'en' : 'hr';
    text('[data-gs=lead]', loaded ? w.hero.lead(f.day(loaded.page.ever.since), f.round(loaded.page.ever.seen)) : failed ? w.missing : w.loading);
    const again = document.querySelector<HTMLButtonElement>('[data-gs=again]')!;
    again.textContent = w.retry;
    again.hidden = !failed;
    const drawn = new Set<string>();
    if (loaded) for (const { id, draw } of [late, cross, rhythm, lines, stops, accuracy, self, data]) {
      const content = draw(loaded, w, f, { ...o, lang });
      part(id).hidden = content === null;
      if (content) { part(id).replaceChildren(...content); drawn.add(id); }
    }
    const signal = part('signal');
    signal.hidden = o.lightweight;
    if (!o.lightweight) signal.replaceChildren(heading('signal', w.signal.h), paragraph(w.signal.lead), live.demo);
    const nav = document.querySelector<HTMLElement>('[data-gs=nav]')!;
    nav.setAttribute('aria-label', w.navLabel);
    nav.replaceChildren(...[late, cross, rhythm, lines, stops].flatMap(({ id, nav: name }) => (name && drawn.has(id) ? [h('a', { href: `#${id}` }, w.nav[name])] : [])), h('a', { href: '#kako' }, w.nav.kako));
  }
  async function load(): Promise<void> {
    failed = false;
    paint();
    try {
      const [page, now, crossings, stopList] = await Promise.all([get<PageFacts>('/api/statistika'), get<NowFacts>('/api/statistika/sada').catch(() => null),
        get<{ crossings: Crossing[] }>('/data/zet-crossings.json'), get<Stop[]>('/data/stops.json')]);
      if (page.version !== 1) throw new Error('page version');
      loaded = { page, now, crossings: new Map(crossings.crossings.map((c) => [c.id, c])), stops: new Map(stopList.map((s) => [s.id, s])) };
    } catch (error) { failed = true; console.error('[statistika]', error); }
    paint();
    // The sections came after the address was read.
    if (loaded && location.hash) document.getElementById(location.hash.slice(1))?.scrollIntoView();
  }
  part('sada').querySelector('[data-gs=counts]')!.replaceWith(live.counts);
  part('sada').append(live.map);
  document.querySelector('[data-gs=lang]')!.addEventListener('click', () => { lang = lang === 'hr' ? 'en' : 'hr'; o.onLang(lang); paint(); });
  document.querySelector('[data-gs=again]')!.addEventListener('click', () => void load());
  void load();
}
