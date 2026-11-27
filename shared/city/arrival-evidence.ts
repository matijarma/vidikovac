// "Sada" in the Worker (W4.2): the next calls at one platform, from the pinned
// timetable and the twin's live fleet, with a countdown only where a forecast
// has earned one. Pure: no fetch, no clock of its own, no bindings, so the
// decision table is tested here and the route (worker/routes/arrivals.ts) only
// gathers inputs.
//
// A countdown needs ALL of:
//   - compatible identities: a release-pinned board and a vehicle joined under
//     that same release, on the same service date and trip (no release, no
//     countdown: the legacy board is timetable only);
//   - the operator frame and the vehicle's own report each at most 30 s old;
//   - the prediction issued (the twin's actual publication) at most 20 s ago;
//   - a qualified, unexpired registry cohort for exactly this source, scope
//     (platform, route, direction, passage), horizon, method, catalogue and
//     compatibility key (worker/city/arrival-qualifications.ts);
//   - a predicted moment still ahead.
// Every other forecast is computed, kept as `shadow` evidence for the
// evaluator, and the public row shows the valid timetable time. A call the
// vehicle has demonstrably passed is removed, never shown as "0 min". The
// public projection names its fields one by one: no trip or vehicle identity
// reaches it.
import {
  ARRIVAL_QUALIFICATION_HORIZONS,
  ARRIVALS_REASONS,
  STATISTIKA_V2,
  type ArrivalPrediction,
  type ArrivalPredictionSource,
  type ArrivalQualification,
  type ArrivalQualificationHorizon,
  type ArrivalQualificationStatus,
  type ArrivalRowReason,
  type ArrivalsReason,
  type PublicArrivalRow,
  type PublicArrivals,
  type TerminalRole,
} from '../statistika-v2';
import type { BoardingProxyKind, BoardingScope, TransitDirection, TransitMode } from '../transit-observations';
import { DEPOT_RUNS, depotRunOf } from './depot-run';

/** The operator frame and the vehicle report: older than this, no countdown. */
export const ARRIVAL_SOURCE_MAX_AGE_MS = 30_000;
/** The prediction's actual issuance: older than this, no countdown. */
export const ARRIVAL_ISSUE_MAX_AGE_MS = 20_000;
/** A timetable call stays listed this long past its time (it may be at the platform). */
export const ARRIVAL_PAST_GRACE_MS = 60_000;
/** Rows in one answer. */
export const ARRIVAL_ROWS = 8;
/** The methods the Worker computes; a registry cohort names the one it qualified. */
export const ARRIVAL_METHOD_VERSIONS: Readonly<Record<ArrivalPredictionSource, string>> = {
  /** The call's scheduled time plus ZET's own TripUpdate delay at the vehicle's next stop. */
  operator: 'arrival-operator-delay-v1',
  /** The twin's planned arrival at its next stop, when that stop is this call. */
  model: 'arrival-twin-next-stop-v1',
};

/** The cohort key of a release: its rail geometry. A compatible timetable refresh keeps it. */
export function arrivalCompatibilityKey(graphHash: string): string {
  return `graph:${graphHash}`;
}

/** The qualification horizon of a lead time in seconds, or null outside every horizon. */
export function arrivalHorizon(seconds: number): ArrivalQualificationHorizon | null {
  for (const [key, [from, to]] of Object.entries(ARRIVAL_QUALIFICATION_HORIZONS)) {
    if (seconds >= from && seconds < to) return key as ArrivalQualificationHorizon;
  }
  return null;
}

/** One scheduled call at the platform: timetable facts only. */
export interface ScheduledCall {
  tripId: string;
  /** The GTFS service date the trip runs on (times past 24:00 keep their day). */
  serviceDate: string;
  /** stop_times.txt stop_sequence of this call; null where the shard does not carry it. */
  stopSequence: number | null;
  routeId: string;
  routeName: string;
  mode: TransitMode;
  headsign: string;
  /** Resolved direction; null when neither the shard nor the catalogue can say. */
  direction: TransitDirection | null;
  proxy: BoardingProxyKind;
  terminalRole: TerminalRole;
  scheduledDepartureMs: number;
  /** The passenger clock of an arrival passage; null when only the departure is known. */
  scheduledArrivalMs: number | null;
  pickupAllowed: boolean | null;
}

