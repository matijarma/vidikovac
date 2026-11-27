# Public transit statistics API

`GET /api/statistika/v2/catalogue` lists physical ZET platforms and their served
route/direction/boarding combinations, and the deployed canonical crossings and
approaches. Platform IDs are GTFS stop IDs; the same place can have several.
A terminal's starting departure, its final arrival, and an intermediate arrival
are distinct. An older trip artefact can identify the platform and role but
does not prove pickup permission, so non-final pickup stays null until the
artefacts are rebuilt. The catalogue uses the network's published route
labels. Unknown revenue status and absent platform names stay null.

`GET /api/statistika/v2` defaults to 14 completed Europe/Zagreb civil days,
all day classes, and 06:00–22:00. It accepts `days=7|14|30|90`,
`day=all|weekday|weekend`, `band=day|all|morning|midday|afternoon|evening|night`
and optional `platform`, `route`, `direction=0|1`,
`proxy=arrival|terminal-departure`, `mode=tram|bus`, and `crossing`.
The night band takes both 00:00–06:00 and 22:00–24:00 on each selected date.
A repeated autumn hour counts twice and the missing spring hour does not count.
Selection uses civil dates; timetable occurrences keep their original GTFS
service date, including times past 24:00.

Route, direction and mode apply to all measurements. A platform narrows dwell
and passenger waiting; its boarding proxy narrows only passenger waiting.
Selecting a platform and route also includes the route's crossing waits. A
crossing filter narrows the crossing section; without a platform it returns
only that crossing. A stop dwell row with a terminal role is a layover, and
approaches and long blockages keep separate rows.

Both routes support HEAD and conditional GET with ETag. Successful responses
cache at the edge for up to five minutes. History cache keys rotate at Zagreb
midnight. Invalid requests return 400; oversized reads return 422 with
instructions to narrow the selection; a temporary failure returns 503 with an
unavailable envelope. TwinDO filters by indexed public cell dimensions and
selected UTC hours before loading bodies. The report rejects more than 2,400
hourly cells, 4 million serialized characters, 160 result cohorts, or a cell
over 32,000 characters. It never presents a truncated answer.

`collecting` means there is insufficient measured history. Collected bounds
describe retained history on the envelope and measured cells on each row.
Completeness counts UTC-hour buckets, separately from observed coverage over
declared exposure. A missing hourly cell means unknown evidence. An empty
report has no measured rows; it does not create a cohort with made-up
provenance. Joint fresh/joined coverage does not imply either individual
measure is known. An insufficient passenger waiting row retains its
measured mask, bounds, and reasons. It cannot publish a whole-selection
estimate if any selected hours lack finalized cells for that cohort. Finalize
genuinely empty hours explicitly when a verified ledger proves no exposure.
Duration histories without a coverage ledger return null coverage.

Historical waiting integrates residual wait until the next eligible passage
under uniform passenger arrival over declared exposure. TwinDO pools compatible
summaries by summing exposure and integral areas; its publication gate uses the
original timetable accounting and supported observations. Unknown expected runs
remain possible with no invented actual time. Generic GTFS CANCELED does not
prove non-operation; linked observed boarding overrides NO_SERVICE. Explicitly
non-revenue or no-pickup observations cannot certify boarding.

`GET /api/statistika` remains the legacy v1 report (`"legacy": true`). It
includes earlier usage, health and planner-derived data; its legacy motion
numbers do not represent the v2 observational measurements.

## Reasons, statistics, methods and order

Every reason code on the public wire belongs to a closed list in
`shared/statistika-v2.ts`: report envelope (`TRANSIT_REPORT_REASONS`),
catalogue (`TRANSIT_CATALOGUE_REASONS`), passenger-wait rows
(`TRANSIT_WAIT_ROW_REASONS`, which includes every publication-gate code),
dwell and crossing rows (`TRANSIT_DURATION_REASONS`), next departures
(`ARRIVALS_REASONS`, `ARRIVAL_ROW_REASONS`) and usage (`PUBLIC_USAGE_REASONS`).
The field types use these lists, so a producer cannot emit an unlisted code.
A new code is appended to its list first; the page has a Croatian sentence for
each one. `publicTransitReportProblems`, `transitCatalogueProblems`,
`publicArrivalsProblems` and `publicUsageReportProblems` check a body at run
time; the tests run them on producer output and fixtures.

