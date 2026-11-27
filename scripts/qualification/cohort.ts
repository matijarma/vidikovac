// Launch cohort qualification (review C-3), from the evaluator's own platform
// visits: the restored matcher's D2R stop visits at each frozen selection's
// platform, route and direction, before any ETA is paired with them.
import { projectBoardingProxy } from '../../shared/transit-observations';
import type { FinalEpisode } from '../../shared/motion/episodes';
import type { Passage, Selection } from './arrivals';
import protocol from './protocol.json';

export interface CohortRow {
  selection: Selection & { place?: string };
  /** Boarding proxy kinds seen at this selection (arrival or terminal departure). */
  proxies: Record<string, number>;
  visits: number;
  /** Guaranteed passage with a qualified endpoint (bracket and gap rules of the contract). */
  qualified: number;
  /** Qualified, bracket within the ETA rule, one unambiguous expected occurrence. */
  etaTruth: number;
  /** Visits each reason removed; one visit can carry more than one reason. */
  removed: Record<string, number>;
}
interface Pending { row: CohortRow; expectedKey: string }
const key = (s: Pick<Selection, 'platformId' | 'routeId' | 'direction'>) => JSON.stringify([s.platformId, s.routeId, s.direction]);

export class CohortTally {
  private readonly days = new Map<string, Map<string, CohortRow>>();
  private readonly pending = new Map<string, Pending[]>();
  private readonly selections = new Map<string, Selection & { place?: string }>();
  constructor(selections: readonly (Selection & { place?: string })[]) {
    for (const s of selections) this.selections.set(key(s), s);
  }
  private rowOf(day: string, k: string): CohortRow {
    let rows = this.days.get(day);
    if (!rows) {
      rows = new Map([...this.selections].map(([id, selection]) => [id, { selection, proxies: {}, visits: 0, qualified: 0, etaTruth: 0, removed: {} }]));
      this.days.set(day, rows);
    }
    return rows.get(k)!;
  }
  add(day: string, final: FinalEpisode) {
    const e = final.episode;
    if (e.kind !== 'stop' || e.direction === null) return;
    const k = key({ platformId: e.platformId, routeId: e.routeId, direction: e.direction });
    if (!this.selections.has(k)) return;
    const row = this.rowOf(day, k);
    const remove = (reason: string) => { row.removed[reason] = (row.removed[reason] ?? 0) + 1; };
    row.visits++;
    const projection = projectBoardingProxy(e);
    if (projection.kind === 'excluded') {
      row.proxies[projection.reason] = (row.proxies[projection.reason] ?? 0) + 1;
      remove('excluded:' + projection.reason);
      return;
    }
    const proxy = projection.value.scope.proxy;
    row.proxies[proxy] = (row.proxies[proxy] ?? 0) + 1;
    if (projection.kind === 'possible') { for (const reason of projection.value.reasons) remove(reason); return; }
    const { value } = projection;
    if (!value.qualified) { for (const reason of value.qualificationReasons) remove(reason); return; }
    row.qualified++;
    if (value.time.upperMs - value.time.lowerMs > protocol.arrival.maxPassageBracketSeconds * 1000) { remove('bracket-over-eta-rule'); return; }
    if (!final.expectedKey) { remove('no-expected-occurrence'); return; }
    const list = this.pending.get(day) ?? [];
    list.push({ row, expectedKey: final.expectedKey });
    this.pending.set(day, list);
  }
  /** Same occurrence rule as ETA truth: competing passages make it ungradable. */
  finishDay(day: string, passages: ReadonlyMap<string, Passage>) {
    this.rowOf(day, this.selections.keys().next().value!);
    for (const { row, expectedKey } of this.pending.get(day) ?? []) {
      const passage = passages.get(expectedKey);
      if (!passage || passage.ambiguous) row.removed['ambiguous-occurrence'] = (row.removed['ambiguous-occurrence'] ?? 0) + 1;
      else row.etaTruth++;
    }
    this.pending.delete(day);
  }
  report() {
    const days = [...this.days].sort(([a], [b]) => a.localeCompare(b)).map(([day, rows]) => ({ day, selections: [...rows.values()] }));
    const total = new Map<string, CohortRow>();
    for (const { selections } of days) for (const r of selections) {
      const t = total.get(key(r.selection)) ?? { selection: r.selection, proxies: {}, visits: 0, qualified: 0, etaTruth: 0, removed: {} };
      t.visits += r.visits; t.qualified += r.qualified; t.etaTruth += r.etaTruth;
      for (const [k, n] of Object.entries(r.proxies)) t.proxies[k] = (t.proxies[k] ?? 0) + n;
      for (const [k, n] of Object.entries(r.removed)) t.removed[k] = (t.removed[k] ?? 0) + n;
      total.set(key(r.selection), t);
    }
    return { days, total: [...total.values()] };
  }
}
