// How the app works and how it is doing: the path of the data, its own errors, what it learns and corrects, the
// watching, the sources, the upkeep, the visits and the code.
import type { AppFacts } from '../../../shared/stats/app-facts';
import { FREE_LIMITS } from '../../../shared/free-plan-budget';
import type { UsageFacts } from '../../../shared/stats/usage-facts';
import { h } from './dom';
import { grid, spark } from './more-plots';
import { columns, figure, numbers, range } from './plots';
import { dayTicks, facts, heading, HOURS, note, paragraph, type Part } from './parts';

const GB = 1e9, FREE_GB = 10, FULL_HOUR = 360;
const mean = (values: readonly (number | null)[]): number => { const known = values.filter((v) => v !== null); return known.length ? known.reduce((a, b) => a + b, 0) / known.length : 0; };
const corrected = (app: AppFacts): number => Object.entries(app.corrections).reduce((n, [name, count]) => (name === 'order/established' || name === 'order/dropped' ? n : n + count), 0);

export const path: Part = {
  id: 'put', nav: ({ m }) => m.path.nav,
  draw({ page, app }, { m, f }) {
    const whole = page.days.filter((d) => d.complete);
    if (!app?.zet.asked.some((v) => v !== null) || !whole.length) return null;
    const steps = m.path.steps(f, { asked: Math.round(mean(app.zet.asked)), frames: Math.round(mean(app.zet.frames)), corrected: corrected(app), seen: Math.round(mean(whole.map((d) => d.seen))) });
    return [heading('put', m.path.h), paragraph(m.path.p), h('ol', { class: 'gs-flow' }, ...steps.map(([value, name, text]) => h('li', null, h('strong', null, value), h('span', null, name), h('p', null, text))))];
  },
};

export const precision: Part = {
  id: 'pogreska', nav: ({ m }) => m.off.nav,
  draw({ app }, { m, w, f }) {
    const lead = app?.accuracy.find((a) => a.seconds === 30) ?? app?.accuracy[0];
    if (!app || !lead) return null;
    const t = m.off, trend = lead.days;
    return [heading('pogreska', t.h(f, Math.round(lead.mean), lead.seconds)), paragraph(t.p(f, lead.ahead, lead.behind)),
      h('div', { class: 'gs-pair' },
        figure(t.figure, h('div', { class: 'gs-scroll', tabindex: 0, role: 'region', 'aria-label': t.figure }, h('table', { class: 'gs-accuracy' }, h('thead', null, h('tr', null, h('td'), h('th', { scope: 'col' }, t.mean), ...[25, 50, 100].map((metres) => h('th', { scope: 'col' }, t.within(metres))))),
          h('tbody', null, ...app.accuracy.map((a) => h('tr', null, h('th', { scope: 'row' }, t.after(a.seconds)), h('td', null, h('span', null, `${f.n(Math.round(a.mean))} m`)), ...[a.within25, a.within50, a.within100].map((share) => h('td', null, h('span', null, f.percent(share)), range({ low: 0, high: share }, 0, 1, true)))))))),
          note(t.graded(f, app.accuracy.reduce((n, a) => n + a.graded, 0)))),
        trend.every((v) => v === null) ? null : figure(t.trend(lead.seconds), columns({ label: t.trend(lead.seconds), height: 190, min: 0, ticks: dayTicks(app.days, f), columns: app.days.map((day, i) => ({ label: day, value: trend[i], tone: 'early', readout: [trend[i] === null ? w.broken : `${f.n(trend[i]!)} m`, f.day(day)] })) }),
          numbers(w.numbers, t.trend(lead.seconds), [w.lines.day, t.mean], app.days.map((day, i) => [f.day(day), trend[i] === null ? '–' : `${f.n(trend[i]!)} m`]))))];
  },
};