/** A tracked vehicle as the twin published it. */
export interface VehicleObservation {
  tripId: string;
  releaseId: string | null;
  serviceDate: string | null;
  nextStopId: string | null;
  nextStopSequence: number | null;
  /** The twin's planned arrival at nextStopId, epoch ms. */
  nextStopEtaMs: number | null;
  /** ZET's TripUpdate delay at the vehicle's next stop, seconds. */
  delaySeconds: number | null;
  /** The vehicle's own report time: the basis of every prediction made from it. */
  observedAtMs: number;
}

export interface LiveEvidence {
  /** The operator frame's own time (feed header). */
  frameObservedAtMs: number | null;
  /** The twin's actual publication of the payload the vehicles come from. */
  issuedAtMs: number | null;
  vehicles: readonly VehicleObservation[];
  /** Trips ZET's no-service alerts name that no tracked vehicle carries. */
  noServiceTrips: ReadonlySet<string>;
}

export type ArrivalBoard =
  | { kind: 'ok'; calls: readonly ScheduledCall[] }
  | { kind: 'expired' }
  | { kind: 'unavailable'; reason: Extract<ArrivalsReason, 'arrivals-unavailable' | 'catalogue-pending'> };

export interface ArrivalInputs {
  nowMs: number;
  platformId: string;
  /** Selection filters; absent means every route or direction. */
  routeId?: string | null;
  direction?: TransitDirection | null;
  /** The deployed, verified transit release; null with none (release 0). */
  release: { releaseId: string; compatibilityKey: string } | null;
  catalogueVersion: string | null;
  board: ArrivalBoard;
  /** The twin's evidence; null when it could not be read. */
  live: LiveEvidence | null;
  registry: readonly ArrivalQualification[];
}

/** One call's private evidence. Holds join keys (tripId); never serialised publicly. */
export interface ArrivalCallEvidence {
  call: ScheduledCall;
  passage: 'upcoming' | 'passed' | 'unknown';
  passedObservedAtMs: number | null;
  /** Forecasts inside a qualification horizon, every one shadow unless the registry says otherwise. */
  predictions: ArrivalPrediction[];
  /** A forecast was computable but its lead time is outside every horizon. */
  outsideHorizon: boolean;
  /** The chosen countdown, or null. */
  live: { prediction: ArrivalPrediction; validUntilMs: number } | null;
  reasons: ArrivalRowReason[];
}

export interface ArrivalDecision {
  public: PublicArrivals;
  /** Every call considered (including removed ones), for the shadow log and tests. */
  calls: ArrivalCallEvidence[];
}

const occurrence = (releaseId: string, serviceDate: string, tripId: string): string => JSON.stringify([releaseId, serviceDate, tripId]);

function sameScope(a: BoardingScope, b: BoardingScope): boolean {
  return a.mode === b.mode && a.platformId === b.platformId && a.routeId === b.routeId && a.direction === b.direction && a.proxy === b.proxy;
}

/** A registry entry that applies right now to the current catalogue and release. */
function applies(entry: ArrivalQualification, inputs: ArrivalInputs): boolean {
  return inputs.release !== null && inputs.catalogueVersion !== null
    && entry.catalogueVersion === inputs.catalogueVersion && entry.compatibilityKey === inputs.release.compatibilityKey;
}

function liveQualified(entry: ArrivalQualification, nowMs: number): boolean {
  return entry.qualificationStatus === 'qualified' && entry.validatedAtMs <= nowMs && nowMs < entry.validUntilMs;
}

/** The registry's word on one forecast: the entry for its exact cohort, or shadow. */
function qualificationOf(inputs: ArrivalInputs, source: ArrivalPredictionSource, scope: BoardingScope, horizon: ArrivalQualificationHorizon):
  { status: ArrivalQualificationStatus; entry: ArrivalQualification | null } {
  const entries = inputs.registry.filter((e) => e.source === source && e.qualificationHorizon === horizon && e.methodVersion === ARRIVAL_METHOD_VERSIONS[source]
    && sameScope(e.scope, scope) && applies(e, inputs));
  const usable = entries.find((e) => liveQualified(e, inputs.nowMs));
  if (usable) return { status: 'qualified', entry: usable };
  const listed = entries[0];
  if (!listed) return { status: 'shadow', entry: null };
  // A qualified entry outside its validity window has expired; revoked and expired stay as stated.
  return { status: listed.qualificationStatus === 'qualified' ? 'expired' : listed.qualificationStatus, entry: listed };
}

