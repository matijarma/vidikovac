import { createHash } from 'node:crypto';
import { DurableObject } from 'cloudflare:workers';
import { metricsStub, recordMetric } from '../metrics';
import { logError } from '../log';
import { cloudflareUsage } from '../stats/cloudflare-usage';
import { publishDay } from '../stats/publish-day';
import { twinStub } from './twin-do';
import { DayFactsBuilder } from '../../shared/stats/day-facts';
import type { ModelFacts } from '../../shared/stats/model-facts';
import type { ForecastAccuracy } from '../../shared/forecast-measurement';
import type { Env } from '../env';
import { canonicalHistoryDay, producersEnabled } from '../launch-state';
import { HistoryStore } from '../twin/history-archive';
import { zagrebHour } from '../twin/history-batch';
import { HISTORY_DELIVERY_MS, type HistoryDelivery, type HistoryDeliveryAck } from '../twin/history-delivery';
import { json } from '../http';
import type { TransitReportQuery } from '../../shared/statistika-v2';
import { zagrebDate } from '../../shared/motion/episode-learning';
import { DAY_MS, HOUR_MS } from '../../shared/motion/transit-history';

/** Daily exports stay this long in R2; older days live on in the VM's mirror. */
export const EXPORT_KEEP_DAYS = 365;
const FACT_ATTEMPTS = 6;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** One Zagreb month of transit history (`history:YYYY-MM`). The twin delivers every 15 minutes; a 15-minute
 * alarm finalises waiting times, rolls up and exports closed days, makes the statistics page's files from them
 * (worker/stats/publish-day.ts) and prunes. */