export const learning: Part = {
  id: 'ucenje', nav: ({ m }) => m.learn.nav,
  draw({ app, model }, { m, f }) {
    const known = Object.entries(app?.corrections ?? {}).filter(([name, count]) => m.learn.names[name] && count > 0).sort((a, b) => b[1] - a[1]);
    if (!known.length && !model) return null;
    const most = known[0]?.[1] ?? 1;
    return [heading('ucenje', m.learn.h), paragraph(m.learn.p),
      ...(model ? [facts([[f.round(model.learned.passages), m.learn.stretches], [f.round(model.learned.stands), m.learn.stands], [f.round(model.learned.crossingPasses), m.learn.crossings]])] : []),
      ...(known.length ? [figure(m.learn.corrections, h('ul', { class: 'gs-corrections' }, ...known.map(([name, count]) => h('li', null, h('h4', null, m.learn.names[name][0]), h('span', { class: 'gs-row-value' }, `${f.n(count)} ${m.learn.perDay}`), range({ low: 0, high: count }, 0, most), h('p', null, m.learn.names[name][1])))))] : [])];
  },
};

export const watching: Part = {
  id: 'pracenje', nav: ({ m }) => m.watch.nav,
  draw({ app }, { m, w, f }) {
    if (!app) return null;
    const t = m.watch, asked = mean(app.zet.asked), all = app.zet.asked.reduce<number>((n, v) => n + (v ?? 0), 0), lost = app.zet.failed.reduce<number>((n, v) => n + (v ?? 0), 0);
    if (!all) return null;
    // Before the first counted day nothing was counted, which is not a gap.
    const first = Math.max(app.hours.findIndex((h) => h !== null), app.days.length - 35), shown = app.days.slice(first);
    return [heading('pracenje', t.h(f, 1 - lost / all)), paragraph(t.p(f, Math.round(asked / 100) * 100)),
      figure(t.figure, grid({ label: `${t.figure}. ${t.h(f, 1 - lost / all)}`, rowHeight: 13, gutter: 44, nameEvery: 7, ticks: new Map([0, 6, 12, 18].map((hour) => [hour, f.hour(hour)])),
        rows: shown.map((day, i) => ({ name: f.shortDay(day), cells: Array.from({ length: 24 }, (_, hour) => { const n = app.hours[first + i]?.[hour]; return n ? { tone: 'early' as const, weight: 0.15 + (0.85 * n) / FULL_HOUR, readout: [t.frames(f, n), `${f.day(day)}, ${f.hour(hour)}`] as [string, string] } : null; }) })) }),
        numbers(t.daily, t.daily, [w.lines.day, t.asked, t.newer, t.failed], [...app.days.keys()].slice(first).reverse().map((i) => [f.day(app.days[i]), ...[app.zet.asked[i], app.zet.frames[i], app.zet.failed[i]].map((v) => (v === null ? '–' : f.n(v)))])))];
  },
};

export const sources: Part = {
  id: 'izvori', nav: ({ m }) => m.sources.nav,
  draw({ app, now }, { m, f }) {
    const t = m.sources, main = now?.sources.filter((s) => !s.id.includes('/')) ?? [], counted = new Map(app?.sources.map((s) => [s.id, s]));
    if (!main.length) return null;
    const live = main.filter((s) => s.live).length;
    return [heading('izvori', t.h(live, main.length)), paragraph(t.p),
      h('ul', { class: 'gs-sources' }, ...[...main].sort((a, b) => Number(a.live) - Number(b.live) || (counted.get(b.id)?.asked ?? 0) - (counted.get(a.id)?.asked ?? 0)).map((s) => {
        const c = counted.get(s.id), name = t.names[s.id] ?? s.id;
        return h('li', { 'data-live': String(s.live) }, h('h4', null, name), c?.days.some((v) => v !== null) ? spark(t.spark(name), c.days.slice(-21)) : null, h('p', null, s.live && s.at ? t.read(f.time(s.at)) : t.silent), c ? h('p', null, `${t.asked(f, c.asked)}, ${t.ok(f.percent(Math.floor(c.ok * 100) / 100))}`) : null);
      }))];
  },
};

