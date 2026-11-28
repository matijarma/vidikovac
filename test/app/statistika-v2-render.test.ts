// @vitest-environment happy-dom
// The v2 /statistika/ page over the frozen statistika-v2 contract: words and
// outward-rounded bounds, the address and the catalogue's choices, the report's
// arrangement (epochs apart, terminal layover apart, crossings ranked, histogram
// as cumulative share bounds), the "Sada" rules for countdown, timetable and
// expired forecasts, and the controller's handling of rapid, out-of-order
// answers. Fixtures come from e2e/statistika-v2-fixtures.ts, whose summaries the
// real passenger-wait kernel and gate produced.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ARRIVAL_ROW_REASONS,
  ARRIVALS_REASONS,
  PUBLIC_USAGE_REASONS,
  TRANSIT_CATALOGUE_REASONS,
  TRANSIT_DAY_CLASSES,
  TRANSIT_DURATION_REASONS,
  TRANSIT_REPORT_DAYS,
  TRANSIT_REPORT_REASONS,
  TRANSIT_TIME_BANDS,
  TRANSIT_WAIT_ROW_REASONS,
  publicArrivalsProblems,
  publicTransitReportProblems,
  publicUsageReportProblems,
  transitCatalogueProblems,
  type DurationHistogram,
  type PublicTransitReport,
} from '../../shared/statistika-v2';
import { BLOCKAGE_SEC } from '../../shared/motion/episodes';
import { WAIT_PUBLICATION_POLICY, gatePassengerWaitSummary } from '../../shared/passenger-wait';
import {
  DEFAULT_PLATFORM,
  DEFAULT_QUERY,
  type FixtureQuery,
  FIXTURE_NOW,
  arrivalsFixture,
  catalogueFixture,
  reportFixture,
  usageFixture,
  usageV2Fixture,
} from '../../e2e/statistika-v2-fixtures';
import { BLOCKAGE_MIN, REASON_TEXT, bandHours, bandLabel, dayLong, daySpan, durationText, hours, instant, percent, reasonText, share, signedWaitText, waitText } from '../../app/src/statistika/v2-format';
import { LAUNCH_SELECTION, boardable, parseState, platformChoices, proxyChoices, resolveSelection, stateSearch, type Choice } from '../../app/src/statistika/v2-state';
import { approachPhrase, crossingLabel, cumulativeShares, durationGroups, epochs, mapInput, waitRows } from '../../app/src/statistika/v2-report';
import { drawMap } from '../../app/src/statistika/v2-map';
import { toPlane } from '../../shared/motion/geo';
import { arrivalView, arrivalViews } from '../../app/src/statistika/v2-now';
import { renderNow, renderPeriodAnswer, renderPeriodDetails, renderUsage } from '../../app/src/statistika/v2-render';
import { choiceNames } from '../../app/src/statistika/v2-state';
import { startStatistikaPage, type PageController } from '../../app/src/statistika/v2-page';

const HTML = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../../app/statistika/index.html'), 'utf8');
const CHOICE: Choice = { platform: DEFAULT_PLATFORM, route: '6', direction: 1, proxy: 'arrival' };
/** The page's body without its module script (happy-dom does not load scripts). */
const BODY = HTML.split('<body')[1]!.split('>').slice(1).join('>').split('<script')[0]!;
/** No-break spaces read as spaces in an expectation. */
const sp = (s: string | null): string | null => (s === null ? null : s.replace(/\u00a0/g, ' '));
const text = (el: Element | null): string => (el?.textContent ?? '').replace(/\s+/g, ' ').trim();

