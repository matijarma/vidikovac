# Parallel run, cutover, observation, rollback, retirement

Spec: [../rework-2026-12.md](../rework-2026-12.md). Constraints: [README.md](README.md).

> **Superseded for early launch, 9 December:** use [launch-coexistence.md](launch-coexistence.md) and the private owner ledgers. The fixed dates, 14 December floor, old-runner shutdown, `main` promotion and whole-host redirect below are not authorised steps for coexistence. Recovery's actual scoring/closure schedule is defined by its current handoff, not this earlier estimate.

The statistics recovery (`docs/statistics-recovery-2026-11.md`) is still running:
- holdout days 5 to 11 Dec, sealed nightly at 03:30 UTC;
- one scoring on 12 Dec;
- a possible promotion push;
- 72 h of observation, closing about 15 Dec.

Its runner pushes timetable releases to `main` four times a day, and its seal reads the old R2 bucket. Nothing below may change the old production before the recovery session closes. The only exceptions are GETs from its R2.

## Reaching the two accounts from the VM

- **Old account**: the native `cf` and its own login. It is used only for the source side of `scripts/migrate-r2.mjs` (LIST and GET).
- **New account**: only through `cfa` (`~/.local/bin/cfa`), the same `cf` binary with its own config in `~/.config/cfa` and its own OAuth login. `cfa` unsets every `CLOUDFLARE_*` variable itself and refreshes its login on each call.
- **No long-lived API token exists for the new account.** `rework-private/new-account.env` holds ids only. A script that needs a token runs under `/data/projects/kajima/rework-private/tools/with-new-account`. The wrapper refreshes `cfa`, exports `CF_NEW_API_TOKEN` (the OAuth access token, valid about 1 h) and writes it with the ids to a temp 0600 file, `$CF_NEW_ENV_FILE`, which is removed when the command ends.
- **Timers** (the recordings mirror, the transit runner) use `cfa` directly: `--cf cfa`, or `"cfBinary": "cfa"` in the runner's `config.json`. They need no wrapper and no token.

Below, `<old>` is the old account id, `<new>` is `CF_NEW_ACCOUNT_ID` of `new-account.env`, and `W=/data/projects/kajima/rework-private/tools/with-new-account`.

## T0, parallel deploy: 13 Dec 2026, 06:00 UTC

**Preconditions:**
- W0 to W4 merged; G-INT green.
- Owner checklist A done.
- The recovery ledger (`/data/projects/kajima/recovery-private/RUN.md`, tail) shows the 12 Dec scoring done.
- Optionally, message the recovery session (ListAgents / SendMessage). If it objects to a second ZET poller, T0 moves to after it closes.

**Steps:**
1. `git push origin rework/2026-12`. The new account's Workers Builds deploys `kajima` to `kajima.924732.xyz`. Verify that the build check is green and that `/api/health` reports the pushed head.
2. Copy `zagreb-v1.pmtiles`, `archive/strike-2026-09/public/`, `city/v1/` and `transit/` from `/data/projects/kajima/rework`:
   ```
   $W bash -c 'node scripts/migrate-r2.mjs --from-account <old> --to-account <new> --new-env "$CF_NEW_ENV_FILE" --prefix zagreb-v1.pmtiles --prefix archive/strike-2026-09/public/ --prefix city/v1/ --prefix transit/'
   ```
   - LIST and GET only on the old account, through the native `cf` and its own login (or `--old-env` with `CF_OLD_API_TOKEN`); the script refuses anything else.
   - Every write carries `CF_NEW_API_TOKEN` from `$CF_NEW_ENV_FILE`, and `<new>` must be its `CF_NEW_ACCOUNT_ID`.
   - 2a. First the same command with `--dry-run` (LIST only, writes nothing): record the counts and bytes per prefix in `RUN.md` (W4 task 4, moved here by OD3).
   - Then the real run. It verifies every copy by SHA-256 read-back. A key the new bucket already holds with other bytes is reported as `differs` and kept (exit 1); only `--overwrite` replaces it.
   - The token lasts about 1 h. If it expires mid-copy, the script stops at the first refused call with exit 3 and "token expired, rerun through with-new-account". Rerun the same `$W` command: completed keys are verified by SHA-256 and skipped, never put again.
