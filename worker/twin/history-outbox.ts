import { HISTORY_BACKLOG_BATCHES, HISTORY_BATCH_BYTES, type HistoryBatch } from './history-batch';

/** Bounded private handoff kept in the small snapshotted observation meta.
 * Sequence allocation, checkpoints and enqueue run in the same transaction. */
export class HistoryOutbox {
  private inFlight: Promise<void> | null = null;
  constructor(private readonly sql: SqlStorage) {}
  private get(key: string): string | null {
    return (
      this.sql.exec<{ value: string }>('SELECT value FROM transit_observation_meta WHERE key = ?', key).toArray()[0]
        ?.value ?? null
    );
  }
  private set(key: string, value: string) {
    this.sql.exec(
      'INSERT INTO transit_observation_meta VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
      key,
      value,
    );
  }
  count(key: string, n = 1) {
    this.set(key, String(Number(this.get(key) ?? 0) + n));
  }
  pendingBatches(): number {
    return this.sql.exec<{ n: number }>("SELECT count(*) AS n FROM transit_observation_meta WHERE key GLOB 'outbox:*'").one().n;
  }
  enqueue(input: Omit<HistoryBatch, 'sequence'>): boolean {
    const sequence = Number(this.get('outbox-sequence') ?? 0) + 1;
    this.set('outbox-sequence', String(sequence));
    const batch = { ...input, sequence };
    const body = JSON.stringify(batch);
    const count = this.sql
      .exec<{ n: number }>("SELECT count(*) AS n FROM transit_observation_meta WHERE key GLOB 'outbox:*'")
      .one().n;
    if (count >= HISTORY_BACKLOG_BATCHES || new TextEncoder().encode(body).length > HISTORY_BATCH_BYTES) {
      this.count('history-dropped-batches');
      this.count(
        'history-dropped-episodes',
        input.cells.reduce((n, c) => n + (c.kind === 'passenger-wait' ? 0 : c.samples), 0),
      );
      return false;
    }
    this.set(`outbox:${String(sequence).padStart(16, '0')}`, body);
    return true;
  }
  /** No caller awaits this on the delivery path. One outstanding RPC even if
   * the remote never settles; backlog remains bounded and drops are counted. */
  flush(send: (batch: HistoryBatch) => Promise<unknown>, nowMs: number): Promise<void> {
    if (this.inFlight) return this.inFlight;
    if (Number(this.get('outbox-retry-at') ?? 0) > nowMs) return Promise.resolve();
    this.inFlight = this.drain(send, nowMs).finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }
  private async drain(send: (batch: HistoryBatch) => Promise<unknown>, nowMs: number): Promise<void> {
    // Four batches per turn bounds both remote work and SQLite callbacks.
    for (let i = 0; i < 4; i++) {
      const row = this.sql
        .exec<{
          key: string;
          value: string;
        }>("SELECT key,value FROM transit_observation_meta WHERE key GLOB 'outbox:*' ORDER BY key LIMIT 1")
        .toArray()[0];
      if (!row) return;
      try {
        const batch = JSON.parse(row.value) as HistoryBatch;
        const result = await send(batch);
        if (result && typeof result === 'object' && 'rejected' in result) {
          this.count('history-rejected-batches');
          this.count(
            'history-dropped-episodes',
            batch.cells.reduce((n, c) => n + (c.kind === 'passenger-wait' ? 0 : c.samples), 0),
          );
          this.count('history-dropped-opportunities', batch.expected.length);
        }
        this.sql.exec('DELETE FROM transit_observation_meta WHERE key=?', row.key);
        this.set('outbox-failures', '0');
      } catch {
        const failures = Number(this.get('outbox-failures') ?? 0) + 1;
        this.set('outbox-failures', String(failures));
        this.set('outbox-retry-at', String(nowMs + Math.min(300_000, 1000 * 2 ** Math.min(failures, 9))));
        this.count('history-delivery-failures');
        return;
      }
    }
  }
}
