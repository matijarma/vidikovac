// The history golden scenario. One sequence of deliveries, alarms and reads, run against two
// implementations through the same public readers:
// - scripts/golden-history.mjs runs it against the HistoryDO it is bundled with, inside Miniflare, and
//   writes test/fixtures/golden/history/ (captured once, on the pre-rewrite code);
// - test/twin/history-golden.workers.test.ts runs it against the current HistoryDO and compares.
// Only two steps differ between implementations: how a delivery reaches the month object, and how its
// alarm work is driven to a given clock. Everything else goes through readTransitHistory,
// readTransitToday, HistoryDO.read and the R2 export.
import { HOUR_MS, historyCellKey, type HistoryCell } from '../../shared/motion/transit-history';
import { zagrebDate } from '../../shared/motion/episode-learning';
import { TRANSIT_BAND_HOURS, TRANSIT_TIME_BANDS, type TransitReportEnvelope } from '../../shared/statistika-v2';
import type { PublicTransitToday } from '../../shared/statistika-v2-today';
import type { BoardingScope } from '../../shared/transit-observations';
import type { Env } from '../../worker/env';
import { historyStub } from '../../worker/do/history-do';
import { parseTransitQuery } from '../../worker/stats/transit-query';
import { historyMonth, historyScopeKey, zagrebHour, zagrebMidnight } from '../../worker/twin/history-batch';
import type { HistoryDelivery } from '../../worker/twin/history-delivery';
import { readTransitHistory, readTransitToday } from '../../worker/twin/history-reader';
import { crossingWait, expected, selection as fixtureSelection, stopDwell, visit } from './history-today-fixture';

export interface GoldenDriver {
  /** Hand one delivery to the month object that owns it. */
  deliver(month: string, delivery: HistoryDelivery): Promise<unknown>;
  /** Run the month object's alarm work as of nowMs until nothing more is due: waits, rollups, exports, prune. */
  settle(month: string, nowMs: number): Promise<void>;
}

export interface GoldenOutputs {
  rollups: Record<string, Record<string, unknown[]>>;
  reports: Record<string, TransitReportEnvelope>;
  today: Record<string, PublicTransitToday>;
  exports: Record<string, { sha256: string; size: number; base64: string }>;
}

const nextDay = (day: string) => new Date(Date.parse(day + 'T12:00:00Z') + 86_400_000).toISOString().slice(0, 10);

