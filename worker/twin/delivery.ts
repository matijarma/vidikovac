// What the twin hands the history object every 15 minutes
// (worker/twin/history-delivery.ts): everything the observation runtime
// produced in ticks whose clock fell inside one delivery window, merged.
//
// Merging never loses what the history object computes from the items:
// - cells sum per (hour bucket, cell key) with mergeHistoryCells, the same
//   merge the receiving side applies to every pair of cells it stores;
// - coverage slices of one route and hour that touch end to start and agree
//   on fresh and joined become one run: hour totals and every gap survive;
// - visits keep their order; expected occurrences keep the first position
//   and the last body of each key, as the receiving upsert would.
//
// A window's items are grouped by the civil month the receiving shard is
// named after, exactly as the per-tick batches were (cells by their bucket,
// coverage by its start, expected by its scheduled time).
//
// Identity: `sequence` is the window index and `source` is derived from the
// twin's root processing salt, which outlives deployments. A twin restored
// from a checkpoint that re-sends a window the history object already holds
// is therefore a duplicate, never a second count.

import { createHash } from 'node:crypto';
import { historyCellKey, mergeHistoryCells, type HistoryCell } from '../../shared/motion/transit-history';
import type { ExpectedBoardingOccurrence } from '../../shared/motion/arrival-opportunities';
import type { HistoryBatch, HistoryCoverage } from './history-batch';
import { HISTORY_DELIVERY_MS, type HistoryDelivery } from './history-delivery';

export type DeliveryItems = Pick<HistoryBatch, 'cells' | 'visits' | 'coverage' | 'expected'>;
type Visit = HistoryBatch['visits'][number];

/** The deliveries' source: stable for as long as the twin's root salt, unlike the per-deployment salt. */
export function deliverySource(rootSalt: string): string {
  return createHash('sha256').update(`kajima-history-delivery:${rootSalt}`).digest('hex');
}

/** The delivery window a tick at `nowMs` belongs to; also the delivery's sequence. */
export function deliveryWindowOf(nowMs: number): number {
  return Math.floor(nowMs / HISTORY_DELIVERY_MS);
}

/** One month's share of a window, in arrival order. */
export class DeliveryPart {
  readonly cells: HistoryCell[] = [];
  readonly visits: Visit[] = [];
  readonly coverage: HistoryCoverage[] = [];
  readonly expected: ExpectedBoardingOccurrence[] = [];
  private readonly cellAt = new Map<string, number>();
  private readonly runAt = new Map<string, number>();
  private readonly expectedAt = new Map<string, number>();

  constructor(readonly month: string) {}

  addCell(cell: HistoryCell): void {
    const key = `${cell.bucketStartMs}|${historyCellKey(cell)}`;
    const at = this.cellAt.get(key);
    if (at === undefined) {
      this.cellAt.set(key, this.cells.length);
      this.cells.push(cell);
    } else this.cells[at] = mergeHistoryCells(this.cells[at], cell);
  }

  addVisit(visit: Visit): void {
    this.visits.push(visit);
  }

  addCoverage(slice: HistoryCoverage): void {
    const key = JSON.stringify([slice.routeId ?? null, Math.floor(slice.fromMs / 3_600_000)]);
    const at = this.runAt.get(key);
    const run = at === undefined ? undefined : this.coverage[at];
    if (run && run.toMs === slice.fromMs && run.fresh === slice.fresh && run.joined === slice.joined) {
      this.coverage[at!] = {
        ...run,
        toMs: slice.toMs,
        sourceThroughMs: run.sourceThroughMs === null ? slice.sourceThroughMs
          : slice.sourceThroughMs === null ? run.sourceThroughMs : Math.max(run.sourceThroughMs, slice.sourceThroughMs),
      };
      return;
    }
    this.runAt.set(key, this.coverage.length);
    this.coverage.push({ ...slice });
  }

  addExpected(occurrence: ExpectedBoardingOccurrence): void {
    const at = this.expectedAt.get(occurrence.key);
    if (at === undefined) {
      this.expectedAt.set(occurrence.key, this.expected.length);
      this.expected.push(occurrence);
    } else this.expected[at] = occurrence;
  }

  isEmpty(): boolean {
    return !this.cells.length && !this.visits.length && !this.coverage.length && !this.expected.length;
  }

  toJSON(): DeliveryItems & { month: string } {
    return { month: this.month, cells: this.cells, visits: this.visits, coverage: this.coverage, expected: this.expected };
  }

  static fromJSON(saved: DeliveryItems & { month: string }): DeliveryPart {
    const part = new DeliveryPart(saved.month);
    for (const cell of saved.cells) part.addCell(cell);
    for (const visit of saved.visits) part.addVisit(visit);
    // Saved runs are already merged; re-adding keeps them as they are.
    for (const slice of saved.coverage) {
      part.runAt.set(JSON.stringify([slice.routeId ?? null, Math.floor(slice.fromMs / 3_600_000)]), part.coverage.length);
      part.coverage.push(slice);
    }
    for (const occurrence of saved.expected) part.addExpected(occurrence);
    return part;
  }
}

/** One 15-minute window's accumulation, by month. */
export class DeliveryWindow {
  private readonly parts = new Map<string, DeliveryPart>();

  constructor(readonly index: number) {}

  part(month: string): DeliveryPart {
    let part = this.parts.get(month);
    if (!part) this.parts.set(month, part = new DeliveryPart(month));
    return part;
  }

  /** A whole per-tick batch, as the old outbox would have queued it. */
  addBatch(month: string, items: DeliveryItems): void {
    const part = this.part(month);
    for (const cell of items.cells) part.addCell(cell);
    for (const visit of items.visits) part.addVisit(visit);
    for (const slice of items.coverage) part.addCoverage(slice);
    for (const occurrence of items.expected) part.addExpected(occurrence);
  }

  isEmpty(): boolean {
    for (const part of this.parts.values()) if (!part.isEmpty()) return false;
    return true;
  }

  /** The window's deliveries, one per month, oldest month first. */
  deliveries(source: string): HistoryDelivery[] {
    const fromMs = this.index * HISTORY_DELIVERY_MS;
    return [...this.parts.values()]
      .filter((part) => !part.isEmpty())
      .sort((a, b) => (a.month < b.month ? -1 : a.month > b.month ? 1 : 0))
      .map((part) => ({
        version: 2 as const,
        source,
        sequence: this.index,
        month: part.month,
        fromMs,
        throughMs: fromMs + HISTORY_DELIVERY_MS,
        cells: part.cells,
        visits: part.visits,
        coverage: part.coverage,
        expected: part.expected,
      }));
  }

  toJSON(): { index: number; parts: ReturnType<DeliveryPart['toJSON']>[] } {
    return { index: this.index, parts: [...this.parts.values()].map((part) => part.toJSON()) };
  }

  static fromJSON(saved: ReturnType<DeliveryWindow['toJSON']>): DeliveryWindow {
    const window = new DeliveryWindow(saved.index);
    for (const part of saved.parts) window.parts.set(part.month, DeliveryPart.fromJSON(part));
    return window;
  }
}