3. Set `LEGACY_ORIGIN=https://zagreb.aningfilm.hr` on `kajima`. Chunks of releases the old runner publishes before cutover are then pulled through.
4. `node scripts/export-learned-state.mjs` from the newest existing verified profile-3 snapshot in the old R2 `private/recovery/snapshots/`; do not trigger a new one. Then `POST /api/admin/twin/import` (Access).
5. Set HistoryDO `floor` = `2026-12-14`, the first full Zagreb day.
6. ZET protection:
   - the twin polls with a +5 s phase offset to the old collector;
   - it honours `Retry-After`;
   - on any 429 in either collector: `POST /api/admin/twin/acquisition {"on":false}` and note it in `RUN.md`.
7. Install `kajima-recordings-mirror.timer` (W4): `node scripts/pull-recordings.mjs --account <new> --cf cfa --print-units` from `/data/projects/kajima/rework` prints the service and the timer (04:45 Europe/Zagreb). Check first that `cfa auth whoami` lists exactly `<new>`. The service runs `--account <new> --cf cfa`, with `cfa` and `cf` on its `PATH` and no `CLOUDFLARE_ACCOUNT_ID`. Write the units to `~/.config/systemd/user/`, then `systemctl --user daemon-reload && systemctl --user enable --now kajima-recordings-mirror.timer`. It mirrors `zet-rt/v2/<previous UTC day>/` to `rework-private/corpus-v2/<day>/` and the history exports of the last 14 Zagreb days to `rework-private/history-archive/`.
8. Daily, at 10:00 UTC: run `$W bash -c 'node scripts/free-plan-usage.mjs --env "$CF_NEW_ENV_FILE" --since <first day>'` (the account comes from the env file), and check collector freshness, fresh coverage and errors in `RUN.md`.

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
3. **Final migration** (rerun any `$W` command that stops with exit 3, "token expired"; completed keys are skipped):
   - `$W bash -c 'node scripts/migrate-r2.mjs --from-account <old> --to-account <new> --new-env "$CF_NEW_ENV_FILE" --prefix private/history/ --before 2026-12-14'` (legacy days before the floor only), then `node scripts/import-history.mjs --from <first exported day> --to 2026-12-13`, in chunks of at most 10 days per call;
   - public engagement rows from the old `/stats/data.json` via `POST /api/admin/metrics/import`;
   - resync `transit/` with `--overwrite` (its registry `retained.json` was written only by the old runner until step 1): `$W bash -c 'node scripts/migrate-r2.mjs --from-account <old> --to-account <new> --new-env "$CF_NEW_ENV_FILE" --prefix transit/ --overwrite'`;
   - resync `city/v1/` without it (the new CatalogueDO's `city/v1/manifest.json` is kept; chunks are content-addressed): the same command with `--prefix city/v1/` and no `--overwrite`;
   - verify counts and hashes.
4. Merge `rework/2026-12` into `main` and `git push origin main`. Verify the `Workers Builds: kajima` check and `/api/health`.
5. **Clear `LEGACY_ORIGIN`** before anything publishes: unset it on `kajima` in one commit on `main`, push, and verify the build check and `/api/health` again. From here on every chunk is served from `kajima-maps` alone, so the check below proves the migration, not the pull-through.
6. **Verify the migrated chunks**, still before the new runner may publish:
   - `$W bash -c 'node scripts/migrate-r2.mjs --from-account <old> --to-account <new> --new-env "$CF_NEW_ENV_FILE" --prefix transit/ --prefix city/v1/ --dry-run'`: `toCopy` is 0 for both, and `otherSize` names at most `city/v1/manifest.json`;
   - for every chunk hash in the served `/data/transit-release.json` and in `transit/releases/retained.json`, `GET /api/city/chunks/<hash>.json` answers 200 and the body's SHA-256 is the hash;
   - `/api/admin/transit/health` (Access) answers `ready` for the served release.

   If any of this fails, stop: rerun step 3's resync, never publish over a gap.
7. Install the retargeted runner, only after steps 5 and 6:
   - The runner's Access env file needs the keys `CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET`; `new-account.env` names them `CF_NEW_ACCESS_ID` and `CF_NEW_ACCESS_SECRET`. Write a 0600 copy once, without printing it:
     ```
     (umask 077; . /data/projects/kajima/rework-private/new-account.env && printf 'CF_ACCESS_CLIENT_ID=%s\nCF_ACCESS_CLIENT_SECRET=%s\n' "$CF_NEW_ACCESS_ID" "$CF_NEW_ACCESS_SECRET" > /data/projects/kajima/rework-private/kajima-access.env)
     ```
   - `python3 scripts/install-transit-maintenance.py --access-env /data/projects/kajima/rework-private/kajima-access.env --account-id <new>` (dry run: check the units and the effective `config.json` it prints, with `"cfBinary": "cfa"`, the default of `--cf-binary`). Every R2 put to `kajima-maps` and the join gate's recordings reads then run `cfa`, with no wrapper, no token and no `CLOUDFLARE_*` variable;
   - the same with `--enable`: units `kajima-transit-maintenance.*`, their own state directory `~/.local/state/kajima-transit-maintenance`, check-only. It refuses unless `cfa auth whoami` lists exactly `<new>`, and unless systemd confirms the old timer and service are off (step 1). It also refuses a state directory overlapping the old runner's, and a config that names the old deployment. Each publishing run repeats the `cfa auth whoami` check before its first R2 call and stops with `cf-account-mismatch` otherwise;
   - one run without `--publish`: `systemctl --user start kajima-transit-maintenance.service`, then read `last-run.json`;
   - then `--enable --publish`. Each publish keeps the twin's checkpoint receipt in `runs/<id>/checkpoint.json`.
8. **Owner:**
   - remove the `zagreb.aningfilm.hr` custom domain from the old Worker;
   - add a single redirect rule on the `aningfilm.hr` zone: `zagreb.aningfilm.hr/*` → `https://kajima.924732.xyz/${1}`, 301, path and query kept.
   
   Then check that `/d/#layer=kultura` lands on `/#layer=kultura`, `/hitno` on `/`, and `/statistika/` on `/statistika/`.
9. **Follow-up commit** (`LEGACY_ORIGIN` is already cleared in step 5):
   - move `docs/statistics-recovery-2026-11.md`, `docs/recovery-operations.md`, `docs/rework-2026-12.md` and `docs/rework-2026-12-plan/` to `docs/history/`, with index lines;
   - update `docs/maintenance/transit-maintenance.md` for the new runner;
   - point the qualification seal at the unpacked v2 mirror.

## After cutover

**Observation:** 72 h of `scripts/free-plan-usage.mjs` with real traffic, run as in T0 step 8 (`$W bash -c 'node scripts/free-plan-usage.mjs --env "$CF_NEW_ENV_FILE" --since <day>'`). Above 60% of any limit, apply the next valve from `docs/free-plan-budget.md`; above 80%, act the same day.

**Rollback window, 7 days.** The old Worker keeps running its old code, with builds disconnected. Rollback takes the owner about 5 minutes:
1. re-attach the custom domain;
2. remove the redirect.

Statistics keep accruing on whichever side is live.

**Retirement, after 7 days**, and only when history, PMTiles, the `/snimka/` archive and the VM corpus are verified on the new side:
- the owner deletes the old Worker (and with it its Durable Objects);
- the old buckets are deleted later, at the owner's discretion.

**Memory and records:** close the run in `RUN.md`; update the project memory; move this plan to `docs/history/` (step 9 above).
