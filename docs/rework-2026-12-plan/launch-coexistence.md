# Early launch while recovery continues

The owner's 9 December direction supersedes the fixed T0/TC dates and shutdown sequence in `cutover.md`. That file remains a reference for tested tools, **not a command sequence for the early launch**. Actual ownership, heads, receipts, endpoint exclusions and unfinished gates are recorded in private `rework-private/LAUNCH.md` and the recovery-owned `RECOVERY-HANDOFF.md`.

## Separate authorities

- OLD `vidikovac` keeps its existing origin, account, collector, sealer and sole timetable publisher on `main`.
- NEW `kajima` builds only `rework/2026-12`, through git push → Workers Builds. Do not promote it to `main`, disable OLD, or bypass the retargeted publisher's installer guard.
- The launch owner alone releases NEW until explicit `LIVE-HANDOFF`; continuing rework owns `RUN.md`. Recovery alone changes its old checkouts, pipeline and frozen evidence.
- Cancel the cloud-side S3x reservation and prove its effective queue is non-executable before NEW deployment. Never rerun account exhaustion while an app is live. Alarm quota/recovery behaviour remains unverified; retain conservative accounting.

## Bootstrap controls

The first production configuration is `APP_ENV=production`, `DEPLOYMENT_MODE=bootstrap`. Never use test mode or its authentication bypass on the public deployment.

`DEPLOYMENT_MODE=live` permits autonomous producers **only with a real, valid `HISTORY_CANONICAL_FROM=YYYY-MM-DD`**. Missing, malformed and impossible dates fail closed. The epoch boundary used by local synthetic tests is not a production boundary.

Bootstrap stops twin public-read ticks/alarms, catalogue refresh/watch/prune, history delivery/finalisation/export/prune, and public engagement ingestion/cleanup. Schema/control initialisation, authenticated imports and read-only identity/report operations remain available. A twin's fresh acquisition setting is off; a bootstrap enable request returns `{"on":false}`, so it cannot queue an unnoticed enable for the later live build. Explicit live enablement and cold restoration observe the poll phase.

A mode change is not proof that an already-issued external write was cancelled. Initial migration is staged before any NEW producer has run. Later migration must exclude/reconcile live mutable keys or establish and verify quiescence; do not trust a check-then-PUT as an atomic no-overwrite operation.

## Canonical statistics boundary

Choose **D as the Europe/Zagreb civil date when NEW canonical collection begins**, not a hardcoded December date or a generic GTFS service date:

- OLD completed exports own days `< D`; NEW owns D onward.
- D is permanently partial. Keep OLD's overlapping D export privately for comparison; never sum it into NEW or promise replacement by a later import that the floor refuses.
- Imports/exports follow `day < zagrebDate(now - 6 hours)`. If a required prior day is not eligible/available yet, historical continuity is not complete.
- Before import/collection, set the same configured boundary on each relevant month. Future lazy shards inherit it automatically.
- `POST /api/admin/history/floor?day=YYYY-MM-01&floor=D` selects a month separately from the boundary; without `floor`, the `day` value is the requested boundary. It must equal deployment configuration. Existing own data or a different floor is an error, **never an invitation to delete/reset it**.
- `GET /api/admin/history/status?day=YYYY-MM-01` returns the persisted/configured floor, partial day and emptiness through the existing Access-protected router.
- Recheck D before activation if preparation crosses midnight. Do not move a populated floor to conceal a gap.

Immutable NEW day exports retain `history-jsonl-v1` bytes and add R2 metadata `canonicalFrom` and `partialCollection`. Export completion is object completion, not a claim of full-day observation. Public today answers may add a boolean `partialCollection`; historical reports may add a bounded `partialCollectionDays` date list. Historical `observedSinceMs`, measured counts, publication/privacy thresholds and frozen recovery inputs do not change.

## Preparing a validated release

`python3 -B -I scripts/propagate-transit-release.py --package <RELEASE-READY directory> --receipt-sha256 <pinned receipt hash>` checks the transfer package offline. It verifies the exact generated tree and all referenced objects without extracting an untrusted tar tree. In a clean dedicated rework-lanes worktree, add `--expected-head <local sha> --expected-remote-head <NEW sha or absent> --stage-r2 --apply-assets` to stage immutable objects and update only the allowed generated files. Any source mismatch, moved target head, missing bytes, wrong account or conflicting target bytes stops the operation. Rediscover the accepted OLD release if it moved; **never publish a stale package or run the OLD publisher from NEW**.

The recovery owner supplies accepted packages. The NEW release owner serializes prepare, integration, build and readiness checks using the private release lock, then pushes only `rework/2026-12`. The propagator never pushes or changes the mutable retention registry. The same script's `--watch` compares the served OLD and NEW release identities and reports drift or a validity of less than 24 hours. Alert on drift; a new OLD manifest does not alone authorize a new NEW release.

For initial public data migration, pass `--coexistence`; this skips the mutable OLD catalogue, retained registry and runner status, and forbids `--overwrite`. The explicitly opted-in `--seed-catalogue` is only for the first quiescent bootstrap and validates every dependency by hash before seeding. The migration script verifies all payloads across selected prefixes before publishing indexes, and indexes before roots. Reconcile retention separately under the same lock from verified references; never overwrite the catalogue after producers are live. `--dry-run` inventories but does not verify bytes.

## Gates before directing visitors

1. Both peers acknowledge ownership and exact OLD machine dependencies.
2. Recovery's collector contract is satisfied. The current contract rejects a second direct realtime collector: consume its reviewed authenticated R2-only raw relay, with no acquisition-on-read or direct ZET fallback. Preserve original receipt/source clocks and identify NEW receipt/issuance clocks separately. Preserve `/api/admin/transit/raw/latest` on OLD without redirects.
3. Propagate the accepted immutable release package, all referenced objects and the **whole** generated artifact set. R2 copying or `LEGACY_ORIGIN` alone does not advance deployed ASSETS. Preserve the sole OLD publisher; use a branch-targeted propagator, not a second GTFS builder/publisher.
4. Complete and hash-verify map, city, timetable, public archive, approved learned-state, historical and public-only usage migration. An empty export prefix is not proof of no historical SQL measurements. Missing historical coverage blocks full launch.
5. Verify NEW mirror/catch-up and private buckets, three-day expiry only for `zet-rt/v2/`, and 120-day history retention. OLD's retention and sealer remain unchanged.
6. Verify the actual Worker and all four readiness components (`front/twin/metrics/catalogue`), real data, Access/privacy, CPU/memory/budget, offline/update flow and the production visual matrix.
7. Only then install explicit public-page **GET/HEAD** 301s. APIs, stats/exports, data, maps, assets, required open/archive/download paths and other methods remain OLD by default. Validate slash/query/fragment cases and never forward credentials across hosts.

The 48-hour complete-day comparison and 72-hour production observation are intentionally **unfinished at early launch**, not waived or already passed. Assign owners, actual observation days and documented rollback thresholds. Cached 301s outlive rule removal: rollback must leave the NEW URL serving an honest working page, never a redirect loop. Final OLD retirement and `main` promotion need a separate three-way handover.
