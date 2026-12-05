// The wall instruments have one source each: e2e/wall.ts (one reading, the
// ten-minute rotation and its summary), e2e/recorders.ts (console, page errors,
// failed requests, HTTP >= 400, data status), e2e/scenes.ts (the eight
// fake-clock scenes), e2e/departures-fixture.ts (the board and the last-run
// file every scene reads) and the `{ now }` / `{ departures, lastRun }` options
// of e2e/experience-fixtures.ts and e2e/city-fixtures.ts. This file holds their
// numbers without a browser: page access is faked, the page-side reading runs
// in happy-dom from its own text, the fixtures are cross-checked against the
// app's own last-run loader and the shared arrivals join.
// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';
import type { Page } from '@playwright/test';
import {
  CALM_MOTION_MARK_IN_PAGE, CALM_MOTION_READ_IN_PAGE, CALM_MOTION_SPEC, CALM_MOTION_START_IN_PAGE, calmMotionFailures, calmChurnFailures, calmRestoreBeat, departureResortCredits, DEPARTURE_ENTRY_SETTLE_MS, DEPARTURE_ROW_MIN_PX, FIT_FULL_KEEPS_KINDS, IDLE_MUTATIONS_RESTORE_MAX,
  DEPARTURES_FIT_FULL, DEPARTURES_FIT_RESERVED, DEPARTURES_MAX, DEPARTURES_MIN, DEPARTURE_SENTENCE_RE, FIT_RAIL_FIRST_KIND, railsFirst, DISTINCT_SENTENCES_MIN, FIT_RESERVED_KINDS, LEAD_TEXT, NEARBY_HEAD_2KM, NEARBY_HEAD_RE, QR_MIN_PX, ROTATION_STEPS, ROTATION_STEP_MS,
  RAIL_SENTENCE_RE, SENTENCE_MAX_CHARS, SETTINGS_HOLD_MS, WALL_PROBES, WALL_SAMPLE_IN_PAGE, WALL_SAMPLE_SPEC, departureFailures, departureReads, fitDroppedOf, fittedDepartures, rotationFailures, sampleFailures,
  sampleRotation, sentenceTurns, summariseRotation, wallSample, type FitReading, type RotationRow, type WallPage, type WallRow, type WallSample,
} from '../../e2e/wall';
import { TILE_REQUESTS, attachRecorders, pathOf, summariseBody, type RecorderPage } from '../../e2e/recorders';
import { PORTRAIT_SCENES, SCENES, SCENE_IDS } from '../../e2e/scenes';
import {
  FIXTURE_LAST_DEPARTURES, departuresBoard, gtfsSeconds, lastRunSnapshot, serviceDays, trackedTrips,
} from '../../e2e/departures-fixture';
import { FIXTURE_STOP, experienceSnapshots, installKioskFeedFixture } from '../../e2e/experience-fixtures';
import { installCityFixture } from '../../e2e/city-fixtures';
import { scheduleInstant } from '../../worker/city/schedules';
import { arrivalsAt, type LiveVehicleRef } from '../../shared/city/arrivals';
import { lastDeparture, loadLastRun } from '../../app/src/core/lastrun';
import { isDaylight, sunTimes } from '../../app/src/ui/solar';
import { ENTER_CLEAR_MS, IMMINENT_ROW_MIN } from '../../app/src/common/timeline';
import { ROW_MIN_PX } from '../../app/src/city/nearby';
import { FIXTURE_NOW } from '../feed/fixture-contexts';
// Feed 000395's trip index, the one the departures fixture reads (e2e/departures-fixture.ts says why).
import tripData from '../fixtures/frames/2026-09-21-1715-1744/artefacts/zet-trips.json';
import { decodeTripIndex } from '../../shared/motion/trips';
import type { FeedItem } from '../../worker/feed/schema';

const MIN = 60_000;
const iso = (ms: number): string => new Date(ms).toISOString();

// --- helpers ---------------------------------------------------------------------------------
function row(over: Partial<WallRow>): WallRow {
  return { id: null, kind: 'departure', when: null, always: false, live: false, source: 'zet', title: '', whenText: '', sub: '', hasTime: true, text: '', caveat: false, ...over };
}
function sample(over: Partial<WallSample> = {}): WallSample {
  const rows = over.rows ?? [row({ id: 'trip-1', when: '2026-09-21T15:47:00.000Z', title: '6 Sopot', whenText: '2 min', text: '6 Sopot 2 min' })];
  return {
    at: Date.UTC(2026, 8, 21, 15, 45), place: 'Kvaternikov trg', sentence: 'Tramvaj 6 kreće za dvije minute.', kicker: 'promet', kickerText: 'Promet',
    validUntil: '2026-09-21T15:45:20.000Z', sentenceChars: 32, sentenceOverflow: false, sentenceEllipsis: false, head: NEARBY_HEAD_2KM,
    hiddenRows: 0, departures: rows.filter((r) => r.kind === 'departure').length, fitDropped: [], fitOverflow: false, solarRows: rows.filter((r) => r.kind === 'solar').length, liveRows: rows.filter((r) => r.live).length,
    pills: '6|12|17', bodies: 41, zoom: '14.20', feed: 'live', mapStatus: 'ready', unlabelled: 0, markers: 12, frame: '6', mapNotes: 0,
    theme: 'light', code: 'ABCD·EFGH', codeState: 'live', qr: { w: 240, h: 240 }, lead: LEAD_TEXT, strip: 'Mirno · DHMZ · EMSC', stripHasClock: false,
    pharmacy: '24/7 Ilica 1', pharmacySymbols: 1, controls: 0, controlNames: [], retiredChrome: 0, settingsOpen: false, stopBoardOpen: false, radar: null, headings: [],
    ...over,
    rows,
  };
}
const rect = (w: number, h: number): DOMRect => ({ x: 0, y: 0, left: 0, top: 0, right: w, bottom: h, width: w, height: h, toJSON: () => ({}) }) as DOMRect;

describe('decision 11: bounded departure re-sort accounting', () => {
  const swap = (line: HTMLElement): void => { line.insertBefore(line.children[1]!, line.children[0]!); };
  const record = (actions: ((line: HTMLElement) => void)[], detailMax = CALM_MOTION_SPEC.detailMax) => {
    document.body.innerHTML = '<section data-testid="nearby"><ol data-testid="nearby-rows"><li class="nearby-row" data-kind="departures" data-id="departures"></li></ol></section>';
    const line = document.querySelector<HTMLElement>('li')!;
    for (const id of ['32', '6', '17']) {
      const cell = document.createElement('span');
      cell.className = 'k-dep-cell';
      cell.dataset.id = `dep:${id}`;
      cell.dataset.cell = String(line.children.length + 1);
      line.append(cell);
    }
    // Exercise the same self-contained functions serialized to the browser.
    const start = new Function(`return (${String(CALM_MOTION_START_IN_PAGE)});`)() as typeof CALM_MOTION_START_IN_PAGE;
    const read = new Function(`return (${String(CALM_MOTION_READ_IN_PAGE)});`)() as typeof CALM_MOTION_READ_IN_PAGE;
    const spec = { ...CALM_MOTION_SPEC, detailMax };
    start(spec);
    for (const action of actions) { action(line); CALM_MOTION_MARK_IN_PAGE(spec); }
    return read(spec);
  };
  const extra = (line: HTMLElement, n: number): void => {
    for (let i = 0; i < n; i++) line.closest('section')!.append(document.createElement('b'));
  };

  it.each([2, 3, 4])('credits only the first two of %i distinct re-sort batches', (n) => {
    const r = record(Array.from({ length: n }, () => swap));
    expect(r).toMatchObject({ mutations: 2 * n, churn: 2 * n, turnovers: 0, rebuilt: [] });
    expect(departureResortCredits(r).size).toBe(4);
    const raw = JSON.stringify(r);
    // A third re-sort is two churn records, permitted by the unchanged idle allowance. A fourth exceeds it.
    expect(calmMotionFailures(r)).toHaveLength(n === 4 ? 1 : 0);
    expect(calmChurnFailures(r)).toHaveLength(n === 4 ? 1 : 0);
    expect(JSON.stringify(r)).toBe(raw);
    const batches = r.detail!.records.map((entry) => entry.batch);
    expect(new Set(batches).size).toBe(n);
    for (let i = 0; i < r.detail!.records.length; i += 2) {
      expect(r.detail!.records[i]!.removes[0]!.node).toBe(r.detail!.records[i + 1]!.adds[0]!.node);
    }
  });

  it('counts two cell moves in one batch as one re-sort, not two', () => {
    const multiple = (line: HTMLElement): void => {
      line.insertBefore(line.children[2]!, line.children[0]!);
      line.insertBefore(line.children[2]!, line.children[0]!);
    };
    const r = record([multiple, swap, swap]);
    expect(r).toMatchObject({ mutations: 8, churn: 8 });
    expect(departureResortCredits(r).size).toBe(6);
    expect(calmMotionFailures(r)).toEqual([]);
    expect(calmChurnFailures(r)).toEqual([]);
  });

  it('retains other churn beside valid re-sorts', () => {
    const r = record([swap, (line) => { swap(line); extra(line, 3); }]);
    expect(r).toMatchObject({ mutations: 7, churn: 7 });
    expect(departureResortCredits(r).size).toBe(4);
    expect(calmMotionFailures(r)).toHaveLength(1);
    expect(calmChurnFailures(r)).toHaveLength(1);
  });

  it('does not credit non-departure moves, different objects, unpaired batches or truncated logs', () => {
    const r = record([swap, swap]);
    for (const change of [
      (copy: typeof r) => { copy.detail!.dropped = 1; },
      (copy: typeof r) => { copy.detail!.records.pop(); },
      (copy: typeof r) => { for (const entry of copy.detail!.records) for (const node of [...entry.adds, ...entry.removes]) node.tag = 'li'; },
      (copy: typeof r) => { for (const entry of copy.detail!.records) for (const node of [...entry.adds, ...entry.removes]) node.departureCell = false; },
      (copy: typeof r) => { for (const entry of copy.detail!.records) for (const node of [...entry.adds, ...entry.removes]) node.key = node.key!.replace('|dep:', '|event:'); },
      (copy: typeof r) => { for (const entry of copy.detail!.records) for (const node of entry.adds) node.node = 999; },
      (copy: typeof r) => { copy.detail!.records.forEach((entry, i) => { entry.batch = i; }); },
    ]) {
      const copy: typeof r = JSON.parse(JSON.stringify(r));
      change(copy);
      expect(departureResortCredits(copy).size).toBe(0);
      expect(calmMotionFailures(copy)).toHaveLength(1);
      expect(calmChurnFailures(copy)).toHaveLength(1);
    }
    expect(departureResortCredits(record([swap, swap], 2)).size).toBe(0);
  });

  it('rejects no-op moves and repeated moves of one key inside a batch', () => {
    for (const action of [
      (line: HTMLElement) => { line.append(line.lastElementChild!); line.append(line.lastElementChild!); },
      (line: HTMLElement) => { swap(line); swap(line); },
      (line: HTMLElement) => { swap(line); swap(line); swap(line); },
    ]) {
      const r = record([action]);
      expect(departureResortCredits(r).size).toBe(0);
      expect(calmMotionFailures(r)).toHaveLength(1);
      expect(calmChurnFailures(r)).toHaveLength(1);
    }
    const mixed = record([(line) => { line.append(line.lastElementChild!); swap(line); }]);
    // happy-dom omits siblings on addition records. Native append of the existing last cell has the same
    // previous sibling ("6") as its removal; supply that native evidence for the helper's no-op check.
    mixed.detail!.records[1]!.previous = '|dep:6';
    expect(mixed.mutations).toBe(4);
    expect(departureResortCredits(mixed).size).toBe(2); // only the real change, not the same-position append
    expect(calmMotionFailures(mixed)).toEqual([]);
  });

  it('keeps rebuilt-node failures strict even when other re-sorts qualify', () => {
    const r = record([swap, swap, (line) => { line.children[2]!.replaceWith(line.children[2]!.cloneNode(true)); }]);
    expect(r.rebuilt).toEqual(['|dep:17']);
    expect(calmMotionFailures(r)).toEqual([expect.stringContaining('re-created: |dep:17')]);
    expect(calmChurnFailures(r)).toEqual([expect.stringContaining('re-created: |dep:17')]);
  });

  it('does not double-credit reveal pairs or replenish the two-sort allowance after them', () => {
    const r = record([
      (line) => { swap(line); line.parentElement!.dataset.reveal = 'page:9'; },
      (line) => { swap(line); delete line.parentElement!.dataset.reveal; },
      swap, swap,
    ]);
    expect(calmMotionFailures(r)).toEqual([expect.stringContaining('outside its 2 reveal pair(s)')]);
    expect(calmChurnFailures(r)).toEqual([expect.stringContaining('outside its 2 reveal pair(s)')]);
    const over = record([(line) => { swap(line); extra(line, 5); line.parentElement!.dataset.reveal = 'page:9'; }]);
    expect(calmMotionFailures(over)).toEqual([expect.stringContaining('7 structural mutations under the timeline across the reveal')]);
    expect(calmChurnFailures(over)).toEqual([expect.stringContaining('7 structural mutations beyond row turnovers')]);
  });
});