describe('words and bounds', () => {
  it('rounds a wait range outward and never shows a point as exact', () => {
    expect(waitText(193.9, 233.5)).toMatchObject({ value: '3–4', unit: 'min', kind: 'range' });
    expect(waitText(181, 239)).toMatchObject({ value: '3–4', kind: 'range' });
    expect(waitText(300, 300)).toMatchObject({ value: '≈ 5', kind: 'point' });
    expect(waitText(305, 325)).toMatchObject({ value: '5–5,5', kind: 'range' });
    expect(waitText(610, 700)).toMatchObject({ value: '10–12', kind: 'range' });
    expect(waitText(200, null)).toMatchObject({ value: 'najmanje 3', kind: 'open' });
    expect(waitText(null, 300)).toMatchObject({ value: '–', kind: 'none' });
    expect(sp(waitText(0, 234).phrase)).toBe('od 0 do 4 min');
  });
  it('rounds vehicle durations outward, keeps unbounded uppers open, and signs differences', () => {
    expect(sp(durationText(21, 34))).toBe('20–35 s');
    expect(sp(durationText(40, 40))).toBe('≈ 40 s');
    expect(sp(durationText(95, 170))).toBe('1,5–3 min');
    expect(sp(durationText(22, null))).toBe('najmanje 20 s');
    expect(sp(durationText(null, null))).toBe('–');
    expect(sp(signedWaitText(20, 75))).toBe('0 do +1,5 min');
    expect(sp(signedWaitText(-40, 70))).toBe('−1 do +1,5 min');
    expect(sp(signedWaitText(null, 3))).toBe('–');
  });
  it('formats civil days as text and instants in Zagreb', () => {
    expect(dayLong('2026-11-14')).toBe('14. 11. 2026.');
    expect(daySpan('2026-11-13', '2026-11-26')).toBe('13.–26. 11. 2026.');
    expect(daySpan('2026-10-28', '2026-11-26')).toBe('28. 10. – 26. 11. 2026.');
    expect(instant(Date.parse('2026-11-28T05:00:00Z'))).toBe('28. 11. 2026. u 06:00');
    expect(instant(Date.parse('2026-08-28T04:00:00Z'))).toBe('28. 8. 2026. u 06:00');
  });
  it('names every band with the contract hours, night across midnight', () => {
    expect(sp(bandLabel('day'))).toBe('Dnevno (06–22 h)');
    expect(sp(bandHours('night'))).toBe('22–06 h');
    expect(sp(bandHours('all'))).toBe('00–24 h');
  });
  it('floors shares so a threshold is never overstated, and keeps unknown unknown', () => {
    expect(sp(share(949, 1000))).toBe('94,9 %');
    expect(sp(share(9999, 10000))).toBe('99,9 %');
    expect(sp(share(1, 0))).toBeNull();
    expect(sp(percent(null))).toBe('–');
    expect(sp(hours(806_400_000))).toBe('224 h');
    expect(sp(hours(null))).toBe('–');
  });
  it('says every code of every closed list in words, and a code from a newer producer as itself', () => {
    expect(reasonText('too-few-service-dates')).toContain(`najmanje ${WAIT_PUBLICATION_POLICY.minServiceDates}`);
    expect(reasonText('unbounded-upper')).toContain('gornje granice');
    const lists = [TRANSIT_REPORT_REASONS, TRANSIT_CATALOGUE_REASONS, TRANSIT_WAIT_ROW_REASONS, TRANSIT_DURATION_REASONS, ARRIVALS_REASONS, ARRIVAL_ROW_REASONS, PUBLIC_USAGE_REASONS];
    for (const code of lists.flat()) {
      expect(reasonText(code), code).toBe(REASON_TEXT[code]);
      expect(reasonText(code), code).not.toMatch(/oznaka|[a-z]-[a-z]/);
    }
    // The page does not load the episode module; its copy of the blockage threshold is pinned here.
    expect(BLOCKAGE_MIN * 60).toBe(BLOCKAGE_SEC);
    expect(reasonText('blockage')).toContain(`${BLOCKAGE_MIN}\u00a0minuta`);
    expect(reasonText('sasvim-nova-oznaka')).toBe('razlog koji ova inačica stranice još ne opisuje (oznaka „sasvim-nova-oznaka”)');
  });
});

describe('crossing approaches in words', () => {
  it('says where an approach comes from: iz with the genitive for a street, s for a square or an avenue', () => {
    expect(approachPhrase('Ilica, s istoka')).toBe('iz Ilice, s istoka');
    expect(approachPhrase('Draškovićeva, sa sjevera')).toBe('iz Draškovićeve, sa sjevera');
    expect(approachPhrase('Maksimirska, s sjeveroistoka')).toBe('iz Maksimirske, sa sjeveroistoka');
    expect(approachPhrase('Trg kralja Petra Krešimira IV., s jugoistoka')).toBe('s Trga kralja Petra Krešimira IV., s jugoistoka');
    expect(approachPhrase('Avenija Dubrovnik, sa zapada')).toBe('s Avenije Dubrovnik, sa zapada');
    expect(approachPhrase('Ulica grada Gospića, s jugoistoka')).toBe('iz Ulice grada Gospića, s jugoistoka');
    expect(approachPhrase('Republike Austrije, s juga')).toBe('iz Ulice Republike Austrije, s juga');
    // A side alone stays a side; a name this cannot decline keeps its own form.
    expect(approachPhrase('s istoka')).toBe('s istoka');
    expect(approachPhrase('s sjeveroistoka')).toBe('sa sjeveroistoka');
    expect(approachPhrase('Nova cesta, s juga')).toBe('Nova cesta, s juga');
  });
  it('declines every approach the deployed crossings name, never leaving "prilaz Ilica"', () => {
    const file = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../../app/public/data/zet-crossings.json'), 'utf8')) as { crossings: { approaches?: { label: string }[] }[] };
    for (const c of file.crossings) for (const a of c.approaches ?? []) {
      const phrase = approachPhrase(a.label);
      expect(phrase, a.label).toMatch(/^(iz |s |sa )/);
      expect(phrase, a.label).not.toMatch(/\bs (?=[sšzž])/);
    }
  });
});