export const upkeep: Part = {
  id: 'sam', nav: ({ m }) => m.self.nav,
  draw({ page, now }, { m, w, f }) {
    const t = m.self, c = now?.checks, main = now?.sources.filter((s) => !s.id.includes('/')) ?? [];
    const checks = !now || !c ? [] : [c.liveAge === null ? null : t.live(f, c.liveAge), c.trips ? t.trips(f, c.trips.total, c.trips.unknown) : null, now.timetable ? t.until(f.day(now.timetable.validUntil.slice(0, 10))) : null,
      main.length ? t.sources(main.filter((s) => s.live).length, main.length) : null, c.dayLimit ? t.dbFull : t.db, c.problems.length ? t.problems(c.problems.length) : t.fine].filter((text) => text !== null);
    const renewed = now?.renewals ?? [], whole = page.days.filter((d) => d.complete).length;
    return [heading('sam', t.h), paragraph(t.p),
      h('div', { class: 'gs-pair' },
        h('div', { class: 'gs-stack' }, checks.length ? figure(t.checks, h('ul', { class: 'gs-checks' }, ...checks.map((text) => h('li', null, text))), note(t.at(f.time(now!.at)))) : null,
          c?.stored ? figure(t.storedName, h('p', { class: 'gs-big' }, t.stored(f.n(Math.round(c.stored / GB * 10) / 10), f.n(FREE_GB))), range({ low: 0, high: c.stored / GB }, 0, FREE_GB, true)) : null),
        h('div', { class: 'gs-stack' }, renewed.length ? figure(t.renewals, h('ol', { class: 'gs-renewals' }, ...renewed.slice(-8).map((r) => h('li', null, h('strong', null, t.version(String(Number(r.version)))), h('span', null, f.day(r.at.slice(0, 10)))))), note(t.renewalNote)) : now?.timetable ? paragraph(w.self.timetable(f, String(Number(now.timetable.version)), f.day(now.timetable.publishedAt.slice(0, 10)), f.day(now.timetable.validUntil.slice(0, 10)))) : null,
          figure(t.days, h('ol', { class: 'gs-days' }, ...page.days.map((d) => { const text = `${f.day(d.day)}: ${d.complete ? w.self.whole : w.self.broken}`; return h('li', { 'data-whole': String(d.complete), title: text }, h('span', { class: 'visually-hidden' }, text)); })), note(w.self.daysNote(whole, page.days.length)))))];
  },
};

export const visits: Part = {
  id: 'otvaranja', nav: ({ m }) => m.visits.nav,
  draw({ app, page }, { m, w, f }) {
    if (!app) return null;
    const t = m.visits, v = app.openings, known = v.days.filter((d) => d !== null), total = known.reduce((n, [opened]) => n + opened, 0), from = app.days.findIndex((d) => d >= v.since);
    const yesterday = new Date(Date.parse(`${v.since}T12:00:00Z`) - 86_400_000).toISOString().slice(0, 10), earlier = v.before === null ? null : paragraph(t.before(f.day(page.ever.since), f.day(yesterday), f.n(v.before)));
    if (from < 0 || !known.length) return [heading('otvaranja', t.none(f.day(v.since))), paragraph(t.p(f.day(v.since))), ...(earlier ? [earlier] : [])];
    const shown = app.days.slice(from), rows = v.days.slice(from), busiest = Math.max(...v.hours), most = Math.max(1, ...v.pages.map((p) => p.opened));
    return [heading('otvaranja', t.h(f, total)), paragraph(t.p(f.day(v.since))), ...(earlier ? [earlier] : []),
      h('div', { class: 'gs-pair' },
        h('div', { class: 'gs-stack' },
          figure(t.days, columns({ label: t.days, height: 170, min: 0, max: Math.max(4, ...known.map((d) => d[0])), ticks: dayTicks(shown, f), columns: shown.map((day, i) => ({ label: day, value: rows[i]?.[0] ?? null, tone: 'early', readout: [`${f.n(rows[i]?.[0] ?? 0)} ${t.opened}`, f.day(day)] })) }),
            numbers(w.numbers, t.days, [w.lines.day, t.opened, t.used], shown.map((day, i) => [f.day(day), rows[i] ? f.n(rows[i]![0]) : '–', rows[i] ? f.n(rows[i]![1]) : '–']))),
          figure(t.hours, columns({ label: t.hours, height: 130, min: 0, max: Math.max(4, busiest), ticks: new Map([0, 4, 8, 12, 16, 20].map((i) => [i, f.hour(HOURS[i])])), columns: HOURS.map((hour) => ({ label: f.hour(hour), value: v.hours[hour], tone: v.hours[hour] === busiest ? 'early' : 'even', readout: [`${f.n(v.hours[hour])} ${t.opened}`, f.hour(hour)] })) }))),
        figure(t.pages, h('ol', { class: 'gs-rows' }, ...v.pages.map((p) => h('li', null, h('span', { class: 'gs-row-name' }, t.names[p.id] ?? p.id), h('span', { class: 'gs-row-value' }, `${f.n(p.opened)}, ${t.used} ${f.n(p.used)}`), range({ low: 0, high: p.opened }, 0, most, true))))))];
  },
};