// --- the probe contract and the numbers --------------------------------------------------------
describe('the wall probes and numbers', () => {
  it('reads the §15.6 names: kiosk-context for the place, the sentence with its kicker and text, the timeline, the map, kiosk-code', () => {
    expect(WALL_PROBES.place).toBe('[data-testid=kiosk-context]');
    expect(WALL_PROBES.sentence).toBe('[data-testid=kiosk-sentence]');
    expect(WALL_PROBES.sentenceKicker).toBe('[data-testid=kiosk-sentence-kicker]');
    expect(WALL_PROBES.sentenceText).toBe('[data-testid=kiosk-sentence-text]');
    expect(WALL_PROBES.row).toBe('[data-testid=nearby] .nearby-row');
    expect(WALL_PROBES.map).toBe('[data-testid=kiosk-map]');
    expect(WALL_PROBES.mapNote).toBe('[data-testid=map-note]');
    expect(WALL_PROBES.stopBoard).toBe('[data-testid=stop-board]');
    expect(WALL_PROBES.code).toContain('[data-testid=kiosk-code]');
    expect(WALL_PROBES.brand).toBe('[data-testid=kiosk-brand]');
    expect(WALL_PROBES.controlExempt).toBe('[data-testid=kiosk-qr], [data-testid=kiosk-brand]');
  });

  it('80 characters, 1–3 departures, QR 240 px, a 900 ms hold, 300 readings 2 s apart (ten minutes), a floor of 3 distinct sentences', () => {
    expect(SENTENCE_MAX_CHARS).toBe(80);
    expect(DEPARTURES_MAX).toBe(3);
    expect(QR_MIN_PX).toBe(240);
    expect(SETTINGS_HOLD_MS).toBe(900);
    expect(ROTATION_STEPS * ROTATION_STEP_MS).toBe(600_000);
    expect(DISTINCT_SENTENCES_MIN).toBe(3);
  });

  it('the head is measured per place, and reads "U blizini · 2 km · ~15 min" at 2.0 km; the lead is byte-exact', () => {
    expect(NEARBY_HEAD_RE.test(NEARBY_HEAD_2KM)).toBe(true);
    expect(NEARBY_HEAD_RE.test('U blizini · 2,2 km · ~16 min')).toBe(true);
    expect(NEARBY_HEAD_RE.test('U blizini · 2.2 km · ~16 min')).toBe(false);
    expect(NEARBY_HEAD_2KM).toBe('U blizini · 2 km · ~15 min');
    expect(LEAD_TEXT).toBe('Skeniraj za 10 minuta grada.');
  });
});

