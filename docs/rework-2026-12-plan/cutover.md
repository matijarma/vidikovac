# Parallel run, cutover, observation, rollback, retirement

Spec: [../rework-2026-12.md](../rework-2026-12.md). Constraints: [README.md](README.md).

The statistics recovery (`docs/statistics-recovery-2026-11.md`) is still running:
- holdout days 5 to 11 Dec, sealed nightly at 03:30 UTC;
- one scoring on 12 Dec;
- a possible promotion push;
- 72 h of observation, closing about 15 Dec.

Its runner pushes timetable releases to `main` four times a day, and its seal reads the old R2 bucket. Nothing below may change the old production before the recovery session closes. The only exceptions are GETs from its R2.

## T0, parallel deploy: 13 Dec 2026, 06:00 UTC

**Preconditions:**
- W0 to W4 merged; G-INT green.
- Owner checklist A done.
- The recovery ledger (`/data/projects/kajima/recovery-private/RUN.md`, tail) shows the 12 Dec scoring done.
- Optionally, message the recovery session (ListAgents / SendMessage). If it objects to a second ZET poller, T0 moves to after it closes.

**Steps:**
1. `git push origin rework/2026-12`. The new account's Workers Builds deploys `kajima` to `kajima.matijar.info`. Verify that the build check is green and that `/api/health` reports the pushed head.
2. `node scripts/migrate-r2.mjs` for `zagreb-v1.pmtiles`, `archive/strike-2026-09/public/`, `city/v1/` and `transit/`. GET-only on the old account. Verify counts and hashes against the W4 dry run.
3. Set `LEGACY_ORIGIN=https://zagreb.aningfilm.hr` on `kajima`. Chunks of releases the old runner publishes before cutover are then pulled through.
4. `node scripts/export-learned-state.mjs` from the newest existing verified profile-3 snapshot in the old R2 `private/recovery/snapshots/`; do not trigger a new one. Then `POST /api/admin/twin/import` (Access).
5. Set HistoryDO `floor` = `2026-12-14`, the first full Zagreb day.
6. ZET protection:
   - the twin polls with a +5 s phase offset to the old collector;
   - it honours `Retry-After`;
   - on any 429 in either collector: `POST /api/admin/twin/acquisition {"on":false}` and note it in `RUN.md`.
7. Install `kajima-recordings-mirror.timer` (W4).
8. Daily, at 10:00 UTC: run `node scripts/free-plan-usage.mjs` and check collector freshness, fresh coverage and errors in `RUN.md`.

## Cutover gate (all required)

- At least 48 h of parallel run.
- Every Durable Object class, and the account totals, at or below 60% of every Free limit, every day.
- G-INT green on the head being cut over.
- The L14 visual matrix re-run on production with no open defect.
- For 14 and 15 Dec, the old and new daily exports (`history-jsonl-v1`) agree: median dwell within ±5 s on at least 95% of rows, and fresh coverage at least 95%.

## TC, cutover: about 15 to 16 Dec, after the recovery session has closed

1. Stop and disable the old runner: `systemctl --user disable --now vidikovac-transit-maintenance.timer`.
2. **Owner:**
   - the old account's Worker builds move to a branch `legacy/aningfilm` (created at `origin/main`), or are disconnected;
   - the `kajima` production branch becomes `main`.
3. **Final migration:**
   - `node scripts/migrate-r2.mjs --prefix private/history/`, then `node scripts/import-history.mjs --from <first exported day> --to 2026-12-13`, in chunks of at most 10 days per call;
   - public engagement rows from the old `/stats/data.json` via `POST /api/admin/metrics/import`;
   - resync `transit/` and `city/v1/`;
   - verify counts and hashes.
4. Merge `rework/2026-12` into `main` and `git push origin main`. Verify the `Workers Builds: kajima` check and `/api/health`.
5. Install the retargeted runner:
   - `python3 scripts/install-transit-maintenance.py --access-env /data/projects/kajima/rework-private/new-account.env`;
   - one run without `--publish`;
   - then enable the timer.
6. **Owner:**
   - remove the `zagreb.aningfilm.hr` custom domain from the old Worker;
   - add a single redirect rule on the `aningfilm.hr` zone: `zagreb.aningfilm.hr/*` → `https://kajima.matijar.info/${1}`, 301, path and query kept.
   
   Then check that `/d/#layer=kultura` lands on `/#layer=kultura`, `/hitno` on `/`, and `/statistika/` on `/statistika/`.
7. **Follow-up commit:**
   - unset `LEGACY_ORIGIN`;
   - move `docs/statistics-recovery-2026-11.md`, `docs/recovery-operations.md`, `docs/rework-2026-12.md` and `docs/rework-2026-12-plan/` to `docs/history/`, with index lines;
   - update `docs/maintenance/transit-maintenance.md` for the new runner;
   - point the qualification seal at the unpacked v2 mirror.

## After cutover

**Observation:** 72 h of `scripts/free-plan-usage.mjs` with real traffic. Above 60% of any limit, apply the next valve from `docs/free-plan-budget.md`; above 80%, act the same day.

**Rollback window, 7 days.** The old Worker keeps running its old code, with builds disconnected. Rollback takes the owner about 5 minutes:
1. re-attach the custom domain;
2. remove the redirect.

Statistics keep accruing on whichever side is live.

**Retirement, after 7 days**, and only when history, PMTiles, the `/snimka/` archive and the VM corpus are verified on the new side:
- the owner deletes the old Worker (and with it its Durable Objects);
- the old buckets are deleted later, at the owner's discretion.

**Memory and records:** close the run in `RUN.md`; update the project memory; move this plan to `docs/history/` (step 7 above).