describe('the address and the catalogue', () => {
  const catalogue = catalogueFixture('ready');
  it('opens on the first frozen launch selection when the address names none and the catalogue offers it', () => {
    const cohort = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../../docs/recovery-qualification-cohort.json'), 'utf8')) as { selections: { platformId: string; routeId: string; direction: number }[] };
    const launch = cohort.selections[0]!;
    expect(LAUNCH_SELECTION).toEqual({ platform: launch.platformId, route: launch.routeId, direction: launch.direction });
    const withLaunch = { ...catalogue, platforms: [...catalogue.platforms, { id: '106_1', name: 'Trg bana J. Jelačića', platformName: null, lat: 45.813, lon: 15.977,
      routeDirections: [{ routeId: '17', direction: 0 as const, headsign: 'Borongaj', terminalRole: 'none' as const, proxy: 'arrival' as const, pickupAllowed: true, revenue: null }] }],
    routes: [...catalogue.routes, { id: '17', name: '17', shortName: '17', mode: 'tram' as const }] };
    expect(resolveSelection(parseState(''), withLaunch)).toMatchObject({ adjusted: false, choice: { platform: '106_1', route: '17', direction: 0, proxy: 'arrival' } });
    // An address that names a selection keeps it; a catalogue without the launch selection opens on its own first choice.
    expect(resolveSelection(parseState(`?platform=${DEFAULT_PLATFORM}`), withLaunch).choice?.platform).toBe(DEFAULT_PLATFORM);
    expect(resolveSelection(parseState(''), catalogue).choice).toEqual(CHOICE);
  });
  it('parses only the closed vocabularies and defaults to ninety completed days, daytime band, tram', () => {
    const s = parseState('?days=31&day=sunday&band=dusk&mode=ferry&direction=2&proxy=doors');
    expect(s).toMatchObject({ view: 'razdoblje', days: 90, day: 'all', band: 'day', mode: 'tram', direction: null, proxy: null, platform: null });
    expect(parseState('?prikaz=sada&days=90&day=weekend&band=night').view).toBe('sada');
  });
  it('writes the state back with lagano and ugradeno carried along', () => {
    const s = { ...parseState(''), platform: DEFAULT_PLATFORM, route: '6', direction: 1 as const, proxy: 'arrival' as const };
    const q = new URLSearchParams(stateSearch(s, '?lagano=1&ugradeno=1&dani=30'));
    expect(q.get('lagano')).toBe('1');
    expect(q.get('ugradeno')).toBe('1');
    expect(q.get('dani')).toBeNull();
    expect(q.get('platform')).toBe(DEFAULT_PLATFORM);
  });
  it('takes a valid address as it is', () => {
    const r = resolveSelection(parseState('?platform=p-dubrava&route=12&direction=0&proxy=terminal-departure'), catalogue);
    expect(r).toMatchObject({ adjusted: false, choice: { platform: 'p-dubrava', route: '12', direction: 0, proxy: 'terminal-departure' } });
  });
  it('replaces what the catalogue lacks with the first eligible choice, in catalogue order, and says so', () => {
    expect(resolveSelection(parseState(''), catalogue)).toMatchObject({ adjusted: false, choice: CHOICE });
    const r = resolveSelection(parseState('?platform=p-izmisljeno&crossing=x-izmisljeno'), catalogue);
    expect(r).toMatchObject({ adjusted: true, crossing: null, choice: CHOICE });
    // A valid platform keeps its place; only the line it does not serve is replaced.
    expect(resolveSelection(parseState('?platform=p-glavni-kolodvor&route=12'), catalogue)).toMatchObject({ adjusted: true, choice: { platform: 'p-glavni-kolodvor', route: '6' } });
  });
  it('never offers a known no-pickup or inbound terminal as a next boarding', () => {
    const dolazak = catalogue.platforms.find((p) => p.id === 'p-crnomerec-dolazak')!;
    expect(dolazak.routeDirections.every((rd) => !boardable(rd))).toBe(true);
    expect(platformChoices(catalogue, 'tram').map((o) => o.value)).not.toContain('p-crnomerec-dolazak');
    expect(resolveSelection(parseState('?platform=p-crnomerec-dolazak'), catalogue).choice?.platform).toBe(DEFAULT_PLATFORM);
  });
  it('labels two platforms of one stop apart, and offers a passage choice only where both cohorts exist', () => {
    const labels = platformChoices(catalogue, 'tram').map((o) => o.label);
    expect(labels).toContain('Trg bana J. Jelačića (peron 1) · smjer Črnomerec, Ljubljanica');
    expect(labels).toContain('Trg bana J. Jelačića (peron 2) · smjer Sopot, Dubec, Dubrava');
    expect(new Set(labels).size).toBe(labels.length);
    expect(proxyChoices(catalogue, { platform: 'p-dubrava', route: '12', direction: 0, proxy: 'arrival' }, 'tram')).toEqual(['terminal-departure', 'arrival']);
    expect(proxyChoices(catalogue, CHOICE, 'tram')).toEqual(['arrival']);
  });
});

