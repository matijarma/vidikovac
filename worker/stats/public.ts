import type { CollectorHealth } from '../../shared/collector-health';
// The system report behind GET /api/statistika: counter rows in, the PublicStats
// wire shape out (shared/statistika.ts). Pure, so the unit project pins it.
//
// Only counters with no person in them: source fetches and the tram model's
// counters, summed exactly. Page openings, the only numbers about people, are
// GET /api/statistika/v2/usage (worker/stats/engagement.ts). The model's live
// tables arrive already shaped by shapeLive, without the owner's override text
// or unmatched entries: those are operator matters and stay on /stats.
import { HORIZONS_S, BUCKETS, SIGN_BUCKETS } from '../../shared/motion/hindsight';
import { PLAN_EVENTS } from '../../shared/motion/plan';
import type { DwellRow } from '../../shared/motion/dwell';
import type { JunctionRow } from '../../shared/motion/junction';
import { toLonLat, type XY } from '../../shared/motion/geo';
import {
  type LiveTables,
  type PublicStats,
  type Share,
  type SourceStats,
  type StatistikaWindow,
  type SystemStats,
} from '../../shared/statistika';
import type { MetricsTotalRow } from '../metrics-rows';

/** The system events, read as sums over hours. */
export const PUBLIC_SYSTEM_EVENTS = [
  'source_fetch',
  'twin_tick',
  'twin_acquisition',
  'twin_processing',
  'twin_hindsight',
  'twin_hindsight_sign',
  'twin_order',
  'twin_plan',
  'static_watch',
] as const;

/** The source modules in the order the page lists them (worker/feed/schema.ts ModuleId). */
export const SOURCE_ORDER = [
  'zet-rt', 'prometnice', 'dhmz-now', 'dhmz-forecast', 'dhmz-cap', 'emsc', 'glasnik', 'ckan-geo', 'dogadanja',
  'kultura-zg', 'programi', 'dhmz-hourly', 'hak', 'prekidi', 'dhmz-radar', 'dhmz-bio', 'dhmz-waves',
] as const;

const TICK_DIMS = ['ok', 'unchanged', 'error', 'stale_index', 'overrides_unreadable', 'deferred'] as const;
const ORDER_DIMS = ['established', 'dropped', 'hold', 'push', 'concession', 'swap'] as const;
const WATCH_DIMS = ['current', 'newer', 'unknown', 'error'] as const;

/** Rows of each live table the page draws. */
export const LIVE_ROWS = 12;
/** A crossing is named after the nearest stop this close to it, metres. */
export const JUNCTION_NAME_RADIUS_M = 250;

export interface PublicStatsInput {
  days: StatistikaWindow;
  since: string;
  today: string;
  now: Date;
  /** PUBLIC_SYSTEM_EVENTS summed over the window (day ''). */
  systemTotals: readonly MetricsTotalRow[];
  /** twin_tick summed per day. */
  tickDaily: readonly MetricsTotalRow[];
  live: LiveTables | null;
  /**
   * The feed modules that exist today (the registry's ids). A `source_fetch` row of a module not in it is history of a
   * module that was retired (news feeds, 16 September) and is not shown; absent, every row is shown. Passed by the route,
   * since only the route may import the registry (metrics-do.ts and twin-do.ts import this module).
   */
  modules?: readonly string[];
}

/** Every Zagreb day from since to today, oldest first. */
export function dayList(since: string, today: string): string[] {
  const days: string[] = [];
  for (let t = Date.parse(`${since}T00:00:00Z`); days.length <= 366; t += 86_400_000) {
    const day = new Date(t).toISOString().slice(0, 10);
    days.push(day);
    if (day >= today) break;
  }
  return days;
}

function sumWhere(rows: readonly MetricsTotalRow[], pred: (r: MetricsTotalRow) => boolean): number {
  let total = 0;
  for (const r of rows) if (pred(r)) total += r.count;
  return total;
}

function counts(rows: readonly MetricsTotalRow[], event: string, keys: readonly string[], pick: (r: MetricsTotalRow) => string = (r) => r.dim1): Record<string, number> {
  const out: Record<string, number> = {};
  for (const k of keys) out[k] = 0;
  for (const r of rows) {
    if (r.event !== event) continue;
    const k = pick(r);
    out[k] = (out[k] ?? 0) + r.count;
  }
  return out;
}

function orderedShares(record: Record<string, number>, order: readonly string[]): Share[] {
  return order.map((key) => ({ key, count: record[key] ?? 0 }));
}

