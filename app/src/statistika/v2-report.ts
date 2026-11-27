// What a v2 report says, arranged for reading. Pure: no DOM, no clock.
//   - The headline is the selected cohort's passenger-wait row of the active
//     measurement epoch; every other passenger-wait row stays visible, apart.
//   - Rows of incompatible epochs are never merged or averaged; each epoch gets
//     a letter so its rows can be told apart in every table.
//   - Dwell at ordinary stops and terminal layover are separate lists; a
//     terminal row is never ranked among intermediate stops.
//   - Crossings are ranked by the conservative end of their published range
//     (its lower bound); rows without a publishable value are listed after,
//     unranked, never dropped.
//   - A histogram's two count vectors are lower- and upper-bound
//     distributions. They become cumulative share BOUNDS, never midpoint bins,
//     and overflow/unbounded uppers stay separate counts.
import type {
  TransitCatalogueEnvelope,
  DurationHistogram,
  DurationReportRow,
  PassengerWaitReportRow,
  PublicTransitReport,
  TransitProvenance,
  TransitReportRow,
} from '../../../shared/statistika-v2';
import type { Choice } from './v2-state';
import type { MapInput, MapPoint } from './v2-map';

export function isWaitRow(row: TransitReportRow): row is PassengerWaitReportRow {
  return row.kind === 'passenger-wait';
}
export function isDurationRow(row: TransitReportRow): row is DurationReportRow {
  return row.kind === 'stop-dwell' || row.kind === 'crossing-wait';
}

/** The identity of a measurement epoch: rows with different keys are never comparable. */
export function epochKey(p: TransitProvenance): string {
  return p.compatibilityKey ?? `bez-kljuca:${p.measurementVersion}:${p.learningVersion}:${p.catalogueVersion}`;
}

export interface Epoch {
  /** Epochs are compared within one kind of row only: a dwell method is no "earlier" passenger-wait method. */
  kind: TransitReportRow['kind'];
  key: string;
  tag: string;
  provenance: TransitProvenance;
  /** The report's active measurement epoch. */
  active: boolean;
}

/** One letter per distinct epoch WITHIN each kind of row, in report order; the active epoch is marked. */
export function epochs(report: PublicTransitReport): Epoch[] {
  const active = report.activeProvenance ? epochKey(report.activeProvenance) : null;
  const out: Epoch[] = [];
  for (const row of report.rows) {
    const key = epochKey(row.provenance);
    if (out.some((e) => e.kind === row.kind && e.key === key)) continue;
    const n = out.filter((e) => e.kind === row.kind).length;
    out.push({ kind: row.kind, key, tag: String.fromCharCode(65 + (n % 26)) + (n >= 26 ? String(Math.floor(n / 26)) : ''), provenance: row.provenance, active: key === active });
  }
  return out;
}

export function epochTag(list: readonly Epoch[], row: TransitReportRow): string {
  return list.find((e) => e.kind === row.kind && e.key === epochKey(row.provenance))?.tag ?? '?';
}

export function matchesChoice(row: PassengerWaitReportRow, choice: Choice): boolean {
  return row.platformId === choice.platform && row.routeId === choice.route && row.direction === choice.direction && row.proxy === choice.proxy;
}

export interface WaitRows {
  /** The selected cohort's row of the active epoch (else its first row), or null when the report has none. */
  headline: PassengerWaitReportRow | null;
  /** Every passenger-wait row of the report, in report order, the headline included. */
  all: PassengerWaitReportRow[];
}

export function waitRows(report: PublicTransitReport, choice: Choice): WaitRows {
  const all = report.rows.filter(isWaitRow);
  const mine = all.filter((r) => matchesChoice(r, choice));
  const active = report.activeProvenance ? epochKey(report.activeProvenance) : null;
  const headline = mine.find((r) => active !== null && epochKey(r.provenance) === active) ?? mine[0] ?? null;
  return { headline, all };
}

export type WaitStatus = 'point' | 'range' | 'insufficient';

/** The publication gate's verdict for a row; a row the gate never saw is insufficient. */
export function waitStatus(row: PassengerWaitReportRow): WaitStatus {
  return row.publication?.status ?? 'insufficient';
}

/** Every reason attached to a row and its publication, each once, gate reasons first. */
export function waitReasons(row: PassengerWaitReportRow): string[] {
  const out: string[] = [];
  for (const r of [...(row.publication?.reasons ?? []), ...row.reasons]) if (!out.includes(r)) out.push(r);
  return out;
}

export interface DurationGroups {
  /** Dwell at an ordinary (non-terminal) stop. */
  ordinary: DurationReportRow[];
  /** Terminal layover, and dwell whose stop role the report does not know: never ranked with the ordinary. */
  terminal: DurationReportRow[];
  crossings: DurationReportRow[];
}

export function durationGroups(report: PublicTransitReport): DurationGroups {
  const out: DurationGroups = { ordinary: [], terminal: [], crossings: [] };
  for (const row of report.rows) {
    if (!isDurationRow(row)) continue;
    if (row.kind === 'crossing-wait') out.crossings.push(row);
    else if (row.terminalRole === 'none') out.ordinary.push(row);
    else out.terminal.push(row);
  }
  return out;
}

export function publishable(row: DurationReportRow): boolean {
  return row.publication.status !== 'insufficient' && row.publication.lowerSec !== null;
}

