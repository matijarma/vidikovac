// The contract between the twin and the history object: every 15 minutes the
// twin delivers what it observed since the last delivery, already merged, and
// keeps at most HISTORY_UNACKED_CAP deliveries, and at most
// HISTORY_UNACKED_MAX_BYTES of them, waiting for an acknowledgement.
import type { HistoryBatch } from './history-batch';

export const HISTORY_DELIVERY_MS = 15 * 60_000;
export const HISTORY_UNACKED_CAP = 16;
/** The JSON bytes of closed deliveries the twin keeps waiting, all of which ride
 *  in every 2-minute checkpoint inside a 128 MB isolate. A real 15-minute
 *  window of the whole tram fleet is about 2.5 MB, so this holds roughly an
 *  hour and a quarter of a history object that does not answer. */
export const HISTORY_UNACKED_MAX_BYTES = 12_000_000;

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