describe('the report, arranged', () => {
  it('every fixture report conforms to the contract: listed codes, row methods, statistics, places and order', () => {
    for (const shape of ['ready', 'collecting', 'insufficient', 'unbounded', 'epochs', 'unavailable'] as const) {
      expect(publicTransitReportProblems(reportFixture(shape)), shape).toEqual([]);
    }
    for (const shape of ['ready', 'empty', 'unavailable'] as const) expect(transitCatalogueProblems(catalogueFixture(shape)), shape).toEqual([]);
    for (const shape of ['ready', 'timetable', 'unavailable', 'expiring'] as const) {
      // The fixture smuggles a trip and a vehicle id into each row to prove the page never draws them; the contract check names them.
      const fixture = arrivalsFixture(shape);
      const clean = { ...fixture, rows: fixture.rows.map(({ tripId: _t, vehicleId: _v, ...row }: typeof fixture.rows[number] & { tripId?: string; vehicleId?: string }) => row) };
      expect(publicArrivalsProblems(clean), shape).toEqual([]);
      if (fixture.rows.length > 0) expect(publicArrivalsProblems(fixture)[0], shape).toBe('rows[0]: fields outside the contract: tripId, vehicleId');
    }
    for (const shape of ['sparse', 'empty', 'busy'] as const) expect(publicUsageReportProblems(usageV2Fixture(shape)), shape).toEqual([]);
  });
  it('keeps methods apart by the Worker\'s method id, not the per-cohort compatibility key, and heads with the current method', () => {
    const r = reportFixture('epochs');
    const list = epochs(r);
    // Letters run per kind of row: a dwell method is never an "earlier" passenger-wait method.
    expect(list.filter((e) => e.kind === 'passenger-wait').map((e) => [e.tag, e.active])).toEqual([['A', true], ['B', false]]);
    // Five dwell rows with five compatibility keys, one method: one letter.
    expect(list.filter((e) => e.kind === 'stop-dwell').map((e) => e.tag)).toEqual(['A']);
    expect(list.filter((e) => e.kind === 'crossing-wait').map((e) => [e.tag, e.active])).toEqual([['A', true], ['B', false]]);
    expect(epochs(reportFixture('ready')).every((e) => e.tag === 'A')).toBe(true);
    const { headline, all } = waitRows(r, CHOICE);
    expect(all).toHaveLength(2);
    expect(headline?.method.current).toBe(true);
    expect(headline?.provenance.measurementVersion).toBe('wait-m1');
  });
  it('carries real kernel output: the stored publication is what the gate decides', () => {
    for (const shape of ['ready', 'insufficient', 'unbounded'] as const) {
      const row = waitRows(reportFixture(shape), CHOICE).headline!;
      expect(gatePassengerWaitSummary(row.summary!)).toEqual(row.publication);
    }
    expect(waitRows(reportFixture('ready'), CHOICE).headline!.publication!.status).toBe('range');
    expect(waitRows(reportFixture('insufficient'), CHOICE).headline!.publication!.status).toBe('insufficient');
    expect(waitRows(reportFixture('unbounded'), CHOICE).headline!.publication!.reasons).toContain('unbounded-upper');
  });
  it('separates terminal layover from ordinary dwell, and keeps the Worker\'s crossing order and places', () => {
    const g = durationGroups(reportFixture('epochs'));
    expect(g.ordinary.map((r) => r.terminalRole)).toEqual(['none', 'none', 'none']);
    expect(g.terminal.map((r) => r.terminalRole)).toEqual(['outbound', 'inbound']);
    const current = g.crossings.filter((r) => r.rank !== null && r.method.current).map((r) => r.publication.lowerSec!);
    expect(current).toEqual(current.slice().sort((a, b) => b - a));
    // Each method is ranked on its own: the older method's row is never placed among the current ones.
    expect(g.crossings.map((r) => [r.method.current, r.rank])).toEqual([[true, 1], [true, 2], [true, 3], [false, 1], [true, null]]);
    expect(g.crossings[g.crossings.length - 1]!.publication.status).toBe('insufficient');
    // Two methods of one crossing approach stay two rows.
    expect(g.crossings.filter((r) => crossingLabel(r) === 'Savska cesta – Vukovarska ulica · iz Savske, sa sjevera')).toHaveLength(2);
  });
  it('turns the boundary distributions into cumulative share bounds, keeping overflow and unbounded apart', () => {
    const h: DurationHistogram = { boundariesSec: [0, 10, 20, 30], lowerCounts: [2, 3, 3, 2], upperCounts: [0, 2, 3, 2], upperOverflow: 2, unbounded: 1 };
    const c = cumulativeShares(h)!;
    expect(c.total).toBe(10);
    expect(c.shares.map((s) => [s.boundarySec, s.atLeast, s.atMost])).toEqual([[0, 0, 0.2], [10, 0.2, 0.5], [20, 0.5, 0.8], [30, 0.7, 1]]);
    expect(c.shares.every((s) => s.atLeast <= s.atMost)).toBe(true);
    expect([c.overflow, c.unbounded]).toEqual([2, 1]);
    expect(cumulativeShares({ ...h, unbounded: 0 })).toBeNull();
  });
});

describe('the map', () => {
  it('places the platform and each crossing once, at catalogue coordinates, labelled with its table places', () => {
    const input = mapInput(reportFixture('epochs'), catalogueFixture('ready'), CHOICE);
    expect(input.points.filter((p) => p.kind === 'platform').map((p) => p.label)).toEqual(['Trg bana J. Jelačića']);
    const crossings = input.points.filter((p) => p.kind === 'crossing');
    expect(crossings).toHaveLength(3);
    expect(crossings.find((p) => p.label.startsWith('Savska'))!.ranks).toBe('1, 3');
    expect(crossings.find((p) => p.label.startsWith('Frankopanska'))!.ranks).toBeNull();
    expect(input.unplaced).toBe(0);
  });
  it('counts a crossing the catalogue cannot place instead of guessing where it is', () => {
    const catalogue = { ...catalogueFixture('ready'), crossings: catalogueFixture('ready').crossings.slice(1) };
    expect(mapInput(reportFixture('ready'), catalogue, CHOICE).unplaced).toBe(1);
  });
  it('draws the selected line over the others, the platform ring and numbered crossings', () => {
    const shape = (route: string, pts: [number, number][]) => ({ id: route, route, pts: pts.map(([lon, lat]) => toPlane(lon, lat)), cum: [], len: 0 });
    const net = {
      routes: new Map([['6', { short: '6', type: 0, rank: 0, shapes: [0], main: [0] }], ['13', { short: '13', type: 0, rank: 1, shapes: [1] }], ['268', { short: '268', type: 3, rank: 2, shapes: [2] }]]),
      shapes: [shape('6', [[15.935, 45.815], [15.978, 45.813], [16.03, 45.80]]), shape('13', [[15.954, 45.785], [15.978, 45.805]]), shape('268', [[15.96, 45.80], [15.97, 45.81]])],
    };
    const stage = drawMap(net, mapInput(reportFixture('ready'), catalogueFixture('ready'), CHOICE))!;
    expect(stage.getAttribute('aria-hidden')).toBe('true');
    expect(stage.querySelectorAll('.sv-map-line')).toHaveLength(1);
    // Tram lines only: the bus shape is never drawn.
    expect(stage.querySelectorAll('.sv-map-other')).toHaveLength(1);
    expect(stage.querySelectorAll('.sv-map-platform')).toHaveLength(1);
    expect([...stage.querySelectorAll('.sv-map-crossing:not(.sv-map-unranked)')].map((t) => t.textContent).sort()).toEqual(['1, 3', '2']);
    expect(stage.querySelectorAll('.sv-map-unranked')).toHaveLength(1);
    // Every mark sits inside the frame.
    for (const mark of stage.querySelectorAll<HTMLElement>('.sv-map-mark')) {
      for (const v of [mark.style.left, mark.style.top]) {
        expect(Number.parseFloat(v)).toBeGreaterThanOrEqual(0);
        expect(Number.parseFloat(v)).toBeLessThanOrEqual(100);
      }
    }
  });
});

