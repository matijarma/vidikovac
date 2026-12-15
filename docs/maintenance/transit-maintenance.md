# Transit release maintenance

**Current production:** `kajima.924732.xyz` and its timetable publisher both use `main`. `kajima-transit-maintenance.timer` runs every six hours with the isolated `cfa` Cloudflare login, a private state directory and its own managed clone. The old deployment, its publisher and the OLD-to-NEW adoption tool in `scripts/propagate-transit-release.py` are not part of production.

`scripts/transit-maintenance.py` runs from a frozen copy and never touches a working checkout. It uses the Python standard library and the existing `git`, `node`/`npm`, `cfa` and `gh` CLIs. The sections on release 0 and the gates for feed 000398 describe the historical rollout, not instructions for starting or switching today's publisher.

## Builder 4: Sarajevska tram extension

Builder 4 corrects the verified feed `000399` metadata for line 8 (Mihaljevac–Hrelić) and night tram 35, and incorporates the authored schematic extension. The source archive itself is unchanged. All motion assets, the observation timetable, departure shards and the release manifest must be rebuilt together; a route-table-only patch is not a valid release.

**Coordinated cutover:** Before builder 4 reaches `main`, pause the maintenance timer, let any active run finish and resolve any pending activation. Do not start a manual maintenance run during the version change. Land the reviewed builder and matching runner sources together, then reinstall the frozen runner from that reviewed `main` using the installation procedure below. The installer starts the timer with `--enable`, so confirm the new runner's `BUILDER_VERSION` matches `scripts/transit-builder-version.json` on `main` before enabling it.

If the frozen v3 runner reached candidate validation with builder 4, it rejects the candidate with `candidate-builder-version` and blocks that `(archive SHA-256, base tree)` in `failed.json`. Reinstalling the runner does not clear the block. With the versions matched and no other run active, use the newly installed frozen runner and the existing state directory with `--retry-failed` for one deliberate retry. This bypasses only the fingerprint block, not the build or activation gates.

A locally built candidate is not published: stage and verify all its immutable objects before activating its manifest through the existing gated publisher. Do not deploy a newly generated manifest alone.

## What one run does

0. **Resume.** If `inflight.json` records a pushed activation, the run finishes that activation first, through the same gates a fresh activation uses (step 7). It builds nothing new in that run.
1. **Decide.** Reads `https://kajima.924732.xyz/data/transit-release.json` and downloads `https://www.zet.hr/gtfs-scheduled/latest` once, with an identified User-Agent, timeouts, a 256 MiB cap and a SHA-256. A rebuild is due when:
   - no release is served;
   - the archive's SHA-256 changed;
   - the manifest's `builderVersion` differs from the installed runner (including a manifest with no builder version);
   - the served shards' `departures.validUntil` is less than 7 days away (a rolling horizon; the source calendar's reach does not count).

   `--built-at` is the archive's `Last-Modified` and `--now` is the run clock. A failed `(archive sha256, base tree)` fingerprint is not retried until either changes, or until `--retry-failed`. The base **tree** is used rather than the commit, so the revert commit of a failed activation has the same fingerprint and the failure does not repeat on it.
