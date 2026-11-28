import { describe, expect, it } from 'vitest';
import { observationOf, summarizeRows, type MetricsDailyRow, type MetricsSummary } from '../../worker/metrics-rows';
import { parseTransitHealth } from '../../worker/stats/ops';
import { DEFAULT_DAYS, MAX_DAYS, renderStatsPage, type StatsView } from '../../worker/stats/page';

const row = (day: string, hour: number, event: string, dim1: string, dim2: string, count: number): MetricsDailyRow => ({
  day,
  hour,
  event,
  dim1,
  dim2,
  count,
});

const ROWS: MetricsDailyRow[] = [
  row('2026-09-10', 10, 'session_start', 'kiosk', 'donji-grad', 23),
  row('2026-09-10', 10, 'session_start', 'phone', '', 3),
  row('2026-09-10', 10, 'session_end', 'expired', '10m', 20),
  row('2026-09-10', 10, 'session_end', 'left', '<1m', 6),
  row('2026-09-10', 11, 'scan_fail', 'code-expired', '', 2),
  row('2026-09-10', 12, 'hitno_view', 'page', '', 12),
  row('2026-09-10', 12, 'kiosk_online', 'donji-grad', '', 1),
  row('2026-09-10', 12, 'source_fetch', 'zet-rt', 'ok', 118),
  row('2026-09-10', 12, 'source_fetch', 'zet-rt', 'stale', 2),
  row('2026-09-10', 13, 'panel_open', 'u-pokretu', 'kiosk', 9),
  row('2026-09-10', 13, 'export', 'sigurnost', 'ics', 4),
  row('2026-09-10', 13, 'over_cap', '', '', 1),
  row('2026-09-11', 9, 'session_start', 'kiosk', 'donji-grad', 5),
  row('2026-09-11', 9, 'twin_tick', 'ok', 'warm', 800),
  row('2026-09-11', 9, 'twin_tick', 'unchanged', 'warm', 60),
  row('2026-09-11', 9, 'twin_tick', 'error', 'cold', 3),
  row('2026-09-11', 10, 'static_watch', 'newer', '', 2),
  row('2026-09-11', 10, 'static_watch', 'current', '', 21),
  row('2026-09-11', 11, 'twin_hindsight', '30s', 'lt25', 80),
  row('2026-09-11', 11, 'twin_hindsight', '30s', 'lt50', 15),
  row('2026-09-11', 11, 'twin_hindsight', '30s', 'lt100', 4),
  row('2026-09-11', 11, 'twin_hindsight', '30s', 'ge200', 1),
  row('2026-09-11', 11, 'twin_hindsight_sign', '30s', 'ahead_ge50', 12),
  row('2026-09-11', 11, 'twin_hindsight_sign', '30s', 'within50', 80),
  row('2026-09-11', 11, 'twin_hindsight_sign', '30s', 'behind_ge50', 8),
];

/** A view over raw rows, through the reference summary (what MetricsDO.summary returns for them). */
function viewOf(rows: readonly MetricsDailyRow[], since = '2026-09-05', today = '2026-09-11', days = 7, hour = 14): StatsView {
  return { days, since, today, hour, summary: summarizeRows(rows, since, today) };
}

const VIEW = viewOf(ROWS);