A dwell or crossing row's `publication` names its statistic
(`statistic: 'median'`) and how its two numbers bound it
(`bounds: 'histogram-outer'`): the median's outer bounds read at histogram
boundaries, with lower durations floored and finite uppers ceiled. They are
not a midpoint or a confidence interval. An upper bound is null when too few
episodes have a finite upper bound.

Each row carries `method: { id, current }`. The provenance's
`compatibilityKey` names one cohort, so it cannot say whether rows of different
platforms or crossings are comparable. `method.id` is equal exactly for rows
of one kind from the same measurement, learning and catalogue versions.
`method.current` marks, per kind, the method whose evidence reaches the latest
hour among the report's rows; ties are all current. Rows of different methods
are never pooled, averaged or ranked together. `activeProvenance` stays null,
because one provenance cannot describe dwell, crossing and passenger-wait
methods at once.

The producer fixes the row order, and readers keep it: passenger-wait rows,
then stop-dwell rows, then crossing waits. Within a kind, the current method
comes first, then earlier methods by their latest evidence. Crossing waits
list every ranked row first. A ranked row is publishable and not separately
classified, and rows are ranked method by method by `publication.lowerSec`,
longest first. Ties go to the higher or unbounded upper bound, then the cohort
key. Separately classified publishable rows (`blockage`, `uncertain-long`)
come next, and insufficient rows come last. `rank` is the 1-based place within
the row's method; it is null for dwell, separately classified and insufficient
rows. The report's edge cache key carries a shape tag, so a deployment that
adds fields never serves a body cached by the previous one.

## Public usage

`GET /api/statistika/v2/usage?days=7|30|90` (default 30) publishes the
anonymous page-engagement aggregates as `PublicUsageReport`. Each cohort gets
qualified openings (`page_visible`, ten foreground seconds) and interacted
openings (`page_engaged`, a trusted activation), per completed Zagreb day and
over the window. The three cohorts are public pages, sessions opened from
venue screens, and sessions opened from temporary screens. A count of
openings is not a count of people. `MetricsDO.engagementCells` folds each
cohort on its own under the City's rule: a cell needs at least 10, is rounded
to 5, and what cannot be protected is dropped. Cohorts are never summed with
one another or with request traffic such as `hitno_view`. A day or window with
no published cell is null, never 0. The current day is never published,
because its count would grow under watch. The response is edge-cached for five
minutes under a key that rotates at Zagreb midnight, and it supports ETag
revalidation. Any other query parameter returns 400, and an outage returns a
typed, uncached 503 (`usage-unavailable`). The `/statistika` page reads this
route for page openings and the v1 report for sessions and Sigurnost
requests.

## Integration

- Merge Lane B's verified release loader into the timetable adapter
  (`worker/stats/transit-timetable.ts`). Use the verified release ID for the
  catalogue and a verified original manifest for hourly collection. The
  pre-release fallback intentionally reports `releaseId: null` and does not use
  the mutable city schedule as historical accounting.
- Preserve Lane B's departure response fields and shard sequence/direction
  tuple positions. Lane F appends exact passenger timing and pickup metadata
  to the tuple and adds `boardingComplete` to the ZET stop in
  `worker/city/schedules.ts`. Rebuild the motion artefacts, shards and manifests
  together. The trips builder also writes optional per-pattern pickup flags.
  Old shards can still serve the departure board but cannot prove a complete
  passenger plan. An older original release needs its own hash-matched
  expectation artefact; if that asset is unavailable, historical results use
  the originally persisted summaries rather than the currently deployed plan.
- After D2 profile-3 registration and collection activation, call
  `TransitHistoryStore.commitScheduledWaitHour` with the verified original
  release, resolved service spells, exposure and coverage, and the scoped
  occurrence association. The adapter reads only the matching shard, with a
  cap of 2,000 expected or evidence items per batch; it uses the GTFS clock
  and the pinned expectation calendar. It cannot infer service spells,
  original release identity, or coverage from a report request. The GET routes
  are read-only. Newly deployed empty history remains collecting until the
  collector supplies finalized cells.