async function sha256(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
function base64(bytes: Uint8Array): string {
  let text = '';
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(text);
}

/** The today-fixture inputs (test/twin/history-today-fixture.ts) as two deliveries of a November day. */
export function fixtureDeliveries(): HistoryDelivery[] {
  const day = Date.parse('2026-11-27T23:00:00Z'), at = day + 8 * HOUR_MS, other = { ...fixtureSelection, routeId: '3' };
  const through = Date.parse('2026-11-28T11:59:55Z');
  const base = { version: 2 as const, source: 'b'.repeat(64), month: '2026-11' };
  return [
    {
      ...base, sequence: 1, fromMs: at - 15 * 60_000, throughMs: at + 15 * 60_000,
      cells: [stopDwell(at, 11, 18), stopDwell(at, 21, 24, other.routeId), crossingWait(at, 'x-current', 'east', 9),
        { ...crossingWait(at, 'x-other-direction', 'east', 20), direction: 1 }, stopDwell(at + HOUR_MS, 30, 40)],
      visits: [{ ...visit(at, 'today'), expectedKey: JSON.stringify([fixtureSelection, at]) },
        visit(at + 600_000, 'later'),
        visit(at + 120_000, 'no-arrival', { status: 'censored', arrival: null, dwell: { lowerSec: 10, upperSec: null } }),
        visit(at + 300_000, 'another-route', { routeId: other.routeId })],
      expected: [expected(at), expected(at + 600_000), expected(at, other), expected(at + HOUR_MS)],
      coverage: [
        { routeId: fixtureSelection.routeId, fromMs: at, toMs: at + 600_000, sourceThroughMs: at + 590_000, fresh: true, joined: true },
        { routeId: fixtureSelection.routeId, fromMs: at + 600_000, toMs: at + 900_000, sourceThroughMs: null, fresh: false, joined: false },
        { fromMs: at, toMs: at + 900_000, sourceThroughMs: at + 890_000, fresh: true, joined: true },
      ],
    },
    {
      ...base, sequence: 2, fromMs: through - 15 * 60_000, throughMs: through,
      cells: [stopDwell(at, 15, 20)],
      visits: [visit(through - 30_000, 'at-watermark'),
        visit(at, 'terminal', { terminal: 'outbound' })],
      expected: [expected(through)],
      coverage: [{ routeId: '9', fromMs: through - 10_000, toMs: through, sourceThroughMs: through, fresh: true, joined: true }],
    },
  ];
}

/** A terminal chain on 27 November: at the outbound terminal the twin first finalises a stub visit without a
 * departure, then one with the real departure, both naming the same expectation, in three deliveries. The
 * old archive linked the later one (the last visit after the expectation); the link rule takes the latest. */
export function terminalChainDeliveries(): HistoryDelivery[] {
  const at = Date.parse('2026-11-27T09:00:00Z');
  const terminal = { ...fixtureSelection, proxy: 'terminal-departure' as const };
  const base = { version: 2 as const, source: 'b'.repeat(64), month: '2026-11' };
  const coverage = [0, 1, 2].map((h) => ({ routeId: fixtureSelection.routeId, fromMs: at - HOUR_MS + h * HOUR_MS, toMs: at + h * HOUR_MS,
    sourceThroughMs: at + h * HOUR_MS - 5_000, fresh: true, joined: true }));
  return [
    { ...base, sequence: 10, fromMs: at - HOUR_MS, throughMs: at, cells: [stopDwell(at, 12, 20)], visits: [],
      expected: [{ ...expected(at + 90_000, terminal), key: 'chain' }, { ...expected(at + 1_800_000, terminal), key: 'later' }], coverage },
    { ...base, sequence: 11, fromMs: at, throughMs: at + 900_000, cells: [], expected: [], coverage: [],
      visits: [{ ...visit(at, 'stub', { terminal: 'outbound', status: 'censored', departure: null, dwell: { lowerSec: 10, upperSec: null } }),
        expectedKey: 'chain' }] },
    { ...base, sequence: 12, fromMs: at + 900_000, throughMs: at + 1_800_000, cells: [], expected: [], coverage: [],
      visits: [{ ...visit(at + 60_000, 'real', { terminal: 'outbound' }), expectedKey: 'chain' },
        { ...visit(at + 1_800_000, 'chain-next', { terminal: 'outbound' }), expectedKey: 'later' }] },
  ];
}

function busiest<T>(values: readonly T[], key: (value: T) => string | null): string | null {
  const counts = new Map<string, number>();
  for (const v of values) {
    const k = key(v);
    if (k !== null) counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  return [...counts].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))[0]?.[0] ?? null;
}

/** Every band of a closed day, as the month object answers a whole-band query for it. */
async function rollupsOf(env: Env, day: string): Promise<Record<string, unknown[]>> {
  const out: Record<string, unknown[]> = {};
  const from = zagrebMidnight(day), to = zagrebMidnight(nextDay(day));
  for (const band of TRANSIT_TIME_BANDS) {
    const hours: number[] = [];
    for (let t = from; t < to; t += HOUR_MS)
      if (TRANSIT_BAND_HOURS[band].some(([a, b]) => zagrebHour(t) >= a && zagrebHour(t) < b)) hours.push(t);
    if (!hours.length) continue;
    const windows: { fromMs: number; toMs: number }[] = [];
    for (const t of hours) {
      const last = windows.at(-1);
      if (last?.toMs === t) last.toMs = t + HOUR_MS;
      else windows.push({ fromMs: t, toMs: t + HOUR_MS });
    }
    const { cells } = await historyStub(env, historyMonth(from)).read({ fromMs: windows[0].fromMs, toMs: windows.at(-1)!.toMs,
      windows, resolution: 'hour' });
    out[band] = [...(cells as HistoryCell[])].sort((a, b) => (historyCellKey(a) < historyCellKey(b) ? -1 : 1));
  }
  return out;
}

const report = (env: Env, query: string, nowMs: number) =>
  readTransitHistory(env, parseTransitQuery(new URL('https://golden.test/api/statistika/v2' + query), new Date(nowMs)).query, nowMs);

