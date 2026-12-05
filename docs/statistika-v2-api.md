# Public transit statistics API

`GET /api/statistika/v2/catalogue` lists physical ZET platforms and their served
route/direction/boarding combinations, and the deployed canonical crossings and
approaches. Platform IDs are GTFS stop IDs; the same place can have several.
A terminal's starting departure, its final arrival, and an intermediate arrival
are distinct. An older trip artefact can identify the platform and role but
does not prove pickup permission, so non-final pickup stays null until the
artefacts are rebuilt. The catalogue uses the network's published route
labels. Unknown revenue status and absent platform names stay null.

`GET /api/statistika/v2` defaults to 90 completed Europe/Zagreb civil days,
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
unavailable envelope. The Worker forwards a request that misses the edge cache
to the HistoryDO of the current Zagreb month, which builds the finished report
from its own month and its sibling months. Completed civil-day/band rollups
compact the ninety-day window, preserving exact observed and fully covered UTC
buckets; days not yet rolled up are read from hourly partitions. Each stored
row holds one segment per route, so a selection of one route decodes only that
route. The default report (90 days, all day classes, 06:00 to 22:00, no
selection) is also precomputed once a day after the night's rollup and served
from that copy while it covers the same days. Broad windows no longer fail at
160 cohorts or 2,400 hourly cells. The report never presents a truncated answer.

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
under uniform passenger arrival over declared exposure. The report pools compatible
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

## Today so far

`GET /api/statistika/v2/today?platform=&route=&direction=&proxy=&mode=`
requires all five selection fields. It accepts the same platform and route
IDs, directions, proxies and modes as the period report. Unknown parameters,
duplicates and missing or malformed values return 400. A valid selection
that the deployed catalogue does not recognize as a boarding combination
returns HTTP 200 with `status: 'unavailable'` and `selection-unknown`.

This is one provisional Zagreb civil day. It publishes no passenger waiting
estimate. The completed-day report reads its own evidence after the day
closes; it never takes figures from this response.

- `observedSinceMs` is the earliest retained or remembered visit timestamp
  across the fleet since November 2026. Timetable entries do not start this
  clock. `observedThroughMs` is the fleet's newest persisted coverage source
  timestamp for the shards read, independent of the selection. Either can
  be null. The half-open `window` starts at Zagreb midnight and ends at the
  earlier of the coverage timestamp and the current time. If coverage is
  missing or predates midnight, the window is empty.
- The twin delivers its observations to the history every 15 minutes, so
  the window normally ends up to 15 minutes before the current time (plus
  the minute of edge caching). Nothing in that last stretch is estimated or
  filled in; it appears with the next delivery.
- `passages.observed` counts archived visits in the window whose selected
  endpoint was witnessed: arrival at an intermediate stop or departure from
  an outbound terminal. `scheduled` counts archived timetable occurrences
  for the same selection and window. With no matching timetable rows it is
  null: the archive cannot distinguish a missing schedule from zero service.
  The first and last times are outer bounds. With at least two passages,
  `gaps` gives the median and largest gaps as lower and upper bounds in
  seconds. These gaps describe observed passages, not what a passenger
  waited. No vehicle, trip, run or event ID leaves the history shard.
- `dwell` pools the platform's hourly stop-dwell cells across routes. Its
  median uses the same outer histogram bounds as the period report.
  `dwell` is null with no samples; its `medianSec` is null when a finite
  median range cannot be established. Hourly aggregates can include the
  current partial hour; they cannot be split within an hour.
- `crossings` lists up to five crossings for the route, direction and mode,
  by descending `standingLowerSec` (sum of the lower bounds on standing
  time). An approach ID is included only when all counted cells for that
  crossing share the approach. `passages` is the number of traversal samples.
  `stoppedAtLeast` subtracts the first lower-duration bin from those samples:
  the first bin covers `[0, 5)` seconds, so only stands with a witnessed
  lower bound of at least five seconds count toward this figure.

