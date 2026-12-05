// The contract between the twin and the history object: every 15 minutes the
// twin delivers what it observed since the last delivery, already merged, and
// keeps at most HISTORY_UNACKED_CAP deliveries waiting for an acknowledgement.
import type { HistoryBatch } from './history-batch';

export const HISTORY_DELIVERY_MS = 15 * 60_000;
export const HISTORY_UNACKED_CAP = 16;

/** One 15-minute delivery: cells merged per (hour bucket, cell key), coverage merged per (hour, routeId). */
export interface HistoryDelivery extends Omit<HistoryBatch, 'version'> {
  version: 2;
  fromMs: number;
  throughMs: number;
}

export interface HistoryDeliveryAck {
  accepted: boolean;
  duplicate: boolean;
}