const MB = 1e6;
const size = (bytes: number, n: (v: number) => string): string => (bytes >= GB ? `${n(bytes / GB)} GB` : `${n(Math.round(bytes / MB))} MB`);
export const traffic: Part = {
  id: 'promet', nav: ({ m }) => m.traffic.nav,
  draw({ app }, { m, w, f }) {
    const t = m.traffic, c = app?.traffic, days = c?.requests.filter((v) => v !== null).length ?? 0;
    if (!app || !c || !days) return null;
    const from = c.requests.findIndex((v) => v !== null), shown = app.days.slice(from), requests = c.requests.slice(from), sum = (list: (number | null)[]): number => list.reduce<number>((n, v) => n + (v ?? 0), 0), all = sum(c.requests), names = new Intl.DisplayNames([document.documentElement.lang], { type: 'region' });
    const top = c.countries.filter(([id]) => id !== 'XX').slice(0, 9), rest = all - top.reduce((n, [, v]) => n + v, 0), rows: [string, number][] = [...top.map(([id, n]): [string, number] => [names.of(id) ?? id, n]), ...(rest > 0 ? [[t.others, rest] as [string, number]] : [])];
    return [heading('promet', t.h(f, all, days)), paragraph(t.p), facts([[f.n(sum(c.visits)), t.visits], [size(sum(c.bytes), f.n), t.bytes]]),
      h('div', { class: 'gs-pair' },
        figure(t.days, columns({ label: t.days, height: 190, min: 0, ticks: dayTicks(shown, f), columns: shown.map((day, i) => ({ label: day, value: requests[i], tone: 'early', readout: [`${f.n(requests[i] ?? 0)} ${t.requests}`, f.day(day)] })) }), c.cpuMs ? note(t.cpu(f, ...c.cpuMs)) : null,
          numbers(w.numbers, t.days, [t.day, t.requests, t.visits, t.bytes], shown.map((day, i) => [f.day(day), ...[requests[i], c.visits[from + i]].map((v) => (v === null ? '–' : f.n(v))), c.bytes[from + i] === null ? '–' : size(c.bytes[from + i]!, f.n)]))),
        figure(t.countries, h('ol', { class: 'gs-rows' }, ...rows.map(([name, n], i) => h('li', null, h('span', { class: 'gs-row-name' }, name), h('span', { class: 'gs-row-value' }, f.n(n)), range({ low: 0, high: n }, 0, Math.max(...rows.map((r) => r[1])), i === 0))))))];
  },
};

const DAILY: Record<keyof UsageFacts['used'], number> = { workerRequests: FREE_LIMITS.workerRequests, doRequests: FREE_LIMITS.doRequests, doGbSeconds: FREE_LIMITS.doGbSeconds, rowsRead: FREE_LIMITS.rowsRead, rowsWritten: FREE_LIMITS.rowsWritten,
  r2Writes: FREE_LIMITS.r2ClassAPerMonth / 30, r2Reads: FREE_LIMITS.r2ClassBPerMonth / 30 };