describe('renderStatsPage', () => {
  const html = renderStatsPage(VIEW);

  it('is Croatian, zero-JS, self-contained HTML', () => {
    expect(html).toContain('<html lang="hr">');
    expect(html).toContain('<title>Kaj ima? · Stanje i statistika</title>');
    expect(html).not.toContain('<script');
    expect(html).not.toContain('<link');
    expect(html).not.toMatch(/url\(\s*['"]?https?:/);
  });

  it('shows RAW counts, never rounded or folded, and no identifier column', () => {
    // 28 = kiosk/donji-grad session_start summed across both days (23 on 09-10, 5 on 09-11):
    // matrixTable pivots the whole window, not per day, so this is the raw total, not a rounding artefact.
    expect(html).toContain('>28<');
    expect(html).toContain('>3<');
    expect(html).toContain('>2<');
    expect(html).not.toContain('ostalo');
    for (const forbidden of ['IP', 'user-agent', 'roomId', 'beaconId', 'cookie']) {
      expect(html).not.toContain(forbidden);
    }
  });

  it('leads with the system status, then states the window; the old mixed vitals strip is gone', () => {
    expect(html.indexOf('<h2 id="stanje">Stanje sustava</h2>')).toBeGreaterThan(-1);
    expect(html.indexOf('<h2 id="stanje">')).toBeLessThan(html.indexOf('class="lede coverage"'));
    expect(html.indexOf('class="lede coverage"')).toBeLessThan(html.indexOf('<table'));
    expect(html).not.toContain('class="vitals"');
    expect(html).not.toContain('Dohvati izvora u redu'); // a cache-outcome share that read like upstream health
    expect(html).not.toContain('Blizanac u redu'); // a share of ticks that hid thousands of failed fetches
    // The three kinds of use, each with its own unit, in its own section.
    expect(html).toContain('U razdoblju: 31 sesija (26 završenih), 2 neuspjela skena'); // 23 + 3 + 5 session_start
    expect(html).toContain('Zahtjevi /hitno u razdoblju: 12');
    expect(html).toContain('U razdoblju: 0 kvalificiranih otvaranja');
  });

  it('breaks sessions down by screen type and district, and sources by status', () => {
    expect(html).toMatch(/Sesije po vrsti prostora i četvrti[\s\S]*?<th scope="row">kiosk<\/th>[\s\S]*?>28</);
    expect(html).toMatch(/Izvori[\s\S]*?<th scope="row">zet-rt<\/th>[\s\S]*?>118<[\s\S]*?>2</);
    expect(html).toContain('Preko kapaciteta');
  });

  it('keeps legacy and filtered-v2 safety request counts distinguishable without rewriting history', () => {
    const rows = [
      row('2026-09-10', 12, 'hitno_view', 'page', '', 17),
      row('2026-09-11', 12, 'hitno_view', 'page', 'filtered-v2', 13),
    ];
    const page = renderStatsPage(viewOf(rows));
    expect(page).toContain('17 stara metoda; 13 filtered-v2');
    expect(page).toContain('stara metoda: neklasificirano');
    expect(page).toContain('filtered-v2: filtrirani GET dokumenti');
    expect(page).toContain('stari zapisi nisu naknadno filtrirani');
    expect(rows[0].dim2).toBe('');
  });

  it('renders every day of the window, newest first; a day with no stored row is unavailable, never zero', () => {
    const dayTable = html.slice(html.indexOf('<h2 id="po-danu">Uporaba po danu</h2>'));
    expect(dayTable.indexOf('2026-09-11')).toBeLessThan(dayTable.indexOf('2026-09-10'));
    expect(dayTable).toContain('2026-09-05');
    // 09-05..09-09 come before the first stored row of the window: one spanning cell, no numbers.
    expect(dayTable).toMatch(/<th scope="row"><span class="nw">2026-09-07<\/span><\/th><td class="dim" colspan="10">nedostupno: prije prvog spremljenog retka u razdoblju<\/td>/);
    expect(dayTable).not.toMatch(/<th scope="row"><span class="nw">2026-09-07<\/span><\/th><td class="num/);
    expect(dayTable).not.toContain('stvarna nula');
  });

  it('says "0 recorded" only on a day that has stored rows, and marks today as still counting', () => {
    const dayTable = html.slice(html.indexOf('<h2 id="po-danu">Uporaba po danu</h2>'));
    // 09-11 (today) has rows but no session_end: a recorded 0, dimmed, beside its 5 sessions.
    expect(dayTable).toMatch(/<th scope="row"><span class="nw">2026-09-11<\/span> <span class="dim">\(u tijeku\)<\/span><\/th><td class="num">5<\/td><td class="num dim">0<\/td>/);
    expect(dayTable).toContain('0 zabilježenih događaja te vrste, a ne dokazanu nulu');
  });

  it('tells a gap after the first record from the time before it, and today without rows from both', () => {
    const rows = [row('2026-09-06', 9, 'hitno_view', 'page', '', 4), row('2026-09-09', 9, 'hitno_view', 'page', '', 2)];
    const page = renderStatsPage(viewOf(rows));
    const dayTable = page.slice(page.indexOf('<h2 id="po-danu">Uporaba po danu</h2>'));
    expect(dayTable).toMatch(/<th scope="row"><span class="nw">2026-09-05<\/span><\/th><td class="dim" colspan="10">nedostupno: prije prvog spremljenog retka u razdoblju</);
    expect(dayTable).toMatch(/<th scope="row"><span class="nw">2026-09-07<\/span><\/th><td class="dim" colspan="10">nedostupno: nema spremljenih redaka</);
    expect(dayTable).toMatch(/<th scope="row"><span class="nw">2026-09-10<\/span><\/th><td class="dim" colspan="10">nedostupno: nema spremljenih redaka</);
    expect(dayTable).toMatch(/<th scope="row"><span class="nw">2026-09-11<\/span> <span class="dim">\(u tijeku\)<\/span><\/th><td class="dim" colspan="10">nedostupno: danas još nema spremljenih redaka</);
    // The /hitno requests are the eighth column, after six session columns and screens.
    expect(dayTable).toMatch(/<th scope="row"><span class="nw">2026-09-09<\/span><\/th>(<td class="num dim">0<\/td>){7}<td class="num">2<\/td>/);
  });

  it('states the coverage before any number, as evidence of records and not of healthy collectors', () => {
    expect(html).toContain('Spremljeni retci postoje za 2 od 7 dana razdoblja, od 2026-09-10 do 2026-09-11 (25 satnih redaka).');
    expect(html).toContain('ne dokazuje da je svaki sakupljač radio');
    expect(html).toContain('Danas (2026-09-11) i tekući sat (14 h) još se broje.');
    expect(html.indexOf('class="lede coverage"')).toBeLessThan(html.indexOf('<h2 id="prikupljanje">'));
  });

  it('renders a 24-row hour table in Zagreb time, the current hour marked as still counting', () => {
    expect(html).toContain('Uporaba po satu (Europe/Zagreb)');
    expect(html).toMatch(/<th scope="row">10<\/th><td class="num">26<\/td>/); // 23 + 3 sessions at 10h
    expect(html).toMatch(/<th scope="row">23<\/th><td class="num dim">0<\/td>/);
    expect(html).toMatch(/<th scope="row">14 <span class="dim">\(u tijeku\)<\/span><\/th>/);
  });

  it('draws each table from its own part of the summary, never summing one into another', () => {
    // A summary whose three parts disagree on purpose: whichever part a table
    // reads is the only number it can show.
    const summary: MetricsSummary = {
      since: '2026-09-05',
      until: '2026-09-11',
      cells: [{ event: 'session_start', dim1: 'kiosk', dim2: 'trnje', count: 7 }],
      daily: [{ day: '2026-09-10', event: 'session_start', count: 11 }],
      hourly: [{ hour: 9, event: 'session_start', count: 13 }],
      coverage: { firstDay: '2026-09-10', lastDay: '2026-09-10', days: ['2026-09-10'], dayCount: 1, rowCount: 3 },
    };
    const page = renderStatsPage({ ...VIEW, summary });
    expect(page).toContain('U razdoblju: 7 sesija');
    expect(page).toMatch(/<th scope="row"><span class="nw">2026-09-10<\/span><\/th><td class="num">11<\/td>/);
    expect(page).toMatch(/<th scope="row">9<\/th><td class="num">13<\/td>/);
    // 7 + 11, 7 + 13, 11 + 13, 7 + 11 + 13: no total adds another part in.
    expect(page).not.toMatch(/U razdoblju: (18|20|24|31) sesij/);
  });

  it('links the three exports for the same window', () => {
    expect(html).toContain('href="/stats/export.csv?days=7"');
    expect(html).toContain('href="/stats/grad.csv?days=7"');
    expect(html).toContain('href="/stats/data.json?days=7"');
  });

  it('says once, plainly, when the window holds no stored row, without claiming nobody used it', () => {
    const empty = renderStatsPage(viewOf([]));
    expect(empty).toContain('Nema spremljenih brojača u ovom razdoblju');
    expect(empty).toContain('pa su brojevi nedostupni, a ne nula');
    expect(empty).toContain('To ne znači da nije bilo korištenja');
    expect(empty).not.toContain('nije zabilježen nijedan događaj');
    expect(empty).not.toContain('<table');
    expect(empty).toContain('/stats?days=90');
  });

  it('labels source fetches as cache and pipeline outcomes, not upstream health', () => {
    expect(html).toContain('kako ih bilježe predmemorija i cjevovod aplikacije');
    expect(html).toContain('To ne dokazuje zdravlje ZET-ova ni drugog izvornog poslužitelja');
    expect(html).toContain('<h2 id="izvori">Izvori grada (predmemorija)</h2>');
    // The real requests to ZET come first, in their own section, apart from the cache outcomes.
    expect(html.indexOf('<h2 id="prikupljanje">')).toBeLessThan(html.indexOf('<h2 id="izvori">'));
  });

  it('exports the window constants the route clamps against', () => {
    expect(DEFAULT_DAYS).toBe(90);
    expect(MAX_DAYS).toBe(365);
  });
});

// A7 (R-TE3, R-TE18): the twin's health on the operator page and the static-feed drift with its runbook.
describe('renderStatsPage: the twin', () => {
  it('tabulates ticks by outcome and start, and names the static-feed drift', () => {
    const html = renderStatsPage(VIEW);
    expect(html).toMatch(/Otkucaji blizanca po ishodu i startu[\s\S]*?<td class="num">863<\/td>/);
    expect(html).toContain('<h2 id="model">Model tramvaja</h2>');
    expect(html).toContain('>800<');
    expect(html).toContain('>unchanged<');
    expect(html).toContain('>cold<');
    expect(html).toContain('<em>overrides_unreadable</em>'); // every twin_tick dim the operator may meet is explained
    expect(html).toContain('2 od 23 provjera');
    expect(html).toContain('npm run build:network &amp;&amp; npm run build:trips');
    // Hindsight: the histogram and the percentiles stated against the bucket bounds (80 % under 25 m, 95 % under 50 m).
    expect(html).toContain('<details class="drill"><summary>Ocjena unatrag (naslijeđeno: tramvaji i autobusi zajedno)</summary>');
    expect(html).toContain('miješaju tramvaje i autobuse');
    expect(html).toContain('>lt25<');
    expect(html).toContain('30 s: p50 ispod 25 m, p95 ispod 50 m');
    // F7: the signed histogram beside it, and the share it shows (12 of 100 graded fixes ahead at 30 s).
    expect(html).toContain('Predznak greške plana po horizontu');
    expect(html).toContain('>ahead_ge50<');
    expect(html).toContain('30 s: 12,0 % ispred');
  });

  it('labels the hindsight as legacy mixed tram and bus data, not validated tram accuracy', () => {
    const html = renderStatsPage(VIEW);
    expect(html).toContain('Naslijeđena dijagnostika starog modela');
    expect(html).toContain('Podaci miješaju tramvaje i autobuse, a horizonte računaju prema vremenu zaglavlja feeda uz plan, a ne trenutku objave');
    expect(html).toContain('nije provjerena točnost procjene samo za tramvaje 30 s unaprijed');
    expect(html).toContain('Naslijeđena greška plana po horizontu (tramvaji i autobusi zajedno, vrijeme iz zaglavlja feeda)');
    expect(html).toContain('To nije provjera cilja kruga F');
    expect(html).not.toContain('Cilj kruga F na 30 s: 10 % ili manje.');
  });
});

// F11: the twin's two live tables on /stats. These are not counters -- they
// are what the planner is using right now -- so the page takes them beside
// the metric rows and renders nothing where the twin did not answer.
describe('the twin tables on /stats', () => {
  const view = viewOf(ROWS, '2026-09-10', '2026-09-12', DEFAULT_DAYS);

  it('renders the dwell table, the junction table and the planner interventions', () => {
    const html = renderStatsPage({
      ...viewOf(
        [...ROWS, row('2026-09-11', 11, 'twin_plan', 'floor', 'tram', 42), row('2026-09-11', 11, 'twin_plan', 'stand_fix', 'tram', 7)],
        '2026-09-10',
        '2026-09-12',
        DEFAULT_DAYS,
      ),
      twin: {
        at: 1_800_000_000,
        overrides: 2,
        overridesError: null,
        unmatched: [{ stop: 'Nepostojeće', route: null }],
        dwell: [
          {
            stopId: '275_1',
            name: 'Selska',
            defaultSec: 60,
            override: { defaultSec: 60, pin: true, route: null, reason: 'terminus' },
            p50: 41,
            pPlan: 58,
            samples: 24,
            recent: 9,
            lastSampleSec: 1_799_999_400,
            plannedSec: 60,
          },
          { stopId: '299_1', name: 'Trg', defaultSec: 20, override: null, p50: null, pPlan: null, samples: 0, recent: 0, lastSampleSec: null, plannedSec: 20 },
        ],
        junctions: [
          { node: 137, passes: 84, waits: 51, share: 51 / 84, p50: 23, booked: true },
          { node: 12, passes: 40, waits: 4, share: 0.1, p50: 18, booked: false },
        ],
      },
    });
    expect(html).toContain('Zadržavanje po stajalištu');
    expect(html).toContain('Selska');
    expect(html).toContain('275_1');
    expect(html).toContain('(fiksno)');
    expect(html).toContain('Čekanje na križanjima');
    expect(html).toContain('137');
    expect(html).toContain('Zahvati planera');
    expect(html).toContain('floor');
    expect(html).toContain('Nepostojeće'); // an override the network no longer knows is shown, never silently dropped
    expect(html).toContain('stop-dwell-overrides.json');
  });

  // The review's I3: a malformed stop-dwell-overrides.json used to be logged
  // and then be indistinguishable from "the owner wrote no overrides". The
  // page has to say which of the two it is, because every owner default is
  // gone while the file is unreadable.
  it('warns in bold beside the dwell table when the overrides file could not be read', () => {
    const html = renderStatsPage({
      ...view,
      twin: {
        at: 1_800_000_000,
        overrides: 0,
        overridesError: 'Error: stop-dwell-overrides: entry 3: "defaultSec" must be a number of seconds between 0 and 600',
        unmatched: [],
        dwell: [{ stopId: '299_1', name: 'Trg', defaultSec: 20, override: null, p50: null, pPlan: null, samples: 0, recent: 0, lastSampleSec: null, plannedSec: 20 }],
        junctions: [],
      },
    });
    expect(html).toContain('<b>Datoteka stop-dwell-overrides.json nije pročitana:');
    expect(html).toContain('vrijede samo mjerene i zadane vrijednosti');
    expect(html).toContain('&quot;defaultSec&quot; must be a number'); // the parser's own words, escaped
  });

  it('says nothing about the overrides file when it was read', () => {
    const html = renderStatsPage({
      ...view,
      twin: {
        at: 1_800_000_000,
        overrides: 1,
        overridesError: null,
        unmatched: [],
        dwell: [{ stopId: '299_1', name: 'Trg', defaultSec: 20, override: null, p50: null, pPlan: null, samples: 0, recent: 0, lastSampleSec: null, plannedSec: 20 }],
        junctions: [],
      },
    });
    expect(html).not.toContain('stop-dwell-overrides.json nije pročitana');
  });

  it('says so plainly when the twin answered with empty tables', () => {
    const html = renderStatsPage({ ...view, twin: { at: 1_800_000_000, overrides: 0, overridesError: null, unmatched: [], dwell: [], junctions: [] } });
    expect(html).toContain('blizanac još nije ništa izmjerio');
    expect(html).toContain('još nema dovoljno prolaza ni na jednom čvoru');
    expect(html).toContain('planer još nije morao zahvatiti');
  });

  it('calls the live tables unavailable, not empty, when the twin did not answer', () => {
    const html = renderStatsPage({ ...view, twin: null });
    expect(html.match(/blizanac nije odgovorio; trenutačne tablice nisu dostupne/g)).toHaveLength(2);
    expect(html).not.toContain('blizanac još nije ništa izmjerio');
    expect(html).not.toContain('još nema dovoljno prolaza ni na jednom čvoru');
  });

  it('labels the live tables as the current state only, and legacy diagnostics', () => {
    const html = renderStatsPage(view);
    expect(html).toContain('Samo trenutačno stanje u času učitavanja stranice, ne zbroj razdoblja, i naslijeđena dijagnostika, ne provjerena točnost.');
  });
});

// W5.1: the status section and the observation drilldown, from a view that
// carries its operations evidence.
describe('/stats: Stanje sustava and Promatranje po satu', () => {
  const NOW = Date.parse('2026-09-11T12:00:00Z'); // 14:00 Zagreb (CEST)
  const tick = (day: string, hour: number, dim1: string, count: number): MetricsDailyRow => row(day, hour, 'twin_tick', dim1, 'warm', count);
  const engine: MetricsDailyRow[] = [];
  for (const day of ['2026-09-10', '2026-09-11']) {
    for (let h = 0; h < 24; h++) {
      if (day === '2026-09-11' && h > 14) break;
      if (day === '2026-09-10' && h < 6) {
        engine.push(tick(day, h, 'ok', 300), tick(day, h, 'error', 12)); // legacy hours: ticks only
        continue;
      }
      if (day === '2026-09-11' && h === 11) continue; // no record at all
      if (day === '2026-09-11' && h === 12) {
        engine.push(row(day, h, 'twin_acquisition', 'rate_limited', '429', 140), row(day, h, 'twin_processing', 'aged', '', 40));
        continue;
      }
      engine.push(row(day, h, 'twin_acquisition', 'http_success', '200', 300), row(day, h, 'twin_processing', 'accepted', '', 260));
    }
  }
  const usage = [...ROWS, row('2026-09-11', 9, 'page_visible', 'statistika', 'public', 14), row('2026-09-11', 9, 'page_engaged', 'statistika', 'public', 6)];
  const ops = (over: Partial<NonNullable<StatsView['ops']>> = {}): NonNullable<StatsView['ops']> => ({
    nowMs: NOW,
    health: parseTransitHealth(null),
    maintenance: 'absent',
    departures: null,
    observation: observationOf(engine, '2026-09-05', '2026-09-11'),
    observationSince: '2026-09-05',
    ...over,
  });
  const view = (over: Partial<NonNullable<StatsView['ops']>> = {}): StatsView => ({ ...viewOf([...usage, ...engine], '2026-09-05', '2026-09-11', 7, 14), ops: ops(over) });

  it('leads the page with one card per check, each with a state, a headline and its evidence', () => {
    const html = renderStatsPage(view());
    expect(html.match(/<li class="check lvl-/g)).toHaveLength(10);
    expect(html.match(/<p class="evidence">Dokaz: /g)).toHaveLength(10);
    // The gap in the last 24 hours is a warning; the latest complete hour (13 h) is fine.
    expect(html).toMatch(/<li class="check lvl-warn" id="provjera-gaps"><h3><span class="check-title">Praznine u promatranju<\/span> <span class="badge lvl-warn"><span class="glyph" aria-hidden="true">!<\/span>Pozor<\/span><\/h3>/);
    expect(html).toContain('U zadnja 24 sata: 1 sat bez zapisa i 1 sat bez novih podataka.');
    expect(html).toContain('<title>Pozor (1) · Kaj ima? · Stanje i statistika</title>');
    expect(html).toContain('Prvo pogledaj: <a href="#provjera-gaps">Praznine u promatranju</a>.');
    // Unknown and OK cards keep their facts one click away; a warning shows them.
    expect(html).toMatch(/id="provjera-gaps">[^]*?<dl class="facts">[^]*?<\/li>/);
    expect(html).toMatch(/id="provjera-release">[^]*?<details class="more"><summary>Pojedinosti<\/summary>/);
  });

  it('draws the hour grid with a text legend, and gives every cell its class in words', () => {
    const html = renderStatsPage(view());
    const grid = html.slice(html.indexOf('<h2 id="promatranje">'), html.indexOf('<h2 id="zahtjevi">'));
    expect(grid).toContain('<caption id="sati-naslov">Sati zadnjih 7 dana razdoblja, najnoviji gore (Europe/Zagreb)</caption>');
    expect(grid).toContain('<td class="h h-missing" title="11. 9. 2026. 11 h · bez ijednog zapisa"><span class="sr">bez ijednog zapisa</span></td>');
    expect(grid).toContain('title="11. 9. 2026. 12 h · zabilježeno, bez novih podataka · 0 novih okvira · 140 neuspjelih dohvata, od toga 140 × HTTP 429"');
    expect(grid).toContain('<td class="h h-observed h-legacy" title="10. 9. 2026. 0 h · prihvaćeni novi podaci · 300 novih okvira · 12 neuspjelih dohvata · stara metoda: samo otkucaji">');
    expect(grid).toMatch(/<td class="h h-provisional"[^>]*><span class="sr">sat u tijeku<\/span><\/td><td class="h h-none"><span class="sr">još nije počeo<\/span>/);
    for (const words of ['prihvaćeni novi podaci', 'zabilježeno, bez novih podataka', 'bez ijednog zapisa', 'prije prvog zapisa', 'sat u tijeku', 'stara metoda (samo otkucaji)']) {
      expect(grid).toContain(`</span>${words}</li>`);
    }
  });

  it('rolls the hours up per day and never shows an unknown 429 count as zero', () => {
    const html = renderStatsPage(view());
    const days = html.slice(html.indexOf('aria-label="Promatranje po danu"'));
    // 10 Sep: six legacy hours (ticks only), eighteen new-method hours; the mix is named.
    expect(days).toMatch(/<th scope="row"><span class="nw">2026-09-10<\/span><\/th><td class="num">6.480<\/td><td class="num bad">72<\/td><td class="num dim">0<\/td><td class="num">24<\/td><td class="num dim">0<\/td><td class="num dim">0<\/td><td>djelomično stara metoda \(HTTP 429 samo iz sati nove metode\)<\/td>/);
    expect(days).toMatch(/<th scope="row"><span class="nw">2026-09-11<\/span> <span class="dim">\(u tijeku\)<\/span><\/th><td class="num">3.380<\/td><td class="num bad">140<\/td><td class="num bad">140<\/td><td class="num">12<\/td><td class="num bad">1<\/td><td class="num bad">1<\/td>/);
    expect(days).toMatch(/<th scope="row"><span class="nw">2026-09-09<\/span><\/th><td class="dim" colspan="7">prije prvog zapisa blizanca<\/td>/);
    const legacyOnly = renderStatsPage({ ...viewOf([tick('2026-09-10', 8, 'ok', 5)], '2026-09-10', '2026-09-11', 2, 14), ops: ops({ observation: observationOf([tick('2026-09-10', 8, 'ok', 5)], '2026-09-10', '2026-09-11'), observationSince: '2026-09-10' }) });
    expect(legacyOnly).toMatch(/<th scope="row"><span class="nw">2026-09-10<\/span><\/th><td class="num">5<\/td><td class="num dim">0<\/td><td class="num dim">nepoznato<\/td>/);
  });

  it('keeps requests, anonymous openings and sessions in their own sections with their own units', () => {
    const html = renderStatsPage(view());
    const traffic = html.slice(html.indexOf('<h2 id="zahtjevi">'), html.indexOf('<h2 id="otvaranja">'));
    const engagement = html.slice(html.indexOf('<h2 id="otvaranja">'), html.indexOf('<h2 id="sesije">'));
    const sessions = html.slice(html.indexOf('<h2 id="sesije">'), html.indexOf('<h2 id="izvori">'));
    expect(traffic).toContain('Jedinica je <em>zahtjev</em>');
    expect(engagement).toContain('Jedinica je <em>otvaranje dokumenta</em>');
    expect(engagement).toContain('U razdoblju: 14 kvalificiranih otvaranja, od toga 6 s interakcijom.');
    expect(engagement).toMatch(/Kvalificirana otvaranja po stranici i skupini[^]*?<th scope="col" class="num">javno<\/th>[^]*?<th scope="row">\/statistika<\/th><td class="num">14<\/td>/);
    expect(engagement).not.toContain('session_start');
    expect(sessions).toContain('Jedinica je <em>sesija</em>');
    expect(traffic).not.toContain('page_visible');
    // No line anywhere adds the three units together (12 hitno + 14 openings + 31 sessions).
    expect(html).not.toMatch(/\b57\b/);
  });

  it('escapes whatever a source said before it reaches the page', () => {
    const health = parseTransitHealth({
      status: 200,
      body: {
        collector: {
          version: 1, deploymentId: null, sampledAtMs: NOW, state: 'processing-error', requestInFlight: false, sequence: 1,
          lastAttemptAtMs: null, lastResponseAtMs: null, lastReceivedAtMs: null, lastHttpSuccessAtMs: null, lastHttpStatus: null,
          lastAcquisitionOutcome: '<img src=x>', consecutiveFailures: 0, nextFetchAtMs: NOW, backoffUntilMs: null, retryAfterAtMs: null,
          lastObservedHeaderSec: null, lastAcceptedHeaderSec: null, lastGoodProcessingAtMs: null, lastPublishedAtMs: null,
          lastProcessingOutcome: '<b>x</b>', lastProcessingError: '<script>alert(1)</script>', rawRecording: 'never', receiptRecording: 'never',
          recordingIssue: null, tripCount: 0, unknownTripCount: 0, acceptedDataAgeSeconds: null, metadataInvalid: false,
          hindsightMethod: 'legacy-v0-mixed-mode-feed-clock',
        },
      },
    });
    const html = renderStatsPage(view({ health }));
    expect(html).not.toContain('<script>alert');
    expect(html).not.toContain('<img src=x>');
    expect(html).toContain('Obrada nije uspjela: &lt;script&gt;alert(1)&lt;/script&gt;.');
  });

  it('still says what it knows now when the window holds no counters', () => {
    const html = renderStatsPage({ ...viewOf([]), ops: ops() });
    expect(html).toContain('<h2 id="stanje">Stanje sustava</h2>');
    expect(html).toContain('Nema spremljenih brojača u ovom razdoblju');
    expect(html).not.toContain('<table');
  });
});