/** True when some source/horizon of this scope is qualified now (only the horizon is missing). */
function scopeQualified(inputs: ArrivalInputs, source: ArrivalPredictionSource, scope: BoardingScope): boolean {
  return inputs.registry.some((e) => e.source === source && e.methodVersion === ARRIVAL_METHOD_VERSIONS[source] && sameScope(e.scope, scope)
    && applies(e, inputs) && liveQualified(e, inputs.nowMs));
}

/** The clock a call is shown and forecast at: its arrival for an arrival passage when known, else its departure. */
export function callClock(call: Pick<ScheduledCall, 'proxy' | 'scheduledArrivalMs' | 'scheduledDepartureMs'>): number {
  return call.proxy === 'arrival' ? (call.scheduledArrivalMs ?? call.scheduledDepartureMs) : call.scheduledDepartureMs;
}

export function arrivalFreshness(frame: number | null, observedAtMs: number, issued: number | null, nowMs: number):
  { fresh: boolean; validUntilMs: number } {
  if (frame === null || issued === null) return { fresh: false, validUntilMs: nowMs };
  // A clock from the future is not evidence; a report after the issuance it fed is not its basis.
  const ordered = frame <= nowMs && observedAtMs <= nowMs && issued <= nowMs && observedAtMs <= issued;
  const validUntilMs = Math.min(frame + ARRIVAL_SOURCE_MAX_AGE_MS, observedAtMs + ARRIVAL_SOURCE_MAX_AGE_MS, issued + ARRIVAL_ISSUE_MAX_AGE_MS);
  return { fresh: ordered && nowMs <= validUntilMs, validUntilMs };
}

function rowReasonOrder(reasons: Set<ArrivalRowReason>): ArrivalRowReason[] {
  const order: ArrivalRowReason[] = ['horizon-not-qualified', 'forecast-unqualified', 'forecast-stale', 'scheduled-arrival-unknown', 'cancellation-unconfirmed'];
  return order.filter((r) => reasons.has(r));
}

