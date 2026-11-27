# Transit passage observations

`transit-episodes-v1` measures GPS passage proxies independently of restored
node/dwell learning. It does not measure doors, passengers, or forecast
accuracy. The production planner remains restored; this change promotes no
candidate.

## Production inputs

`worker/twin/transit-production.ts` loads the crossing catalogue and resolves
the release behind one adapter. It verifies the manifest's network and trip
hashes, the loaded feed/graph identity, and the timetable's source ZIP hash.
Lane B can supply its already verified identity at this boundary.

`build-observation-timetable.mjs source.zip zet-network.json output.json`
builds `zet-observation-timetable.json` from the same source as motion and
departures. It retains original tram stop times, calendar exceptions and pickup
permissions. GTFS's omitted pickup default is resolved in that source builder;
conditional pickup is unknown. Pattern medians are never opportunities. The
release builder must publish this asset with its other generated assets.
Without it, legacy platform/revenue eligibility stays unknown.

`createProductionContext` joins the actual trip to route, direction and served
occurrence. Platform windows are 25 m either side of the served stop arc,
clipped at neighbouring midpoints and path ends. First/last occurrences have
outbound/inbound terminal roles. Actual no-pickup service and depot positions
are excluded; a depot headsign alone does not exclude passenger service.
Loop paths use the joined trip's direction. The initial collector measures
trams; buses remain uncollected rather than inheriting tram geometry.

Only a raw source timestamp and its matched fix can certify evidence. Receipt
and header clocks never substitute for endpoint witnesses. Reports outside
30 seconds ahead / 180 seconds behind receipt are refused. Original GTFS dates
are normalized explicitly, including times beyond 24:00 and Zagreb DST.

## Extraction and bounds

A physical traversal is checkpointed once. Backward scatter does not reset a
run, and a matcher path change does not change its salted run key. Pending
windows are reconciled by physical identity, with ambiguous evidence retained.
A completed physical occurrence cannot reopen on exit jitter.

A stand stays anchored to its first fix within the existing 15 m dead zone;
it is not a chain of pairwise displacements. Platform dwell's lower bound is
the first-to-last source-fix span of each anchored stand, less its displacement
at the reviewed 2 m/s creep proxy, including same-place gaps up to the
five-minute resume bound. This retains the conservative bound for a short stop
whose edge fixes are still moving. Crossing stands retain the discounted
edge intervals: two or three fixes remain unknown stop status, and four are
needed for a positive lower bound. The upper bound for observed stands uses the
union of their brackets, so adjacent stands do not count a shared interval twice.
Platform-owned intervals are excluded. A crossing passage with both endpoints
witnessed, no moving gap over 30 seconds, and no consecutive non-platform
fixes within the dead zone is recorded as `stopped: false`. Its wait is bounded
from zero to the largest gap between reports that witness movement through the
window, including its entry and exit. A stationary platform interval does not
count toward that bound. Other unwitnessed stop status remains unknown. These
remain GPS proxy bounds, not exact physical stopping times. A stand retains
one crossing owner across adjacent windows. The catalogue adapter uses D1's
`standOwner`, windows and `betweenTrips` role; terminal loop layover is excluded
from signal learning.
That role includes windows touching a line's first/last platform and loop
windows on a side whose terminal platform falls off the clipped path. Neither
an entry nor an exit is carried across a trip change for crossing learning.

A stationary visit on the same platform can survive a trip change within the
resume bound when its route, direction, service date/spell, eligibility and
measurement compatibility remain unchanged. The next actual departure belongs
to the new trip's expected occurrence; an already witnessed intermediate
arrival keeps its original occurrence. Platform arcs preserve real endpoint
witnesses when the matcher changes between a loop and the outbound path.
Presence at a platform window clipped to the path end is never a departure.
For the same crossing approach on two paths, the stop line aligns the prior
witness with the new window. If the tram is past the window, the crossing closes
in the hour of the exit witness when the two reports bracket the exit. If the
new path cannot supply an exit or continuing presence, the passage is censored
in the hour of the last old-path witness. A layover remains a layover across the
change.

After 60 seconds without receipt of a **new source report**, a visit is
suspended/censored in private processing state. It can resume within five
minutes, retaining its gap and ambiguity. Final archive output waits for that
reconciliation. At expiry or actual context loss it is censored at its last
source witness, never at the timer. No censored-to-complete additive update
can inflate archive counts. Long blockages (lower bound at least 300 seconds),
possibly long observations, layover and ordinary observations stay separate.

The real D1 catalogue regressions use both feed 000396 and feed 000398. The
legacy eight-node example still reproduces about 382 seconds of planned node
wait. Dense reports of the same stand yield one physical crossing wait with
discounted edge intervals, including the reviewed south-west scatter case.

## Ownership and failure isolation

TwinDO commits delivery state and publication independently of measurement.
Episode setup, per-vehicle extraction, persistence, pruning, forecasts and
remote history failures cannot roll back that state. `twin_measurement`
counts setup, episode, forecast and archive delivery failures. Observation meta
also retains failure, unknown-identity and dropped-backlog counts.

TwinDO retains only `transit_episode_checkpoint`, `transit_episode_learning`
and `transit_observation_meta`. Checkpoints have an indexed next censor deadline;
stale closed bodies are not reparsed each tick. A persisted random, secret-free salt per deployment
pseudonymizes stream/run keys. Private root-salted aliases move existing
cursors across a rotation without replaying reports; aliases expire with
inactive cursors. These are private pseudonyms,
not anonymous identifiers. Inactive vehicle checkpoints expire after one day;
the source age guard prevents their resurrection by an ancient replay.

