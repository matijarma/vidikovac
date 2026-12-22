# Next departures

The contract of `GET /api/city/arrivals` (`shared/statistika-v2.ts`, `worker/city/arrivals.ts`). It was part of the public
statistics API, whose reports were removed in December 2026 ([statistika.md](statistika.md)).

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

## Promotion

`worker/city/arrival-qualifications.ts` is the registry, and it ships empty:
before promotion every forecast is `shadow`. To promote, for each
source/horizon cohort of a launch selection that passed the frozen holdout
(500 paired arrivals, median absolute error at most 60 s, p90 at most 120 s),
append one `ArrivalQualification` entry: `qualificationRegistryId` (sha256
hex of the evaluator's cohort record), `source`, `scope`, `methodVersion`
(`ARRIVAL_METHOD_VERSIONS[source]`, the method the evaluator scored),
`catalogueVersion` (from the build's own catalogue, `worker/stats/transit-catalogue.ts`), `compatibilityKey`
(`graph:` plus the deployed release's `graphHash`), `qualificationStatus:
'qualified'`, `validatedAtMs`, `validUntilMs` (the re-qualification deadline),
`qualificationHorizon` and `reasons: []`. Commit and deploy through git. A
malformed registry qualifies nothing (and logs `arrivals-registry-invalid`).
Revoke with `qualificationStatus: 'revoked'` or by removing the entry; an
entry expires on its own at `validUntilMs`, and a new catalogue or an
incompatible geometry drops it back to the timetable without an edit.
