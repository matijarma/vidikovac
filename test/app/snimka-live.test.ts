// The band "I danas" (app/src/snimka/live.ts, decisions S-10 and V3-25): readLive says
// numbers only for a judged state with whole counts, through the product's
// own seam (serviceStateOf, serviceNumbers, aboutExpected), and "nije
// dostupno" for everything else; fetchLive turns a refused answer, a timeout
// and malformed JSON into the same; mondayLine says the same minute of Monday
// 28 September from the window series ("bez podatka" when missing, never 0);
// the band reads once, when it comes into view, and always shows its links.
import { Window } from 'happy-dom';
import { describe, expect, it, vi } from 'vitest';
import type { SeriesFile } from '../../shared/snimka';
import { LIVE_TIMEOUT_MS, LIVE_URL, MONDAY_MS, fetchLive, liveLines, mondayLine, mountLive, readLive, type FetchLike } from '../../app/src/snimka/live';

const NOW = Date.parse('2026-10-02T12:00:30.000Z');
const FRESH = '2026-10-02T12:00:00.000Z';

type Service = { state: string; seen: unknown; expected: unknown };
/** One answer of /api/data/zet-rt: the transit snapshot with its service verdict, as shared/city/service-state.ts reads it. */
function teaser(service: Service | null, o: { status?: string; sourceAt?: string; module?: string } = {}): Record<string, unknown> {
  return {
    module: o.module ?? 'zet-rt', tier: 'live', status: o.status ?? 'live', fetchedAt: FRESH, sourceUpdatedAt: o.sourceAt ?? FRESH, items: [],
    sources: service ? { zet: { status: 'live', sourceUpdatedAt: o.sourceAt ?? FRESH, service: { since: '2026-10-02T05:00:00.000Z', ratio: 0.9, confidence: 0.9, baseline: 'declared', byMode: { tram: [1, 1], bus: [1, 1] }, ...service } } } : {},
  };
}

describe('readLive', () => {
  it('normal: the two counts, the timetable rounded as every surface says it, the age of the source', () => {
    expect(readLive(teaser({ state: 'normal', seen: 380, expected: 404 }), NOW)).toEqual({ kind: 'numbers', seen: 380, expected: 400, state: 'normal', ageS: 30 });
  });
  it('reduced and silent: the numbers the seam gives while the city deviates', () => {
    expect(readLive(teaser({ state: 'reduced', seen: 120, expected: 400 }), NOW)).toMatchObject({ kind: 'numbers', seen: 120, expected: 400, state: 'reduced' });
    expect(readLive(teaser({ state: 'silent', seen: 2, expected: 37 }), NOW)).toMatchObject({ kind: 'numbers', seen: 2, expected: 35, state: 'silent' });
  });
  it('unknown, down, unconfirmed, loading and no service are unavailable', () => {
    expect(readLive(teaser({ state: 'unknown', seen: 380, expected: 400 }), NOW)).toEqual({ kind: 'unavailable' });
    expect(readLive(teaser(null, { status: 'down' }), NOW)).toEqual({ kind: 'unavailable' });
    // A source over three minutes old is unconfirmed, whatever its verdict says.
    expect(readLive(teaser({ state: 'normal', seen: 380, expected: 400 }, { sourceAt: '2026-10-02T11:56:00.000Z' }), NOW)).toEqual({ kind: 'unavailable' });
    expect(readLive(teaser(null, { module: 'dhmz-hourly' }), NOW)).toEqual({ kind: 'unavailable' }); // no zet-rt: loading
    expect(readLive(teaser(null), NOW)).toEqual({ kind: 'unavailable' }); // no sources.zet.service: unknown
  });
  it('never a number without a whole count', () => {
    for (const [seen, expected] of [[380.5, 400], [380, null], ['380', 400], [-1, 400], [380, 0], [undefined, 400]] as const) {
      expect(readLive(teaser({ state: 'normal', seen, expected }), NOW), `${String(seen)} / ${String(expected)}`).toEqual({ kind: 'unavailable' });
      expect(readLive(teaser({ state: 'reduced', seen, expected }), NOW), `${String(seen)} / ${String(expected)}`).toEqual({ kind: 'unavailable' });
    }
  });
  it('malformed answers are unavailable, never a throw', () => {
    for (const json of [null, 'x', 42, [], {}, { modules: 'x' }, { modules: [teaser({ state: 'normal', seen: 380, expected: 400 })] }, { module: 'zet-rt' }, { module: 'dhmz-now', status: 'live' }]) {
      expect(readLive(json, NOW)).toEqual({ kind: 'unavailable' });
    }
  });
  it('a summary without any source time still gives the numbers, without an age', () => {
    const json = teaser({ state: 'normal', seen: 300, expected: 330 });
    const zet = json;
    delete zet.sourceUpdatedAt;
    delete ((zet.sources as Record<string, Record<string, unknown>>).zet).sourceUpdatedAt;
    expect(readLive(json, NOW)).toEqual({ kind: 'numbers', seen: 300, expected: 330, state: 'normal', ageS: null });
  });
});

