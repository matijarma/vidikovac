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
2. `node scripts/migrate-r2.mjs --from-account <old> --to-account <new> --prefix <p>` for `zagreb-v1.pmtiles`, `archive/strike-2026-09/public/`, `city/v1/` and `transit/`. LIST and GET only on the old account; the script refuses anything else. Every write carries `CF_NEW_API_TOKEN` from `rework-private/new-account.env` (a token scoped to the new account), and `<new>` must be its `CF_NEW_ACCOUNT_ID`; the old side reads with `cf`'s own login, or `--old-env` with `CF_OLD_API_TOKEN`.
   - 2a. First the same command with `--dry-run` (LIST only, writes nothing): record the counts and bytes per prefix in `RUN.md` (W4 task 4, moved here by OD3).
   - Then the real run. It verifies every copy by SHA-256 read-back. A key the new bucket already holds with other bytes is reported as `differs` and kept (exit 1); only `--overwrite` replaces it.
3. Set `LEGACY_ORIGIN=https://zagreb.aningfilm.hr` on `kajima`. Chunks of releases the old runner publishes before cutover are then pulled through.
4. `node scripts/export-learned-state.mjs` from the newest existing verified profile-3 snapshot in the old R2 `private/recovery/snapshots/`; do not trigger a new one. Then `POST /api/admin/twin/import` (Access).
5. Set HistoryDO `floor` = `2026-12-14`, the first full Zagreb day.
6. ZET protection:
   - the twin polls with a +5 s phase offset to the old collector;
   - it honours `Retry-After`;
   - on any 429 in either collector: `POST /api/admin/twin/acquisition {"on":false}` and note it in `RUN.md`.
7. Install `kajima-recordings-mirror.timer` (W4): `node scripts/pull-recordings.mjs --account <new> --print-units` from `/data/projects/kajima/rework` prints the service and the timer (04:45 Europe/Zagreb). Write them to `~/.config/systemd/user/`, then `systemctl --user daemon-reload && systemctl --user enable --now kajima-recordings-mirror.timer`. It mirrors `zet-rt/v2/<previous UTC day>/` to `rework-private/corpus-v2/<day>/` and the history exports of the last 14 Zagreb days to `rework-private/history-archive/`.
8. Daily, at 10:00 UTC: run `node scripts/free-plan-usage.mjs` and check collector freshness, fresh coverage and errors in `RUN.md`.

## Cutover gate (all required)

- At least 48 h of parallel run.
- Every Durable Object class, and the account totals, at or below 60% of every Free limit, every day.
- G-INT green on the head being cut over.
- The L14 visual matrix re-run on production with no open defect.
- For 14 and 15 Dec, the old and new daily exports (`history-jsonl-v1`) agree: median dwell within ±5 s on at least 95% of rows, and fresh coverage at least 95%.

## TC, cutover: about 15 to 16 Dec, after the recovery session has closed

1. Stop and disable the old runner, and let a run already in progress finish. Disabling the timer does not stop its service:
   - `systemctl --user disable --now vidikovac-transit-maintenance.timer`;
   - wait for the service: `until [ "$(systemctl --user is-active vidikovac-transit-maintenance.service)" = inactive ]; do sleep 30; done` (`failed` also means no run is in progress; read its log first);
   - verify: `systemctl --user is-enabled vidikovac-transit-maintenance.timer` prints `disabled`, and `is-active` prints `inactive` for both the timer and the service. The new installer refuses otherwise (step 7).
   
   Only then does the final R2 sync below start, so no old release lands after it.
2. **Owner:**
   - the old account's Worker builds move to a branch `legacy/aningfilm` (created at `origin/main`), or are disconnected;
   - the `kajima` production branch becomes `main`.
3. **Final migration:**
   - `node scripts/migrate-r2.mjs --from-account <old> --to-account <new> --prefix private/history/ --before 2026-12-14` (legacy days before the floor only), then `node scripts/import-history.mjs --from <first exported day> --to 2026-12-13`, in chunks of at most 10 days per call;
   - public engagement rows from the old `/stats/data.json` via `POST /api/admin/metrics/import`;
   - resync `transit/` with `--overwrite` (its registry `retained.json` was written only by the old runner until step 1), and `city/v1/` without it (the new CatalogueDO's `city/v1/manifest.json` is kept; chunks are content-addressed);
   - verify counts and hashes.
4. Merge `rework/2026-12` into `main` and `git push origin main`. Verify the `Workers Builds: kajima` check and `/api/health`.
5. **Clear `LEGACY_ORIGIN`** before anything publishes: unset it on `kajima` in one commit on `main`, push, and verify the build check and `/api/health` again. From here on every chunk is served from `kajima-maps` alone, so the check below proves the migration, not the pull-through.
6. **Verify the migrated chunks**, still before the new runner may publish:
   - `node scripts/migrate-r2.mjs --from-account <old> --to-account <new> --prefix transit/ --prefix city/v1/ --dry-run`: `toCopy` is 0 for both, and `otherSize` names at most `city/v1/manifest.json`;
   - for every chunk hash in the served `/data/transit-release.json` and in `transit/releases/retained.json`, `GET /api/city/chunks/<hash>.json` answers 200 and the body's SHA-256 is the hash;
   - `/api/admin/transit/health` (Access) answers `ready` for the served release.

   If any of this fails, stop: rerun step 3's resync, never publish over a gap.
7. Install the retargeted runner, only after steps 5 and 6:
   - `python3 scripts/install-transit-maintenance.py --access-env /data/projects/kajima/rework-private/new-account.env --account-id <new>` (dry run: check the units and the effective `config.json` it prints);
   - the same with `--enable`: units `kajima-transit-maintenance.*`, their own state directory `~/.local/state/kajima-transit-maintenance`, check-only. It refuses unless systemd confirms the old timer and service are off (step 1). It also refuses a state directory overlapping the old runner's, and a config that names the old deployment;
   - one run without `--publish`: `systemctl --user start kajima-transit-maintenance.service`, then read `last-run.json`;
   - then `--enable --publish`. Each publish keeps the twin's checkpoint receipt in `runs/<id>/checkpoint.json`.
8. **Owner:**
   - remove the `zagreb.aningfilm.hr` custom domain from the old Worker;
   - add a single redirect rule on the `aningfilm.hr` zone: `zagreb.aningfilm.hr/*` → `https://kajima.matijar.info/${1}`, 301, path and query kept.
   
   Then check that `/d/#layer=kultura` lands on `/#layer=kultura`, `/hitno` on `/`, and `/statistika/` on `/statistika/`.
9. **Follow-up commit** (`LEGACY_ORIGIN` is already cleared in step 5):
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

**Memory and records:** close the run in `RUN.md`; update the project memory; move this plan to `docs/history/` (step 9 above).