2. **Build and gate** in the managed clone, on the exact fetched head of `main`:
   - `npm ci` when the lock changed or `node_modules` is missing (first: the builder itself imports esbuild);
   - `node scripts/build-transit-release.mjs` (deterministic: the same archive and stamps give the same bytes and release id in any clone, `scripts/check-transit-release-determinism.mjs`);
   - the changed paths must all be generated artefacts (the `GENERATED` set and `app/public/data/lastrun/*.json`); overrides, sources, workflows and config abort the run;
   - offline checks of the manifest and of every staged object (key, size, SHA-256, motion hashes);
   - `npm run typecheck`, `npm run typecheck:tests`, `npm test`, `npm run build`. `npm test` also writes a JSON report; when a red run names at most 8 red files there, exactly those files get **one** rerun alone, on two workers, and the gate passes only if all of them pass it (a test that ran past its timeout on a loaded host passes alone, a defect fails again). No usable report, a red run without a red file, or more files: no rerun;
   - `node scripts/check-transit-joins.mjs --source <this run's archive>` and the configured acceptance command. The join gate (decision D11) sets aside reports of trips the candidate's own source archive never published (trips.txt): `source-unscheduled`, left out of every join denominator, counted and listed in its report. More than 5 % of such reports makes the hour insufficient evidence (exit 3, retried). Exit 1 needs trips the source does publish failing to join (overall below 98 %, or an adequately sampled route below 95 %), or, with a release deployed (the managed clone's HEAD carries `transit-release.json`), the candidate joining the same reports more than 0.5 percentage points worse than the deployed release's trip index.

   A missing validator or acceptance command **fails closed**. It is not counted as the candidate's failure, so the run is retried once they exist. Without `--publish` the run ends here (`candidate-ready`) and changes nothing remote.

   Gate outcomes. Every gate passes with exit 0. The two evidence gates, the join validator and the acceptance command, follow `scripts/check-transit-joins.mjs`: 1 is a demonstrated defect of the candidate (a join regression on enough current evidence, or candidate files that disagree), 2 a usage or configuration error, 3 insufficient evidence (too few, too short or too old observations, whatever little they show), 4 unavailable evidence (recordings that cannot be listed, fetched or decoded); any other exit (5 to 123) is also unavailable evidence. For every gate a timeout (124), a command that cannot run (125 to 127) or a kill by signal is the infrastructure's failure. Insufficient or unavailable evidence is retried within the run after 120 s and 240 s (inside the budget), then left to the next run. Only a demonstrated defect is the candidate's failure (`gate-<name>`) and blocks its fingerprint, and only while the gate configuration (gate list, join command, acceptance command) that demonstrated it stays the same; every other red gate ends `gate-<name>-<insufficient|unavailable|usage|infrastructure>` and blocks nothing. No gate sees build output it did not make: `app/dist` (which the Worker test pool serves as ASSETS) and local wrangler state are removed before the gates and again before the test gate. Build, staging and activation failures and reverted trees stay blocked whatever the gates.
3. **Precheck** (`--publish`). Reads `/api/city/manifest` and the readiness contract for the release served now. It must pass the activation gate's checks (all but the chunk downloads). If it does not (endpoint missing, Access denied, malformed, not ready, another release), the run stops here with `precheck-<code>` and nothing is pushed. What is served now is recorded as the rollback target: manifest SHA-256 or 404, catalogue entry, release id.
4. **Checkpoint** (`worker/routes/twin-admin.ts`, `worker/twin/checkpoint.ts`):
   - the Access-authorized runner sends `POST /api/admin/twin/checkpoint` with body `{}` before staging;
   - a successful HTTP 200 receipt must contain exactly `key`, `sha256` and `releaseId`: a dated `private/twin/checkpoints/<iso>.json.gz` key, a SHA-256, and a release id (or null for release 0);
   - the runner validates the receipt and writes `runs/<runId>/checkpoint.json`, adding `servedReleaseId` and `takenAt`. A different checkpoint release id is recorded in the log, not silently rewritten;
   - a refused/invalid/unavailable checkpoint aborts before staging or pushing. The existing admin request helper retries 429/server failures with bounded backoff and treats Access redirects/denials as errors.

   This is a dated copy of the twin's state, not the retired two-object recovery export/step/verify protocol. The twin does not automatically read the checkpoint back. A valid receipt is not a claim that twin-and-metrics recovery copies were restored and verified; historical recovery records stay historical.
5. **Stage R2**:
   - every distinct chunk goes to `city/v1/chunks/<sha256>.json` once (partitions with identical bytes share one object; the manifest keeps every part reference) and the manifest to `transit/releases/manifests/<releaseId>.json`; an existing object must already have the same bytes, and every write is read back and hashed;
   - then `transit/releases/retained.json` is updated to hold release 0, every release of the last 30 days, the latest 3, the served release and the candidate. Nothing remote is deleted.

   The registry rules:
   - `cf r2 objects get <key> --bucket-name <bucket>` (cf 1.0.0-beta.28) writes the body to stdout; the runner writes it to the run's private destination and logs its size and SHA-256. A get counts as **absent** only on an explicit object-level "not found" (cf exits 1 with `APIError [10007] The specified key does not exist. 404 Not Found`), "NoSuchKey" or "does not exist" with nothing bucket-, auth- or server-like in the output. Every other error aborts. The registry holds each release's distinct chunk hashes.
   - An absent registry is **bootstrapped** only when no coherent release is known: none is served and `last-good.json` does not exist. Release 0 is then derived from the legacy catalogue ZET entry (`city/v1/manifest.json`, each chunk verified) as `legacy-<16 hex>`. Those reads also prove the bucket answers.
   - Once a release is known, an absent registry aborts (`retained-missing`), and so does a registry without release 0 (`release0-missing`). An undecodable registry aborts (`retained-unreadable`). Release 0 is always carried.
