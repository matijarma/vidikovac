# Transit passage observations

The `transit-episodes-v1` measurement is independent of the restored planner's
node and dwell histograms. Its estimates describe source-observed platform
visits and physical crossing traversals. They do not measure doors opening,
passenger behaviour, or forecast accuracy. Nothing in this package promotes a
corrected predictor.

## Source evidence and identities

`shared/motion/episodes.ts` consumes consecutive, timestamped source reports.
`matchedTransitFrames` joins a raw report to the engine fix with the same
source timestamp and coordinates. It refuses missing report timestamps,
unplaced fixes and unresolved service contexts. Feed-header fallback and
predicted positions cannot certify an endpoint. The extractor rejects stamps
more than 30 seconds ahead of receipt or 180 seconds behind it.

The release adapter supplies served-pattern occurrences, pickup/revenue
permissions, terminal role, mode, direction, physical compatibility, and a
cohort service spell shared by consecutive runs. Omitted legacy permissions
remain unknown. Depot status and non-revenue service are explicit facts;
headsign text is not an eligibility classifier. GTFS `YYYYMMDD` is explicitly
normalized, preserving the original service date across midnight and DST.

`CrossingTraversalLookup` structurally matches the crossing catalogue's
`traversalsOnPath`, `traversalAt`, and `traversalsBetween` methods. Each traversal
has `crossingId`, nullable `approachId`, `entryS`, `stopLineS`, and `exitS`.
Crossing windows and the served platform windows must each be ordered and
disjoint (clip neighbouring platform zones at their shared boundary);
unresolved approaches are not assigned
invented IDs. The deployed Zagrepčanka regression finds eight junction nodes
within 33 metres. A synthetic 40-second stand, with eight additional seconds
of slow approach/departure, produces approximately 382 seconds of restored
planner waits and one corrected crossing episode.

Stationary source pairs contribute a lower duration bound; the bracketing
source reports bound the upper duration. The spatial threshold is the existing
GPS dead zone. These are GPS passage proxies, not exact door dwell. A
single-fix visit and a platform crossed between reports survive as `[0, upper]`
evidence. A source gap over 60 seconds never contributes stationary duration
and prevents learning qualification. Platform evidence takes precedence over
crossing stationarity in overlapping geography.

Open visits remain private processing state. A timeout or explicit context
closure produces a final censored episode at the **last source witness**, with
no invented timer endpoint. A timed-out traversal is not reopened on return.
Only final records reach aggregates; there are no censored-to-complete additive
updates. Terminal layovers, definite blockages of at least 300 seconds, and
visits whose bounds might include such a blockage have separate cells. The
public report retains those classifications as reasons and terminal roles;
they are not pooled with ordinary dwell/signal waits.

## Ownership, persistence and recovery

TwinDO owns the store because it already owns matched source reports. Its
single synchronous SQLite transaction commits final duration cells, planner
updates, per-stream cursors and the engine state row. No cross-object RPC
acknowledgement is part of episode deduplication. Monotonic actual-source
cursors survive delayed/repeated frames and cold constructors. Failed writes
roll back every component; live planner updates run only after commit.

The private checkpoint is keyed by a deterministic opaque hash, contains no
raw vehicle/trip IDs, and is never exposed by the report RPC. Its previous
report/context is cleared after a day; the small cursor tombstone survives so
cleanup cannot resurrect old evidence. Sequence numbers remain processing
state. Aggregate tables explicitly project public dimensions and contain no
vehicle, trip, event, spell, or continuity identifiers.

Persistent tables are `transit_episode_checkpoint`, `transit_history_hourly`,
`transit_history_daily`, `transit_episode_learning`, and
`transit_observation_meta`. Hourly detail is retained for 90 days; UTC daily
rollups are updated in the same transaction and retained for 730 days. Daily
rollups retain sums, histogram endpoints and waiting integrals/masks; they are
never attributed wholesale to a Zagreb civil day. Read requests select exact
UTC-hour windows, including both repeated autumn hours. Missing cells remain
unknown, with explicit completeness counts. Oversized reads fail instead of
truncating at a row limit.

Duration cells are roughly 1–2 KB with short catalogue IDs, independent of the
number of vehicles in the cell. A pending stream is typically a few KB,
depending on served-pattern length, and is capped at 128 KB. These are sizing
estimates, not production measurements. Each accepted vehicle stream writes
one checkpoint per tick. Each affected duration cell writes one hourly and
one daily aggregate; each affected planner cell writes at most once per frame.
Planner histograms are sparse one-second midpoint bins, bounded by 28 prior
days plus today; only affected cells are read on each tick. Pruning runs daily.
Rows live outside the three large engine-state rows, so history is not
duplicated into every state snapshot.

The integrated profile 3 includes all five history tables and all four forecast
tables; profiles 1 and 2 are unchanged. Its archive envelope is 65,536 256-KiB
chunks (16 GiB per source) and its manifest cap is 16 MiB. Per-step budgets
stay unchanged. [The integration capacity analysis](w3-integration.md) accounts
for retained cell cardinality, cursor tombstones, forecast bodies, snapshot
copies and the six-hour activation deadline. Retention is not a cardinality
bound: 1,000 different cells each hour is substantially larger than the same
1,000 cells throughout the day.