describe('liveLines', () => {
  it('the sentence of the v3 Appendix A with the daypart\'s state sentence, and the age only over five minutes; or the one unavailable line', () => {
    // NOW is 14:00 in Zagreb: a normal reading says "Uobičajen dan."
    expect(liveLines({ kind: 'numbers', seen: 380, expected: 400, state: 'normal', ageS: 30 }, NOW)).toEqual(['Sada, u 14:00: u pokretu 380 vozila, po voznom redu 400. Uobičajen dan.']);
    expect(liveLines({ kind: 'numbers', seen: 2, expected: 35, state: 'silent', ageS: 125 }, NOW)).toEqual(['Sada, u 14:00: u pokretu 2 vozila, po voznom redu 35. Gotovo bez vozila.']);
    expect(liveLines({ kind: 'numbers', seen: 1, expected: 35, state: 'reduced', ageS: 600 }, NOW)).toEqual(['Sada, u 14:00: u pokretu 1 vozilo, po voznom redu 35. Smanjeno.', 'Stanje od prije 10 min.']);
    expect(liveLines({ kind: 'numbers', seen: 380, expected: 400, state: 'normal', ageS: null }, Date.parse('2026-10-02T18:14:00.000Z'))).toEqual(['Sada, u 20:14: u pokretu 380 vozila, po voznom redu 400. Uobičajena večer.']);
    expect(liveLines({ kind: 'unavailable' })).toEqual(['Trenutačno stanje nije dostupno.']);
  });
});

/** The window from Sun 27 Sep 22:00 Zagreb: Monday 14:00 has 3 vehicles moving, Monday 14:01 no number. */
const T0 = MONDAY_MS / 1000 - 2 * 3600;
const SERIES = { t0: T0, n: 6720, seen: { all: Array.from({ length: 6720 }, (_, m) => (m === 16 * 60 + 1 ? null : m === 16 * 60 ? 3 : 0)) } } as unknown as SeriesFile;

describe('mondayLine', () => {
  it('the same Zagreb minute of Monday 28 September, from the window series', () => {
    // NOW is 14:00:30 in Zagreb.
    expect(mondayLine(SERIES, NOW)).toBe('U ponedjeljak 28. 9. u 14:00: u pokretu 3.');
  });
  it('a minute the recording has no number for says so, never 0; a zero is a zero', () => {
    expect(mondayLine(SERIES, NOW + 60_000)).toBe('U ponedjeljak 28. 9. u 14:01: bez podatka.');
    expect(mondayLine(SERIES, NOW + 120_000)).toBe('U ponedjeljak 28. 9. u 14:02: u pokretu 0.');
    // Before the window starts (Monday 00:30 is inside; a series that starts later is not).
    expect(mondayLine({ ...SERIES, t0: MONDAY_MS / 1000 + 15 * 3600 }, NOW)).toBe('U ponedjeljak 28. 9. u 14:00: bez podatka.');
  });
});

const ok = (body: string, status = 200): Response => new Response(body, { status, headers: { 'content-type': 'application/json' } });