// --- one reading ---------------------------------------------------------------------------------
describe('one reading of the wall', () => {
  it('wallSample ships the probes and the patterns; the page-side source names no module identifier', async () => {
    let shipped: { fn: string; arg: unknown } | null = null;
    const page = { evaluate: (fn: unknown, arg: unknown) => { shipped = { fn: String(fn), arg }; return Promise.resolve(sample()); } } as unknown as Pick<Page, 'evaluate'>;
    await wallSample(page);
    expect(shipped!.fn).toBe(String(WALL_SAMPLE_IN_PAGE));
    expect(shipped!.arg).toEqual(WALL_SAMPLE_SPEC);
    expect(JSON.parse(JSON.stringify(WALL_SAMPLE_SPEC))).toEqual(WALL_SAMPLE_SPEC);
    expect(shipped!.fn).not.toMatch(/\b(WALL_PROBES|WALL_SAMPLE_SPEC|DISCL|CLOCK_RE|ELLIPSIS_RE|SENTENCE_MAX_CHARS|QR_MIN_PX)\b/);
  });

  it('reads the header, the list, the map probes, the card and the footer, counting only the controls a passer-by can press', () => {
    const shippedFn = new Function(`return (${String(WALL_SAMPLE_IN_PAGE)});`)() as typeof WALL_SAMPLE_IN_PAGE;
    document.documentElement.dataset.themeResolved = 'dark';
    document.body.innerHTML = `
      <div class="kiosk"><header class="k-head"><button data-testid="kiosk-brand">Kaj ima?</button><p data-testid="kiosk-context">Kvaternikov trg</p>
        <p data-testid="kiosk-sentence" data-kicker="promet" data-valid-until="2026-09-21T15:45:20.000Z"><span data-testid="kiosk-sentence-kicker">Promet</span><span data-testid="kiosk-sentence-text">Tramvaj 6 kreće za dvije minute.</span></p></header>
      <section data-testid="kiosk-invitation"><div data-testid="kiosk-map-host" data-frame="6"><div data-testid="kiosk-map" data-map-status="ready" data-zoom="14.20" data-pills="6|12|17" data-bodies="41" data-feed="live" data-unlabelled="0" data-markers="12"></div></div>
        <aside><section data-testid="nearby" data-fit-dropped="" data-fit-overflow="0"><h2 data-testid="nearby-head">U blizini · 2 km · ~15 min</h2><ol data-testid="nearby-rows">
          <li class="nearby-row" data-id="trip-1" data-kind="departure" data-when="2026-09-21T15:47:00.000Z" data-live="1" data-source="zet"><span class="nearby-title">6 Sopot</span><span class="nearby-when"><time>2 min</time></span></li>
          <li class="nearby-row" data-id="sun" data-kind="solar" data-when="2026-09-21T16:57:00.000Z" data-source="solar"><span class="nearby-title">Zalazak sunca</span><span class="nearby-when"><time>18:57</time></span></li>
          <li class="nearby-row" data-id="story" data-kind="always" data-always="1" data-source="city"><span class="nearby-title">Kvaternikov trg</span><span class="nearby-when">uvijek</span><span class="nearby-sub">Podatak iz registra, nije provjera uživo.</span></li>
        </ol></section>
        <article data-testid="kiosk-invite"><h1 class="k-lead">Skeniraj za 10 minuta grada.</h1><p data-testid="kiosk-code" data-state="live">ABCD·EFGH</p>
          <button data-testid="pair-copy" aria-label="Kopiraj kod"></button><a data-testid="pair-url" href="" hidden></a><div data-testid="kiosk-qr"><svg></svg><a href="/s/">QR</a></div></article></aside></section>
      <footer data-testid="safety-strip"><span data-testid="strip-verdict">Mirno</span><span data-testid="strip-pharmacy"><span data-symbol="pharmacy">+</span> 24/7 Ilica 1</span><span data-testid="strip-sources">DHMZ · EMSC</span></footer></div>`;
    for (const el of document.body.querySelectorAll<HTMLElement>('*')) el.getBoundingClientRect = () => rect(100, 40);
    document.querySelector<SVGElement>('[data-testid=kiosk-qr] svg')!.getBoundingClientRect = () => rect(250, 250);
    try {
      const s = shippedFn(WALL_SAMPLE_SPEC);
      expect(s).toMatchObject({
        place: 'Kvaternikov trg', sentence: 'Tramvaj 6 kreće za dvije minute.', kicker: 'promet', kickerText: 'Promet', validUntil: '2026-09-21T15:45:20.000Z',
        sentenceChars: 32, sentenceOverflow: false, sentenceEllipsis: false, head: NEARBY_HEAD_2KM, departures: 1, fitDropped: [], fitOverflow: false, solarRows: 1, liveRows: 1,
        pills: '6|12|17', bodies: 41, zoom: '14.20', feed: 'live', mapStatus: 'ready', unlabelled: 0, markers: 12, frame: '6', mapNotes: 0,
        theme: 'dark', code: 'ABCD·EFGH', codeState: 'live', qr: { w: 250, h: 250 }, lead: LEAD_TEXT, stripHasClock: false, pharmacySymbols: 1,
        settingsOpen: false, stopBoardOpen: false,
      });
      expect(s.rows.map((r) => [r.id, r.kind, r.when, r.always, r.live, r.hasTime, r.caveat])).toEqual([
        ['trip-1', 'departure', '2026-09-21T15:47:00.000Z', false, true, true, false],
        ['sun', 'solar', '2026-09-21T16:57:00.000Z', false, false, true, false],
        ['story', 'always', null, true, false, false, true],
      ]);
      expect(s.rows[0]).toMatchObject({ title: '6 Sopot', whenText: '2 min', source: 'zet' });
      // The brand (the long press) and everything inside the QR are exempt; the hidden link is not pressable; the copy button is.
      expect(s.controls).toBe(1);
      expect(s.controlNames).toEqual(['button "Kopiraj kod"']);
      expect(s.retiredChrome).toBe(1);
      expect(sampleFailures(s)).toEqual([
        '1 control(s) a passer-by can press (target 0): button "Kopiraj kod"',
        '1 retired operator control(s) still in the DOM ([data-testid=kiosk-settings], [data-testid=kiosk-theme], [data-action=pause-highlights], [data-testid=pair-copy], [data-testid=kiosk-stop-presentation])',
      ]);
      document.querySelector('[data-testid=strip-sources]')!.textContent = 'DHMZ 17:30 · EMSC';
      expect(shippedFn(WALL_SAMPLE_SPEC).stripHasClock).toBe(true);
      // R4: the radar inset reads null while absent, true while on the page, false while hidden.
      expect(s.radar).toBeNull();
      const host = document.querySelector<HTMLElement>('[data-testid=kiosk-map-host]')!;
      host.insertAdjacentHTML('beforeend', '<figure data-testid="radar-inset"><img alt=""></figure>');
      const radar = document.querySelector<HTMLElement>('[data-testid=radar-inset]')!;
      expect(shippedFn(WALL_SAMPLE_SPEC).radar).toBe(false); // no painted box yet
      radar.getBoundingClientRect = () => rect(100, 40);
      expect(shippedFn(WALL_SAMPLE_SPEC).radar).toBe(true);
      for (const style of ['opacity:0', 'display:none', 'visibility:hidden']) {
        radar.style.cssText = style;
        expect(shippedFn(WALL_SAMPLE_SPEC).radar).toBe(false);
      }
      radar.style.cssText = '';
      host.style.opacity = '0';
      expect(shippedFn(WALL_SAMPLE_SPEC).radar).toBe(false);
      host.style.opacity = '';
      radar.hidden = true;
      expect(shippedFn(WALL_SAMPLE_SPEC).radar).toBe(false);
    } finally {
      delete document.documentElement.dataset.themeResolved;
    }
  });

  it('a hidden, an offscreen and a clipped departure are not on the wall: they never satisfy "a departure in every reading"', () => {
    const shippedFn = new Function(`return (${String(WALL_SAMPLE_IN_PAGE)});`)() as typeof WALL_SAMPLE_IN_PAGE;
    const at = (top: number): DOMRect => ({ x: 0, y: top, left: 0, top, right: 300, bottom: top + 60, width: 300, height: 60, toJSON: () => ({}) }) as DOMRect;
    const li = (id: string, extra = ''): string => `<li class="nearby-row" data-id="${id}" data-kind="departure" data-when="2026-09-21T15:47:00.000Z"${extra}><span class="nearby-title">6 Sopot</span><time>2 min</time></li>`;
    document.body.innerHTML = `<section data-testid="nearby"><ol data-testid="nearby-rows" style="overflow: hidden">${li('hidden', ' hidden')}${li('none', ' style="display: none"')}${li('offscreen')}${li('clipped')}</ol></section>`;
    const boxes: Record<string, DOMRect> = { hidden: at(0), none: at(0), offscreen: at(innerHeight + 200), clipped: at(320) };
    for (const id of Object.keys(boxes)) document.querySelector<HTMLElement>(`[data-id=${id}]`)!.getBoundingClientRect = () => boxes[id];
    const list = document.querySelector<HTMLElement>('[data-testid=nearby-rows]')!;
    list.getBoundingClientRect = () => ({ ...at(0), bottom: 300, height: 300 }) as DOMRect;
    document.querySelector<HTMLElement>('[data-testid=nearby]')!.getBoundingClientRect = () => ({ ...at(0), bottom: 300, height: 300 }) as DOMRect;
    const none = shippedFn(WALL_SAMPLE_SPEC);
    expect(none).toMatchObject({ departures: 0, hiddenRows: 4, rows: [] });
    expect(sampleFailures(none)).toContain('0 departure rows (target 1–3)');
    expect(summariseRotation([none]).departuresEverySample).toBe(false);
    // The same row moved inside the list's box is on the wall.
    boxes.clipped = at(200);
    const one = shippedFn(WALL_SAMPLE_SPEC);
    expect(one.rows.map((r) => r.id)).toEqual(['clipped']);
    expect(one).toMatchObject({ departures: 1, hiddenRows: 3 });
  });

  it('a transparent, an invisible, a collapsed, a zero-size and a sideways-offscreen departure are hidden rows, never departures', () => {
    const shippedFn = new Function(`return (${String(WALL_SAMPLE_IN_PAGE)});`)() as typeof WALL_SAMPLE_IN_PAGE;
    const box = (left: number, top: number, width = 300, height = 60): DOMRect => ({ x: left, y: top, left, top, right: left + width, bottom: top + height, width, height, toJSON: () => ({}) }) as DOMRect;
    const li = (id: string, extra = ''): string => `<li class="nearby-row" data-id="${id}" data-kind="departure" data-when="2026-09-21T15:47:00.000Z"${extra}><span class="nearby-title">6 Sopot</span><time>2 min</time></li>`;
    document.body.innerHTML = `<section data-testid="nearby"><ol data-testid="nearby-rows">${li('transparent', ' style="opacity: 0"')}${li('invisible', ' style="visibility: hidden"')}${li('collapsed', ' style="display: none"')}${li('zero')}${li('sideways')}${li('shown')}</ol></section>`;
    const boxes: Record<string, DOMRect> = { transparent: box(0, 0), invisible: box(0, 60), collapsed: box(0, 120), zero: box(0, 180, 0, 0), sideways: box(innerWidth + 20, 240), shown: box(0, 300) };
    for (const id of Object.keys(boxes)) document.querySelector<HTMLElement>(`[data-id=${id}]`)!.getBoundingClientRect = () => boxes[id];
    const one = shippedFn(WALL_SAMPLE_SPEC);
    expect(one.rows.map((r) => r.id)).toEqual(['shown']);
    expect(one).toMatchObject({ departures: 1, hiddenRows: 5 });
    // The row alone, made transparent: no departure is left, and the reading fails.
    document.querySelector<HTMLElement>('[data-id=shown]')!.style.opacity = '0';
    const none = shippedFn(WALL_SAMPLE_SPEC);
    expect(none).toMatchObject({ departures: 0, hiddenRows: 6, rows: [] });
    expect(sampleFailures(none)).toContain('0 departure rows (target 1–3)');
  });

  it('a clock anywhere in the footer is caught, not only in its sources', () => {
    const shippedFn = new Function(`return (${String(WALL_SAMPLE_IN_PAGE)});`)() as typeof WALL_SAMPLE_IN_PAGE;
    document.body.innerHTML = '<footer data-testid="safety-strip"><span data-testid="strip-verdict">Mirno od 17:30</span><span data-testid="strip-pharmacy">24/7 Ilica 1</span><span data-testid="strip-sources">DHMZ · EMSC</span></footer>';
    const s = shippedFn(WALL_SAMPLE_SPEC);
    expect(s.stripHasClock).toBe(true);
    expect(sampleFailures(s)).toContain('the footer prints a clock time: "Mirno od 17:30 24/7 Ilica 1 DHMZ · EMSC"');
    document.querySelector('[data-testid=strip-verdict]')!.textContent = 'Mirno';
    expect(shippedFn(WALL_SAMPLE_SPEC).stripHasClock).toBe(false);
    // A clock split across elements is still a clock.
    document.querySelector('[data-testid=strip-verdict]')!.innerHTML = 'Mirno od <b>17</b>:30';
    expect(shippedFn(WALL_SAMPLE_SPEC).stripHasClock).toBe(true);
  });

  it('a wall without the new probes reads as empty, never throws, and each gap is a named failure', () => {
    const shippedFn = new Function(`return (${String(WALL_SAMPLE_IN_PAGE)});`)() as typeof WALL_SAMPLE_IN_PAGE;
    document.body.innerHTML = '<main class="kiosk"><p class="k-brand">Kaj ima?</p></main>';
    const s = shippedFn(WALL_SAMPLE_SPEC);
    expect(s).toMatchObject({ place: '', sentence: '', rows: [], departures: 0, unlabelled: null, qr: null, controls: 0 });
    const failures = sampleFailures(s);
    expect(failures).toContain('the place ([data-testid=kiosk-context]) is empty: the wall names a stop or street, "Zagreb" for the whole city');
    expect(failures).toContain('0 departure rows (target 1–3)');
    expect(failures).toContain('the map has no data-unlabelled probe ([data-testid=kiosk-map])');
    expect(failures).toContain('the QR SVG is missing (target ≥ 240 × 240 px)');
  });

  it('the fitted departure count: three by day, two beside a first, last or notice row, of those the list offered', () => {
    expect([DEPARTURES_FIT_FULL, DEPARTURES_FIT_RESERVED, FIT_RESERVED_KINDS]).toEqual([3, 2, ['first', 'last', 'notice']]);
    const deps = (n: number): WallRow[] => Array.from({ length: n }, (_, i) => row({ id: `trip-${i}`, when: '2026-09-29T10:00:00.000Z' }));
    const at1200 = Date.UTC(2026, 8, 29, 10, 0);
    // The Tuesday shape: one departure shown, two dropped with an event, at 12:00 Zagreb.
    const tuesday = sample({ at: at1200, rows: [...deps(1), row({ id: 'closure-1', kind: 'closure', when: '2026-09-29T14:00:00.000Z' })], fitDropped: ['departure', 'departure', 'event'] });
    expect(fittedDepartures(tuesday)).toBe(3);
    expect(departureFailures(tuesday)).toEqual(['1 departure rows where the list offered 3 and the fit keeps 3 (left out: departure departure event)']);
    expect(sampleFailures(tuesday)).toEqual(['1 departure rows where the list offered 3 and the fit keeps 3 (left out: departure departure event)']);
    // Two shown beside a last row with one dropped: the reserved row costs the third.
    const night = sample({ rows: [...deps(2), row({ id: 'last-6', kind: 'last', when: '2026-09-29T22:40:00.000Z' })], fitDropped: ['departure'] });
    expect(fittedDepartures(night)).toBe(2);
    expect(departureFailures(night)).toEqual([]);
    // The same two shown beside a notice, and with nothing reserved they fail.
    expect(departureFailures(sample({ rows: [...deps(2), row({ id: 'notice-1', kind: 'notice', when: '2026-09-29T22:40:00.000Z' })], fitDropped: ['departure'] }))).toEqual([]);
    expect(departureFailures(sample({ rows: deps(2), fitDropped: ['departure'] }))).toEqual(['2 departure rows where the list offered 3 and the fit keeps 3 (left out: departure)']);
    // One shown and nothing dropped: the list offered one.
    expect(fittedDepartures(sample({ rows: deps(1), fitDropped: [] }))).toBe(1);
    expect(departureFailures(sample({ rows: deps(1), fitDropped: [] }))).toEqual([]);
    // One shown beside a last row, two dropped: the floor is two, one is short.
    expect(departureFailures(sample({ rows: [...deps(1), row({ id: 'last-6', kind: 'last' })], fitDropped: ['departure', 'departure'] }))).toEqual(['1 departure rows where the list offered 3 and the fit keeps 2 (left out: departure departure)']);
    // Rows other than departures dropped change nothing, and the offer never passes three.
    expect(departureFailures(sample({ rows: deps(3), fitDropped: ['event', 'departure', 'closure'] }))).toEqual([]);
  });

  it('a list without the data-fit-dropped probe is a failure of its own, never a pass', () => {
    const bare = sample({ fitDropped: null, fitOverflow: null });
    expect(fittedDepartures(bare)).toBeNull();
    expect(departureFailures(bare)).toEqual(['the list carries no data-fit-dropped probe (the fitted departure count cannot be judged)']);
    expect(sampleFailures(bare)).toEqual(['the list carries no data-fit-dropped probe (the fitted departure count cannot be judged)']);
    // A reading recorded before the probe existed has no field at all.
    const { fitDropped: _d, fitOverflow: _o, ...old } = sample();
    expect(departureFailures(old as WallSample)).toHaveLength(1);
    expect(summariseRotation([bare, sample()])).toMatchObject({ departuresUnderFit: 1, fitOverflowReadings: 0 });
  });

  it('the parser reads the list\'s kinds, a comma or an id after a colon included, and the in-page copy agrees', () => {
    expect(fitDroppedOf(undefined)).toBeNull();
    expect(fitDroppedOf('')).toEqual([]);
    expect(fitDroppedOf('event closure')).toEqual(['event', 'closure']);
    expect(fitDroppedOf(' departure,departure  event ')).toEqual(['departure', 'departure', 'event']);
    expect(fitDroppedOf('event:abc closure:x:y')).toEqual(['event', 'closure']);
    const shippedFn = new Function(`return (${String(WALL_SAMPLE_IN_PAGE)});`)() as typeof WALL_SAMPLE_IN_PAGE;
    document.body.innerHTML = '<section data-testid="nearby" data-fit-dropped="event closure" data-fit-overflow="1"><ol data-testid="nearby-rows"></ol></section>';
    expect(shippedFn(WALL_SAMPLE_SPEC)).toMatchObject({ fitDropped: ['event', 'closure'], fitOverflow: true });
    document.querySelector('[data-testid=nearby]')!.setAttribute('data-fit-dropped', '');
    document.querySelector('[data-testid=nearby]')!.setAttribute('data-fit-overflow', '0');
    expect(shippedFn(WALL_SAMPLE_SPEC)).toMatchObject({ fitDropped: [], fitOverflow: false });
    document.querySelector('[data-testid=nearby]')!.removeAttribute('data-fit-dropped');
    document.querySelector('[data-testid=nearby]')!.removeAttribute('data-fit-overflow');
    expect(shippedFn(WALL_SAMPLE_SPEC)).toMatchObject({ fitDropped: null, fitOverflow: null });
  });

  it('a rotation counts the readings that fall short of the fit, the rows it left out by kind and the overflow', () => {
    const short = sample({ fitDropped: ['departure', 'event'], fitOverflow: true });
    const fine = sample({ fitDropped: ['event'], fitOverflow: false });
    const r = summariseRotation([short, fine, fine]);
    expect(r).toMatchObject({ departuresUnderFit: 1, fitDroppedByKind: { departure: 1, event: 3 }, fitOverflowReadings: 1 });
    expect(rotationFailures(r).some((f) => f.startsWith('1 reading(s) with fewer departure rows than the fit keeps'))).toBe(true);
    expect(rotationFailures(summariseRotation([fine, fine])).some((f) => /fit keeps/.test(f))).toBe(false);
  });

  it('beside a reserved row a full list keeps what it holds: lastTrams2240 at 22:49, one two-line departure beside the promises and a closure', () => {
    expect(DEPARTURE_ROW_MIN_PX).toBe(ROW_MIN_PX);
    expect(FIT_FULL_KEEPS_KINDS).toEqual(['first', 'last', 'notice', 'closure']);
    // The integrated tree's reading at 22:49:02 Zagreb (1920×1080, a 459 px list): 109 + 89 + 64 + 89 + 89 = 439 px.
    const promises = [
      row({ id: 'last:2026-09-21', kind: 'last', when: '2026-09-21T21:31:00.000Z' }),
      row({ id: 'closure:gunduliceva', kind: 'closure', when: '2026-09-22T00:40:00.000Z' }),
      row({ id: 'first:2026-09-22', kind: 'first', when: '2026-09-22T02:13:00.000Z' }),
      row({ id: 'always:pharmacy', kind: 'pharmacy', when: null, always: true }),
    ];
    const tram = row({ id: 'dep:0_23_101_1_11288', when: '2026-09-21T20:50:00.000Z', title: '1 Zapadni kolodvor' });
    const at2249 = sample({ at: Date.UTC(2026, 8, 21, 20, 49, 2), rows: [tram, ...promises], fitDropped: ['departure', 'departure', 'closure', 'solar'], listRoom: 19.8 });
    expect(fittedDepartures(at2249)).toBe(1);
    expect(departureFailures(at2249)).toEqual([]);
    const short = '1 departure rows where the list offered 3 and the fit keeps 2 (left out: departure departure closure solar)';
    // Room for a one-line departure (64 px) left in the box: the floor of two stands.
    expect(departureFailures({ ...at2249, listRoom: DEPARTURE_ROW_MIN_PX })).toEqual([short]);
    // A reading without the room (recorded before it) or with a row clipped is judged by the floor alone.
    expect(departureFailures({ ...at2249, listRoom: undefined })).toEqual([short]);
    expect(departureFailures({ ...at2249, listRoom: null })).toEqual([short]);
    expect(departureFailures({ ...at2249, hiddenRows: 1 })).toEqual([short]);
    // A row the fit drops before a second departure fills the list instead (an event, a solar row, a second timeless row): red.
    for (const extra of [row({ id: 'event-1', kind: 'event', when: '2026-09-21T21:00:00.000Z' }), row({ id: 'solar-1', kind: 'solar', when: '2026-09-22T04:42:00.000Z' }), row({ id: 'always:heritage', kind: 'heritage', when: null, always: true })]) {
      expect(departureFailures({ ...at2249, rows: [tram, ...promises.slice(0, 3), extra, promises[3]!] })).toHaveLength(1);
    }
    // With no reserved row the day floor of three stands, full list or not (the 29 September shape).
    expect(departureFailures({ ...at2249, rows: [tram, promises[1]!, promises[3]!] })).toEqual(['1 departure rows where the list offered 3 and the fit keeps 3 (left out: departure departure closure solar)']);
    // The sampler reads no room without a painted row.
    const shippedFn = new Function(`return (${String(WALL_SAMPLE_IN_PAGE)});`)() as typeof WALL_SAMPLE_IN_PAGE;
    document.body.innerHTML = '<section data-testid="nearby" data-fit-dropped=""><ol data-testid="nearby-rows"></ol></section>';
    expect(shippedFn(WALL_SAMPLE_SPEC)).toMatchObject({ listRoom: null });
    expect(summariseRotation([at2249, { ...at2249, listRoom: 70 }])).toMatchObject({ departuresUnderFit: 1 });
  });

  it('trains placed before the departures (reduced and silent, U2 §0.1) fill their place: one fewer each, never under one', () => {
    expect(FIT_RAIL_FIRST_KIND).toBe('rail');
    const rail = (i: number): WallRow => row({ id: `rail:hz:${i}`, kind: 'rail', source: 'hz', when: `2026-09-29T05:5${i}:00.000Z` });
    const deps = (n: number): WallRow[] => Array.from({ length: n }, (_, i) => row({ id: `trip-${i}`, when: '2026-09-29T06:00:00.000Z' }));
    const closure = row({ id: 'closure-1', kind: 'closure', when: '2026-09-29T14:00:00.000Z' });
    const last = row({ id: 'last-6', kind: 'last', when: '2026-09-29T21:40:00.000Z' });
    const dropped = ['departure', 'departure'];
    // Silent (railMax 3): three trains above one timetable departure, the other two left out beside a closure.
    const silent = sample({ rows: [rail(0), rail(1), rail(2), ...deps(1), closure], fitDropped: dropped });
    expect(railsFirst(silent.rows).map((r) => r.id)).toEqual(['rail:hz:0', 'rail:hz:1', 'rail:hz:2']);
    expect(fittedDepartures(silent)).toBe(1);
    expect(departureFailures(silent)).toEqual([]);
    // Reduced (railMax 2): 3 - 2.
    expect(fittedDepartures(sample({ rows: [rail(0), rail(1), ...deps(1), closure], fitDropped: dropped }))).toBe(1);
    // One train first costs one departure: two of the three stand.
    const one = sample({ rows: [rail(0), ...deps(1), closure], fitDropped: dropped });
    expect(fittedDepartures(one)).toBe(2);
    expect(departureFailures(one)).toEqual(['1 departure rows where the list offered 3 and the fit keeps 2 (left out: departure departure)']);
    expect(departureFailures(sample({ rows: [rail(0), ...deps(2), closure], fitDropped: ['departure'] }))).toEqual([]);
    // Beside a reserved row as well (2 - 1), and never under DEPARTURES_MIN (2 - 3).
    expect(fittedDepartures(sample({ rows: [rail(0), ...deps(1), last], fitDropped: dropped }))).toBe(1);
    expect(fittedDepartures(sample({ rows: [rail(0), rail(1), rail(2), ...deps(1), last], fitDropped: dropped }))).toBe(DEPARTURES_MIN);
    // A list that offered one keeps one, and one that offered none none.
    expect(fittedDepartures(sample({ rows: [rail(0), rail(1), rail(2), ...deps(1)], fitDropped: [] }))).toBe(1);
    expect(fittedDepartures(sample({ rows: [rail(0), closure], fitDropped: [] }))).toBe(0);
    // A train below the first departure is a timed row like the rest (railFirst off): the day floor stands.
    const below = sample({ rows: [...deps(1), rail(0), rail(1), rail(2), closure], fitDropped: dropped });
    expect(railsFirst(below.rows)).toEqual([]);
    expect(departureFailures(below)).toEqual(['1 departure rows where the list offered 3 and the fit keeps 3 (left out: departure departure)']);
    // Without a departure on the wall no train precedes one (timeline.ts breadthRow).
    expect(railsFirst([rail(0), closure])).toEqual([]);
    // A full list counts a train placed first among the rows the fit keeps: one train, one departure, two closures and the
    // pharmacy leave 12 px, so the second departure (3 - 1) has no room.
    const pharmacy = row({ id: 'always:pharmacy', kind: 'pharmacy', when: null, always: true });
    const full = sample({ rows: [rail(0), ...deps(1), closure, row({ id: 'closure-2', kind: 'closure', when: '2026-09-29T16:00:00.000Z' }), pharmacy], fitDropped: dropped, listRoom: 12 });
    expect(fittedDepartures(full)).toBe(1);
    expect(departureFailures(full)).toEqual([]);
    const short = '1 departure rows where the list offered 3 and the fit keeps 2 (left out: departure departure)';
    expect(departureFailures({ ...full, listRoom: DEPARTURE_ROW_MIN_PX })).toEqual([short]);
    expect(departureFailures({ ...full, rows: [...full.rows.slice(0, 4), row({ id: 'event-1', kind: 'event', when: '2026-09-29T17:00:00.000Z' }), pharmacy] })).toEqual([short]);
    // The same train below the departure is no kept row: the day floor of three.
    expect(departureFailures({ ...full, rows: [...deps(1), rail(0), ...full.rows.slice(2)] })).toEqual(['1 departure rows where the list offered 3 and the fit keeps 3 (left out: departure departure)']);
  });

  it('the DU3 observation (29 September, 23:15 Zagreb): one departure beside the notice, the last and first trams and the pharmacy, 24.5 px left', () => {
    // The first rotation reading of review.local/upgrade/observe-du3/rotation.jsonl (1920×1080), its fit fields verbatim.
    const du3 = {
      departures: 1,
      rows: [
        { id: 'dep:0_30_1206_12_12703', kind: 'departure', when: '2026-09-29T21:15:55.000Z', always: false, live: false, source: 'zet-gtfs', title: '12 Dubrava', whenText: '23:15', sub: '', hasTime: true, text: '23:1512 Dubrava', caveat: false },
        { id: 'notice:zet-novosti:10166', kind: 'notice', when: '2026-09-29T07:56:42.000Z', always: false, live: false, source: 'zet-novosti', title: 'Uspostavljena autobusna linija 228 (Borongaj – Rebro – Borongaj)', whenText: 'ZET javlja', sub: '', hasTime: true, text: 'ZET javljaUspostavljena autobusna linija 228 (Borongaj – Rebro – Borongaj)', caveat: false },
        { id: 'last:2026-09-29', kind: 'last', when: '2026-09-29T21:31:00.000Z', always: false, live: false, source: 'zet-gtfs', title: 'Zadnji tramvaji', whenText: '23:31', sub: '1 23:31 · 12 23:45', hasTime: true, text: '23:31Zadnji tramvaji1 23:31 · 12 23:45', caveat: false },
        { id: 'first:2026-09-30', kind: 'first', when: '2026-09-30T02:13:00.000Z', always: false, live: false, source: 'zet-gtfs', title: 'Prvi tramvaj', whenText: '04:13', sub: '12 04:13 · 17 04:24', hasTime: true, text: '04:13sutraPrvi tramvaj12 04:13 · 17 04:24', caveat: false },
        { id: 'always:pharmacy', kind: 'pharmacy', when: null, always: true, live: false, source: 'ljekarne', title: '24/7', whenText: 'uvijek', sub: 'Trg bana J. Jelačića 3', hasTime: false, text: 'uvijek24/7Trg bana J. Jelačića 3', caveat: false },
      ],
      fitDropped: ['departure', 'departure', 'rail', 'closure', 'solar', 'opening', 'opening', 'event', 'event', 'event'],
      fitOverflow: false,
      listRoom: 24.5,
      hiddenRows: 0,
    };
    const du3Sample: FitReading = du3;
    expect(fittedDepartures(du3Sample)).toBe(1);
    expect(departureFailures(du3Sample)).toEqual([]);
    // From 23:22 the fit also left two trains out ahead of the departures; the same list still holds.
    const trainsOut = ['rail', 'rail', 'departure', 'departure', 'closure', 'solar', 'opening', 'opening', 'event', 'event', 'event'];
    expect(departureFailures({ ...du3Sample, fitDropped: trainsOut })).toEqual([]);
    // The failing row of that observation was the portrait reading (1080×1920, 23:25:58), which rotation.jsonl does not
    // hold: the same five rows with room for a one-line departure left (its capture puts the list at about 73 px free)
    // read exactly as the report's finding, so the floor of two stands there and the rule is not the defect.
    expect(departureFailures({ ...du3Sample, fitDropped: trainsOut, listRoom: DEPARTURE_ROW_MIN_PX })).toEqual(['1 departure rows where the list offered 3 and the fit keeps 2 (left out: rail rail departure departure closure solar opening opening event event event)']);
  });

  // R1 (docs/reveal-2026-10-plan/R1.md §0.2(f)): the wall's departures are the cells of one departures line.
  describe('the departures line (R1): departures are its cells', () => {
    type Cell = NonNullable<WallRow['cells']>[number];
    const cell = (n: number, over: Partial<Cell> = {}): Cell => ({ id: `dep:${n}`, route: '6', live: false, whenText: `17:4${n}`, hasTime: true, headsign: 'Črnomerec', ...over });
    const line = (cells: Cell[]): WallRow => row({ id: 'departures', kind: 'departures', when: '2026-09-21T15:47:00.000Z', whenText: cells[0]?.whenText ?? '', live: cells.some((c) => c.live), cells });
    const closure = row({ id: 'closure-1', kind: 'closure', when: '2026-09-21T16:00:00.000Z' });
    const withLine = (cells: Cell[], offered = cells.length, extra: WallRow[] = [closure]): WallSample =>
      sample({ rows: [line(cells), ...extra], departures: cells.length, departuresOffered: offered, liveRows: cells.filter((c) => c.live).length });

    it('a line of three cells, every one on the wall, holds; the fitted-count plan is not consulted', () => {
      const s = withLine([cell(1, { live: true, whenText: 'za 4 min' }), cell(2), cell(3)]);
      expect(departureFailures(s)).toEqual([]);
      expect(sampleFailures(s).filter((f) => /departure/.test(f))).toEqual([]);
      // No data-fit-dropped probe is needed with the line: the fit never drops a cell.
      expect(departureFailures({ ...s, fitDropped: null })).toEqual([]);
    });

    it('two cells on the wall of the line\'s three fail, a departure row beside the line fails, and 0 or 4 cells fail', () => {
      expect(departureFailures(withLine([cell(1), cell(2)], 3))).toEqual(["2 of the line's 3 cells on the wall (target: every cell the line drew)"]);
      expect(departureFailures(withLine([cell(1), cell(2)], 2, [row({ id: 'dep:9', when: '2026-09-21T15:50:00.000Z' })]))).toEqual([
        "1 departure row(s) beside the departures line (target 0: the wall's departures are the line's cells)",
      ]);
      expect(departureFailures(withLine([], 0))).toEqual(['0 departures in the line (target 1–3)']);
      expect(departureFailures(withLine([cell(1), cell(2), cell(3), cell(4)]))).toEqual(['4 departures in the line (target 1–3)']);
      // A reading without the line (a handheld, a reading recorded before DR1) keeps the fitted-count path.
      expect(departureFailures(sample({ rows: [row({ id: 'dep:1', when: '2026-09-21T15:47:00.000Z' })], departures: 1, fitDropped: ['departure', 'departure'] })))
        .toEqual(['1 departure rows where the list offered 3 and the fit keeps 3 (left out: departure departure)']);
      expect(summariseRotation([withLine([cell(1), cell(2)], 3)]).departuresUnderFit).toBe(1);
      expect(summariseRotation([withLine([cell(1), cell(2), cell(3)])]).departuresUnderFit).toBe(0);
    });

    it('finds the trains placed first above the line, and reads the departures in order: the cells, then any departure row', () => {
      const rail = row({ id: 'rail:hz:0', kind: FIT_RAIL_FIRST_KIND, when: '2026-09-21T15:50:00.000Z' });
      expect(railsFirst([rail, line([cell(1)]), closure]).map((r) => r.id)).toEqual(['rail:hz:0']);
      expect(railsFirst([line([cell(1)]), rail])).toEqual([]);
      const reads = departureReads([rail, line([cell(1, { live: true, whenText: 'za 4 min' }), cell(2, { hasTime: false, whenText: 'sada' })]), row({ id: 'dep:7', whenText: '18:01', live: false })]);
      expect(reads).toEqual([{ whenText: 'za 4 min', hasTime: true, live: true }, { whenText: 'sada', hasTime: false, live: false }, { whenText: '18:01', hasTime: true, live: false }]);
    });

    it('the calm-motion recorder follows the line\'s cells as rows', () => {
      expect(WALL_PROBES.depLine).toBe('[data-testid=nearby] .nearby-row[data-kind="departures"]');
      expect(WALL_PROBES.depCell).toBe('[data-testid=nearby] .nearby-row[data-kind="departures"] [data-cell]');
      expect(CALM_MOTION_SPEC.row).toBe(`${WALL_PROBES.row}, ${WALL_PROBES.depCell}`);
    });

    it('the in-page sampler counts the visible cells, reads the line\'s offer and counts live cells, not the line', () => {
      const shippedFn = new Function(`return (${String(WALL_SAMPLE_IN_PAGE)});`)() as typeof WALL_SAMPLE_IN_PAGE;
      const at = (left: number, top: number, width = 200, height = 90): DOMRect => ({ x: left, y: top, left, top, right: left + width, bottom: top + height, width, height, toJSON: () => ({}) }) as DOMRect;
      const cellMarkup = (n: number, live: boolean): string => `<span class="k-dep-cell" data-key="dep:${n}" data-id="dep:${n}" data-cell="${n}" data-route="6"${live ? ' data-live="1"' : ''}><span class="k-line-badge">6</span><time class="nearby-when">${live ? 'za 4 min' : `17:5${n}`}</time><span class="k-dep-headsign">Črnomerec</span></span>`;
      document.body.innerHTML = `<section data-testid="nearby"><ol data-testid="nearby-rows" style="overflow: hidden"><li class="nearby-row" data-id="departures" data-key="departures" data-kind="departures" data-cells="3" data-when="2026-09-21T15:47:00.000Z" data-live="1">${[1, 2, 3].map((n) => cellMarkup(n, n === 1)).join('')}</li></ol></section>`;
      document.querySelector<HTMLElement>('[data-id=departures]')!.getBoundingClientRect = () => at(0, 0, 640);
      const boxes = [at(0, 0), at(210, 0), at(420, 0)];
      document.querySelectorAll<HTMLElement>('[data-cell]').forEach((el, i) => { el.getBoundingClientRect = () => boxes[i]!; });
      const list = document.querySelector<HTMLElement>('[data-testid=nearby-rows]')!;
      list.getBoundingClientRect = () => at(0, 0, 640, 400);
      const s = shippedFn(WALL_SAMPLE_SPEC);
      expect(s.rows.map((r) => r.kind)).toEqual(['departures']);
      expect(s.rows[0]!.cells).toEqual([
        { id: 'dep:1', route: '6', live: true, whenText: 'za 4 min', hasTime: true, headsign: 'Črnomerec' },
        { id: 'dep:2', route: '6', live: false, whenText: '17:52', hasTime: true, headsign: 'Črnomerec' },
        { id: 'dep:3', route: '6', live: false, whenText: '17:53', hasTime: true, headsign: 'Črnomerec' },
      ]);
      expect(s).toMatchObject({ departures: 3, departuresOffered: 3, departuresEntering: false, liveRows: 1 });
      const entering = document.querySelector<HTMLElement>('[data-cell="3"]')!;
      entering.dataset.enter = '1';
      entering.style.opacity = '0';
      expect(shippedFn(WALL_SAMPLE_SPEC)).toMatchObject({ departures: 2, departuresOffered: 3, departuresEntering: true });
      entering.style.opacity = '1';
      delete entering.dataset.enter;
      // The third cell pushed past the list's clipping box: two on the wall of the line's three.
      boxes[2] = at(700, 0);
      const cut = shippedFn(WALL_SAMPLE_SPEC);
      expect(cut).toMatchObject({ departures: 2, departuresOffered: 3 });
      expect(departureFailures(cut)).toEqual(["2 of the line's 3 cells on the wall (target: every cell the line drew)"]);
    });
  });

  describe('calm motion: a departure\'s beat that gives a dropped row its room back (lastTrams2240 at 22:51:00)', () => {
    const start = new Function(`return (${String(CALM_MOTION_START_IN_PAGE)});`)() as typeof CALM_MOTION_START_IN_PAGE;
    const read = new Function(`return (${String(CALM_MOTION_READ_IN_PAGE)});`)() as typeof CALM_MOTION_READ_IN_PAGE;
    const li = (id: string, kind = 'departure'): HTMLLIElement => {
      const el = document.createElement('li');
      el.className = 'nearby-row';
      el.dataset.id = id;
      el.dataset.kind = kind;
      return el;
    };
    /** The 22:50 wall: one two-line departure, the promises and the closure; the fit left two departures, a closure and the sunrise out. */
    const wall = (): { section: HTMLElement; ol: HTMLElement } => {
      document.body.innerHTML = '<section data-testid="nearby" data-fit-dropped="departure departure closure solar"><ol data-testid="nearby-rows"></ol></section>';
      const ol = document.querySelector<HTMLElement>('ol')!;
      for (const [id, kind] of [['dep:101_1', 'departure'], ['last:2026-09-21', 'last'], ['closure:gunduliceva', 'closure'], ['first:2026-09-22', 'first'], ['always:pharmacy', 'pharmacy']]) ol.appendChild(li(id!, kind));
      return { section: document.querySelector<HTMLElement>('section')!, ol };
    };

    it('three records, the departure leaving and two departures entering where one was left out, hold at IDLE_MUTATIONS_RESTORE_MAX', async () => {
      expect(IDLE_MUTATIONS_RESTORE_MAX).toBe(3);
      const { section, ol } = wall();
      start(CALM_MOTION_SPEC);
      ol.firstElementChild!.remove();
      ol.insertBefore(li('dep:103_1'), ol.firstElementChild);
      ol.insertBefore(li('dep:1301_13'), ol.children[1]!);
      section.dataset.fitDropped = 'departure closure solar';
      await Promise.resolve();
      const r = read(CALM_MOTION_SPEC);
      expect(r).toMatchObject({ mutations: 3, churn: 0, rebuilt: [], left: ['departure|dep:101_1'], entered: ['departure|dep:103_1', 'departure|dep:1301_13'] });
      expect(r.detail!.marks.map((m) => m.fitDropped)).toEqual(['departure departure closure solar', 'departure closure solar']);
      expect(calmRestoreBeat(r)).toBe(true);
      expect(calmMotionFailures(r)).toEqual([]);
    });

    it('judges a restored departure outside a reveal independently of that reveal\'s churn', async () => {
      const { section, ol } = wall();
      start(CALM_MOTION_SPEC);
      // The reveal's label is one allowed structural record without a row key.
      ol.dataset.reveal = 'page:8';
      ol.appendChild(document.createElement('span'));
      await Promise.resolve();
      CALM_MOTION_MARK_IN_PAGE(CALM_MOTION_SPEC);
      // Later, outside the reveal edge, the original departure-restore exception.
      ol.firstElementChild!.remove();
      ol.insertBefore(li('dep:103_1'), ol.firstElementChild);
      ol.insertBefore(li('dep:1301_13'), ol.children[1]!);
      section.dataset.fitDropped = 'departure closure solar';
      await Promise.resolve();
      const r = read(CALM_MOTION_SPEC);
      expect(r).toMatchObject({ mutations: 4, churn: 1, recordsBySeg: [1, 3], churnBySeg: [1, 0] });
      expect(calmMotionFailures(r)).toEqual([]);
    });

    it('keeps the target of two when no dropped row came back, when a second row returns, or when no departure left', async () => {
      const beat = async (change: (section: HTMLElement, ol: HTMLElement) => void, droppedBefore?: string) => {
        const { section, ol } = wall();
        if (droppedBefore !== undefined) section.dataset.fitDropped = droppedBefore;
        start(CALM_MOTION_SPEC);
        change(section, ol);
        await Promise.resolve();
        return read(CALM_MOTION_SPEC);
      };
      // The same records, but the fit had left no departure out: a new row, not a restored one.
      const fresh = await beat((_section, ol) => {
        ol.firstElementChild!.remove();
        ol.insertBefore(li('dep:103_1'), ol.firstElementChild);
        ol.insertBefore(li('dep:1301_13'), ol.children[1]!);
      }, 'closure solar');
      expect(calmRestoreBeat(fresh)).toBe(false);
      expect(calmMotionFailures(fresh)).toEqual(['3 structural mutations under the timeline in an idle minute (target ≤ 2: a departure leaving and one row entering; left 1, entered 2)']);
      // Two rows restored beside the next departure: four records.
      const two = await beat((section, ol) => {
        ol.firstElementChild!.remove();
        ol.insertBefore(li('dep:103_1'), ol.firstElementChild);
        ol.insertBefore(li('dep:1301_13'), ol.children[1]!);
        ol.appendChild(li('solar:sunrise', 'solar'));
        section.dataset.fitDropped = 'departure closure';
      });
      expect(two.mutations).toBe(4);
      expect(calmMotionFailures(two)).toHaveLength(1);
      // The closure left instead of a departure: no departure's beat.
      const closure = await beat((section, ol) => {
        ol.children[2]!.remove();
        ol.insertBefore(li('dep:103_1'), ol.children[1]!);
        ol.insertBefore(li('dep:1301_13'), ol.children[2]!);
        section.dataset.fitDropped = 'closure closure solar';
      });
      expect(calmRestoreBeat(closure)).toBe(false);
      expect(calmMotionFailures(closure)).toHaveLength(1);
    });
  });

  it('the header sentences: a tram or bus departure says "polazi", only the train family is exempt', () => {
    expect(DEPARTURE_SENTENCE_RE.test('Tramvaj 12, smjer Dubrava, polazi u 07:53.')).toBe(true);
    expect(DEPARTURE_SENTENCE_RE.test('Zadnji tramvaj 12 polazi 23:40.')).toBe(true);
    expect(DEPARTURE_SENTENCE_RE.test('ZET ne šalje položaje vozila; polasci iz voznog reda, bez potvrde.')).toBe(false);
    expect(DEPARTURE_SENTENCE_RE.test('ZET: u pokretu 2 vozila, po voznom redu oko 460.')).toBe(false);
    // The English wall says the same departures (en.json kiosk.sentence), and the check must see them too.
    for (const english of ['Tram 12 towards Dubrava leaves at 07:53.', 'Bus 268 towards Velika Gorica leaves in 4 min.', 'The last tram 6 leaves 23:40.', 'After “Vlak” the last tram 6 leaves 23:52.']) {
      expect(DEPARTURE_SENTENCE_RE.test(english), english).toBe(true);
      expect(RAIL_SENTENCE_RE.test(english), english).toBe(false);
    }
    expect(DEPARTURE_SENTENCE_RE.test('Glavni kolodvor: train towards Savski Marof leaves at 07:53.')).toBe(true);
    expect(DEPARTURE_SENTENCE_RE.test('ZET is not sending vehicle positions; timetable departures, unconfirmed.')).toBe(false);
    expect(RAIL_SENTENCE_RE.test('Glavni kolodvor: vlak, smjer Savski Marof, polazi u 07:53.')).toBe(true);
    expect(RAIL_SENTENCE_RE.test('Glavni kolodvor: train towards Savski Marof leaves at 07:53.')).toBe(true);
    expect(RAIL_SENTENCE_RE.test('Tramvaj 12, smjer Dubrava, polazi u 07:53.')).toBe(false);
    expect(RAIL_SENTENCE_RE.test('Nakon „Vlak” zadnji tramvaj 6 polazi u 23:52.')).toBe(false);
    expect(RAIL_SENTENCE_RE.test('Tramvaj 12 polazi u 07:53.; vlak stiže kasnije.')).toBe(false);
  });

  it('a good reading has no failures', () => {
    expect(sampleFailures(sample())).toEqual([]);
    expect(sampleFailures(sample({ sentence: 'x'.repeat(81), sentenceChars: 81 }))).toEqual([`the sentence has 81 characters (target 1–80): "${'x'.repeat(81)}"`]);
    expect(sampleFailures(sample({ rows: [row({ id: 'a', when: 'x' }), row({ id: 'b', when: 'x' }), row({ id: 'c', when: 'x' }), row({ id: 'd', when: 'x' })] }))).toEqual(['4 departure rows (target 1–3)']);
  });
});