describe('Sada: countdown, timetable, expiry', () => {
  it('counts down only a qualified, still valid forecast; the rest show the timetable clock', () => {
    const a = arrivalsFixture('ready');
    const views = arrivalViews(a, FIXTURE_NOW);
    expect(views.map((v) => [v.kind, v.minutes])).toEqual([['countdown', 3], ['countdown', 9], ['unqualified', null], ['timetable', null]]);
    expect(views[2]!.clockMs).toBe(a.rows[2]!.scheduledAtMs);
  });
  it('drops the countdown of an expired forecast instead of showing it as current', () => {
    const a = arrivalsFixture('expiring');
    const later = FIXTURE_NOW + 90_000;
    expect(arrivalViews(a, later).map((v) => v.kind)).toEqual(['expired', 'expired', 'expired', 'timetable']);
    expect(arrivalView(a.rows[0]!, FIXTURE_NOW + 30_000)!.minutes).toBe(2);
  });
  it('leaves out departures well in the past', () => {
    const a = arrivalsFixture('timetable');
    expect(arrivalViews(a, FIXTURE_NOW + 7 * 60_000).map((v) => v.clockMs)).toEqual([a.rows[1]!.scheduledAtMs, a.rows[2]!.scheduledAtMs]);
  });
});

function nowContext(arrivals = arrivalsFixture('ready'), now = FIXTURE_NOW) {
  const catalogue = catalogueFixture('ready');
  return { arrivals, fetchedAt: now, error: null, loading: false, now, names: choiceNames(catalogue, CHOICE), choice: CHOICE, search: '?prikaz=sada' };
}