function system(input: PublicStatsInput, days: readonly string[]): SystemStats {
  const totals = input.systemTotals;
  const byModule = new Map<string, SourceStats>();
  for (const r of totals) {
    if (r.event !== 'source_fetch') continue;
    if (input.modules && !input.modules.includes(r.dim1)) continue;
    let s = byModule.get(r.dim1);
    if (!s) {
      s = { module: r.dim1, ok: 0, partial: 0, stale: 0, error: 0 };
      byModule.set(r.dim1, s);
    }
    if (r.dim2 === 'ok' || r.dim2 === 'partial' || r.dim2 === 'stale' || r.dim2 === 'error') s[r.dim2] += r.count;
  }
  const rank = (m: string): number => {
    const i = (SOURCE_ORDER as readonly string[]).indexOf(m);
    return i < 0 ? SOURCE_ORDER.length : i;
  };
  const sources = [...byModule.values()].sort((a, b) => rank(a.module) - rank(b.module) || a.module.localeCompare(b.module));

  const index = new Map(days.map((d, i) => [d, i]));
  const ticksGood = days.map(() => 0);
  const ticksAll = days.map(() => 0);
  for (const r of input.tickDaily) {
    if (r.event !== 'twin_tick' || r.dim1 === 'overrides_unreadable') continue;
    const i = index.get(r.day);
    if (i === undefined) continue;
    ticksAll[i] += r.count;
    if (r.dim1 === 'ok' || r.dim1 === 'unchanged') ticksGood[i] += r.count;
  }

  const hindsight = HORIZONS_S.map((h) => {
    const horizon = `${h}s`;
    return {
      horizon,
      buckets: counts(totals.filter((r) => r.dim1 === horizon), 'twin_hindsight', BUCKETS, (r) => r.dim2),
      sign: counts(totals.filter((r) => r.dim1 === horizon), 'twin_hindsight_sign', SIGN_BUCKETS, (r) => r.dim2),
    };
  });

  return {
    sources,
    acquisition: counts(totals, 'twin_acquisition', []),
    processing: counts(totals, 'twin_processing', []),
    hindsightMethod: 'legacy-v0-mixed-mode-feed-clock',
    ticks: counts(totals, 'twin_tick', TICK_DIMS),
    coldTicks: sumWhere(totals, (r) => r.event === 'twin_tick' && r.dim2 === 'cold'),
    ticksGood,
    ticksAll,
    hindsight,
    plan: orderedShares(counts(totals, 'twin_plan', PLAN_EVENTS), PLAN_EVENTS),
    order: orderedShares(counts(totals, 'twin_order', ORDER_DIMS), ORDER_DIMS),
    timetable: counts(totals, 'static_watch', WATCH_DIMS),
    live: input.live,
  };
}

export function buildPublicStats(input: PublicStatsInput): PublicStats {
  const days = dayList(input.since, input.today);
  return {
    version: 1,
    legacy: true,
    generatedAt: input.now.toISOString(),
    window: { days: input.days, since: input.since, today: input.today, timeZone: 'Europe/Zagreb' },
    days,
    system: system(input, days),
  };
}

// ---- the model's live tables, shaped for the public ---------------------------

/** What shapeLive needs of the rail graph: node ends and named stops. */
export interface LiveGraph {
  edges: readonly { from: number; to: number; pts: readonly XY[] }[];
  stops: readonly { name: string; p: XY }[];
}

/** Where a rail node lies: an edge's first point is its `from`, its last its `to`. */
function nodePoint(net: LiveGraph, node: number): XY | null {
  for (const e of net.edges) {
    if (e.pts.length === 0) continue;
    if (e.from === node) return e.pts[0];
    if (e.to === node) return e.pts[e.pts.length - 1];
  }
  return null;
}

function nearestStop(net: LiveGraph, p: XY, radius: number): string | null {
  let best: string | null = null;
  let bestD = radius * radius;
  for (const s of net.stops) {
    const dx = s.p.x - p.x;
    const dy = s.p.y - p.y;
    const d = dx * dx + dy * dy;
    if (d <= bestD) {
      bestD = d;
      best = s.name;
    }
  }
  return best;
}

/**
 * The live dwell and junction tables as the public sees them: the stops with
 * the most measured stands, and the crossings that cost a tram the most time
 * per pass (share of passes that stood x the median stand), placed on the map
 * and named after the nearest stop. No override text, no unmatched entries.
 */
export function shapeLive(
  tables: { at: number; dwell: readonly DwellRow[]; junctions: readonly JunctionRow[]; collector?: CollectorHealth },
  net: LiveGraph | null,
): LiveTables {
  const stops = tables.dwell
    .filter((r) => r.samples > 0)
    .sort((a, b) => b.samples - a.samples || a.name.localeCompare(b.name, 'hr'))
    .slice(0, LIVE_ROWS)
    .map((r) => ({ name: r.name, p50: r.p50, pPlan: r.pPlan, plannedSec: r.plannedSec, samples: r.samples }));
  const cost = (r: JunctionRow): number => r.share * (r.p50 ?? 0);
  const junctions = [];
  if (net) {
    for (const r of [...tables.junctions].filter((j) => j.waits > 0 && j.p50 !== null).sort((a, b) => cost(b) - cost(a) || b.passes - a.passes)) {
      if (junctions.length >= LIVE_ROWS) break;
      const p = nodePoint(net, r.node);
      if (!p) continue;
      const [lon, lat] = toLonLat(p);
      junctions.push({
        near: nearestStop(net, p, JUNCTION_NAME_RADIUS_M),
        lon: Math.round(lon * 1e5) / 1e5,
        lat: Math.round(lat * 1e5) / 1e5,
        passes: r.passes,
        waits: r.waits,
        share: Math.round(r.share * 1000) / 1000,
        p50: r.p50,
      });
    }
  }
  return {
    at: tables.at,
    ...(tables.collector ? { collector: tables.collector } : {}),
    stops,
    junctions,
    stopsKnown: tables.dwell.filter((r) => r.samples > 0).length,
    junctionsKnown: tables.junctions.length,
  };
}