// --- the rotation --------------------------------------------------------------------------------
describe('the ten-minute rotation', () => {
  /** 30 readings: sentences A, B, C for ten readings each; a closure that leaves at 10 and returns at 15; one caveat row at 20; one "+3" pill at 5. */
  function log(): WallSample[] {
    return Array.from({ length: 30 }, (_, i) => {
      const turn = Math.floor(i / 10);
      const rows: WallRow[] = [row({ id: 'trip-1', when: '2026-09-21T15:59:00.000Z', text: '6 Sopot' })];
      if (i < 10 || i >= 15) rows.push(row({ id: 'closure-7', kind: 'closure', when: '2026-09-21T18:00:00.000Z', text: 'Ilica zatvorena do 20:00' }));
      if (i === 20) rows.push(row({ id: 'event-3', kind: 'event', when: '2026-09-21T17:00:00.000Z', sub: 'Podatak iz registra, nije provjera uživo.', caveat: true }));
      return sample({
        at: Date.UTC(2026, 8, 21, 15, 45) + i * 2000,
        sentence: ['Tramvaj 6 kreće za dvije minute.', 'Večeras u Gavelli: predstava u 20:00.', 'Ilica je zatvorena do 20:00.'][turn],
        validUntil: iso(Date.UTC(2026, 8, 21, 15, 45, 20) + turn * 20_000),
        pills: i === 5 ? '6|12 +3' : '6|12|17',
        rows,
      });
    });
  }

  it('one caveat row, one closure re-entry, one "+3" pill sample read 1 / 1 / 1; departures in every reading; three sentences, no repeat', () => {
    const r = summariseRotation(log());
    expect(r).toMatchObject({
      samples: 30, errors: 0, caveatRows: 1, closureReentries: 1, plusPills: 1, departuresEverySample: true, minDepartures: 1, maxDepartures: 1,
      distinctSentences: 3, sentenceTurns: 3, consecutiveRepeats: 0, sentenceOverflows: 0, unlabelledMax: 0, controlsMax: 0, solarRowsMax: 0, pastLastRows: 0, rowsWithoutTime: 0,
    });
    expect(r.reentriesByKind).toEqual({ closure: 1 });
    expect(r.kinds).toEqual({ departure: 30, closure: 25, event: 1 });
    expect(rotationFailures(r)).toEqual([
      '1 row(s) read as a caveat (target 0)',
      '1 closure row(s) left the list and came back (target 0)',
      '1 reading(s) with a "+N" vehicle pill (target 0)',
    ]);
  });

  it('an empty sentence, a sentence over 80 characters and an untimed row anywhere in the rotation are failures', () => {
    const at = (i: number) => Date.UTC(2026, 8, 21, 15, 45) + i * 20_000; // a turn's dwell: 20 s (decision 29)
    const rows = ['A.', 'B.', 'C.'].map((text, i) => sample({ at: at(i), sentence: text, sentenceChars: text.length, validUntil: iso(at(i) + 20_000) }));
    expect(rotationFailures(summariseRotation(rows))).toEqual([]);
    const empty = [...rows, sample({ at: at(3), sentence: '', sentenceChars: 0, validUntil: null })];
    expect(rotationFailures(summariseRotation(empty))).toEqual(['1 reading(s) with an empty sentence (target 1–80 characters in every reading)']);
    const long = 'x'.repeat(81);
    const tooLong = [...rows, sample({ at: at(3), sentence: long, sentenceChars: 81, validUntil: iso(at(3) + 20_000) })];
    expect(summariseRotation(tooLong)).toMatchObject({ longSentences: 1, sentenceCharsMax: 81 });
    expect(rotationFailures(summariseRotation(tooLong))).toEqual(['1 reading(s) with a sentence over 80 characters (longest 81)']);
    const untimed = [...rows, sample({ at: at(3), sentence: 'C.', validUntil: rows[2].validUntil, rows: [row({ id: 'd', when: iso(at(3) + 2 * MIN) }), row({ id: 'story', kind: 'always', when: null, always: false })] })];
    expect(summariseRotation(untimed).rowsWithoutTime).toBe(1);
    expect(rotationFailures(summariseRotation(untimed))).toEqual(['1 row reading(s) with neither data-when nor data-always="1" (target 0: every row has a time or "uvijek")']);
  });

  it('one reading without a departure turns departuresEverySample false', () => {
    const rows = log();
    rows[17] = sample({ rows: [], at: rows[17].at, sentence: rows[17].sentence, validUntil: rows[17].validUntil });
    const r = summariseRotation(rows);
    expect(r.departuresEverySample).toBe(false);
    expect(r.minDepartures).toBe(0);
    expect(rotationFailures(r)[0]).toBe('a reading without a departure row (min 0 over 30 readings; target ≥ 1 in every one)');
  });

  it('counts a turn that repeats the sentence before it, and applies §12 (no verbatim repeat within ten minutes) for the observer', () => {
    const at = (i: number) => Date.UTC(2026, 8, 21, 15, 45) + i * 20_000;
    const repeat = [0, 1, 2].map((i) => sample({ at: at(i), sentence: 'A.', validUntil: iso(at(i) + 20_000) }));
    expect(summariseRotation(repeat)).toMatchObject({ sentenceTurns: 3, distinctSentences: 1, consecutiveRepeats: 2 });
    const aba = ['A.', 'B.', 'A.'].map((s, i) => sample({ at: at(i), sentence: s, validUntil: iso(at(i) + 20_000) }));
    const r = summariseRotation(aba);
    expect(r).toMatchObject({ sentenceTurns: 3, distinctSentences: 2, consecutiveRepeats: 0 });
    expect(rotationFailures(r, { sentences: 'no-repeat' })).toEqual(['1 sentence wording(s) shown again verbatim within ten minutes (§12): A.']);
    expect(rotationFailures(r)).toEqual(['2 distinct sentence(s) in ten minutes (template floor ≥ 3)']);
  });

  it('measures dwell per fact (decision 29): a countdown refreshed in place is one 20.0 s turn and one refresh, not a short turn', () => {
    const t0 = Date.UTC(2026, 8, 21, 15, 45);
    const a2 = 'Tramvaj 11, smjer Črnomerec, polazi za 2 min.', a1 = 'Tramvaj 11, smjer Črnomerec, polazi za 1 min.';
    const at = (ms: number, sentence: string, fact: string | null, validUntil: number) => sample({ at: t0 + ms, sentence, fact, validUntil: String(t0 + validUntil) });
    const rows = [
      at(-20_000, 'Sunce zalazi u 18:51.', 'solar:sunset', 60_000),
      at(0, a2, 'departureIn:trip-11', 180_000), at(8_000, a2, 'departureIn:trip-11', 180_000),
      at(15_600, a1, 'departureIn:trip-11', 120_000), at(18_000, a1, 'departureIn:trip-11', 120_000),
      at(20_000, 'Ilica je zatvorena do 20:00.', 'closure:7', 3_600_000),
      at(40_000, 'Večeras u Gavelli: predstava u 20:00.', 'event:3', 3_600_000),
    ];
    const turns = sentenceTurns(rows);
    expect(turns.turns.map((t) => [t.fact, t.dwellMs, t.refreshes])).toEqual([
      ['solar:sunset', 20_000, 0], ['departureIn:trip-11', 20_000, 1], ['closure:7', 20_000, 0], ['event:3', null, 0],
    ]);
    expect(turns).toMatchObject({ refreshes: 1, shortTurns: [], verbatimRepeats: [], factSource: 'attribute' });
    const r = summariseRotation(rows);
    expect(r).toMatchObject({ sentenceTurns: 4, sentenceRefreshes: 1, shortSentenceTurns: 0, verbatimRepeats: 0, distinctSentences: 4, consecutiveRepeats: 0 });
    expect(rotationFailures(r, { sentences: 'no-repeat' })).toEqual([]);
  });

  it('a turn under 20 s is short unless its own fact expired; a verbatim return inside ten minutes still counts, a refresh does not', () => {
    const t0 = Date.UTC(2026, 8, 21, 15, 45);
    // Readings every 2 s over the segments [text, fact, from, to, deadline].
    const segments: [string, string, number, number, number][] = [
      ['A.', 'a', 0, 20_000, 600_000], ['B.', 'b', 20_000, 30_000, 600_000], ['C.', 'c', 30_000, 42_000, 42_000],
      ['D.', 'd', 42_000, 62_000, 600_000], ['A.', 'a', 62_000, 90_000, 600_000], ['E.', 'e', 90_000, 100_000, 600_000],
    ];
    const rows = segments.flatMap(([sentence, fact, from, to, until]) => Array.from({ length: (to - from) / 2_000 }, (_, i) =>
      sample({ at: t0 + from + i * 2_000, sentence, fact, validUntil: String(t0 + until) })));
    const turns = sentenceTurns(rows, { windowMs: 600_000 });
    expect(turns.shortTurns.map((t) => [t.fact, t.dwellMs, t.dwellMinMs, t.dwellMaxMs])).toEqual([['b', 10_000, 8_000, 12_000]]);
    expect(turns.turns.find((t) => t.fact === 'c')).toMatchObject({ dwellMs: 12_000, expired: true, short: false });
    expect(turns.verbatimRepeats).toEqual([{ at: '15:46:02', afterMs: 62_000, sentence: 'A.' }]);
    const r = summariseRotation(rows);
    expect(rotationFailures(r, { sentences: 'no-repeat' })).toEqual([
      '1 sentence turn(s) under 20 s whose own fact had not expired (target 0; B. 10.0 s, at most 12.0 s between readings)',
      '1 sentence wording(s) shown again verbatim within ten minutes (§12): A.',
    ]);
  });

  it('bounds a dwell by the actual reading gaps: 3.1 s apart under load, a 17.7 s reading of a 20 s dwell is not short (release smoke run 2)', () => {
    const t0 = Date.UTC(2026, 8, 21, 22, 40);
    const read = (sentence: string, fact: string, ats: number[]) => ats.map((ms) => sample({ at: t0 + ms, sentence, fact, validUntil: String(t0 + 3_600_000) }));
    const grid = (from: number, n: number) => Array.from({ length: n }, (_, i) => from + i * 3_100);
    const rows = [
      ...read('Z.', 'z', grid(1_200, 7)), // … 19 800
      ...read('Zadnji tramvaj 4 polazi u 23:58.', 'last:4', grid(22_900, 6)), // … 38 400, then a 2.2 s gap
      ...read('B.', 'b', grid(40_600, 7)), // … 59 200
      ...read('C.', 'c', grid(62_300, 4)), // … 71 600: a real 12 s dwell
      ...read('D.', 'd', grid(74_700, 7)),
      ...read('E.', 'e', grid(96_400, 2)),
    ];
    const turns = sentenceTurns(rows);
    expect(turns.turns.find((t) => t.fact === 'last:4')).toMatchObject({
      dwellMs: 17_700, dwellMinMs: 15_500, dwellMaxMs: 20_800, gapBeforeMs: 3_100, gapAfterMs: 2_200, short: false,
    });
    expect(turns.shortTurns.map((t) => [t.fact, t.dwellMaxMs])).toEqual([['c', 15_500]]);
    expect(summariseRotation(rows)).toMatchObject({ shortSentenceTurns: 1, readingGapMaxMs: 3_100 });
  });

  it('without data-fact (a wall before the attribute) a countdown\'s next minute is read as a refresh, other words as a turn', () => {
    const t0 = Date.UTC(2026, 8, 21, 15, 45);
    const at = (ms: number, sentence: string) => sample({ at: t0 + ms, sentence, validUntil: String(t0 + ms + 20_000) });
    const turns = sentenceTurns([at(0, 'Z.'), at(20_000, 'Tramvaj 11 polazi za 2 min.'), at(35_600, 'Tramvaj 11 polazi za 1 min.'), at(40_000, 'Tramvaj 11 polazi u 15:46.'), at(60_000, 'Y.')]);
    expect(turns.factSource).toBe('inferred');
    expect(turns.turns.map((t) => [t.texts[0], t.dwellMs, t.refreshes])).toEqual([
      ['Z.', 20_000, 0], ['Tramvaj 11 polazi za 2 min.', 20_000, 1], ['Tramvaj 11 polazi u 15:46.', 20_000, 0], ['Y.', null, 0],
    ]);
  });

  it('a last-departure row whose time has passed, a missing solar row where one is due, a failed reading and a missing map probe are named', () => {
    const at = Date.UTC(2026, 8, 21, 22, 45);
    const rows: (WallSample | { at: number; error: string })[] = [
      sample({ at, rows: [row({ id: 'd', when: iso(at + 2 * MIN) }), row({ id: 'last', kind: 'last', when: iso(at - 14 * MIN) })], unlabelled: null }),
      { at, error: 'Target closed' },
    ];
    const r = summariseRotation(rows);
    expect(r).toMatchObject({ samples: 1, errors: 1, pastLastRows: 1, unlabelledMax: null, solarRowsMin: 0 });
    expect(rotationFailures(r, { sentences: 'template-floor', solarMin: 1 })).toEqual([
      '1 of 2 readings failed',
      'the map never carried a data-unlabelled probe',
      'a reading without the solar row (target ≥ 1: the next solar event is inside the shown horizon)',
      '1 reading(s) with a last-departure row whose time has passed (target 0)',
      '1 distinct sentence(s) in ten minutes (template floor ≥ 3)',
    ]);
  });

  it('sampleRotation steps the fake clock, lets rAF settle 30 ms, reads, and keeps a failed reading', async () => {
    const calls: string[] = [];
    let n = 0;
    const page = {
      evaluate: async () => { calls.push('read'); if (++n === 2) throw new Error('Target closed'); return sample(); },
      waitForTimeout: async (ms: number) => { calls.push(`wait ${ms}`); },
      clock: { runFor: async (ms: number) => { calls.push(`run ${ms}`); } },
    } as unknown as WallPage;
    const seen: RotationRow[] = [];
    const rows = await sampleRotation(page, { steps: 3, onSample: (r) => { seen.push(r); } });
    expect(calls).toEqual(['run 2000', 'wait 30', 'read', 'run 2000', 'wait 30', 'read', 'run 2000', 'wait 30', 'read']);
    expect(rows.map((r) => r.n)).toEqual([0, 1, 2]);
    expect('error' in rows[1] && rows[1].error).toBe('Error: Target closed');
    expect(seen).toEqual(rows);
    calls.length = 0;
    await sampleRotation(page, { steps: 2, clock: 'real', stepMs: 500 });
    expect(calls).toEqual(['wait 500', 'read', 'wait 500', 'read']);
  });

  it.each(['fake', 'real'] as const)('sampleRotation settles an entering departure once with the %s clock', async (clock) => {
    expect(DEPARTURE_ENTRY_SETTLE_MS).toBe(ENTER_CLEAR_MS);
    const calls: string[] = [];
    const initial = sample({ departures: 2, departuresOffered: 3, departuresEntering: true });
    const settled = sample({ at: initial.at + DEPARTURE_ENTRY_SETTLE_MS, departures: 3, departuresOffered: 3, departuresEntering: false });
    let reads = 0;
    const page = {
      evaluate: async () => { calls.push('read'); return reads++ === 0 ? initial : settled; },
      waitForTimeout: async (ms: number) => { calls.push(`wait ${ms}`); },
      clock: { runFor: async (ms: number) => { calls.push(`run ${ms}`); } },
    } as unknown as WallPage;
    const seen: RotationRow[] = [];
    const rows = await sampleRotation(page, { steps: 1, clock, onSample: (r) => { seen.push(r); } });
    expect(calls).toEqual(clock === 'fake'
      ? ['run 2000', 'wait 30', 'read', 'run 260', 'wait 30', 'read']
      : ['wait 2000', 'read', 'wait 260', 'read']);
    expect(rows).toEqual([{ ...settled, n: 0 }]);
    expect(seen).toEqual(rows);
  });

  it.each([
    { departures: 2, departuresOffered: 3, departuresEntering: false },
    { departures: 2, departuresOffered: 3 },
    { departures: 3, departuresOffered: 3, departuresEntering: true },
    { departures: 2, departuresOffered: null, departuresEntering: true },
  ])('sampleRotation does not retry without an entering deficit: %j', async (over) => {
    const calls: string[] = [];
    const reading = sample(over);
    const page = {
      evaluate: async () => { calls.push('read'); return reading; },
      waitForTimeout: async (ms: number) => { calls.push(`wait ${ms}`); },
    } as unknown as WallPage;
    expect(await sampleRotation(page, { steps: 1, clock: 'real' })).toEqual([{ ...reading, n: 0 }]);
    expect(calls).toEqual(['wait 2000', 'read']);
  });

  it('sampleRotation keeps a persistent entering deficit red after its one reread', async () => {
    const reading = sample({
      rows: [row({ id: 'departures', kind: 'departures' })],
      departures: 2, departuresOffered: 3, departuresEntering: true,
    });
    let reads = 0;
    const waits: number[] = [];
    const page = {
      evaluate: async () => { reads++; return reading; },
      waitForTimeout: async (ms: number) => { waits.push(ms); },
    } as unknown as WallPage;
    const rows = await sampleRotation(page, { steps: 1, clock: 'real' });
    expect(reads).toBe(2);
    expect(waits).toEqual([2000, 260]);
    expect(rows).toEqual([{ ...reading, n: 0 }]);
    expect(departureFailures(rows[0] as WallSample)).toEqual(["2 of the line's 3 cells on the wall (target: every cell the line drew)"]);
  });
});

