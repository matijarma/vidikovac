// The counter vocabulary shared by the Worker, the Durable Objects and the
// app: the events the server writes, the twin's tick outcomes and the kinds
// of an export. Free of runtime dependencies.

/** The dim of an 'export' event; shared by the room's allowlist and the app's export actions. */
export const EXPORT_KINDS = ['copy', 'share', 'ics', 'geojson', 'print'] as const;
export type ExportKind = (typeof EXPORT_KINDS)[number];

/** Server-truth counter events written by the Worker and the DOs. */
export const SERVER_EVENTS = [
  'session_start',
  'session_end',
  'scan_fail',
  'kiosk_online',
  'source_fetch',
  'hitno_view',
  'over_cap',
  'evaluation',
  // R-TE3: the twin's tick outcome (dim1 ok|unchanged|error|stale_index|regressed|future, dim2 cold|warm)
  // and its hindsight error histogram (dim1 horizon 10s|30s|60s, dim2 bucket
  // lt25|lt50|lt100|lt200|ge200 metres); percentiles on /stats derive from the buckets.
  // dim1 also carries `overrides_unreadable`, written once per attempt to load
  // the owner's stop-dwell-overrides.json when it would not parse (I3): not an
  // outcome of the tick but a fault of the same object, and every hand-written
  // dwell default is out of the planner for as long as it counts.
  'twin_tick',
  'twin_measurement',
  // Actual acquisition attempts and independent model-processing outcomes.
  'twin_acquisition',
  'twin_processing',
  'twin_hindsight',
  // Round F: the same graded fixes by sign (dim1 horizon, dim2
  // ahead_ge50|within50|behind_ge50): the plan ahead of the tram is the
  // failure the round forbids, so its share is the number /stats leads with.
  'twin_hindsight_sign',
  // E3: what the ordering register did this tick (dim1
  // established|dropped|hold|push|concession|swap, dim2 the kind). Every one
  // is an EVENT of the tick, because this table sums over the hour: the
  // standing count of relations is a gauge and stays off the wire. A
  // concession and a swap are the only two ways a standing order may
  // reverse, which is what makes an overtake countable at all.
  'twin_order',
  // F11: what the planner had to intervene about this tick (dim1
  // floor|junction_wait|stand_fix|eta_bound_skipped, dim2 the kind). `floor`
  // is an anchor inside the GPS scatter behind the plan already published,
  // `junction_wait` a wait booked at a crossing trams actually stop at,
  // `stand_fix` a tram kept at its platform that the old rule would have
  // driven off, `eta_bound_skipped` a TripUpdate's "you have departed" the
  // planner refused to believe about the very next stop.
  'twin_plan',
  // Rework L5: a 15-minute history delivery the twin dropped because more
  // than HISTORY_UNACKED_CAP were waiting for the history object (dim1 the
  // month of its shard).
  'twin_history_dropped',
  // Rework L5: a 15-minute history delivery the history object refused for
  // good (malformed, or for another month): dropped, never retried (dim1 the
  // month of its shard).
  'twin_history_refused',
  // Rework L5: a 429 or 503 from ZET carrying Retry-After, which the next
  // fetch waits out (dim1 the status).
  'twin_poll_backoff',
  // R-TE18: the hourly HEAD of ZET's static GTFS against the artefacts' build
  // time (dim1 current|newer|unknown|error); "newer" is the call to rebuild.
  'static_watch',
  // The optional page-engagement collector (shared/engagement.ts ENGAGEMENT_EVENTS;
  // dim1 the surface, dim2 the cohort public|session-venue|session-evaluation).
  // Written ONLY by MetricsDO.recordEngagement, once per signed one-document
  // token, in the token's opening Zagreb hour; recordMany drops them. Server
  // events, never CLIENT_EVENTS: a room socket cannot write them. Outside the
  // City's set (worker/stats/export.ts CITY_EXCLUDED_EVENTS) and publicCells.
  'page_visible',
  'page_engaged',
] as const;
export type ServerEvent = (typeof SERVER_EVENTS)[number];

/** Every dim1 the twin writes under `twin_tick`: the outcomes of a tick
 *  (worker/do/twin-do.ts TickOutcome, which is this list less
 *  `overrides_unreadable`) plus `overrides_unreadable`, which is not an
 *  outcome of a tick but a fault of the same object -- the owner's
 *  stop-dwell-overrides.json would not parse, so every hand-written dwell
 *  default is out of the planner (I3). `regressed` (a header older than the
 *  last) and `future` (a header more than 30 s ahead of the clock) were
 *  appended in October 2026: frames the twin does not take as new. */
export const TWIN_TICK_DIMS = ['ok', 'unchanged', 'error', 'stale_index', 'overrides_unreadable', 'regressed', 'future', 'deferred'] as const;
export type TwinTickDim = (typeof TWIN_TICK_DIMS)[number];