## Waiting evidence and read API

`arrivalPartition` takes the complete final episode list, resolved expected
occurrences, explicit exposure, source completeness slices, and the original
schedule including a predecessor/future guard where available. It uses both
physical scope and epoch compatibility. It rejects duplicate/conflicting
associations. Generic cancellation remains unresolved; trusted active-trip
non-operation requires compatible evidence and no observed service. Original
scheduled opportunities remain in the baseline after non-operation.

Observed expected opportunities are owned by the actual proxy's upper stamp;
unresolved/non-operating opportunities by their original scheduled stamp.
Headways are qualified using the complete reusable index and owned by the
next upper stamp. Unknown actual opportunities keep null time bounds; a
schedule time never becomes an observed upper bound. The adapter preserves
missing coverage, including the tail with no future guard.

`commitWaitHour` persists the approved kernel's public summary, opportunity
counts, exposure, uncertainty and provenance. Final hourly summaries are
immutable: identical retries are no-ops, conflicts fail, and a monotonic
watermark prevents replay after retention cleanup. Hours must be finalized in
order **per public scope/method**, after resolving the available future guard;
an unavailable guard stays unbounded. Fresh/join coverage remains the joint
measure when individual numerators were not preserved.

`TwinDO.transitHistory(TransitReportQuery)` returns the frozen v2 envelope.
`TransitHistoryStore.readCells` and `readDailyArchive` are narrower internal
read APIs. The RPC is read-only before collection activation and cannot expose
legacy learning as measured history. Platform names use the loaded network;
crossing/approach display names can be enriched from the canonical catalogue
by the HTTP adapter. Duration means and quantiles retain endpoint bounds,
unbounded samples and separate terminal/blockage rows. Public midpoints are
never manufactured. No forecast issuance or grading is implemented here.

## Planner experiment and integration

`EngineOptions.episodePlanning` selects `restored`, `q50-history`,
`q75-history`, `q50-recent`, or `q75-recent`. Omission retains the restored
providers. Corrected candidates use only the new method namespace and fall
back to timetable/owner defaults when thin. Historical dwell requires 30
episodes in matching hour/day cells from at most 28 prior **complete Zagreb
civil days**. Recent precedence requires ten of the latest thirty episodes in
ninety minutes, across hour boundaries. Midpoints exist only in planner
learning. Terminal, censored, unknown-eligibility and possibly long dwell do
not become ordinary planner samples.

Crossing passage denominators and waits come from the same qualified episode
cohort. Unknown stops and long blockages remain denominator failures. The
planner requires 30 passages, a Wilson 95% lower stop-share bound of at least
0.40, and uses the median of ordinary stopped passages. One canonical path
traversal contributes one planned halt. No node histograms are consulted by a
corrected candidate.

Integration order:

1. Profile 3 is integrated; the former `transit-profile-3.patch` has been
   applied and superseded by the registry and tests. Do not apply it again.
2. Load the pinned crossing catalogue. Its current structural interface fits
   `CrossingTraversalLookup`; test the final artefact and catalogue names after
   merge. Supply the pinned release's service/permission resolver, with missing
   metadata left unknown.
3. Build `createTransitObservationRuntime(storage, options, crossings,
   contextOf)` only after profile-3 adoption. `options.learningEpoch` is null
   for history-only collection or contains the active learning baseline number,
   this method, activation time and physical catalogue version. The store
   checks the learning lane's `learning:baseline:v1` marker before teaching.
   Pass the runtime as `EngineOptions.transitObservation`; for a configured
   candidate, use its live `learning` object in `episodePlanning`.
4. `TwinDO.advance` already calls the optional runtime around `saveState`,
   including outage ticks. Supply resolved hourly waiting partitions to
   `commitWaitHour`; this package does not invent the original release's
   expected-occurrence ledger or exposure when it is unavailable. The v2 HTTP
   lane can call `transitHistory` directly.

`transitionEpoch` closes pending evidence, preserves measured history and
source cursors, empties planner inputs and checks the new baseline. A
compatible calendar refresh keeps the same configuration and observations.
Rollback to `restored` changes the planner switch; it does not relabel old
node/dwell learning or erase measured history. Likely integration conflicts
are the small `engine.ts`, `tick.ts` and `twin-do.ts` hooks; the baseline's
state serialization and quarantine code are otherwise untouched. Production
activation, collection coverage and promotion require their own evidence.

The W3 adapter currently records `releaseId: null` in history configuration
through `transitReleaseId()`; public aggregate `releaseIds` is empty, including
inside waiting summaries. The frozen source-observation contract still needs
its resolved episode epoch; an unavailable service/catalogue resolver returns
no context. No dummy release ID or synthetic catalogue enables collection.
Forecasts use the same release adapter. Lane B must supply a verified loaded
release and lane D1 the physical catalogue before production history is wired.
The source receipt clock now reaches the optional history checkpoint directly.