/** The evidence for one call: its vehicle (if any), passage, forecasts and the countdown decision. */
function evidenceFor(call: ScheduledCall, inputs: ArrivalInputs, byOccurrence: ReadonlyMap<string, VehicleObservation>): ArrivalCallEvidence {
  const { nowMs, live, release } = inputs;
  const vehicle = release !== null ? byOccurrence.get(occurrence(release.releaseId, call.serviceDate, call.tripId)) : undefined;
  const reasons = new Set<ArrivalRowReason>();
  if (call.proxy === 'arrival' && call.scheduledArrivalMs === null) reasons.add('scheduled-arrival-unknown');
  // A no-service alert is not proof the run will not operate: it stays listed, marked.
  if (live?.noServiceTrips.has(call.tripId)) reasons.add('cancellation-unconfirmed');

  let passage: ArrivalCallEvidence['passage'] = 'unknown';
  let passedObservedAtMs: number | null = null;
  if (vehicle && vehicle.nextStopSequence !== null && call.stopSequence !== null) {
    if (vehicle.nextStopSequence > call.stopSequence) {
      passage = 'passed';
      passedObservedAtMs = vehicle.observedAtMs;
    } else passage = 'upcoming';
  }
  const out: ArrivalCallEvidence = { call, passage, passedObservedAtMs, predictions: [], outsideHorizon: false, live: null, reasons: [] };
  if (!vehicle || !live || live.issuedAtMs === null || release === null || inputs.catalogueVersion === null || passage === 'passed' || call.direction === null) {
    out.reasons = rowReasonOrder(reasons);
    return out;
  }

  const scope: BoardingScope = { mode: call.mode, platformId: inputs.platformId, routeId: call.routeId, direction: call.direction, proxy: call.proxy };
  const issuedAtMs = live.issuedAtMs;
  const candidates: { source: ArrivalPredictionSource; atMs: number }[] = [];
  if (vehicle.delaySeconds !== null) candidates.push({ source: 'operator', atMs: callClock(call) + vehicle.delaySeconds * 1000 });
  // The twin's ETA is for the platform in front of the vehicle: this call only when the stop and its sequence agree.
  if (call.proxy === 'arrival' && vehicle.nextStopId === inputs.platformId && vehicle.nextStopEtaMs !== null
    && call.stopSequence !== null && vehicle.nextStopSequence === call.stopSequence) candidates.push({ source: 'model', atMs: vehicle.nextStopEtaMs });

  for (const c of candidates) {
    const horizon = arrivalHorizon((c.atMs - issuedAtMs) / 1000);
    if (horizon === null) {
      out.outsideHorizon = true;
      continue;
    }
    const q = qualificationOf(inputs, c.source, scope, horizon);
    out.predictions.push({
      source: c.source,
      atMs: c.atMs,
      issuedAtMs,
      operatorProvidedAtMs: c.source === 'operator' ? live.frameObservedAtMs : null,
      sourceObservedAtMs: vehicle.observedAtMs,
      qualificationRegistryId: q.entry?.qualificationRegistryId ?? null,
      qualificationStatus: q.status,
      qualificationHorizon: horizon,
      methodVersion: ARRIVAL_METHOD_VERSIONS[c.source],
      catalogueVersion: inputs.catalogueVersion,
      releaseId: release.releaseId,
      compatibilityKey: release.compatibilityKey,
    });
  }

  const fresh = arrivalFreshness(live.frameObservedAtMs, vehicle.observedAtMs, live.issuedAtMs, nowMs);
  // The model first: it is computed for this very platform; the operator's delay was measured elsewhere.
  const ranked = [...out.predictions].sort((a, b) => (a.source === b.source ? 0 : a.source === 'model' ? -1 : 1));
  for (const p of ranked) {
    if (p.qualificationStatus !== 'qualified') continue;
    const entry = inputs.registry.find((e) => e.qualificationRegistryId === p.qualificationRegistryId)!;
    if (!fresh.fresh || p.atMs < nowMs) continue;
    out.live = { prediction: p, validUntilMs: Math.min(fresh.validUntilMs, entry.validUntilMs, p.atMs) };
    break;
  }
  if (!out.live) {
    if (out.predictions.some((p) => p.qualificationStatus === 'qualified')) reasons.add('forecast-stale');
    else if (out.predictions.length > 0 || out.outsideHorizon) {
      const sources = new Set<ArrivalPredictionSource>(candidates.map((c) => c.source));
      if ([...sources].some((s) => scopeQualified(inputs, s, scope))) reasons.add('horizon-not-qualified');
      else reasons.add('forecast-unqualified');
    }
  }
  out.reasons = rowReasonOrder(reasons);
  return out;
}

/** The public row, field by field: no trip, vehicle or registry identity. */
function publicRow(e: ArrivalCallEvidence, platformId: string, nowMs: number): PublicArrivalRow {
  const { call } = e;
  const depot = depotRunOf(call.headsign);
  const scheduledAtMs = callClock(call);
  const base = {
    platformId,
    routeId: call.routeId,
    routeName: depot ?? call.routeName,
    direction: call.direction,
    headsign: depot ? DEPOT_RUNS[depot].name : call.headsign,
    proxy: call.proxy,
    scheduledAtMs,
    serviceDate: call.serviceDate,
    stopSequence: call.stopSequence,
    reasons: e.reasons,
  };
  if (e.live) {
    const p = e.live.prediction;
    return { ...base, atMs: p.atMs, source: p.source, issuedAtMs: p.issuedAtMs, sourceObservedAtMs: p.sourceObservedAtMs,
      validUntilMs: e.live.validUntilMs, minutes: Math.max(0, Math.floor((p.atMs - nowMs) / 60_000)) };
  }
  return { ...base, atMs: scheduledAtMs, source: 'timetable', issuedAtMs: null, sourceObservedAtMs: null, validUntilMs: null, minutes: null };
}

function envelope(inputs: ArrivalInputs, status: PublicArrivals['status'], reasons: Set<ArrivalsReason>, rows: PublicArrivalRow[]): PublicArrivals {
  return {
    version: STATISTIKA_V2,
    generatedAtMs: inputs.nowMs,
    platformId: inputs.platformId,
    status,
    reasons: ARRIVALS_REASONS.filter((r) => reasons.has(r)),
    catalogueVersion: inputs.catalogueVersion,
    releaseId: inputs.release?.releaseId ?? null,
    rows,
  };
}