export const limits: Part = {
  id: 'granice', nav: ({ m }) => m.limits.nav,
  draw({ app, now }, { m, w, f }) {
    const used = app?.traffic?.used ?? [], known = used.filter((u) => u !== null), t = m.limits;
    if (!app || !known.length) return null;
    const rows = (Object.keys(DAILY) as (keyof UsageFacts['used'])[]).map((id) => ({ id, usual: mean(known.map((u) => u[id])) / DAILY[id], most: Math.max(...known.map((u) => u[id])) / DAILY[id], amount: Math.round(mean(known.map((u) => u[id]))) })).sort((a, b) => b.usual - a.usual);
    const from = used.findIndex((u) => u !== null), shown = app.days.slice(from), read = used.slice(from).map((u) => u?.rowsRead ?? null), high = rows[0].usual;
    const stored = now?.checks?.stored;
    return [heading('granice', t.h(f.percent(Math.max(0.01, high)))), paragraph(t.p), facts([['0 €', t.cost], ...(stored ? [[`${f.n(Math.round(stored / GB * 10) / 10)} GB`, t.stored] as [string, string]] : [])]),
      h('div', { class: 'gs-pair' },
        h('ul', { class: 'gs-rows' }, ...rows.map((r) => h('li', null, h('span', { class: 'gs-row-name' }, t.names[r.id]), h('span', { class: 'gs-row-value' }, t.of(f.n(r.amount), f.n(Math.round(DAILY[r.id])))), range({ low: 0, high: Math.max(0.004, r.usual), dot: r.most }, 0, 1, true)))),
        figure(t.trend, columns({ label: t.trend, height: 190, min: 0, max: Math.max(FREE_LIMITS.rowsRead, ...read.map((v) => v ?? 0)), lines: [[FREE_LIMITS.rowsRead, f.n(FREE_LIMITS.rowsRead)]], ticks: dayTicks(shown, f), columns: shown.map((day, i) => ({ label: day, value: read[i], tone: (read[i] ?? 0) >= FREE_LIMITS.rowsRead * 0.8 ? 'late' : 'early', readout: [f.n(read[i] ?? 0), f.day(day)] })) }),
          numbers(w.numbers, t.trend, [t.day, t.names.rowsRead], shown.map((day, i) => [f.day(day), read[i] === null ? '–' : f.n(read[i]!)]))))];
  },
};

export const code: Part = {
  id: 'repozitorij', nav: ({ m }) => m.code.nav,
  draw({ code: c }, { m, w, f }) {
    if (!c) return null;
    const t = m.code, total = Object.values(c.lines).reduce((a, b) => a + b, 0), parts = Object.entries(c.lines).sort((a, b) => b[1] - a[1]), weeks = c.history?.weeks ?? [];
    return [heading('repozitorij', c.history ? t.h(f, c.history.commits, f.day(c.history.since)) : t.hShort), paragraph(t.p), facts([[f.n(total), t.lines], [f.n(c.files), t.files(f, c.files).replace(/^[\d.,\s]+/, '')]]),
      h('div', { class: 'gs-pair' },
        weeks.length ? figure(t.weeks, columns({ label: t.weeks, height: 190, min: 0, ticks: dayTicks(weeks.map(([day]) => day), f), columns: weeks.map(([day, n]) => ({ label: day, value: n, tone: 'early', readout: [`${f.n(n)} ${t.changes}`, t.week(f.day(day))] })) }),
          numbers(w.numbers, t.weeks, [t.weeks, t.changes], weeks.map(([day, n]) => [t.week(f.day(day)), f.n(n)]))) : null,
        figure(t.lines, h('ol', { class: 'gs-rows' }, ...parts.map(([id, n]) => h('li', null, h('span', { class: 'gs-row-name' }, t.parts[id] ?? id), h('span', { class: 'gs-row-value' }, f.n(n)), range({ low: 0, high: n }, 0, parts[0][1], id === 'tests')))), note(t.tests(f.percent((c.lines.tests ?? 0) / total)))))];
  },
};
