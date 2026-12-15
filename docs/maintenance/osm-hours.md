# OpenStreetMap opening-hours maintenance

The static derived index is `app/public/data/osm-hours.json` (ODbL 1.0). It supports two separate jobs: venue names/points for event matching, and tentative opening/closing recommendations. A stale index can still do the first job; it must not claim the second.

## Freshness policy

- Refresh the source extract **weekly** as part of local release preparation. This is an operator maintenance step, not a new Worker, cron or timetable-publisher responsibility.
- Opening/closing recommendations require an extract **less than 30 days old**, measured from `osmDate`. A new `builtAt`, download or service-worker cache timestamp never renews old source evidence.
- At 30 days, or for an invalid/future extract date, suppress opening recommendations. Keep decoded venue names and points available. A missed refresh therefore loses a recommendation, not data honesty or event placement.
- An already-open visible page revalidates the same-origin static index at most daily. User-paused/hidden pages start no such requests; failed revalidation retains last-good venue data and retries no sooner than one hour later.
- OpenStreetMap hours remain indicative, not verified live opening or holiday guarantees. Existing holiday/DST and minimum-time-before-closing rules still apply.

## Refresh procedure

Run from the development checkout. These commands build a local artifact; they do **not** authorize deployment.

```sh
# Download the current Geofabrik Croatia extract (~200 MB) and rebuild.
node --max-old-space-size=3072 scripts/osm-hours.mjs --fetch

# Or reuse an explicitly dated local PBF, without downloading.
node --max-old-space-size=3072 scripts/osm-hours.mjs --pbf /path/to/croatia.osm.pbf

npx vitest run --project unit test/city/osm-hours.test.ts test/app/open-hours.test.ts test/scripts/osm-hours.test.ts
```

Review the builder's source date, record/venue/drop counts and byte totals before accepting the output. Its existing production record floor, dropped-record limit and raw/gzip budgets must pass; do not weaken them to publish a smaller broken extract. `--built-at` changes build metadata only, not source age.

`--input /path/to/overpass.json --out /path/to/candidate.json` is useful for fixtures/inspection. That input path deliberately skips the production record floor: do not replace the production index with the small test fixture. A PBF needs its replication timestamp; an Overpass input needs `timestamp_osm_base`. The builder refuses missing source dates.

No live extract refresh was performed by the daily-driver implementation. The baseline artifact's source date is **2026-09-28T20:23:05Z**, with build time **2026-09-29T18:05:23Z**. Its opening recommendations are consequently suppressed at the implementation date; venue lookup remains available. Refreshing that data is distinct from validating the new age policy.