describe('fetchLive', () => {
  it('reads /api/data/zet-rt once with a four-second signal, with no credential', async () => {
    const fetchImpl = vi.fn<FetchLike>(async () => ok(JSON.stringify(teaser({ state: 'normal', seen: 380, expected: 400 }))));
    expect(await fetchLive(fetchImpl, () => NOW)).toMatchObject({ kind: 'numbers', seen: 380 });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl.mock.calls[0]![0]).toBe(LIVE_URL);
    expect(LIVE_URL).toBe('/api/data/zet-rt');
    expect(new Headers(fetchImpl.mock.calls[0]![1]!.headers).has('authorization')).toBe(false);
    expect(fetchImpl.mock.calls[0]![1]!.signal).toBeInstanceOf(AbortSignal);
    expect(LIVE_TIMEOUT_MS).toBe(4000);
  });
  it('a 503, malformed JSON, a network error and a timeout are unavailable', async () => {
    expect(await fetchLive(async () => ok('{"error":"x"}', 503), () => NOW)).toEqual({ kind: 'unavailable' });
    expect(await fetchLive(async () => ok('{not json'), () => NOW)).toEqual({ kind: 'unavailable' });
    expect(await fetchLive(async () => { throw new TypeError('offline'); }, () => NOW)).toEqual({ kind: 'unavailable' });
    const hanging: FetchLike = (_url, init) => new Promise((_, reject) => init?.signal?.addEventListener('abort', () => reject(new DOMException('timeout', 'TimeoutError'))));
    expect(await fetchLive(hanging, () => NOW, 20)).toEqual({ kind: 'unavailable' });
  });
});

describe('the band', () => {
  function page(): { root: HTMLElement; doc: Document } {
    const win = new Window({ url: 'http://localhost/snimka/' });
    const doc = win.document as unknown as Document;
    const root = doc.createElement('div');
    root.setAttribute('aria-busy', 'true');
    doc.body.append(root);
    return { root: root as unknown as HTMLElement, doc };
  }
  const ctx = { series: SERIES };
  it('shows the lower-case kicker and the two links at once, reads nothing until in view, then reads once: now and Monday', async () => {
    const { root } = page();
    let enter: (() => void) | null = null;
    const observe = vi.fn((_el: HTMLElement, fn: () => void) => { enter = fn; return () => { enter = null; }; });
    const fetchImpl = vi.fn<FetchLike>(async () => ok(JSON.stringify(teaser({ state: 'normal', seen: 380, expected: 400 }))));
    const off = mountLive(root, ctx, { fetchImpl, observe, now: () => NOW });
    expect(root.hasAttribute('aria-busy')).toBe(false);
    expect(root.dataset.snLive).toBe('pending');
    expect(root.querySelector('.sn-live-kicker')!.textContent).toBe('uživo');
    expect([...root.querySelectorAll('a')].map((a) => [a.getAttribute('href'), a.textContent])).toEqual([['/', 'Aplikacija uživo →'], ['/statistika/', 'Statistika usluge →']]);
    // The method line moved to Podaci i izvori (sources.live).
    expect(root.querySelector('.sn-live-method')).toBeNull();
    expect(fetchImpl).not.toHaveBeenCalled();
    enter!();
    await vi.waitFor(() => expect(root.dataset.snLive).toBe('numbers'));
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(root.querySelector('.sn-live-line')!.textContent).toBe('Sada, u 14:00: u pokretu 380 vozila, po voznom redu 400. Uobičajen dan.');
    expect(root.querySelector('[data-sn="live-then"]')!.textContent).toBe('U ponedjeljak 28. 9. u 14:00: u pokretu 3.');
    expect(root.querySelector('.sn-live-age')).toBeNull();
    off();
  });
  it('says unavailable on a down summary; the Monday line and the links stay', async () => {
    const { root } = page();
    mountLive(root, ctx, { fetchImpl: async () => ok(JSON.stringify(teaser(null, { status: 'down' }))), observe: (_el, fn) => { fn(); return () => {}; }, now: () => NOW });
    await vi.waitFor(() => expect(root.dataset.snLive).toBe('unavailable'));
    expect(root.querySelector('[data-sn="live-now"]')!.textContent).toBe('Trenutačno stanje nije dostupno.');
    expect(root.querySelector('[data-sn="live-then"]')!.textContent).toBe('U ponedjeljak 28. 9. u 14:00: u pokretu 3.');
    expect(root.querySelectorAll('a')).toHaveLength(2);
  });
});
