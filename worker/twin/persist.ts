// What the twin keeps in its own SQLite since the free-plan rework (L5): a
// small `meta` table (the processing salts, the rail graph its learned edges
// belong to, the acquisition switch, the import receipt), the learned
// partitions (learned-store.ts) and the daily forecast rollups
// (forecast-store.ts). The fleet itself lives in memory and in the R2
// checkpoint (checkpoint.ts), serialized here. Plain SQL over the storage the
// Durable Object hands in; no Cloudflare import.

import { toPlane } from '../../shared/motion/geo';
import { emptyAggregates } from '../../shared/motion/learn';
import { type DwellRecent } from '../../shared/motion/dwell';
import { ensureLearnedSchema } from './learned-store';
import { ensureForecastSchema } from './forecast-store';
import { newOrderState, type PlaneFix, type Track } from '../../shared/motion/track';
import { emptyOperator } from './operator';
import type { TwinState } from './state';
import { emptyService } from './service';

/** How often the twin re-reads the static assets to learn about a new
 *  deploy: the assets change only on a push, and a push restarts the
 *  isolate anyway, so an hourly check is a safety net, not the mechanism. */
export const INDEX_RECHECK_MS = 60 * 60 * 1000;

/** Coordinates in the serialized state keep the feed's own precision (~1.1 m);
 *  arcs a decimetre. The plane coordinates are recomputed on load. */
const COORD_PRECISION = 1e5;
const ARC_PRECISION = 10;

/** A measured dwell is stored as whole seconds (F11). It is derived from
 *  report times a second apart at best, the histogram bins it lands in are
 *  26 % wide, and the window can hold thirty of them for every platform the
 *  fleet called at -- a decimal per sample would be a tenth of a megabyte of
 *  state per checkpoint for a precision the measurement never had. */
const DWELL_PRECISION = 1;

/** The schema generation; an object that predates it drops the per-tick tables once. */
const SCHEMA = 'twin-storage-v2';
/** The pre-rework tables, gone with their per-tick writes. */
const RETIRED_TABLES = [
  'state', 'patterns', 'trips', 'blocks', 'edge_time', 'stop_dwell', 'node_wait', 'stop_dwell_recent',
  'forecast_issues', 'forecast_truth', 'forecast_grades',
  'transit_episode_checkpoint', 'transit_episode_learning', 'transit_observation_meta',
  'learning_epochs', 'learning_quarantines', 'legacy_learning_state', 'legacy_learning_state_refs',
  'legacy_learning_stop_dwell', 'legacy_learning_node_wait', 'legacy_learning_dwell_recent',
];

export function ensureSchema(sql: SqlStorage): void {
  sql.exec('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  ensureLearnedSchema(sql);
  ensureForecastSchema(sql);
  if (metaGet(sql, 'schema') === SCHEMA) return;
  for (const table of RETIRED_TABLES) sql.exec(`DROP TABLE IF EXISTS ${table}`);
  metaSet(sql, 'schema', SCHEMA);
}

export function metaGet(sql: SqlStorage, key: string): string | null {
  const row = sql.exec<{ value: string }>('SELECT value FROM meta WHERE key = ?', key).toArray()[0];
  return row ? row.value : null;
}

export function metaSet(sql: SqlStorage, key: string, value: string): void {
  sql.exec('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)', key, value);
}

/** The graph the learned edge partitions were gathered under, or null before any. */
export function learnedGraphHash(sql: SqlStorage): string | null {
  return metaGet(sql, 'graph_hash');
}

// ---- tick state -------------------------------------------------------------

type StoredFix = Omit<PlaneFix, 'x' | 'y'>;
type StoredTrack = Omit<Track, 'fixes'> & { fixes: StoredFix[] };
type StoredState = Omit<TwinState, 'tracks'> & { tracks: Record<string, StoredTrack> };

/** The state as one JSON string: plane coordinates dropped (recomputed on
 *  load), lon/lat and arcs rounded to what they mean. */
export function serializeState(state: TwinState): string {
  const tracks: Record<string, StoredTrack> = {};
  for (const [id, track] of Object.entries(state.tracks)) {
    tracks[id] = {
      ...track,
      fixes: track.fixes.map((fix) => {
        const stored: StoredFix = { lon: Math.round(fix.lon * COORD_PRECISION) / COORD_PRECISION, lat: Math.round(fix.lat * COORD_PRECISION) / COORD_PRECISION, atSec: fix.atSec };
        if (fix.arc) stored.arc = { key: fix.arc.key, s: Math.round(fix.arc.s * ARC_PRECISION) / ARC_PRECISION, atStop: fix.arc.atStop };
        return stored;
      }),
      // The stand's plane position to a decimetre: its zone is 40 m wide.
      stand: track.stand ? { x: Math.round(track.stand.x * ARC_PRECISION) / ARC_PRECISION, y: Math.round(track.stand.y * ARC_PRECISION) / ARC_PRECISION, sinceSec: track.stand.sinceSec } : null,
    };
  }
  const dwellRecent: DwellRecent = {};
  for (const [stopId, samples] of Object.entries(state.dwellRecent ?? {})) {
    dwellRecent[stopId] = samples.map(([at, seconds]) => [at, Math.round(seconds * DWELL_PRECISION) / DWELL_PRECISION]);
  }
  const stored: StoredState = { ...state, tracks, dwellRecent };
  return JSON.stringify(stored);
}

export function deserializeState(body: string): TwinState {
  const stored = JSON.parse(body) as StoredState;
  const tracks: Record<string, Track> = {};
  for (const [id, track] of Object.entries(stored.tracks ?? {})) {
    tracks[id] = {
      ...track,
      fixes: (track.fixes ?? []).map((fix) => {
        const plane = toPlane(fix.lon, fix.lat);
        return { ...fix, x: plane.x, y: plane.y };
      }),
      // A row written before F10 carries the pairwise law's `behind` array
      // instead of the register's single leader (shared/motion/track.ts): a
      // cold restore over one must not throw, it starts the register clean
      // and the next tick's fixes write it again within two fixes.
      order: track.order && typeof track.order.leader !== 'undefined' && track.order.witnesses ? track.order : newOrderState(),
      // Added with the register (shared/motion/match.ts FOLD_FIXES); a row
      // written before it has no such field, and undefined + 1 is NaN.
      againstCount: track.againstCount ?? 0,
      // Added with the parked rule (shared/motion/depots.ts); a row written
      // before it starts the stand afresh at the vehicle's next fix.
      stand: track.stand ?? null,
    };
  }
  const pendingLearned = stored.pendingLearned ?? emptyAggregates();
  return {
    ...stored,
    tracks,
    published: stored.published ?? {},
    learnedUpTo: stored.learnedUpTo ?? {},
    // A row written before F11 carries neither the junction tables nor the
    // rolling dwell window; both start empty and fill within a minute.
    pendingLearned: { edges: pendingLearned.edges ?? {}, stops: pendingLearned.stops ?? {}, nodes: pendingLearned.nodes ?? {}, nodePasses: pendingLearned.nodePasses ?? {} },
    dwellRecent: stored.dwellRecent ?? {},
    // A row written before U1 has no statement of ZET's; the next frame writes it.
    operator: stored.operator ?? emptyOperator(),
    // A row written before upgrade U2 carries no service memory: the state
    // machine starts unknown and takes its first verdict at the next frame.
    service: stored.service ?? emptyService(),
  };
}
