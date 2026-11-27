// What a v2 report says, arranged for reading. Pure: no DOM, no clock.
//   - The headline is the selected cohort's passenger-wait row of the current
//     measurement method (row.method.current); every other passenger-wait row
//     stays visible, apart.
//   - Rows of different methods (row.method.id) are never merged or averaged;
//     each method gets a letter so its rows can be told apart in every table.
//   - Dwell at ordinary stops and terminal layover are separate lists; a
//     terminal row is never ranked among intermediate stops.
//   - Crossings keep the Worker's order and its places (row.rank): ranked by
//     the lower bound of the published range within one method, rows without
//     a place after them. The page never re-ranks.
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

/** The identity of a row's measurement method (the Worker's method.id): rows with different keys are never comparable. */
export function epochKey(row: TransitReportRow): string {
  return row.method.id;
}

export interface Epoch {
  /** Methods are compared within one kind of row only: a dwell method is no "earlier" passenger-wait method. */
  kind: TransitReportRow['kind'];
  key: string;
  tag: string;
  provenance: TransitProvenance;
  /** The method currently collecting this kind of row (the Worker's method.current). */
  active: boolean;
}

/** One letter per distinct method WITHIN each kind of row, in report order (current first); the current one is marked. */
export function epochs(report: PublicTransitReport): Epoch[] {
  const out: Epoch[] = [];
  for (const row of report.rows) {
    const key = epochKey(row);
    if (out.some((e) => e.kind === row.kind && e.key === key)) continue;
    const n = out.filter((e) => e.kind === row.kind).length;
    out.push({ kind: row.kind, key, tag: String.fromCharCode(65 + (n % 26)) + (n >= 26 ? String(Math.floor(n / 26)) : ''), provenance: row.provenance, active: row.method.current });
  }
  return out;
}

export function epochTag(list: readonly Epoch[], row: TransitReportRow): string {
  return list.find((e) => e.kind === row.kind && e.key === epochKey(row))?.tag ?? '?';
}

export function matchesChoice(row: PassengerWaitReportRow, choice: Choice): boolean {
  return row.platformId === choice.platform && row.routeId === choice.route && row.direction === choice.direction && row.proxy === choice.proxy;
}

export interface WaitRows {
  /** The selected cohort's row of the current method (else its first row), or null when the report has none. */
  headline: PassengerWaitReportRow | null;
  /** Every passenger-wait row of the report, in report order, the headline included. */
  all: PassengerWaitReportRow[];
}

export function waitRows(report: PublicTransitReport, choice: Choice): WaitRows {
  const all = report.rows.filter(isWaitRow);
  const mine = all.filter((r) => matchesChoice(r, choice));
  const headline = mine.find((r) => r.method.current) ?? mine[0] ?? null;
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

/** Measured, but a separate quantity (a long blockage, or possibly one): shown, never ranked. */
export function separatelyClassified(row: DurationReportRow): boolean {
  return row.reasons.includes('blockage') || row.reasons.includes('uncertain-long');
}

/**
 * Where an approach comes from, in a sentence: the catalogue names it "Ilica,
 * s istoka" (the street as the street index has it, then the side), and a
 * reader wants "iz Ilice, s istoka". A street takes "iz" and the genitive, a
 * square or an avenue "s": "s Trga kralja Petra Krešimira IV.", "s Avenije
 * Dubrovnik". A street named in the genitive already ("Republike Austrije")
 * is "iz Ulice Republike Austrije". A side alone ("s istoka") stays as it is,
 * and a name this cannot decline keeps its own form, rather than a wrong one.
 */
export function approachPhrase(name: string): string {
  const comma = name.lastIndexOf(', ');
  if (comma <= 0) return fromSide(name);
  const street = name.slice(0, comma);
  const side = fromSide(name.slice(comma + 2));
  const from = streetFrom(street);
  return `${from ?? street}, ${side}`;
}

/** "s sjeveroistoka" is "sa sjeveroistoka": the preposition takes its vowel before s, š, z and ž. */
function fromSide(side: string): string {
  return side.replace(/^s (?=[sšzž])/, 'sa ');
}

const UPPER = 'A-ZČĆĐŠŽ';
const LOWER = 'a-zčćđšž';
function streetFrom(street: string): string | null {
  if (/^Trg\s/.test(street)) return `s Trga${street.slice(3)}`;
  if (/^Avenija\s/.test(street)) return `s Avenije${street.slice(7)}`;
  if (/^Ulica\s/.test(street)) return `iz Ulice${street.slice(5)}`;
  // One word in -a, a feminine noun or adjective: Ilica, Savska, Vodnikova, Draškovićeva.
  if (new RegExp(`^[${UPPER}][${LOWER}]+a$`).test(street)) return `iz ${street.slice(0, -1)}e`;
  // Two or more words in -e, all genitive: the street of something.
  if (new RegExp(`^[${UPPER}][${LOWER}]+e( [${UPPER}][${LOWER}]+e)+$`).test(street)) return `iz Ulice ${street}`;
  return null;
}

/** "Trg bana J. Jelačića · iz Ilice, s istoka": the canonical name and where the approach comes from, never an identifier. */
export function crossingLabel(row: DurationReportRow): string {
  return row.approachName ? `${row.name} · ${approachPhrase(row.approachName)}` : row.name;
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
  // The map's numbers are the current method's places; a crossing measured only otherwise is drawn unnumbered.
  for (const row of durationGroups(report).crossings) {
    if (row.rank === null || !row.method.current) unrankedSeen.add(row.entityId);
    else byCrossing.set(row.entityId, [...(byCrossing.get(row.entityId) ?? []), row.rank]);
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