// --- the scenes ------------------------------------------------------------------------------
describe('the eight scenes', () => {
  const zagreb = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Zagreb', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
  it('are the slots of §16.3, at the instants their names say in Zagreb (UTC+2)', () => {
    expect(SCENE_IDS).toEqual(['peak1745', 'late2130', 'lastTrams2240', 'afterLast0045', 'night0430', 'morning0745', 'midday1230', 'outage0800']);
    expect(SCENES.afterLast0045.now).toBe(Date.UTC(2026, 8, 21, 22, 45));
    for (const id of SCENE_IDS) {
      const s = SCENES[id];
      expect(s.id).toBe(id);
      expect(zagreb.format(s.now)).toBe(s.zagreb);
      expect(id.slice(-4)).toBe(s.zagreb.slice(-5).replace(':', ''));
    }
    expect(PORTRAIT_SCENES).toEqual(['peak1745']);
  });

  it('carry the solar theme and keep its maximum, with the DR1 breadth floor replacing the peak solar minimum', () => {
    for (const id of SCENE_IDS) {
      const s = SCENES[id];
      expect(s.theme, id).toBe(isDaylight(new Date(s.now)) ? 'light' : 'dark');
      const today = sunTimes(new Date(s.now));
      const tomorrow = sunTimes(new Date(s.now + 86_400_000));
      const next = [today.sunrise, today.sunset, tomorrow.sunrise].map((d) => d.getTime()).filter((t) => t > s.now).sort((a, b) => a - b)[0];
      // A sunrise or sunset within IMMINENT_ROW_MIN keeps its row, and is shown otherwise inside the three hours. R1: the
      // departures line holds the three due in one row, so no solar row yields to a third departure any more (solarMax
      // 1 in every scene); where three are due and the sunrise is further than the hour (night0430) the scene does not
      // require it, the room beside the line and the promises being the browser's to measure.
      const ahead = next - s.now;
      const unpinned = s.expect.nonTransitMin !== undefined
        || (ahead > IMMINENT_ROW_MIN * MIN && s.expect.departuresMin === 3);
      expect(s.expect.solarMin, id).toBe(ahead <= 3 * 3_600_000 && !unpinned ? 1 : 0);
      expect(s.expect.solarMax, id).toBe(1);
    }
    // night0430: the 04:38 tram is the third departure due and the 06:42 sunrise 2 h 12 min away: three departures in
    // the line, the sunrise row allowed (before R1 it gave its row to the third departure, solarMax 0). peak1745: the
    // 18:57 sunset 72 minutes away may yield to higher-value city rows, whose minimum is now pinned (decision 4).
    expect(SCENES.night0430.expect).toMatchObject({ departuresMin: 3, solarMin: 0, solarMax: 1 });
    expect(SCENES.peak1745.expect).toMatchObject({ departuresMin: 1, solarMin: 0, solarMax: 1, nonTransitMin: 2 });
    expect(SCENE_IDS.filter((id) => SCENES[id].expect.departuresMin === 3)).toEqual(['night0430']);
  });

  it('every scene requires departures; the night scenes their first tram; the outage is ZET down with timetable times and one map note', () => {
    // R1: on the wall the departures are the departures line.
    for (const id of SCENE_IDS) expect(SCENES[id].expect.requiredKinds).toContain('departures');
    expect(SCENES.lastTrams2240.expect.requiredKinds).toEqual(['departures', 'last', 'first']);
    expect(SCENES.afterLast0045.expect).toMatchObject({ requiredKinds: ['departures', 'first'], noPastKinds: ['last'] });
    expect(SCENES.afterLast0045.expect.sentenceNot?.test('Zadnji tramvaj 14 u 00:31')).toBe(true);
    expect(SCENES.night0430.expect.requiredKinds).toEqual(['departures', 'first', 'pharmacy']);
    expect(SCENES.morning0745.expect.liveMin).toBe(1);
    expect(SCENES.outage0800).toMatchObject({ feedState: 'down', expect: { liveMax: 0, feedLive: false, mapNotes: 1, pills: 'none', departuresAsClockTimes: true } });
    expect(SCENES.outage0800.expect.headingNot?.test('Podaci nedostupni')).toBe(true);
    for (const id of SCENE_IDS.filter((i) => i !== 'outage0800')) expect(SCENES[id]).toMatchObject({ feedState: 'ready', expect: { feedLive: true, pills: 'any', mapNotes: 0 } });
  });

  it('afterLast0045 is after every line\'s last departure of the 21st; lastTrams2240 is inside T−4 h of all of them and before each', () => {
    const lasts = Object.values(FIXTURE_LAST_DEPARTURES).map((t) => scheduleInstant('2026-09-21', gtfsSeconds(t)));
    expect(Math.max(...lasts)).toBeLessThan(SCENES.afterLast0045.now);
    expect(Math.min(...lasts) - 4 * 3_600_000).toBeLessThanOrEqual(SCENES.lastTrams2240.now);
    expect(Math.min(...lasts)).toBeGreaterThan(SCENES.lastTrams2240.now);
  });
});