`HistoryDO`, named `history:YYYY-MM`, owns the archive and reads. Shards use
Zagreb civil months of the evidence/hour, while the original GTFS service date
remains attached to each observation. Final cells, boarding visits, original
expectations and exposure intervals move in bounded batches. The outbox,
sequence and source checkpoints commit together. Receivers apply a source's
monotonic sequence and batch hash transactionally: lost acknowledgements retry
without adding evidence twice. Delivery preserves sequence order.

The Twin outbox holds at most 64 batches of 192,000 bytes (12.3 MB maximum),
with counted drops beyond that bound. Four batches drain per turn, retrying
with exponential backoff up to five minutes. Only one remote operation is
outstanding; a slow receiver cannot grow the number of pending RPCs. The live
tick does not await it. Per-stream checkpoints are capped at 128,000 bytes.

## Coverage, waiting and reads

Fresh-feed and joined-source exposure are recorded per hour, with route
exposure taking precedence over the conservative fleet fallback. A partly
observed hour is unknown/partial, never a whole available hour. Outage receipts
do not advance `persistedThroughMs`: it is an actual fresh, joined source
watermark. A measurement fault makes its affected coverage unknown.

History retains final stop visits, their guaranteed/possible boarding bounds,
and salted associations to the original timetable occurrence. Closed waiting
hours call the approved `arrivalPartition` / passenger-wait kernel with those
records, exposure and coverage, including available predecessor/future guards.
A boarding endpoint qualifies by its own source-witness bracket (at most
60 seconds). A long gap elsewhere in that visit does not disqualify it. The
whole episode still has to pass report-count, source-clock, gap-feasibility and
duration validation. This endpoint rule neither certifies coverage between
events nor turns possible service into guaranteed service.
A schedule time is never an observed bound. Generic cancellation is unresolved.
A missing guard, missing month-edge evidence, incomplete schedule or missing
coverage remains unbounded/unknown. Working evidence is kept for 90 days.

Selection predicates execute in SQLite using platform/crossing, route,
direction, mode, date and hour indexes. Closed Zagreb days have exact civil-day
and public-band rollups, including both autumn 02 hours. Hourly cells are kept
for 90 days after a successful daily export; day/band rollups for 730 days.
Reads compact one day at a time by measurement identity before crossing RPC;
exact represented/available UTC buckets preserve completeness. They do not
load a whole fleet range and then filter it in JavaScript. The 90-day selection
regression inserts over 100,000 unrelated rows and reads fewer than 10,000
indexed rows under a five-second budget.

`readTransitHistory(env, query)` is the Worker reader, with the existing frozen
query/result types. F's `deps.history` can inject it. F's producer is absent
from this integration base; apply [the exact call-site patch](integration/history-reader.patch)
and [the coverage patch](integration/history-report.patch) when merging that
lane. Keep its newer row metadata/finalizer. TwinDO no longer hosts a
report/history RPC.

## Planner and recovery

History keys include method and physical measurement compatibility, not the
planner baseline or catalogue-build provenance. Learning remains separately
versioned. Dwell candidates are q50/q75 crossed with recent precedence on/off:
30 episodes from up to 28 prior complete Zagreb days, pooled by physical
platform, mode, hour band, day type and compatibility. Route and GTFS direction
are absent from this historical key: the platform fixes physical direction.
Recent precedence still needs ten of the latest thirty in ninety minutes,
separately by platform, route and direction, across hour boundaries. SQL stores
the historical pool and scoped recent samples in separate cells. Stop learning
keeps finite ordinary bounds below 300 seconds even when entry/exit brackets
or internal gaps exceed 60 seconds; crossing learning retains those gates.
Crossing historical cells also
exclude today. Qualification requires thirty **known-status** passages and a
Wilson 95% lower stop-share bound of at least 0.40; unknowns are outside n.
Midpoints are planner inputs only. A baseline mismatch stops teaching and
retains collection. Lazy indexed learning lookups use an LRU of 128 cells and
at most three recent hour/day bands.

Before calibration, `node scripts/seed-episode-history.mjs manifest.json output.json`
can warm candidate history from preserved recordings of **26–27 November 2026
only**. The input is an array of `{date, recordings, release, catalogue,
timetable}` objects: a Zagreb date, protobuf directory, pinned release directory,
crossing JSON path and original timetable JSON path. The runner checks the
calendar through the production resolver, never forces service matching,
rejects other dates and duplicate days, and emits only aggregate learning cells
marked `purpose: "warm-up-only"`, `scored: false`, as of 28 November 00:00 Zagreb.
It drops recent samples; no forecast scoring occurs. Preserve the input manifest,
output and source checksums privately. Partial preserved days may supply observed
history but never count as complete qualification days. The evaluator must carry
these cells causally, with their original dates and measurement compatibility,
and use the approved warm-up activation boundary rather than rejecting their
pre-calibration timestamps. No production learning state is imported.

Profile 3 is profile 2 plus the three small Twin tables and `forecast_daily`.
`forecast_issues`, `forecast_truth`, `forecast_grades` are transient, with pinned
layouts. HistoryDO is excluded. Its recovery is 30-day Durable Object PITR,
immutable private daily R2 exports, and re-derivation from the sealed corpus;
see [recovery operations](recovery-operations.md). Existing profiles 1/2 and
receipt envelopes remain unchanged.