6. **Push**: re-fetches `main` (aborting if a human moved it) and commits only the allowlisted files as `Vidikovac transit maintenance`. It then writes `inflight.json` (state `pushing`) and runs `git push origin HEAD:refs/heads/main` (no force, no `--no-verify`; the fresh managed clone has no hooks of its own, so only hooks the user's global git configuration names would run). A rejected push that did not reach `main` ends `failed` (`push-rejected`) and clears `inflight.json`.
7. **Activation gate**, which also verifies a rollback and is used on resume:
   - **Build.** The commit's `Workers Builds: kajima` check is polled for up to 20 minutes, and the latest attempt counts. Results are distinct:
     - `success`;
     - `failure`: `failure`, `timed_out` or `startup_failure`;
     - `pending`: the latest run has not completed;
     - `unknown`: a `gh` error, no such check, an unparsable answer, or any other conclusion such as `cancelled`.

     Only `failure` is a confirmed failure.
   - **Served.** Each poll (every 20 s, up to 10 minutes after the build succeeded) checks, in order:
     1. the static manifest's bytes (SHA-256), or 404 when nothing was served before;
     2. the `/api/city/manifest` `zet-schedule` entry (`releaseId`, `status`, chunks);
     3. the readiness contract;
     4. every `/api/city/chunks/<hash>.json` (hash and size).

     The first full match passes. A *definitive contradiction* (other manifest bytes, another catalogue entry, readiness naming another release or proving a capability wrong on one version, a wrong or missing chunk) counts only after the **300 s Durable Object deferral** measured from the build's success. It must also be seen 3 polls in a row. Transport errors, 5xx/429, a missing (404), denied or malformed readiness answer, **converging** component versions and anything the readiness answer names as `unknown` are *unknown*: they never pass and never count towards a revert.
   - All checks pass: `published`. `last-good.json` is written and `inflight.json` removed.
   - Confirmed failure (failed build, or a confirmed contradiction): the fingerprint is blocked and the run **reverts its own commit**, only while that commit is still the head of `main`. It pushes the revert (state `reverting`, written first), blocks the revert head's tree too, then verifies the *previous* release through the same gate (`reverted`). A revert whose build fails, or that does not restore the previous release, ends `manual-recovery-required`. A revert push that fails while `main` is still ours is retried next run.
   - Unknown or pending: `activation-pending` or `revert-pending`. `inflight.json` stays and the next run resumes it. Nothing is declared published, failed or reverted on unknown evidence. After 24 hours pending, `manual-recovery-required` (`pending-expired`), still without reverting; that limit applies to every pending exit, including a resume that ends in an error, a crash or SIGTERM.

With `--publish`, a bounded status (`phase`, timestamps, `active`, `candidate`, `reason`, `commit`, `inflight` state, `outcome`, error codes; no messages, no secrets) is written to the private R2 key `transit/maintenance/status.json` at each phase. The upload is a best-effort heartbeat: at most 15 s, skipped when the run budget is nearly spent and on the way out of a SIGTERM; a failed upload is only logged. It is synchronous, not a background upload. Every result is also written locally.

## Readiness contract (served by the Worker)

`GET https://kajima.924732.xyz/api/admin/transit/health`, behind Cloudflare Access (`worker/routes/transit-health.ts`). The runner sends the service-token headers `CF-Access-Client-Id` and `CF-Access-Client-Secret` to that origin only, with `Accept: application/json` and `Cache-Control: no-cache`, and never follows a redirect (a 3xx, 401 or 403 is `readiness-access-denied`). The only reader is `readiness_verdict` in the runner, with names in `READINESS_*`; the Worker's names are in the same-named constants of `transit-health.ts`. Change both together.

The same response still carries `deployment` and `collector` first, exactly as before Wave 2, for the soak monitor and `/stats`; its status is still 200 when `deployment.state` is `ready` and 503 (with `retry-after: 5`) otherwise. For `/stats` it also carries `learning`: the Twin's learning epoch `{epoch, method, activatedAt, checkpointAtMs?}` (milliseconds; `TwinDO.learningBaseline()`, Wave 2.1) or `null` while the Twin learns as it always has; when the Twin cannot say, `learning` is absent and `learningError` names why (`runtime-api-updating` until that RPC is deployed). The runner ignores all of these and reads only:

```json
{
  "schema": 1,
  "ready": true,
  "unknown": [],
  "components": {
    "front":     { "version": "<worker version id>", "releaseId": "<transit release id or null>", "mode": "release" },
    "twin":      { "version": "…", "releaseId": "…", "mode": "release" },
    "metrics":   { "version": "…", "releaseId": "…" },
    "catalogue": { "version": "…", "releaseId": "…", "mode": "release" }
  },
  "capabilities": {
    "transit-release": { "ok": true, "releaseId": "…" },
    "catalogue":       { "ok": true, "releaseId": "…" },
    "departures":      { "ok": true, "releaseId": "…" },
    "twin":            { "ok": true, "releaseId": "…" },
    "metrics":         { "ok": true, "releaseId": "…" }
  }
}
```

What the Worker puts there:
- `version` is the deployment id carried by the very observation the component's release identity comes from: the front Worker's `CF_VERSION_METADATA`, TwinDO's and CatalogueDO's `transitIdentity`, MetricsDO's `runtimeIdentity`. It is `null` when that observation failed; the runner reads that as converging (unknown).
- `releaseId` is the transit release that runtime serves from its own deployment's assets (`worker/city/transit-release.ts`): `null` with no release deployed (release 0) and for an unreadable one, which then also carries `mode: "invalid"` and an `error`. TwinDO reports `null` (`twin-loaded-other-release`) when the index or network it loaded states another feed or graph. MetricsDO consumes no transit data, so its `releaseId` is the front's; equal versions make that its own.
- `transit-release` is not ok on an unreadable release. `catalogue` is ok when the served catalogue's ZET entry is live and names the release, and CatalogueDO serves the same one. `departures` is ok inside the release's departure window with all 32 shards stored at their declared size and one of them passing the departures route's own check. `twin` is ok when TwinDO serves the front's release and loaded nothing else. `metrics` is ok when MetricsDO runs the deployment's code.
- Unknown is not wrong. A check that could not observe what it checks (an R2 head, get or read that throws, a stored catalogue that cannot be read, the deployment's own assets failing to load or their body failing mid-stream (`transit-release-body-unreadable`, not remembered; bytes that were read and do not decode stay a remembered invalid release; while the front's release cannot be read, the front and MetricsDO, whose release is the front's, show a null version and every capability that depends on it is unknown), a Durable Object identity call that fails or reads its assets transiently, MetricsDO on another version or not answering) is `{"ok": false, "unknown": true, "reason": …}` and is named in the top-level `unknown` list. Only what was observed and found wrong is a plain `{"ok": false}`: a shard missing from the store or of the wrong size, a probe shard that is not the release's, another release served, an unreadable manifest.
- `ready` is `deployment.state === "ready"`, one version across the components and every capability ok. With no release deployed every identity is `null` and the contract is ready whenever the deployment is, so the first release can be prechecked.
- `test/fixtures/transit-readiness-contract.json` holds the Worker's actual contract in twelve scenarios with the verdict the runner must reach; both test suites pin it.

How the runner reads it:
- The JSON must be well-formed. `schema` must be the integer `1` and `ready` a boolean. All four components and all five essential capabilities must be present. `version` must match `[A-Za-z0-9._:-]{1,128}` or be `null`, and `releaseId` must be a release id or `null`. Extra keys are ignored. Anything else is *malformed* (unknown). A Worker that serves only `deployment` and `collector` is malformed too, so it can never pass.
- A non-empty `unknown` list, or `unknown: true` on any capability: *unknown*, before anything else; never a contradiction.
- A `null` version, or versions that are not all equal: *converging*, meaning the deploy has not reached every Durable Object (unknown).
- Equal versions, but any component or essential capability names another release than expected: *other-release* (a contradiction).
- Equal versions and the expected release, but `ready !== true` or a capability has `ok !== true`: *not-ready* (a contradiction).
- Otherwise it is *ready*. A missing endpoint can never pass.

A 503 (deployment not ready) is unknown for the runner, like any 5xx, so a fault of the deployment itself never triggers a revert; it stays pending and, after 24 hours, needs a human.

## Time budget

| What | Limit |
| --- | --- |
| unit `TimeoutStartSec` | 90 min (`KillMode=mixed`, SIGTERM to the runner, `TimeoutStopSec=120s`) |
| whole run (`RUN_BUDGET`) | 84 min; every command, request and wait is clipped to what is left |
| kept free before the push (`POST_PUSH_RESERVE`) | 36 min = build wait 20 + gate 10 + revert 6 |
| kept free during activation (`REVERT_RESERVE`) | 6 min: fetch, revert and push of our own commit |
| build check wait / poll | 20 min / 30 s |
| gate after a successful build | 10 min, 20 s polls, 300 s deferral, 3 confirmations |
| SIGTERM handling (`TERM_GRACE`) | under 60 s: durable local state only |

With `--publish`, clone, build and gates get what remains before the reserve: about 48 minutes. A step that would run past it is stopped (`budget-exhausted`, `failed`, nothing pushed, not blamed on the candidate). Measure a check-mode run first: it should finish well within 45 minutes. A revert always has its reserve. When its own build wait or gate cannot finish in the same run, it ends `revert-pending` and the next run verifies it.

**SIGTERM** (`systemctl stop`, or the unit timeout) raises inside the runner:
- before the push, the run ends `failed` / `interrupted`;
- after it, `inflight.json` already holds the state written ahead of the last remote step (`pushing`, `activating`, `revert-due`, `reverting`) and the run ends pending.

Either way, local `status.json`, `result.json` and `last-run.json` are written before the exit.

## State directory

Use a dedicated NEW state directory under `~/.local/state/` (mode 0700), owned by the maintenance user and outside any Git checkout. Private state files are mode 0600 unless noted below.

| Path | Purpose |
| --- | --- |
| `lock` | `flock`: one run per host; the registry is read-modify-written under it |
| `repo/` | managed clone; `repo/.git/vidikovac-transit-maintenance.json` marks it. A clone without the marker is refused, never deleted |
| `clone-staging/` | a clone in progress, renamed to `repo/` only once complete and marked. A leftover from an interrupted clone is removed only when it is our private directory holding `vidikovac-transit-maintenance-staging.json`; anything else there is refused (`clone-staging-unmanaged`) |
| `lib/<sha256>/transit-maintenance.py` | frozen runner the unit executes (written by the installer) |
| `config.json` | `{"acceptanceCommand": ["node", "scripts/check-artefacts.mjs", "--offline"]}`, written by the installer when absent (`ACCEPTANCE_COMMAND`); an existing file is never rewritten; first word `npm` or `node`, no shell |
| `runs/<runId>/` | `run.log`, `cmd-NNN-*.log`, `result.json`; the last 20 are kept |
| `status.json`, `last-run.json`, `last-good.json` | latest status, result and verified release |
| `failed.json` | blocked `(archive, tree)` fingerprints with their error codes; a gate failure also records the gate configuration (`gates`) it holds for |
| `inflight.json` | schema 2: a pushed activation, its state (`pushing`, `activating`, `revert-due`, `reverting`, `manual`), the commit, base, revert commit, fingerprint, and what the gate must see for the candidate and for the rollback target |
| `runs/<runId>/checkpoint.json` | strict twin checkpoint receipt plus the served release id and local capture time |

Legacy `snapshots/` records may remain from the retired publisher protocol; the current runner does not use them as checkpoint receipts.

The Access service token is read from `--access-env` (default `~/projects/cloudflare.env`, keys `CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET`). The file must be a regular file (not a symlink) owned by the user, with no group or world bits (0600). It is read only on the publish path, its values go only into HTTP headers to the app origin, and they are redacted from every log. Commands get an allowlisted environment (`PATH`, `HOME`, locale, XDG dirs); `GH_TOKEN`, `CLOUDFLARE_API_TOKEN`, `CF_ACCESS_*` and every other variable are not forwarded.

## Installation (from the repository root, as the maintenance user)

With the NEW account verified, set `STATE`, `ACCESS_ENV`, `ACCOUNT_ID` and `RELEASE_LOCK` to the private state directory, mode-0600 Access env file, NEW account ID and shared release lock respectively. Run the installer dry run first:

```sh
python3 scripts/install-transit-maintenance.py --state-dir "$STATE" \
  --access-env "$ACCESS_ENV" --account-id "$ACCOUNT_ID" --cf-binary cfa \
  --release-branch main --release-lock "$RELEASE_LOCK" --publish
```

Only one publisher may run. Before adding `--enable`, verify the served release and that the Worker builds from `main`. Do not reuse state from the retired target or change branch in an existing `config.json`; drain the old instance and use a fresh private state directory for a changed target. A manual run without `--publish` should report `up-to-date` or `candidate-ready` without remote writes.

`--enable` first checks the configuration and runs `systemd-analyze --user verify`. It installs a frozen runner in `lib/<sha256>/` and the `kajima-transit-maintenance.{service,timer}` user units, then reloads systemd and enables the timer. Without `--publish` the service only checks and builds. To update the runner with the same target, re-run the installer from reviewed `main`: a new digest gets a new `lib/` directory.

## Release 0 and the first activation

Without `app/public/data/transit-release.json` the Worker serves the stored catalogue exactly as before; its ZET entry is release 0. CatalogueDO keeps refreshing every other city source but no longer imports ZET's timetable, in any state, so release 0 stays byte for byte what it was at deployment, and that is what a revert of the first release must find again. It is not aged by fetch time either (`ageManifest`), only by its departure window: its shards were cut for fourteen days from the last import before deployment, after which ZET boards read `down` until a release is activated. Deploy the Wave 2 Worker shortly before the first activation, not weeks ahead of it.

## The gate on feed 000398

On a 000398 candidate (27 November 2026) the production gate `npm test` first failed 16 tests in 15 files; it now passes (7,851 tests in 404 files in a clean clone). Two kinds of failure, both resolved in the tests, none in the data:

- **Tests that read `app/public/data` as if it were frozen at feed 000396** (strike-day replays, a September last-tram file) now read pinned copies in `test/fixtures/feed-000396` (README there: source archive, sizes, how they rebuild byte for byte). A count that is a fact about one feed (stop names, matched dwell platforms) became a property plus a pin per reviewed feed, and the street index tolerates a few stops a newer feed retired. One was a bug of the test: `gtfs-expect` read 07:02 at the winter offset after 28 March 2027.
- **Network measurements that really changed in 000398** were checked against both GTFS archives. Today's builder rebuilds every 000396 network, schema and expectation artefact byte for byte, so every difference comes from the source: 000398 runs 109 of 000396's 141 tram shapes (108 with identical points), and the 32 that left were run only on 3 and 4 October 2026 (services `0_31`, `0_32`, a weekend diversion). With them go 49 rail edges (412 to 363), 32 tram patterns (141 to 109), the Botanički vrt to Zrinjevac hops of lines 6 and 9 and five undrawn terminus loops (18 to 13); shape `3_3` became a valid polyline, so no tram path is synthetic; `stops.txt` moves platform 236_1 at Kvaternikov trg 97.7 m. `test/fixtures/reviewed-feeds.ts` lists the reviewed feeds (000396, 000398): each such test keeps its properties on every feed and checks its exact numbers on a reviewed one, so a newer feed is held to the properties and not failed for being newer.

## Outcomes

| Outcome | Exit | Meaning |
| --- | --- | --- |
| `up-to-date` | 0 | the served release is current |
| `candidate-ready` | 0 | check mode: built and every gate passed |
| `published` | 0 | pushed, built by Workers Builds and verified through the full gate (manifest, catalogue, readiness, chunks) |
| `blocked-failed-candidate` | 0 | this archive on this tree failed before |
| `failed` | 1 | nothing reached `main` from this run (stopped before the push, push rejected, or an interrupted push that never landed) |
| `reverted` | 1 | a confirmed activation failure; the bot's own commit was reverted and the previous release verified through the full gate |
| `manual-recovery-required` | 2 | `main` moved past the bot's commit, the revert failed or did not restore the previous release, pending for over 24 h, or an unreadable `inflight.json` |
| `activation-pending` | 3 | pushed; the build or gate was unknown or still converging (or the run was interrupted). The next `--publish` run resumes |
| `revert-pending` | 3 | revert due or pushed but not yet verified. The next `--publish` run resumes |
| (locked) | 75 | another run holds the lock |

A check-mode run that finds `inflight.json` reports the pending outcome (`inflight-needs-publish-run`) and touches nothing.

Manual recovery: read `runs/<runId>/run.log` and `inflight.json`, restore `main` by hand if needed, then delete `inflight.json`. `--retry-failed` deliberately retries a blocked fingerprint once.

## Tests

```sh
python3 -m unittest discover -s test/maintenance
```

Fake command and HTTP adapters stand in for git, node, npm, cf, gh, the app (manifest, catalogue, chunks, readiness), ZET and the twin checkpoint API, on a fake clock. SIGTERM is delivered for real to the test process. No test touches the network, systemd or a real repository. Covered failure paths:
- **Post-push faults:** transport errors, 5xx, 429 and hangs on every post-push endpoint; unknown, absent, pending and cancelled checks (no early revert); a crash after the push.
- **Resume:** a pending activation resumed through the full gate, and a resumed one that proves bad; kills before and after the push landed; SIGTERM while waiting for the build and before the push; pending expiry.
- **Reverts:** a repeat on the actual revert head stays blocked; a concurrent human head during activation and during the revert; a failed revert push, a pending revert build, a failed revert build, and a revert that does not restore the previous release.
- **Precheck and checkpoint:** readiness missing, denied, malformed or not ready; the Worker's real document (deployment and collector beside the contract); a deployment-only document; an unreachable component; strict checkpoint key/hash/release receipts; abort before staging on checkpoint failure; no use of the retired recovery API.
- **R2:** registry read errors that are not absence; an absent registry with a known release; a registry without release 0.
- **Push, clone and budget:** non-fast-forward push; interrupted and foreign clone staging; pre-push budget exhaustion; revert inside the reserve after slow gates; the unit timeout against the runner's budget; the install before the builder.
- **Rehearsal target:** the full flow against local targets only, replaced gates, the injected crash before and after the push and the resume, and every config that could reach production refused.
- **Review fixes:** the installed cf CLI's own metadata and the real binary in its `--local` mode (empty HOME, no credentials) through the R2 adapter; the Worker's readiness contract in every pinned scenario through the verdict and a full publish (transient stays pending and publishes once clear, a missing or corrupt shard reverts); the dated checkpoint before staging and its strict receipt; unavailable, insufficient and demonstrated join evidence, gate-configuration scoped blocks; shared shard objects through staging and retention; the 24 h limit on exceptional resumes; fsync of every private write and its directory.
- **Installer:** preflight writes nothing; units are verified before any unit is written.

## Rehearsal (local, against `wrangler dev`)

`--rehearsal CONFIG.json` runs the same code against a local stand-in for production. The config (schema 1, unknown keys refused) names:

| Key | Production | Rehearsal |
| --- | --- | --- |
| `app` | `https://kajima.924732.xyz` | `http://127.0.0.1:<port>` only |
| `origin` | the GitHub repository | the absolute path of a local bare repository only |
| `sourceUrl` | ZET's archive | a local http URL only |
| `buildCheck` | `gh api …/check-runs` | any argv with `{sha}` printing the same JSON, never `gh` |
| `r2Get`, `r2Put` | `cf r2 objects …` | argv with `--local`, `{key}`, `{file}` (`{bucket}` optional), never `cf` or `--remote` |
| `accessEnv` | the Access service token | a 0600 file with the local Worker's `E2E_ADMIN_BYPASS` (honoured only under `APP_ENV=test`) |
| `gates`, `joinCommand`, `install` | as above | optional replacements (`npm`/`node` only; the join command must still be `node scripts/check-transit-joins.mjs …`) |
| `fault` | none | optional `crash-before-push` or `crash-after-push`: SIGKILL at that point, nothing else written |

`scripts/transit-maintenance-rehearsal.py --dir DIR setup …` builds the stand-in in a private directory: a bare clone of HEAD whose post-receive hook builds and serves every push to `main` with `wrangler dev --local --port 8851 --inspector-port 8852 --persist-to DIR/persist` (wrangler runs `npm run build` first) and records the result where the injected build check reads it; release 0 (the preserved catalogue manifest and its ZET chunks) seeded into the local R2; the archive served with its real `Last-Modified`; a fresh random admin bypass. `… scenario NAME` resets that "production" to release 0, runs the runner in a fresh state directory and records what the local app serves. Scenarios: `candidate-ready`, `publish`, `failed-build` (the stand-in reports the candidate's build as failed and deploys nothing), `contradiction` (a shard of the candidate is deleted from R2 right after its deploy), `crash-before-push`, `crash-after-push`.

What a rehearsal does not show: Workers Builds' real latency and check naming, the Durable Objects' deferred code update (all local objects restart together, so the 300 s deferral only delays contradictions), Cloudflare Access, `cf` and `gh` authentication, branch protection, and production's last hour of recordings (the join gate reads a recorded hour). It runs reduced gates (typecheck, focused release tests, build) because the shared host runs the full suite once per lane. A local checkpoint exercise does not reproduce the retired snapshot export/restore verification protocol.

## Contracts not exercised by the tests

These are assumptions to confirm on the VM before enabling `--publish`:

- The `cf` R2 contract is tested offline against the installed CLI (metadata and its `--local` mode). What remains untested is the production account: that the remote API answers a missing key the same way (`APIError [10007]`), and that bucket, auth and server errors print nothing the not-found pattern accepts.
- `cf` and `gh` authenticate from their own config under `HOME`/XDG. `CLOUDFLARE_API_TOKEN` and `GH_TOKEN` are not forwarded to them.
- The current dated twin checkpoint completes within the pre-push budget. Historical W0 snapshot export/verification timings describe the retired protocol and are not evidence for this endpoint's production latency.
- `git push` authenticates through `gh auth git-credential`, and the bot identity may push to `main` (branch protection, signed-commit rules).
- `gh api repos/matijarma/vidikovac/commits/<sha>/check-runs` reports a run named exactly `Workers Builds: kajima` within about 20 minutes, and its deploy reaches the static manifest and catalogue (60 s cache) well inside the gate's 10 minutes.
- `scripts/check-transit-joins.mjs` exits 0 when joins are valid, run with no arguments from the clone root after the build; it then reads the last hour of recordings from R2 through `cf` (the rehearsal uses `--frames` and `--now` instead).

## Observation release builder (version 2)

`scripts/transit-builder-version.json` and the frozen runner's `BUILDER_VERSION`
are changed together whenever builder behavior changes. The version enters the
release identity and rebuild decision even when the source ZIP and horizon are
unchanged. Reinstall the reviewed frozen runner when updating this version.

The builder runs canonical crossings immediately after the network, refuses
all crossing-generation problems and graph mismatches, and builds the observation
timetable from the same pinned ZIP. It also emits the current boarding tail in
ZET departure shards. The manifest binds five assets: network, trips, expectation,
crossings and observation timetable. The Worker verifies every declared digest,
the crossing graph, and the timetable source hash before starting collection.
Older manifests remain readable for rollback but cannot enable collection.

All five assets are retained in the release staging directory (`artefacts.json`)
and uploaded/read back under `transit/releases/artefacts/<releaseId>/`. Their
paths, sizes and hashes are checked before any upload. Keep this prefix for at
least thirty days and the latest three releases, alongside the manifests and
shards; the runner does not delete it.