// --- the departures fixture ---------------------------------------------------------------------
describe('the departures board and the last-run file', () => {
  const dayRoutes = ['1', '6', '11', '12', '13', '14', '17'];
  const firstByRoute: Record<string, string> = { '1': '04:33', '6': '04:57', '11': '04:51', '12': '04:13', '13': '05:27', '14': '05:11', '17': '04:24' };
  const vehiclesOf = async (): Promise<LiveVehicleRef[]> => {
    const snapshots = await experienceSnapshots('ready');
    return snapshots['zet-rt'].items.filter((i) => i.id.startsWith('vehicle:')).map((i) => ({ id: i.id, tripId: i.data?.tripId as string | undefined, routeId: i.data?.routeId as string | undefined }));
  };

  it('twelve sorted committed trips sampled in fixed per-line buckets, in the DepartureBoard shape', () => {
    const now = SCENES.peak1745.now;
    const b = departuresBoard({ now });
    expect(b).toMatchObject({ operator: 'zet', stopId: '106_1', stopName: FIXTURE_STOP.name, status: 'live', generatedAt: iso(now) });
    expect(b.departures).toHaveLength(12);
    const times = b.departures.map((d) => Date.parse(d.at));
    expect(times).toEqual([...times].sort((a, b) => a - b));
    const index = decodeTripIndex(tripData);
    const slots = b.departures.map((d) => {
      expect(index.tripsById.has(d.tripId)).toBe(true);
      const first = scheduleInstant('2026-09-21', gtfsSeconds(firstByRoute[d.routeId]));
      return `${d.routeId}/${Math.floor((Date.parse(d.at) - first) / (6 * MIN * dayRoutes.length))}`;
    });
    expect(new Set(slots).size).toBe(12);
    expect(new Set(b.departures.map((d) => d.tripId)).size).toBe(12);
    expect(b.departures.every((d) => d.operator === 'zet' && d.routeName === d.routeId && d.headsign !== '')).toBe(true);
  });

  it('every scene has departures for the whole ten-minute rotation, at 00:45 and 04:30 too ([O-65])', () => {
    for (const id of SCENE_IDS) {
      const { now } = SCENES[id];
      const b = departuresBoard({ now });
      expect(b.departures.length, id).toBe(12);
      expect(Date.parse(b.departures.at(-1)!.at) - now, id).toBeGreaterThan(10 * MIN);
    }
  });

  it('no line runs past its own last departure; after the last tram the rows start with line 12 at 04:13', () => {
    const late = departuresBoard({ now: SCENES.lastTrams2240.now });
    for (const d of late.departures) expect(Date.parse(d.at)).toBeLessThanOrEqual(scheduleInstant('2026-09-21', gtfsSeconds(FIXTURE_LAST_DEPARTURES[d.routeId])));
    const after = departuresBoard({ now: SCENES.afterLast0045.now });
    const firstTram = scheduleInstant('2026-09-22', gtfsSeconds('04:13'));
    expect(Date.parse(after.departures[0].at)).toBe(firstTram);
    expect(after.departures[0].routeId).toBe('12');
    const night = departuresBoard({ now: SCENES.night0430.now });
    expect(Date.parse(night.departures[0].at) - SCENES.night0430.now).toBe(3 * MIN);
    expect(night.departures[0].routeId).toBe('1');
    // A global service end clips the offered real trips; it cannot create a
    // departure in an empty interval. Use the first sampled trip as the cutoff.
    const evening = departuresBoard({ now: SCENES.late2130.now });
    const cutoff = Date.parse(evening.departures[0].at);
    const seconds = (cutoff - scheduleInstant('2026-09-21', 0)) / 1000;
    const serviceEnd = `${Math.floor(seconds / 3600)}:${String(seconds % 3600 / 60).padStart(2, '0')}`;
    const early = departuresBoard({ now: SCENES.late2130.now, serviceEnd });
    expect(early.departures[0]).toEqual(evening.departures[0]);
    expect(early.departures.every((d) => Date.parse(d.at) <= cutoff || Date.parse(d.at) >= firstTram)).toBe(true);
  });

  it('the first tracked rows carry the trip ids of zet-rt vehicles on the stop\'s lines, so the arrivals join gives them a countdown', async () => {
    const vehicles = await vehiclesOf();
    const now = SCENES.morning0745.now;
    const snapshots = await experienceSnapshots('ready');
    const b = departuresBoard({ now, vehicles: snapshots['zet-rt'].items });
    const tracked = trackedTrips(snapshots['zet-rt'].items, FIXTURE_STOP.routes, 2);
    expect(tracked.every((t) => FIXTURE_STOP.routes.includes(t.routeId))).toBe(true);
    expect(b.departures.slice(0, 2).map((d) => d.tripId)).toEqual(tracked.map((t) => t.tripId));
    expect(b.departures.slice(0, 2).map((d) => d.routeId)).toEqual(tracked.map((t) => t.routeId));
    const { rows } = arrivalsAt([b], vehicles, now, { stopIds: [b.stopId] });
    expect(rows.filter((r) => r.live).map((r) => r.minutes)).toEqual([2, 8]);
    // Timetable departures may also be inside ten minutes; only the tracked
    // join, not proximity to now, grants a live badge.
    expect(rows.filter((r) => !r.live).every((r) => r.vehicleId === undefined)).toBe(true);
    // No vehicles (the outage), or rows beyond the live horizon (the night), give no live row.
    expect(arrivalsAt([departuresBoard({ now, vehicles: [] })], vehicles, now, { stopIds: ['106_1'] }).rows.some((r) => r.live)).toBe(false);
    const night = departuresBoard({ now: SCENES.afterLast0045.now, vehicles: [...snapshots['zet-rt'].items] });
    expect(night.departures.some((d) => tracked.some((t) => t.tripId === d.tripId))).toBe(false);
  });

  it('a tracked row keeps its own line\'s service window: at 23:44 line 12 (last 23:45) is passed over for a line still running', async () => {
    const snapshots = await experienceSnapshots('ready');
    const items = snapshots['zet-rt'].items;
    const eligible = trackedTrips(items, FIXTURE_STOP.routes);
    expect(eligible[0].routeId).toBe('12');
    const lastOf = (routeId: string, day: string) => scheduleInstant(day, gtfsSeconds(FIXTURE_LAST_DEPARTURES[routeId]));
    const firstOf = (routeId: string, day: string) => scheduleInstant(day, gtfsSeconds(firstByRoute[routeId]));
    const runs = (routeId: string, at: number) => ['2026-09-20', '2026-09-21', '2026-09-22', '2026-09-23'].some((day) => at >= firstOf(routeId, day) && at <= lastOf(routeId, day));
    for (const now of [Date.UTC(2026, 8, 21, 21, 44), Date.UTC(2026, 8, 21, 21, 40), SCENES.lastTrams2240.now, SCENES.morning0745.now, SCENES.afterLast0045.now]) {
      const b = departuresBoard({ now, vehicles: [...items] });
      for (const d of b.departures) {
        expect(dayRoutes, iso(now)).toContain(d.routeId);
        expect(runs(d.routeId, Date.parse(d.at)), `${iso(now)} line ${d.routeId} at ${d.at}`).toBe(true);
      }
    }
    const b = departuresBoard({ now: Date.UTC(2026, 8, 21, 21, 44), vehicles: [...items] });
    const live = b.departures.filter((d) => eligible.some((t) => t.tripId === d.tripId));
    expect(live).toHaveLength(2);
    expect(live.map((d) => d.routeId)).not.toContain('12');
    expect(live.every((d) => Date.parse(d.at) - Date.UTC(2026, 8, 21, 21, 44) <= 10 * MIN)).toBe(true);
    expect(new Set(b.departures.map((d) => d.tripId)).size).toBe(b.departures.length);
  });

  it('a vehicle on a line the stop does not serve is never a tracked row', () => {
    const foreign: Pick<FeedItem, 'id' | 'data'>[] = [{ id: 'vehicle:1', data: { tripId: 'bus-trip', routeId: '268', routeShortName: '268' } }, { id: 'route:6', data: { tripId: 'x', routeId: '6' } }];
    expect(trackedTrips(foreign, FIXTURE_STOP.routes)).toEqual([]);
    const b = departuresBoard({ now: SCENES.morning0745.now, vehicles: foreign });
    const index = decodeTripIndex(tripData);
    expect(b.departures.every((d) => index.tripsById.has(d.tripId) && dayRoutes.includes(d.routeId))).toBe(true);
    expect(trackedTrips([{ id: 'vehicle:2', data: { tripId: 't', routeId: '6' } }, { id: 'vehicle:3', data: { tripId: 't', routeId: '6' } }], ['6'])).toHaveLength(1);
  });

  it('the last-run file parses through the app\'s own loader and agrees with the board', async () => {
    const now = SCENES.lastTrams2240.now;
    const file = lastRunSnapshot('106_1', serviceDays(now));
    expect(file.source).toBe('ZET GTFS');
    expect(Object.keys(file.routes)).toEqual(dayRoutes);
    expect(file.routes['14']['2026-09-21']).toBe('24:31');
    expect(file.first?.['6']['2026-09-22']).toBe('04:57');
    expect(lastRunSnapshot('106_1', ['2026-09-21'], { withFirst: false }).first).toBeUndefined();
    const fetchImpl = (async () => new Response(JSON.stringify(file), { status: 200 })) as typeof fetch;
    const snap = await loadLastRun('fixture-lastrun-2240', fetchImpl, now);
    expect(snap?.status).toBe('live');
    expect(lastDeparture(snap, '14', now)?.at).toBe(scheduleInstant('2026-09-21', gtfsSeconds('24:31')));
    // At 00:45 tonight's last trams have all left: what the loader returns lies the next night, out of the four-hour window.
    const after = SCENES.afterLast0045.now;
    for (const routeId of FIXTURE_STOP.routes) {
      const at = lastDeparture(snap, routeId, after)?.at;
      if (at !== undefined) expect(at - after, routeId).toBeGreaterThan(4 * 3_600_000);
    }
    expect(serviceDays(now, 1, 2)).toEqual(['2026-09-20', '2026-09-21', '2026-09-22', '2026-09-23']);
  });
});

