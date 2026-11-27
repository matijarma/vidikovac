// The last step of a public transit report: each row's measurement method and
// whether it is the current one, the crossing ranks, and the row order every
// reader keeps (shared/statistika-v2.ts TransitReportEnvelope.rows). Pure, so
// the page's fixtures build their rows through it too.
import {
  TRANSIT_ROW_KINDS,
  type DurationReportRow,
  type PassengerWaitReportRow,
  type TransitProvenance,
  type TransitReportRow,
  type TransitRowKind,
} from '../../shared/statistika-v2';

export type DraftWaitRow = Omit<PassengerWaitReportRow, 'method'>;
export type DraftDurationRow = Omit<DurationReportRow, 'method' | 'rank'>;
export type DraftRow = DraftWaitRow | DraftDurationRow;

/** Equal exactly for rows of one kind from the same measurement, learning and
 * catalogue versions. The compatibility key names a cohort, and releases are
 * calendar refreshes, so neither belongs here. */
export function transitMethodId(kind: TransitRowKind, p: TransitProvenance): string {
  return JSON.stringify([kind, p.measurementVersion, p.learningVersion, p.catalogueVersion]);
}

/** A crossing wait that may take a place in the ranking. */
function rankable(row: DraftDurationRow): boolean {
  return row.publication.status !== 'insufficient' && row.publication.lowerSec !== null
    && !row.reasons.includes('blockage') && !row.reasons.includes('uncertain-long');
}

/** Rows as drafted (in cohort-key order) to rows as published. */
export function finishTransitRows(drafts: readonly DraftRow[]): TransitReportRow[] {
  const methodOf = (row: DraftRow) => transitMethodId(row.kind, row.provenance);
  // Latest evidence per method of each kind: the end of its newest hour, then how far it is persisted.
  const latest = new Map<string, { kind: TransitRowKind; toMs: number; persistedMs: number }>();
  for (const row of drafts) {
    const id = methodOf(row);
    const seen = latest.get(id);
    const toMs = row.collected.toMs ?? Number.NEGATIVE_INFINITY;
    const persistedMs = row.collected.persistedThroughMs ?? Number.NEGATIVE_INFINITY;
    if (!seen || toMs > seen.toMs || (toMs === seen.toMs && persistedMs > seen.persistedMs)) latest.set(id, { kind: row.kind, toMs, persistedMs });
  }
  const current = new Set<string>();
  for (const kind of TRANSIT_ROW_KINDS) {
    const mine = [...latest].filter(([, v]) => v.kind === kind);
    const best = Math.max(...mine.map(([, v]) => v.toMs));
    for (const [id, v] of mine) if (v.toMs === best) current.add(id);
  }
  // Method order within a kind: current first, then the most recent evidence, then the id.
  const methodRank = (id: string): [number, number, string] => [current.has(id) ? 0 : 1, -(latest.get(id)?.toMs ?? 0), id];
  const byMethod = (a: string, b: string): number => {
    const [ac, at, ai] = methodRank(a);
    const [bc, bt, bi] = methodRank(b);
    return ac - bc || at - bt || (ai < bi ? -1 : ai > bi ? 1 : 0);
  };

  const indexed = drafts.map((row, index) => ({ row, index, method: methodOf(row) }));
  type Item = (typeof indexed)[number];
  const stable = (a: Item, b: Item): number => byMethod(a.method, b.method) || a.index - b.index;
  const out: TransitReportRow[] = [];
  for (const kind of TRANSIT_ROW_KINDS) {
    const rows = indexed.filter((x) => x.row.kind === kind);
    if (kind !== 'crossing-wait') {
      for (const { row, method } of rows.sort(stable)) {
        const finished = { ...row, method: { id: method, current: current.has(method) } };
        out.push(row.kind === 'passenger-wait' ? finished as PassengerWaitReportRow : { ...finished, rank: null } as DurationReportRow);
      }
      continue;
    }
    const duration = (x: Item) => x.row as DraftDurationRow;
    const ranked = rows.filter((x) => rankable(duration(x))).sort((a, b) => {
      const m = byMethod(a.method, b.method);
      if (m) return m;
      const pa = duration(a).publication, pb = duration(b).publication;
      const lower = pb.lowerSec! - pa.lowerSec!;
      if (lower) return lower;
      const ua = pa.upperSec ?? Number.POSITIVE_INFINITY, ub = pb.upperSec ?? Number.POSITIVE_INFINITY;
      return ub === ua ? a.index - b.index : ub > ua ? 1 : -1;
    });
    const places = new Map<string, number>();
    for (const x of ranked) {
      const rank = (places.get(x.method) ?? 0) + 1;
      places.set(x.method, rank);
      out.push({ ...duration(x), method: { id: x.method, current: current.has(x.method) }, rank });
    }
    const rest = rows.filter((x) => !rankable(duration(x)));
    const insufficient = (x: Item) => duration(x).publication.status === 'insufficient' || duration(x).publication.lowerSec === null;
    for (const x of [...rest.filter((x) => !insufficient(x)).sort(stable), ...rest.filter(insufficient).sort(stable)]) {
      out.push({ ...duration(x), method: { id: x.method, current: current.has(x.method) }, rank: null });
    }
  }
  return out;
}
