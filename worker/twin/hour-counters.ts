// The twin's counters, summed in memory and sent to MetricsDO once an hour
// (rework L5) instead of three to four RPCs per tick. A row names the Zagreb
// day and hour its counts belong to, so a receiver that files by row (L9's
// batch API) puts them where they happened, not in the hour they arrived.

import type { ServerEvent } from '../../shared/metric-events';
import { zagrebDayHour } from '../metrics';

export interface HourCounterRow {
  day: string;
  hour: number;
  event: ServerEvent;
  dim1: string;
  dim2: string;
  count: number;
}

/** A Zagreb hour as a sortable key: `YYYY-MM-DDTHH`. */
export function hourKey(day: string, hour: number): string {
  return `${day}T${String(hour).padStart(2, '0')}`;
}

export interface HourCountersSnapshot {
  day: string | null;
  hour: number | null;
  rows: HourCounterRow[];
  /** Rows of earlier hours whose send failed, retried with the next one. */
  unsent: HourCounterRow[];
}

export class HourCounters {
  private day: string | null = null;
  private hour: number | null = null;
  private readonly cells = new Map<string, HourCounterRow>();
  private unsent: HourCounterRow[] = [];

  /** Counts `n` of `event` in the current hour. */
  add(event: ServerEvent, dim1 = '', dim2 = '', n = 1): void {
    if (!(n > 0)) return;
    const key = `${event}|${dim1}|${dim2}`;
    const row = this.cells.get(key);
    if (row) row.count += n;
    else this.cells.set(key, { day: this.day ?? '', hour: this.hour ?? 0, event, dim1, dim2, count: n });
  }

  /** The current hour's rows so far. */
  rows(): HourCounterRow[] {
    return [...this.cells.values()].map((row) => ({ ...row, day: this.day ?? row.day, hour: this.hour ?? row.hour }));
  }

  /** On the first call of a new hour, sends the finished hour's rows (one
   *  call) and starts the next. Resolves to the newest hour the send covered
   *  (`hourKey`), or null when nothing was sent or the send failed. */
  async flushIfHourChanged(nowMs: number, send: (rows: HourCounterRow[]) => Promise<void>): Promise<string | null> {
    const { day, hour } = zagrebDayHour(new Date(nowMs));
    if (this.day === null || this.hour === null) {
      this.day = day;
      this.hour = hour;
      for (const row of this.cells.values()) {
        row.day = day;
        row.hour = hour;
      }
      return null;
    }
    if (day === this.day && hour === this.hour) return null;
    const finished = [...this.unsent, ...this.rows()];
    this.cells.clear();
    this.unsent = [];
    this.day = day;
    this.hour = hour;
    return this.send(finished, send);
  }

  /** Sends everything counted so far, whatever the hour (a test reading the table). Counts made before the first
   *  hourly pass ever named their hour are filed at the Zagreb hour of `nowMs`: MetricsDO.recordBatch files every row
   *  at the day and hour it names, and refuses a row that names none. */
  async flushNow(send: (rows: HourCounterRow[]) => Promise<void>, nowMs: number = Date.now()): Promise<string | null> {
    if (this.day === null || this.hour === null) {
      const { day, hour } = zagrebDayHour(new Date(nowMs));
      this.day = day;
      this.hour = hour;
    }
    const rows = [...this.unsent, ...this.rows()];
    this.cells.clear();
    this.unsent = [];
    return this.send(rows, send);
  }

  /** Forgets every row of an hour at or before `key`: what a restored
   *  checkpoint holds of hours a later life has already sent. */
  dropThrough(key: string | null): void {
    if (key === null) return;
    if (this.day !== null && this.hour !== null && hourKey(this.day, this.hour) <= key) this.cells.clear();
    this.unsent = this.unsent.filter((row) => hourKey(row.day, row.hour) > key);
  }

  private async send(rows: HourCounterRow[], send: (rows: HourCounterRow[]) => Promise<void>): Promise<string | null> {
    if (rows.length === 0) return null;
    try {
      await send(rows);
    } catch {
      // Kept for the next hour's single send; bounded by the counters' own small key space.
      this.unsent = rows;
      return null;
    }
    return rows.reduce<string | null>((newest, row) => {
      const key = hourKey(row.day, row.hour);
      return newest === null || key > newest ? key : newest;
    }, null);
  }

  toJSON(): HourCountersSnapshot {
    return { day: this.day, hour: this.hour, rows: this.rows(), unsent: this.unsent };
  }

  static fromJSON(saved: HourCountersSnapshot | null | undefined): HourCounters {
    const counters = new HourCounters();
    if (!saved) return counters;
    counters.day = saved.day;
    counters.hour = saved.hour;
    for (const row of saved.rows) counters.cells.set(`${row.event}|${row.dim1}|${row.dim2}`, { ...row });
    counters.unsent = saved.unsent ?? [];
    return counters;
  }
}