// --- the fixture options -----------------------------------------------------------------------
interface CapturedRoute { pattern: string; handler: (route: unknown) => unknown }
function routingPage(): { page: Page; routes: CapturedRoute[] } {
  const routes: CapturedRoute[] = [];
  const page = { route: async (pattern: string, handler: (route: unknown) => unknown) => { routes.push({ pattern, handler }); } } as unknown as Page;
  return { page, routes };
}
async function answer(routes: CapturedRoute[], pattern: string, url: string): Promise<{ status?: number; body: unknown }> {
  const found = routes.find((r) => r.pattern === pattern);
  if (!found) throw new Error(`no route ${pattern}`);
  let out: { status?: number; body: unknown } | null = null;
  await found.handler({
    request: () => ({ url: () => url }),
    fulfill: async (o: { status?: number; body?: string; json?: unknown }) => { out = { status: o.status, body: o.json ?? (o.body ? JSON.parse(o.body) : undefined) }; },
  });
  if (!out) throw new Error('route not fulfilled');
  return out;
}

describe('installKioskFeedFixture { now } and installCityFixture { departures, lastRun }', () => {
  it('a scene\'s now drives both the shift of the recorded times and the teaser generatedAt', async () => {
    const now = SCENES.morning0745.now;
    const { page, routes } = routingPage();
    const snapshots = await installKioskFeedFixture(page, 'ready', { now });
    const teaser = await answer(routes, '**/api/teaser*', 'http://localhost:8787/api/teaser?stop=106_1');
    expect((teaser.body as { generatedAt: string }).generatedAt).toBe(iso(now));
    const vehicles = snapshots['zet-rt'].items.filter((i) => i.id.startsWith('vehicle:'));
    expect(vehicles.length).toBeGreaterThan(0);
    expect(vehicles.every((v) => v.at === iso(now))).toBe(true);
    expect(snapshots['zet-rt'].sourceUpdatedAt).toBe(iso(now));
    const data = await answer(routes, '**/api/data/**', 'http://localhost:8787/api/data/zet-rt');
    expect((data.body as { module: string }).module).toBe('zet-rt');
  });

  it('without now the feed keeps today\'s behaviour: shifted to the real clock, generatedAt read at each request', async () => {
    const { page, routes } = routingPage();
    const before = Date.now();
    const snapshots = await installKioskFeedFixture(page);
    const shifted = Date.parse(snapshots['zet-rt'].sourceUpdatedAt!);
    expect(shifted).toBeGreaterThanOrEqual(before);
    expect(shifted).toBeLessThanOrEqual(Date.now());
    const teaser = await answer(routes, '**/api/teaser*', 'http://localhost:8787/api/teaser');
    expect(Date.parse((teaser.body as { generatedAt: string }).generatedAt)).toBeGreaterThanOrEqual(before);
    expect(FIXTURE_NOW.getTime()).toBeLessThan(before);
  });

  it('the city fixture answers departures from the factory and serves the last-run file; without options nothing changes', async () => {
    const now = SCENES.lastTrams2240.now;
    const asked: string[] = [];
    const { page, routes } = routingPage();
    await installCityFixture(page, now, {
      departures: (stopId, operator) => { asked.push(`${operator}:${stopId}`); return departuresBoard({ now, stopId }); },
      lastRun: (stopId) => (stopId === '106_1' ? lastRunSnapshot(stopId, serviceDays(now)) : null),
    });
    const board = await answer(routes, '**/api/city/**', 'http://localhost:8787/api/city/departures?operator=zet&stop=106_1');
    expect(asked).toEqual(['zet:106_1']);
    expect((board.body as { departures: unknown[] }).departures).toHaveLength(12);
    const file = await answer(routes, '**/data/lastrun/*.json', 'http://localhost:8787/data/lastrun/106_1.json');
    expect((file.body as { routes: Record<string, unknown> }).routes['14']).toBeDefined();
    expect((await answer(routes, '**/data/lastrun/*.json', 'http://localhost:8787/data/lastrun/999_9.json')).status).toBe(404);

    const plain = routingPage();
    await installCityFixture(plain.page, now);
    expect(plain.routes.map((r) => r.pattern)).toEqual(['**/api/city/**']);
    const one = await answer(plain.routes, '**/api/city/**', 'http://localhost:8787/api/city/departures?operator=zet&stop=106_1');
    expect((one.body as { departures: unknown[] }).departures).toHaveLength(1);
  });
});