The response is `collecting` with `no-passages-today` or `single-passage`,
and `ready` from two passages on. `no-observation-yet` also appears when
there is no fleet visit on record. `observation-stale` means the coverage
timestamp is more than 30 minutes old, that is, at least one 15-minute
delivery is missing. `read-truncated` always accompanies
`truncated: true`: at least one read exceeded its bound, so counts,
gaps and ranking reflect only the rows read. An unavailable response claims
no counts, even though the required observed field is zero.

Successful responses use `Cache-Control: public, max-age=0, s-maxage=60`.
Their edge key is the sorted selection plus the current minute. The weak
ETag excludes `generatedAtMs`; conditional GET and HEAD are supported.
An unavailable reader returns HTTP 503 with `history-unavailable` and
`Cache-Control: no-store`. A body that fails contract validation returns
HTTP 500 and is also uncached.

## Next departures

`GET /api/city/arrivals?platform=<GTFS stop id>[&route=<route id>][&direction=0|1]`
answers `PublicArrivals`: the next calls at one ZET platform, up to eight,
from a quarter of an hour ago (a late tram is still coming) to a day ahead.
The platform must be in the catalogue and the route must serve it; any other
parameter returns 400, an unknown platform 404. The answer is edge-cached for
five seconds per selection and is public (`access-control-allow-origin: *`).
It carries the deployed release (`releaseId`, null before the first release)
and the catalogue version. Each row names its call without its trip: route,
direction, headsign, passage (`proxy`), the GTFS `serviceDate` and
`stopSequence`, and the scheduled clock (`scheduledAtMs`: the arrival for an
arrival passage when the shard's boarding tail has it, else the departure,
flagged `scheduled-arrival-unknown`). No trip, vehicle or registry identity
is ever on the wire; `PUBLIC_ARRIVAL_ROW_FIELDS` is the closed field list and
`publicArrivalsProblems` rejects anything else.

Timetable: the deployed release's own shard, verified byte for byte
(`releaseSchedulePart`), or the stored release 0 shard while no release is
deployed. An unreadable or not-yet-valid release answers `catalogue-pending`;
an expired timetable answers `status: 'unavailable'` with `board-expired` and
no rows. Calls come from one platform's runs, parsed once per isolate (a small
LRU), never the whole shard per request.