export async function runGoldenScenario(env: Env, driver: GoldenDriver, twinDeliveries: readonly HistoryDelivery[]): Promise<GoldenOutputs> {
  const outputs: GoldenOutputs = { rollups: {}, reports: {}, today: {}, exports: {} };
  const exportOf = async (day: string) => {
    const object = await env.RECORDINGS!.get(`private/history/${day}.jsonl.gz`);
    if (!object) return;
    const bytes = new Uint8Array(await object.arrayBuffer());
    outputs.exports[day] = { sha256: await sha256(bytes), size: bytes.length, base64: base64(bytes) };
  };

  // Part A: the twin's 15-minute deliveries of the golden frame replays (L5's capture).
  if (twinDeliveries.length) {
    for (const d of twinDeliveries) await driver.deliver(d.month, d);
    const cells = twinDeliveries.flatMap((d) => d.cells);
    const days = [...new Set(cells.map((c) => zagrebDate(c.bucketStartMs)))].sort();
    const months = [...new Set(twinDeliveries.map((d) => d.month))].sort();
    const lastDay = days.at(-1)!, after = zagrebMidnight(nextDay(lastDay));
    const route = busiest(cells, (c) => c.routeId)!;
    const crossing = busiest(cells, (c) => (c.kind === 'crossing-wait' ? c.entityId : null));
    const visits = twinDeliveries.flatMap((d) => d.visits).filter((v) => v.mode !== null && v.direction !== null);
    const scopeVisit = visits.find((v) => historyScopeKey({ platformId: v.platformId, routeId: v.routeId,
      direction: v.direction!, mode: v.mode!, proxy: 'arrival' }) === busiest(visits, (v) =>
      historyScopeKey({ platformId: v.platformId, routeId: v.routeId, direction: v.direction!, mode: v.mode!, proxy: 'arrival' })));
    const throughMs = Math.max(...twinDeliveries.map((d) => d.throughMs));
    if (scopeVisit) {
      const scope: BoardingScope = { platformId: scopeVisit.platformId, routeId: scopeVisit.routeId, direction: scopeVisit.direction!,
        mode: scopeVisit.mode!, proxy: 'arrival' };
      outputs.today.twin = await readTransitToday(env, scope, throughMs + 60_000);
    }
    // Two hours after the last day closes: every wait is final, the last day is not yet rolled up.
    for (const month of months) await driver.settle(month, after + 2 * HOUR_MS);
    outputs.reports['hourly-all-14'] = await report(env, '?days=14&band=all', after + 2 * HOUR_MS);
    // Seven hours after: every day is rolled up and exported.
    for (const month of months) await driver.settle(month, after + 7 * HOUR_MS);
    const now = after + 7 * HOUR_MS;
    outputs.reports.default = await report(env, '', now);
    outputs.reports['route'] = await report(env, `?days=14&band=all&route=${route}`, now);
    if (scopeVisit)
      outputs.reports['platform-scope'] = await report(env, `?days=14&band=morning&platform=${scopeVisit.platformId}`
        + `&route=${scopeVisit.routeId}&direction=${scopeVisit.direction}&proxy=arrival&mode=${scopeVisit.mode}`, now);
    if (crossing) outputs.reports['crossing'] = await report(env, `?days=30&band=day&crossing=${crossing}`, now);
    for (const day of days) {
      outputs.rollups[day] = await rollupsOf(env, day);
      await exportOf(day);
    }
  }

  // Part B: the today fixture on 28 November, in the floor month of the "observed since" walk.
  const fixture = fixtureDeliveries();
  for (const d of fixture) await driver.deliver(d.month, d);
  const noon = Date.parse('2026-11-28T12:00:00Z');
  outputs.today.fixture = await readTransitToday(env, fixtureSelection, noon);
  outputs.today['fixture-terminal'] = await readTransitToday(env, { ...fixtureSelection, proxy: 'terminal-departure' }, noon);
  // Part C: a terminal chain on the day before, delivered after the today reads so they stay as captured.
  for (const d of terminalChainDeliveries()) await driver.deliver(d.month, d);
  const closed = Date.parse('2026-11-29T06:00:00Z');
  await driver.settle('2026-11', closed);
  outputs.reports['fixture-platform'] = await report(env, '?days=7&band=all&platform=platform&route=17&direction=0&proxy=arrival', closed);
  outputs.reports['terminal-chain'] = await report(env, '?days=7&band=all&platform=platform&route=17&direction=0&proxy=terminal-departure', closed);
  outputs.rollups['2026-11-27'] = await rollupsOf(env, '2026-11-27');
  outputs.rollups['2026-11-28'] = await rollupsOf(env, '2026-11-28');
  await exportOf('2026-11-27');
  await exportOf('2026-11-28');
  return outputs;
}