// --- the recorders -------------------------------------------------------------------------------
describe('the data-status recorder', () => {
  type Handler = (x: unknown) => unknown;
  function emitter(): { page: RecorderPage; emit: (event: string, x: unknown) => Promise<void> } {
    const handlers = new Map<string, Handler>();
    const page = { on: (event: string, handler: Handler) => { handlers.set(event, handler); } } as unknown as RecorderPage;
    return { page, emit: async (event, x) => { await handlers.get(event)?.(x); } };
  }
  const response = (url: string, status: number, body: unknown, method = 'GET') => ({
    url: () => url, status: () => status, request: () => ({ method: () => method }), headers: () => ({ 'content-type': 'application/json' }),
    json: async () => body, body: async () => Buffer.from(JSON.stringify(body)),
  });
  const consoleMessage = (type: string, text: string, url: string) => ({ type: () => type, text: () => text, location: () => ({ url }) });

  it('keeps console errors, page errors, failed requests and HTTP >= 400, leaves the map tiles out, and reduces scan bodies to their keys', async () => {
    const { page, emit } = emitter();
    const events: string[] = [];
    const rec = attachRecorders(page, 'kiosk', { ignore: [TILE_REQUESTS], now: () => new Date(SCENES.peak1745.now), onEvent: (e) => events.push(e.kind) });
    await emit('console', consoleMessage('error', 'Uncaught boom', 'http://localhost:8787/assets/kiosk.js'));
    await emit('console', consoleMessage('log', 'hello', 'http://localhost:8787/assets/kiosk.js'));
    await emit('console', consoleMessage('warning', 'slow', 'http://localhost:8787/assets/kiosk.js'));
    await emit('console', consoleMessage('error', 'Failed to load resource: 404', 'http://localhost:8787/maps/zagreb-v1/12/2222/1455.pbf'));
    await emit('pageerror', new Error('kaboom'));
    await emit('requestfailed', { url: () => 'http://localhost:8787/s/#ABCD-EFGH', method: () => 'GET', failure: () => ({ errorText: 'net::ERR_ABORTED' }), resourceType: () => 'document' });
    await emit('response', response('http://localhost:8787/maps/zagreb-v1/12/2222/1455.pbf', 404, {}));
    await emit('response', response('http://localhost:8787/api/teaser?stop=106_1', 200, { generatedAt: '2026-09-21T15:45:00.000Z', modules: [{ module: 'zet-rt', status: 'live', fetchedAt: '2026-09-21T15:44:50.000Z', items: [{ kind: 'vehicle' }, { kind: 'vehicle' }] }] }));
    await emit('response', response('http://localhost:8787/api/scan', 200, { ticket: 'secret-ticket-value', dataToken: 'secret-token-value' }, 'POST'));
    await emit('response', response('http://localhost:8787/api/city/departures?operator=zet&stop=106_1', 503, { status: 'down' }));

    expect(rec.consoleErrors.map((r) => r.text)).toEqual(['Uncaught boom']);
    expect(rec.consoleErrors[0]).toMatchObject({ t: iso(SCENES.peak1745.now), at: '/assets/kiosk.js' });
    expect(rec.consoleWarnings.map((r) => r.text)).toEqual(['slow']);
    expect(rec.pageErrors.map((r) => r.text)).toEqual(['Error: kaboom']);
    expect(rec.failed).toEqual([{ t: iso(SCENES.peak1745.now), url: 'http://localhost:8787/s/#…', method: 'GET', error: 'net::ERR_ABORTED', resourceType: 'document' }]);
    expect(rec.httpErrors.map((r) => `${r.status} ${r.path}`)).toEqual(['503 /api/city/departures?operator=zet&stop=106_1']);
    expect(rec.problems()).toEqual([
      'console error: Uncaught boom', 'page error: Error: kaboom', 'failed request: GET http://localhost:8787/s/#… (net::ERR_ABORTED)',
      'HTTP 503: GET /api/city/departures?operator=zet&stop=106_1',
    ]);
    const report = rec.report();
    expect(report).toMatchObject({ page: 'kiosk', dataResponses: 3, redemptions: 1, screenCreations: 0, moduleStatuses: { 'zet-rt': 'live', '/api/city/departures': 'down' } });
    expect(JSON.stringify(rec.dataResponses)).not.toMatch(/secret-ticket-value|secret-token-value/);
    expect(rec.dataResponses.find((r) => r.path === '/api/scan')?.summary).toEqual({ keys: ['ticket', 'dataToken'] });
    expect((rec.lastTeaser as { generatedAt: string }).generatedAt).toBe('2026-09-21T15:45:00.000Z');
    expect(events).toEqual(['console', 'console', 'pageerror', 'failed', 'data', 'data', 'http-error', 'data']);
  });

  it('summariseBody keeps module, status, fetch time and item counts; pathOf cuts the fragment', () => {
    expect(summariseBody('/api/data/zet-rt', { module: 'zet-rt', status: 'stale', fetchedAt: 'f', items: [{ kind: 'vehicle' }, { kind: 'route' }] })).toEqual({
      module: { module: 'zet-rt', status: 'stale', fetchedAt: 'f', sourceUpdatedAt: undefined, staleSince: undefined, itemCount: 2, kinds: { vehicle: 1, route: 1 }, coverage: undefined },
    });
    expect(summariseBody('/api/screens', { beaconId: 'b', secret: 's' })).toEqual({ keys: ['beaconId', 'secret'] });
    expect(summariseBody('/api/city/manifest', { schema: 1, generatedAt: 'g', sources: [{ id: 'culture', status: 'live', count: 3, extra: 'x' }], parts: [1, 2] })).toEqual({
      schema: 1, generatedAt: 'g', sources: [{ id: 'culture', status: 'live', count: 3, fetchedAt: undefined, updatedAt: undefined, limited: undefined }], parts: 2,
    });
    expect(pathOf('https://example.org/kiosk/#K7Q2M9XZ.secret')).toBe('/kiosk/');
    expect(TILE_REQUESTS.test('http://localhost:8787/maps/zagreb-v1/12/1/1.pbf')).toBe(true);
  });
});