export interface RankedRow {
  row: DurationReportRow;
  /** 1-based rank among the publishable rows of its own epoch; null for a row without a publishable value. */
  rank: number | null;
  /** Index of the row's epoch, in the order the report first lists each: rows of different epochs are never ranked together. */
  group: number;
}

/**
 * Within each epoch (in report order), publishable rows by their lower bound,
 * longest first (ties: higher upper bound first, then report order); then
 * every row without a publishable value, in report order, unranked.
 */
export function rankByLowerBound(rows: readonly DurationReportRow[]): RankedRow[] {
  const keys: string[] = [];
  for (const r of rows) if (!keys.includes(epochKey(r.provenance))) keys.push(epochKey(r.provenance));
  const out: RankedRow[] = [];
  keys.forEach((key, group) => {
    const ranked = rows.filter((r) => publishable(r) && epochKey(r.provenance) === key).map((row, i) => ({ row, i }));
    ranked.sort((a, b) => {
      const lo = b.row.publication.lowerSec! - a.row.publication.lowerSec!;
      if (lo !== 0) return lo;
      const au = a.row.publication.upperSec ?? Number.POSITIVE_INFINITY;
      const bu = b.row.publication.upperSec ?? Number.POSITIVE_INFINITY;
      return bu === au ? a.i - b.i : bu > au ? 1 : -1;
    });
    out.push(...ranked.map(({ row }, i) => ({ row, rank: i + 1, group })));
  });
  out.push(...rows.filter((r) => !publishable(r)).map((row) => ({ row, rank: null, group: keys.indexOf(epochKey(row.provenance)) })));
  return out;
}

/** "Savska cesta · prilaz Vodnikova", the canonical name and the named approach, never an identifier. */
export function crossingLabel(row: DurationReportRow): string {
  return row.approachName ? `${row.name} · prilaz ${row.approachName}` : row.name;
}

export interface CumulativeShare {
  /** At most this many seconds. */
  boundarySec: number;
  /** Share (0..1) of samples CERTAINLY at most boundarySec: their upper bound is. */
  atLeast: number;
  /** Share (0..1) of samples POSSIBLY at most boundarySec: their lower bound is. */
  atMost: number;
}

export interface Cumulative {
  total: number;
  shares: CumulativeShare[];
  /** Samples whose finite upper bound lies beyond the last boundary. */
  overflow: number;
  /** Samples with no upper bound at all. */
  unbounded: number;
}

/**
 * Cumulative share bounds from the two boundary distributions. A lower bound
 * floors into its boundary and a finite upper ceils into one, so at boundary b:
 * samples with upper <= b certainly took at most b, and samples with lower <= b
 * possibly did. Null when the counts do not add up to one sample set.
 */
export function cumulativeShares(h: DurationHistogram, boundaries: readonly number[] | null = null): Cumulative | null {
  const n = h.boundariesSec.length;
  if (n === 0 || h.lowerCounts.length !== n || h.upperCounts.length !== n) return null;
  const sum = (xs: readonly number[]): number => xs.reduce((a, b) => a + b, 0);
  const total = sum(h.lowerCounts);
  if (!(total > 0) || sum(h.upperCounts) + h.upperOverflow + h.unbounded !== total) return null;
  const shares: CumulativeShare[] = [];
  let lower = 0;
  let upper = 0;
  for (let i = 0; i < n; i++) {
    lower += h.lowerCounts[i]!;
    upper += h.upperCounts[i]!;
    const b = h.boundariesSec[i]!;
    if (boundaries === null || boundaries.includes(b)) shares.push({ boundarySec: b, atLeast: upper / total, atMost: lower / total });
  }
  return { total, shares, overflow: h.upperOverflow, unbounded: h.unbounded };
}

/**
 * What the map draws: the selected platform and each crossing of the report
 * once, at the catalogue's coordinates, labelled with its place(s) in the
 * crossing table. A crossing the catalogue lacks is counted, never placed.
 */
export function mapInput(report: PublicTransitReport, catalogue: TransitCatalogueEnvelope, choice: Choice): MapInput {
  const points: MapPoint[] = [];
  const platform = catalogue.platforms.find((p) => p.id === choice.platform);
  if (platform) points.push({ kind: 'platform', label: platform.name, ranks: null, lat: platform.lat, lon: platform.lon });
  const byCrossing = new Map<string, number[]>();
  const unrankedSeen = new Set<string>();
  // The map's numbers are the first epoch's places; a crossing measured only otherwise is drawn unnumbered.
  for (const { row, rank, group } of rankByLowerBound(durationGroups(report).crossings)) {
    if (rank === null || group > 0) unrankedSeen.add(row.entityId);
    else byCrossing.set(row.entityId, [...(byCrossing.get(row.entityId) ?? []), rank]);
  }
  let unplaced = 0;
  for (const id of new Set([...byCrossing.keys(), ...unrankedSeen])) {
    // (A crossing with a first-epoch place keeps it, even when another epoch also measured it.)
    const c = catalogue.crossings.find((x) => x.id === id);
    if (!c) {
      unplaced += 1;
      continue;
    }
    const ranks = byCrossing.get(id);
    points.push({ kind: 'crossing', label: c.name, ranks: ranks ? ranks.join(', ') : null, lat: c.lat, lon: c.lon });
  }
  const route = catalogue.routes.find((r) => r.id === choice.route);
  return { routeId: choice.route, routeName: route?.shortName ?? choice.route, points, unplaced };
}