describe('drawing', () => {
  let root: HTMLElement;
  beforeEach(() => {
    document.body.innerHTML = '<section data-sv="answer"></section><div data-sv="details"></div>';
    root = document.querySelector('[data-sv="answer"]')!;
  });
  const ctx = (report: PublicTransitReport) => ({ report, choice: CHOICE, names: choiceNames(catalogueFixture('ready'), CHOICE), mode: 'tram' as const });

  it('a publishable range: the figure, its period, coverage and the caveat; no fallback', () => {
    const outcome = renderPeriodAnswer(root, ctx(reportFixture('ready')));
    expect(outcome.publishable).toBe(true);
    expect(text(root.querySelector('.sv-figure-value'))).toBe('3–4');
    expect(text(root.querySelector('.sv-figure-unit'))).toBe('min');
    expect(text(root.querySelector('[data-sv="figure-phrase"]'))).toBe('Prosječno čekanje: od 3 do 4 min');
    expect(text(root.querySelector('[data-sv="period"]'))).toBe('29. 8. – 26. 11. 2026. · 90 završenih dana · svi dani, dnevno 06–22 h');
    expect(text(root)).toContain('Pouzdano praćeno100 % promatranog vremena');
    expect(text(root)).toContain('Nije prosjek cijele godine');
    expect(root.querySelector('[data-sv="now-compact"]')).toBeNull();
  });
  it('insufficient: no headline number, the reasons in words, the raw bounds disclosed beneath, and the timetable fallback', () => {
    const outcome = renderPeriodAnswer(root, ctx(reportFixture('insufficient')));
    expect(outcome.publishable).toBe(false);
    expect(text(root.querySelector('.sv-figure'))).toBe('Još nema procjene');
    expect(text(root.querySelector('.sv-reasons'))).toContain('premalo dana mjerenja');
    expect(text(root.querySelector('[data-sv="raw-bounds"]'))).toContain('od 0 do 4 min');
    expect(root.querySelector('[data-sv="now-compact"]')).not.toBeNull();
  });
  it('an unbounded upper reads "najmanje", never a fabricated ceiling', () => {
    renderPeriodAnswer(root, ctx(reportFixture('unbounded')));
    expect(text(root.querySelector('[data-sv="raw-bounds"]'))).toContain('najmanje 3,5 min, bez gornje granice');
  });
  it('collecting: what is measured, since when, how much so far', () => {
    const outcome = renderPeriodAnswer(root, ctx(reportFixture('collecting')));
    expect(outcome.publishable).toBe(false);
    expect(text(root.querySelector('.sv-figure'))).toBe('Mjerenje u tijeku');
    expect(text(root)).toContain('Prikupljenood 25. 11. 2026. u 06:00');
    expect(text(root)).toContain('Sati s podacima32 od 1.440 sati (za 1.408 se ne zna)');
    expect(root.querySelector('[data-sv="now-compact"]')).not.toBeNull();
  });
  it('unavailable: says so with the reason, never a zero', () => {
    renderPeriodAnswer(root, ctx(reportFixture('unavailable')));
    expect(text(root.querySelector('.sv-figure'))).toBe('Izvještaj nije dostupan');
    expect(text(root)).toContain('spremište mjerenja trenutačno se ne može pročitati');
    expect(text(root)).not.toMatch(/\b0 min\b/);
  });
  it('details: whole and supported side by side, every epoch apart, terminal rows in their own table, crossings ranked', () => {
    const details = document.querySelector<HTMLElement>('[data-sv="details"]')!;
    renderPeriodDetails(details, ctx(reportFixture('epochs')), null);
    expect(text(details)).toContain('Cijelo promatrano vrijeme');
    expect(text(details)).toContain('Samo potpuno praćeno vrijeme');
    expect([...details.querySelectorAll('tr[data-epoch]')].map((tr) => tr.getAttribute('data-epoch'))).toEqual(['A', 'B']);
    expect(details.querySelectorAll('tr[data-kind="terminal"]')).toHaveLength(2);
    expect(details.querySelectorAll('tr[data-kind="stop-dwell"]')).toHaveLength(3);
    expect([...details.querySelectorAll('tr[data-kind="crossing-wait"]')].map((tr) => tr.getAttribute('data-rank'))).toEqual(['1', '2', '3', '1', 'none']);
    expect(text(details)).toContain('Raspodjela čekanja: ');
    // The published value says which statistic it is, and that it is a pair of bounds.
    expect([...details.querySelectorAll('.sv-table-crossings th[scope="col"]')].map((th) => text(th))).toContain('Medijan');
    expect(text(details.querySelector('.sv-table-crossings caption'))).toContain('Medijan: polovica prolazaka trajala je kraće, polovica dulje');
    expect(text(details.querySelector('.sv-table-crossings caption'))).toContain('prikazan raspon u kojem ta vrijednost sigurno leži');
    expect(text(details.querySelector('tr[data-kind="crossing-wait"][data-rank="none"]'))).toContain('premalo prolazaka');
    expect(details.querySelector('tr[data-kind="crossing-wait"][data-rank="none"]')!.getAttribute('data-reasons')).toContain('insufficient-qualified-episodes');
    // Every data table is captioned and sits in a named, focusable region.
    for (const region of details.querySelectorAll('.sv-table')) {
      expect(region.getAttribute('role')).toBe('region');
      expect(region.getAttribute('tabindex')).toBe('0');
      expect(document.getElementById(region.getAttribute('aria-labelledby')!)?.tagName).toBe('CAPTION');
    }
    expect(details.querySelectorAll('tbody th[scope="row"]').length).toBeGreaterThan(0);
  });
  it('a reason every row repeats is a short mark in the cells and one sentence under the caption; the codes stay on the rows', () => {
    const details = document.querySelector<HTMLElement>('[data-sv="details"]')!;
    renderPeriodDetails(details, ctx(reportFixture('collecting')), null);
    const long = reasonText('missing-hourly-evidence');
    const marked = [...details.querySelectorAll<HTMLElement>('tr[data-reasons~="missing-hourly-evidence"]')];
    expect(marked.length).toBeGreaterThan(1);
    const insufficient = marked.filter((tr) => tr.getAttribute('data-status') === 'insufficient');
    for (const tr of insufficient) {
      expect(text(tr)).toContain('dio sati bez podataka');
      expect(text(tr)).not.toContain(long);
    }
    for (const table of details.querySelectorAll('table')) {
      const said = text(table).split(long).length - 1;
      const short = table.querySelectorAll('tr[data-reasons~="missing-hourly-evidence"][data-status="insufficient"]').length;
      expect(said, text(table.querySelector('caption'))).toBe(short > 0 ? 1 : 0);
    }
    // The episode threshold, repeated on every insufficient row, is said once too.
    expect(text(details)).toContain('„premalo prolazaka” znači: premalo provjerenih prolazaka (treba najmanje 30 u najmanje 3 dana).');
  });
  it('a report with one method per kind of row shows no epoch letters at all', () => {
    const details = document.querySelector<HTMLElement>('[data-sv="details"]')!;
    renderPeriodDetails(details, ctx(reportFixture('ready')), null);
    expect(details.querySelector('.sv-epochs')).toBeNull();
    expect(details.querySelector('.sv-tag')).toBeNull();
  });
  it('Sada: countdown rows carry the live mark, timetable rows a clock only, and no private identifier is drawn', () => {
    renderNow(root, nowContext());
    const rows = [...root.querySelectorAll('.sv-arrival')];
    expect(rows.map((r) => r.getAttribute('data-kind'))).toEqual(['countdown', 'countdown', 'unqualified', 'timetable']);
    expect(rows.map((r) => r.querySelector('.sv-live') !== null)).toEqual([true, true, false, false]);
    expect(text(rows[0]!)).toContain('za 3 min');
    expect(text(rows[3]!)).not.toMatch(/za \d+ min/);
    expect(text(rows[3]!)).toContain('vozni red');
    expect(root.innerHTML).not.toMatch(/SECRET/);
  });
  it('Sada: a run marked cancelled without proof stays listed and says so', () => {
    const a = arrivalsFixture('timetable');
    const marked = { ...a, rows: a.rows.map((r, i) => (i === 1 ? { ...r, reasons: ['cancellation-unconfirmed' as const] } : r)) };
    renderNow(root, nowContext(marked));
    const rows = [...root.querySelectorAll('.sv-arrival')];
    expect(rows).toHaveLength(3);
    expect(rows.map((r) => r.querySelector('[data-sv="cancel-unconfirmed"]') !== null)).toEqual([false, true, false]);
    expect(text(rows[1]!)).toContain('označena kao otkazana, nije potvrđeno');
  });
  it('Sada after a failed refresh: stale banner, expired forecasts drawn as expired, never as current', () => {
    const a = arrivalsFixture('expiring');
    renderNow(root, { ...nowContext(a, FIXTURE_NOW + 120_000), fetchedAt: FIXTURE_NOW });
    expect(root.querySelector('[data-sv="stale"]')).not.toBeNull();
    expect(text(root)).not.toMatch(/za \d+ min/);
    expect(text(root)).toContain('procjena je istekla');
  });
  it('the usage disclosure shows suppressed counts as "nema objavljivog broja", never 0, each opening cohort apart', () => {
    const usage = document.createElement('div');
    const draw = (stats: ReturnType<typeof usageFixture> | null, engagement: ReturnType<typeof usageV2Fixture> | null) =>
      renderUsage(usage, { stats, statsError: null, engagement, engagementError: null, loading: false });
    draw(usageFixture('empty'), usageV2Fixture('empty'));
    const cells = [...usage.querySelectorAll('tbody tr')].map((tr) => [...tr.querySelectorAll('td.sv-num')].map((td) => text(td)));
    expect(cells.flat()).toEqual(Array(9).fill('nema objavljivog broja'));
    draw(usageFixture('busy'), usageV2Fixture('sparse'));
    expect(text(usage.querySelector('tr[data-usage="evaluation"] td'))).toMatch(/^\d/);
    const sparse = usageV2Fixture('sparse');
    expect(text(usage.querySelector('tr[data-usage="engagement-public"] td'))).toBe(String(sparse.cohorts[0]!.qualified.total));
    expect(text(usage.querySelector('tr[data-usage="engagement-session-venue"] td'))).toBe('nema objavljivog broja');
    expect(text(usage.querySelector('tr[data-usage="engagement-session-evaluation"] td'))).toBe('nema objavljivog broja');
    expect(text(usage)).toContain('Otvaranja stranica, 90 završenih dana (29. 8. – 26. 11. 2026.)');
    expect(text(usage)).toContain('nikad se ne zbrajaju');
    // One part failing never hides the other.
    renderUsage(usage, { stats: usageFixture('busy'), statsError: null, engagement: null, engagementError: null, loading: false });
    expect(usage.querySelector('tr[data-usage="venue"]')).not.toBeNull();
    expect(text(usage)).toContain('Otvaranja stranica trenutačno nisu dostupna.');
    expect(usage.querySelector('[data-sv-action="retry-usage"]')).not.toBeNull();
  });
});