/** True when the live evidence as a whole is fresh enough for any countdown. */
function liveUsable(live: LiveEvidence | null, nowMs: number): boolean {
  if (!live || live.frameObservedAtMs === null || live.issuedAtMs === null) return false;
  return nowMs - live.frameObservedAtMs <= ARRIVAL_SOURCE_MAX_AGE_MS && nowMs - live.issuedAtMs <= ARRIVAL_ISSUE_MAX_AGE_MS
    && live.frameObservedAtMs <= nowMs && live.issuedAtMs <= nowMs;
}

export function decideArrivals(inputs: ArrivalInputs): ArrivalDecision {
  const { board, nowMs } = inputs;
  if (board.kind === 'unavailable') return { public: envelope(inputs, 'unavailable', new Set([board.reason]), []), calls: [] };
  if (board.kind === 'expired') return { public: envelope(inputs, 'unavailable', new Set(['board-expired']), []), calls: [] };

  // First vehicle wins an occurrence: two vehicles on one trip occurrence is a feed fault, not a choice to make here.
  const byOccurrence = new Map<string, VehicleObservation>();
  for (const v of inputs.live?.vehicles ?? []) {
    if (!v.releaseId || !v.serviceDate || !v.tripId) continue;
    const key = occurrence(v.releaseId, v.serviceDate, v.tripId);
    if (!byOccurrence.has(key)) byOccurrence.set(key, v);
  }

  const selected = board.calls.filter((c) => (inputs.routeId == null || c.routeId === inputs.routeId)
    && (inputs.direction == null || c.direction === inputs.direction));
  // One call per occurrence (a sibling shard row is the same call).
  const seen = new Set<string>();
  const calls: ArrivalCallEvidence[] = [];
  for (const call of selected) {
    const key = JSON.stringify([call.serviceDate, call.tripId, call.stopSequence ?? call.scheduledDepartureMs]);
    if (seen.has(key)) continue;
    seen.add(key);
    calls.push(evidenceFor(call, inputs, byOccurrence));
  }

  const listed = calls.filter((e) => e.passage !== 'passed' && (e.live !== null || callClock(e.call) >= nowMs - ARRIVAL_PAST_GRACE_MS));
  const rows = listed.map((e) => publicRow(e, inputs.platformId, nowMs))
    .sort((a, b) => a.atMs - b.atMs || a.routeName.localeCompare(b.routeName, 'hr', { numeric: true }))
    .slice(0, ARRIVAL_ROWS);

  const reasons = new Set<ArrivalsReason>();
  if (inputs.release === null) reasons.add('catalogue-pending');
  const anyQualified = inputs.registry.some((e) => e.scope.platformId === inputs.platformId
    && (inputs.routeId == null || e.scope.routeId === inputs.routeId) && (inputs.direction == null || e.scope.direction === inputs.direction)
    && applies(e, inputs) && liveQualified(e, nowMs));
  if (!anyQualified) reasons.add('no-qualified-forecast');
  if (!liveUsable(inputs.live, nowMs)) reasons.add('forecast-source-unavailable');
  const status = rows.some((r) => r.minutes !== null) ? 'ready' : 'timetable';
  return { public: envelope(inputs, status, reasons, rows), calls };
}

/** The forecasts of one decision as private log records: what the ETA gate pairs with observed passages. */
export function shadowRecords(decision: ArrivalDecision, inputs: Pick<ArrivalInputs, 'platformId'>): Record<string, string | number | null>[] {
  const out: Record<string, string | number | null>[] = [];
  for (const e of decision.calls) {
    for (const p of e.predictions) {
      out.push({
        platform: inputs.platformId, mode: e.call.mode, route: e.call.routeId, direction: e.call.direction, proxy: e.call.proxy,
        occurrence: `${e.call.serviceDate}/${e.call.tripId}/${e.call.stopSequence ?? ''}`, scheduledAtMs: callClock(e.call),
        source: p.source, method: p.methodVersion, horizon: p.qualificationHorizon, status: p.qualificationStatus,
        registry: p.qualificationRegistryId, atMs: p.atMs, issuedAtMs: p.issuedAtMs, sourceObservedAtMs: p.sourceObservedAtMs,
        operatorProvidedAtMs: p.operatorProvidedAtMs, releaseId: p.releaseId, compatibilityKey: p.compatibilityKey,
        catalogueVersion: p.catalogueVersion, passage: e.passage, live: e.live?.prediction === p ? 1 : 0,
      });
    }
  }
  return out;
}