export class HistoryDO extends DurableObject<Env> {
  private readonly store: HistoryStore;
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.store = new HistoryStore(ctx.storage);
  }

  /** Every lazily created month inherits the same boundary before its first mutation. */
  private prepareBoundary(): string {
    const day = canonicalHistoryDay(this.env);
    if (day === null) throw new Error('history: canonical boundary not configured');
    this.store.initialiseFloor(day);
    return day;
  }

  /** The clock of deliveries and alarms (a test drives the real alarm() through it). */
  now(): number {
    return Date.now();
  }

  /** The twin's 15-minute delivery. Idempotent on (source, sequence): a repeated pair is a duplicate and
   * writes nothing. A well-formed delivery is acknowledged even when nothing in it is kept (items of an
   * exported day or before the floor); only a malformed one, or one for another month, is refused. */
  async deliver(d: HistoryDelivery): Promise<HistoryDeliveryAck> {
    if (!producersEnabled(this.env)) return { accepted: false, duplicate: false };
    this.prepareBoundary();
    const nowMs = this.now();
    const { dropped, ...ack } = this.store.deliver(d, nowMs);
    // One counter per reason a delivery lost items to; the exact counts stay in the month's state.
    for (const reason of Object.keys(dropped ?? {})) recordMetric(this.env, 'twin_measurement', 'history-dropped', reason);
    if (!ack.accepted && !ack.duplicate) recordMetric(this.env, 'twin_measurement', 'history-delivery', 'refused');
    if (ack.accepted) {
      // Normally a read: the alarm is already set within the next 15 minutes.
      const at = await this.ctx.storage.getAlarm();
      if (at === null || at > nowMs + HISTORY_DELIVERY_MS) await this.ctx.storage.setAlarm(nowMs + HISTORY_DELIVERY_MS);
    }
    return ack;
  }

  /** The cron watchdog's poke (it calls the last four months): re-arms a missing alarm when the month still
   * has work or data to prune. Read-only when the alarm is set. */
  async ensureRunning(): Promise<{ alarmMs: number | null; armed: boolean }> {
    if (!producersEnabled(this.env)) return { alarmMs: null, armed: false };
    this.prepareBoundary();
    const at = await this.ctx.storage.getAlarm();
    if (at !== null) return { alarmMs: at, armed: false };
    if (this.store.empty() && !this.store.state().waitHours.length) return { alarmMs: null, armed: false };
    const next = this.now() + 1000;
    await this.ctx.storage.setAlarm(next);
    return { alarmMs: next, armed: true };
  }
  /** The month's cells for a selection, as the archive keeps them. */
  read(query: TransitReportQuery) {
    return { ...this.store.readCells(query), collected: this.store.bounds() };
  }

  /** Roll up, seal and export one closed Zagreb day to private/history/<day>.jsonl.gz (history-jsonl-v1).
   * Sealing survives eviction or a lost R2 acknowledgement; a retry can never replace an existing day. */
  async exportDay(day: string, nowMs = Date.now()): Promise<boolean> {
    if (!producersEnabled(this.env)) throw new Error('history: producers paused');
    const canonicalFrom = this.prepareBoundary();
    if (!DAY.test(day) || day >= zagrebDate(nowMs - 6 * HOUR_MS)) throw new Error('history: day not closed');
    if (day < canonicalFrom) throw new Error('history: day belongs to legacy');
    const bucket = this.env.RECORDINGS;
    if (!bucket) throw new Error('history: recordings unavailable');
    if (this.store.waitingFor(day)) throw new Error('history: waiting hours pending');
    const previous = this.store.q<{ state: string }>('SELECT state FROM exports WHERE day=?', day)[0]?.state;
    if (previous === 'complete' || previous === 'imported') return false;
    if (!previous)
      this.ctx.storage.transactionSync(() => {
        this.store.rollupDay(day);
        this.store.q("INSERT INTO exports VALUES (?, 'sealed')", day);
      });
    const gzip = new CompressionStream('gzip'), writer = gzip.writable.getWriter(), chunks: Uint8Array[] = [];
    const reading = (async () => {
      const reader = gzip.readable.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        chunks.push(value);
      }
    })();
    const encoder = new TextEncoder();
    await this.store.writeExportLines(day, async (text) => {
      await writer.ready;
      await writer.write(encoder.encode(text));
    });
    await writer.close();
    await reading;
    const bytes = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
    let offset = 0;
    for (const c of chunks) {
      bytes.set(c, offset);
      offset += c.length;
    }
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const key = `private/history/${day}.jsonl.gz`;
    const prior = await bucket.head(key);
    if (prior) {
      if (prior.size !== bytes.length || prior.customMetadata?.sha256 !== sha256) throw new Error('history: conflicting immutable export');
      this.completeExport(day);
      return false;
    }
    const result = await bucket.put(key, bytes, {
      onlyIf: { etagDoesNotMatch: '*' },
      customMetadata: { sha256, day, format: 'history-jsonl-v1', canonicalFrom, partialCollection: String(day === canonicalFrom) },
      httpMetadata: { contentType: 'application/x-ndjson', contentEncoding: 'gzip' },
    });
    if (!result) {
      const existing = await bucket.head(key);
      if (existing?.size !== bytes.length || existing.customMetadata?.sha256 !== sha256) throw new Error('history: conflicting immutable export');
    }
    this.completeExport(day);
    return result !== null;
  }
  private completeExport(day: string) {
    this.ctx.storage.transactionSync(() => {
      this.store.q("UPDATE exports SET state='complete' WHERE day=?", day);
      const state = this.store.state();
      state.openDays = state.openDays.filter((d) => d !== day);
      if (!state.factDays.includes(day)) state.factDays = [...state.factDays, day].sort();
      this.store.setMeta('state', JSON.stringify(state));
    });
  }

  /** The alarm's work as of nowMs: due waiting hours, then one closed day's rollup and export, then the
   * daily prune. `more` asks for another turn straight away. */
  async tick(nowMs: number): Promise<{ more: boolean; finalized: number; exported: string[] }> {
    if (!producersEnabled(this.env)) return { more: false, finalized: 0, exported: [] };
    this.prepareBoundary();
    const finalized = this.store.finalizeDue(nowMs);
    for (const [, , reason] of finalized.failures.slice(0, 20))
      recordMetric(this.env, 'twin_measurement', 'history-wait', /different service spells/.test(reason) ? 'spell-overlap'
        : /null-time/.test(reason) ? 'null-time' : 'refused');
    const exported: string[] = [];
    let more = finalized.more;
    if (!more) {
      const closed = zagrebDate(nowMs - 6 * HOUR_MS);
      const due = this.store.state().openDays.filter((day) => day < closed && !this.store.waitingFor(day));
      if (due.length) {
        try {
          await this.exportDay(due[0], nowMs);
          exported.push(due[0]);
          more = due.length > 1;
        } catch (error) {
          // The day stays open and is retried on the next alarm; waits and prune go on.
          console.error(`[history] export-failed day=${due[0]} ${error instanceof Error ? error.message : 'error'}`);
          recordMetric(this.env, 'twin_measurement', 'history-export', 'failed');
        }
      }
    }
    // Its own turn, so the export's memory is gone by then.
    const facts = this.store.state().factDays[0];
    if (facts !== undefined) {
      if (exported.length || more) more = true;
      else more = await this.publishFacts(facts, nowMs);
    }
    if (this.store.prune(nowMs)) await this.pruneExports(nowMs);
    return { more, finalized: finalized.hours, exported };
  }
  /** One exported day into the statistics page's files (worker/stats/publish-day.ts). Whether to go on at once. A day
   * that fails is tried again on the next alarms, then left to scripts/backfill-day-facts.mjs. */
  private async publishFacts(day: string, nowMs: number): Promise<boolean> {
    const settle = (done: boolean) => {
      const state = this.store.state(), attempts = done ? 0 : state.factAttempts + 1, over = done || attempts >= FACT_ATTEMPTS;
      if (over) state.factDays = state.factDays.filter((d) => d !== day);
      state.factAttempts = over ? 0 : attempts;
      this.store.saveState(state);
      return state.factDays.length > 0 && done;
    };
    try {
      const { crossings } = await (await this.env.ASSETS.fetch('https://assets.internal/data/zet-crossings.json')).json<{ crossings: { id: string; role: string }[] }>();
      const builder = new DayFactsBuilder(day, zagrebHour, new Set(crossings.filter((c) => c.role === 'junction').map((c) => c.id)));
      this.store.feedDayFacts(day, builder);
      await publishDay(this.env, builder.finish(), {
        accuracy: (d) => twinStub(this.env).forecastAccuracy('tram', d, d) as unknown as Promise<ForecastAccuracy>,
        counters: (d) => metricsStub(this.env).closedDay(d),
        usage: (d) => cloudflareUsage(this.env, d),
        model: () => twinStub(this.env).modelFacts() as unknown as Promise<ModelFacts | null>,
      }, nowMs);
      return settle(true);
    } catch (error) {
      logError('stats_day_failed', error, { day });
      return settle(false);
    }
  }
  /** R2 keeps the daily exports EXPORT_KEEP_DAYS days (about 12 MB a day against R2 Free's 10 GB). */
  private async pruneExports(nowMs: number) {
    const cutoff = zagrebDate(nowMs - EXPORT_KEEP_DAYS * DAY_MS);
    const days = this.store.q<{ day: string }>("SELECT day FROM exports WHERE day<? AND state IN ('complete','imported')", cutoff);
    if (!days.length || !this.env.RECORDINGS) return;
    await this.env.RECORDINGS.delete(days.map(({ day }) => `private/history/${day}.jsonl.gz`));
    for (const { day } of days) this.store.q('DELETE FROM exports WHERE day=?', day);
  }
  async alarm() {
    if (!producersEnabled(this.env)) return;
    this.prepareBoundary();
    const nowMs = this.now(), state = this.store.state();
    const active = state.waitHours.length > 0 || state.openDays.length > 0 || state.factDays.length > 0
      || (state.lastDeliveryMs !== null && nowMs - state.lastDeliveryMs < 2 * HOUR_MS);
    // Re-armed first, so a failure below never leaves the month without its alarm. A month that only
    // waits for its prune wakes daily; an empty one stops.
    const delay = active ? HISTORY_DELIVERY_MS : this.store.empty() ? null : DAY_MS;
    if (delay !== null) await this.ctx.storage.setAlarm(nowMs + delay);
    const result = await this.tick(nowMs);
    if (result.more) await this.ctx.storage.setAlarm(this.now() + 1000);
  }

  /** GET /api/admin/history/status, behind Access. */
  async fetch(request: Request): Promise<Response> {
    if (new URL(request.url).pathname !== '/api/admin/history/status') return json({ error: 'not-found' }, 404);
    if (request.method !== 'GET') return json({ error: 'method-not-allowed' }, 405, { allow: 'GET' });
    return json({ floor: this.store.floor(), configuredFrom: canonicalHistoryDay(this.env),
      partialDay: this.store.floor(), empty: this.store.empty() }, 200, { 'cache-control': 'no-store' });
  }
}

export function historyStub(env: Pick<Env, 'HISTORY_DO'>, month: string): DurableObjectStub<HistoryDO> {
  if (!env.HISTORY_DO) throw new Error('history: binding unavailable');
  return env.HISTORY_DO.get(env.HISTORY_DO.idFromName(`history:${month}`)) as DurableObjectStub<HistoryDO>;
}