Live evidence: the twin's payload as the feed pipeline caches it (module
`zet-rt`): each vehicle's own report time, the operator frame time (feed
header) and the twin's actual publication (`collector.lastPublishedAtMs`). A
vehicle counts for a call only under compatible identities: a release-pinned
board, the vehicle joined under that release, on the same service date and
trip. A call the vehicle has passed (its next stop sequence is beyond the
call's) is removed, never shown as "0 min". A timetable call stays listed for
one minute past its time. A trip ZET's no-service alert names stays listed
with `cancellation-unconfirmed`.

Two forecasts are computed per matched call: `operator` (the call's clock
plus ZET's TripUpdate delay, `arrival-operator-delay-v1`) and `model` (the
twin's planned arrival at its next stop when that stop and its sequence are
this call, `arrival-twin-next-stop-v1`). A row counts down (`minutes`, with
`source`, `issuedAtMs`, `sourceObservedAtMs` and `validUntilMs`) only when ALL
hold: compatible identities; the frame and the vehicle report at most 30 s
old; the forecast issued at most 20 s ago; a qualified, unexpired registry
cohort for exactly that source, scope (mode, platform, route, direction,
passage), horizon (`0-2m`, `2-5m`, `5-10m` of lead time from issuance),
method, catalogue version and compatibility key (`graph:<release
graphHash>`); and a predicted moment still ahead. `validUntilMs` is the
earliest expiry of that evidence. Otherwise the row shows the timetable time
(`source: 'timetable'`) and says why: `forecast-unqualified` (shadow, revoked
or expired cohort), `horizon-not-qualified` (the scope is qualified for
another horizon, or the lead time is beyond ten minutes) or `forecast-stale`.
The envelope is `ready` when some row counts down, else `timetable`, with
`no-qualified-forecast` when no cohort of the selection is qualified,
`forecast-source-unavailable` when the live evidence is missing or stale, and
`catalogue-pending` before the first release.

Every forecast computed, qualified or not, is written to the Worker log as one
`arrival_shadow` line per computed answer (JSON records with the occurrence
`serviceDate/tripId/stopSequence`, source, method, horizon, status, predicted
moment, issuance, report, frame, release, compatibility key and catalogue
version). These are private operational logs, the record the ETA gate can pair
with observed passages; the evaluator's own replay of the sealed corpus stays
the qualification evidence.

### Promotion

`worker/city/arrival-qualifications.ts` is the registry, and it ships empty:
before promotion every forecast is `shadow`. To promote, for each
source/horizon cohort of a launch selection that passed the frozen holdout
(500 paired arrivals, median absolute error at most 60 s, p90 at most 120 s),
append one `ArrivalQualification` entry: `qualificationRegistryId` (sha256
hex of the evaluator's cohort record), `source`, `scope`, `methodVersion`
(`ARRIVAL_METHOD_VERSIONS[source]`, the method the evaluator scored),
`catalogueVersion` (from `/api/statistika/v2/catalogue`), `compatibilityKey`
(`graph:` plus the deployed release's `graphHash`), `qualificationStatus:
'qualified'`, `validatedAtMs`, `validUntilMs` (the re-qualification deadline),
`qualificationHorizon` and `reasons: []`. Commit and deploy through git. A
malformed registry qualifies nothing (and logs `arrivals-registry-invalid`).
Revoke with `qualificationStatus: 'revoked'` or by removing the entry; an
entry expires on its own at `validUntilMs`, and a new catalogue or an
incompatible geometry drops it back to the timetable without an edit.

## Public usage

`GET /api/statistika/v2/usage?days=7|30|90` (default 90) publishes the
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

## Collection and release integration

The catalogue and arrivals adapters use the verified release loader. The source
observation timetable, canonical crossings, motion assets and boarding-tail
shards are rebuilt together. A pre-collection release remains readable and keeps
its identity, but its missing observation assets cannot enable collection.

TwinDO extracts episodes in memory and delivers them every 15 minutes, one
delivery per Zagreb month touched; a repeated delivery (same source and
sequence) is recognised and never applied twice. HistoryDO owns expected
opportunities, boarding evidence, coverage, completed waiting hours and
civil-day/band rollups. An expectation is linked to the latest stop visit that
names it, by evidence time and then event, whatever order they arrived in: at
an outbound terminal the twin first reports a stand without a departure and
then the departure itself, and the departure is the passage. Its 15-minute
alarm finalises the passenger waits of an hour once the twin has delivered
its observations through two and a half hours after the hour starts, or six
hours after the hour starts if deliveries stop; a waiting hour the kernel
cannot resolve is counted and skipped, so it never holds back the others. A
finalised hour is not recomputed. Night-line waits after midnight (lines 31
to 34) are reported as unknown: the twin dates those passages by the calendar
day while their timetable belongs to the previous service day. A day is rolled
up and exported six hours after it closes. Hourly partitions are kept 14 days, visits and expected boardings
3 days, rollups 91 days, and the daily private exports 120 days in R2 (older
days are archived off-line). GET routes are read-only. The source timetable
provides service spells and occurrence identities; a report request never
creates those facts or substitutes the current plan for historical evidence.

Days before this deployment's first full day (its floor) come from the previous
deployment's daily exports: `scripts/import-history.mjs` loads their cells and
coverage through an Access-protected admin route, and those days read back as
the same report rows.

Public report windows contain completed Zagreb days. On collection's first day,
`collected` may already name real evidence while the completed-day selection has
no rows. After midnight, retained evidence appears with its measured coverage;
a partly observed hour is never called fully available. Measurements do not
qualify either position prediction or arrival countdowns.