describe('the static page agrees with the contract', () => {
  it('offers exactly the contract periods, day classes and bands, the default checked', () => {
    document.body.innerHTML = BODY;
    expect([...document.querySelectorAll<HTMLInputElement>('input[name="days"]')].map((i) => Number(i.value))).toEqual([...TRANSIT_REPORT_DAYS]);
    expect(document.querySelector<HTMLInputElement>('input[name="days"]:checked')!.value).toBe('90');
    expect([...document.querySelectorAll<HTMLInputElement>('input[name="day"]')].map((i) => i.value)).toEqual([...TRANSIT_DAY_CLASSES]);
    const bands = [...document.querySelectorAll<HTMLOptionElement>('select[name="band"] option')];
    expect(bands.map((o) => o.value)).toEqual([...TRANSIT_TIME_BANDS]);
    expect(bands.map((o) => o.textContent)).toEqual(TRANSIT_TIME_BANDS.map(bandLabel));
    expect(document.querySelector<HTMLSelectElement>('select[name="band"]')!.value).toBe('day');
  });
  it('states the publication policy with the gate\'s own numbers', () => {
    const P = WAIT_PUBLICATION_POLICY;
    expect(HTML).toContain(`najmanje ${P.minQualifiedHeadways} provjerenih razmaka između vozila u najmanje ${P.minServiceDates} dana`);
    expect(HTML).toContain(`najmanje ${P.minFreshJoinedPercent}&nbsp;% promatranog vremena`);
    expect(HTML).toContain(`najmanje ${P.minAccountedPercent}&nbsp;% planiranih polazaka`);
  });
});

// ---- the controller ------------------------------------------------------------------------------

interface Pending {
  url: string;
  resolve: (body: unknown, status?: number) => void;
}

function harness(answer: (url: string) => unknown | 'hold') {
  const calls: string[] = [];
  const held: Pending[] = [];
  const fetch = ((input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    calls.push(url);
    return new Promise<Response>((resolve, reject) => {
      const signal = init?.signal;
      signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      const reply = (body: unknown, status = 200): void => resolve(new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }));
      const a = answer(url);
      if (a === 'hold') held.push({ url, resolve: reply });
      else reply(a);
    });
  }) as typeof globalThis.fetch;
  return { fetch, calls, held };
}

function fixtureAnswer(shape: 'ready' | 'insufficient' = 'ready') {
  return (url: string): unknown => {
    const u = new URL(url, 'http://localhost');
    if (u.pathname === '/api/statistika/v2/catalogue') return catalogueFixture('ready');
    if (u.pathname === '/api/statistika/v2') {
      const p = u.searchParams;
      return reportFixture(shape, { days: Number(p.get('days')) as FixtureQuery['days'], day: p.get('day') as 'all', band: p.get('band') as 'day', platform: p.get('platform')!, route: p.get('route')!, direction: Number(p.get('direction')) as 0 | 1, proxy: p.get('proxy') as 'arrival' });
    }
    if (u.pathname === '/api/city/arrivals') return arrivalsFixture('ready', Date.now());
    if (u.pathname === '/api/statistika') return usageFixture('sparse');
    if (u.pathname === '/api/statistika/v2/usage') return usageV2Fixture('sparse');
    return { error: 'not-found' };
  };
}

describe('the controller', () => {
  let page: PageController | null = null;
  beforeEach(() => {
    document.body.innerHTML = BODY;
  });
  afterEach(() => {
    page?.stop();
    page = null;
    history.replaceState(null, '', '/');
  });

  it('resolves the default selection from the catalogue, writes it to the address and draws the answer', async () => {
    history.replaceState(null, '', '/statistika/?lagano=1');
    const h = harness(fixtureAnswer());
    page = startStatistikaPage({ fetch: h.fetch });
    await page.idle();
    const q = new URLSearchParams(location.search);
    expect([q.get('platform'), q.get('route'), q.get('direction'), q.get('proxy'), q.get('days'), q.get('band'), q.get('lagano')]).toEqual([DEFAULT_PLATFORM, '6', '1', 'arrival', '90', 'day', '1']);
    expect(text(document.querySelector('[data-sv="selection"]'))).toBe('Trg bana J. Jelačića (peron 2) · linija 6, smjer Sopot · dolazak na stajalište');
    expect(text(document.querySelector('.sv-figure-value'))).toBe('3–4');
    expect(document.querySelector<HTMLSelectElement>('select[name="platform"]')!.value).toBe(DEFAULT_PLATFORM);
    expect(document.querySelector('#detalji')!.hasAttribute('hidden')).toBe(false);
    expect(text(document.querySelector('[data-sv="announce"]'))).toContain('Prosječno čekanje od 3 do 4 min');
    expect(h.calls.filter((c) => c.startsWith('/api/statistika/v2?'))).toHaveLength(1);
  });

  it('rapid submits answered in reverse order: the newest view wins and the late answer is ignored', async () => {
    history.replaceState(null, '', '/statistika/');
    const base = fixtureAnswer();
    let hold = false;
    const h = harness((url) => (hold && url.startsWith('/api/statistika/v2?') ? 'hold' : base(url)));
    page = startStatistikaPage({ fetch: h.fetch });
    await page.idle();
    hold = true;
    const form = document.querySelector<HTMLFormElement>('form[data-sv="form"]')!;
    document.querySelector<HTMLInputElement>('input[name="days"][value="7"]')!.checked = true;
    form.requestSubmit();
    document.querySelector<HTMLInputElement>('input[name="days"][value="30"]')!.checked = true;
    form.requestSubmit();
    expect(h.held.map((p) => new URL(p.url, 'http://x').searchParams.get('days'))).toEqual(['7', '30']);
    expect(new URLSearchParams(location.search).get('days')).toBe('30');
    // The newest answers first, then the superseded one arrives late.
    h.held[1]!.resolve(base(h.held[1]!.url));
    await page.idle();
    h.held[0]!.resolve(base(h.held[0]!.url));
    await new Promise((r) => setTimeout(r, 0));
    expect(text(document.querySelector('[data-sv="period"]'))).toContain('30 završenih dana');
  });

  it('a failed report offers a retry that works, and falls back to the timetable meanwhile', async () => {
    history.replaceState(null, '', '/statistika/');
    const base = fixtureAnswer();
    let fail = true;
    const h = harness((url) => (fail && url.startsWith('/api/statistika/v2?') ? 'hold' : base(url)));
    page = startStatistikaPage({ fetch: h.fetch });
    await new Promise((r) => setTimeout(r, 10));
    h.held[0]!.resolve({ error: 'unavailable' }, 503);
    await page.idle();
    expect(text(document.querySelector('[data-sv="answer"] .state'))).toContain('greškom 503');
    expect(document.querySelector('[data-sv="now-compact"] .sv-arrival')).not.toBeNull();
    fail = false;
    document.querySelector<HTMLButtonElement>('[data-sv-action="retry-report"]')!.click();
    await page.idle();
    expect(text(document.querySelector('.sv-figure-value'))).toBe('3–4');
  });

  it('a newer wire version is refused as such, not half-drawn', async () => {
    history.replaceState(null, '', '/statistika/');
    const base = fixtureAnswer();
    const h = harness((url) => (url.startsWith('/api/statistika/v2?') ? { ...(base(url) as object), version: 3 } : base(url)));
    page = startStatistikaPage({ fetch: h.fetch });
    await page.idle();
    expect(text(document.querySelector('[data-sv="answer"] .state'))).toContain('druge inačice');
  });

  it('Sada polls only while visible and stops when the tab is hidden', async () => {
    history.replaceState(null, '', '/statistika/?prikaz=sada');
    const h = harness(fixtureAnswer());
    page = startStatistikaPage({ fetch: h.fetch });
    await page.idle();
    expect(document.querySelectorAll('[data-sv="answer"] .sv-arrival').length).toBe(4);
    expect(document.querySelector('#detalji')!.hasAttribute('hidden')).toBe(true);
    expect(h.calls.filter((c) => c.startsWith('/api/statistika/v2?'))).toHaveLength(0);
    const before = h.calls.length;
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
    await new Promise((r) => setTimeout(r, 30));
    expect(h.calls.length).toBe(before);
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
  });

  it('the view switch and popstate follow the address', async () => {
    history.replaceState(null, '', '/statistika/');
    const h = harness(fixtureAnswer());
    page = startStatistikaPage({ fetch: h.fetch });
    await page.idle();
    document.querySelector<HTMLAnchorElement>('[data-sv="views"] a[data-view="sada"]')!.click();
    await page.idle();
    expect(new URLSearchParams(location.search).get('prikaz')).toBe('sada');
    expect(document.querySelector('[data-sv="views"] a[data-view="sada"]')!.getAttribute('aria-current')).toBe('true');
    expect(text(document.querySelector('#sv-answer-h'))).toBe('Sljedeći dolasci');
    history.replaceState(null, '', '/statistika/?prikaz=razdoblje');
    window.dispatchEvent(new PopStateEvent('popstate'));
    await page.idle();
    expect(text(document.querySelector('#sv-answer-h'))).toBe('Prosječno čekanje u izmjerenom razdoblju');
  });
});
