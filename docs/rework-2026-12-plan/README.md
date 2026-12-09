# Kaj ima? rework, December 2026: execution plan

> **Owner update, 9 December:** [early-launch coexistence](launch-coexistence.md) supersedes fixed T0/TC dates and the shutdown/main-promotion sequence below. Launch, recovery and continuing rework retain separate authorities; use their private ledgers for actual state. Do not replay old T0 automation against a live branch.

> **For agentic workers:** the orchestrator runs this plan lane by lane: one agent per lane in its own worktree, the lane's named gate as its gate, the orchestrator's integrated gate per wave (see "Execution model" below). Lane agents follow their lane file task by task; steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Kaj ima? as a free, open, installable web app at `/`. It has no screens, codes or sessions, runs on Cloudflare Workers Free on a new account, is offered by Matija Radeljak personally, and keeps measuring `/statistika`.

**Architecture:**
- The Worker is a thin edge-cached router that never parses a body.
- All computation runs in six Durable Objects (about 30 s of CPU per call on Free): Twin, History, Metrics, Feed, Catalogue, City.
- Their storage is rebuilt so that, with nobody watching, a day costs about 20% of the free 100,000 rows written. State is held in memory; frames, checkpoints and exports go to R2 in batches; counters are flushed hourly.

**Tech stack:** TypeScript, Cloudflare Workers with Durable Objects (SQLite), R2 and the rate-limit binding; Vite, MapLibre and PMTiles; Vitest (unit, workers and accept projects); Playwright; Python for the release runner.

**Spec:** [../rework-2026-12.md](../rework-2026-12.md). Read it first; this plan argues from it.

## Files

| File | Wave | Lanes |
|---|---|---|
| [W0.md](W0.md) | W0, D0 to D1 (6 to 7 Dec) | L0 Seams; the spike lane (tasks in [spikes.md](spikes.md)); owner checklist A |
| [W1.md](W1.md) | W1, D1 to D3 | L1 Server removal, L2 App at `/`, L3 Client deletions, L4 Docs move, L5 Twin persistence and recorder, L6 History redesign |
| [W2.md](W2.md) | W2, D3 to D5 | L7 Thin Worker and CityDO, L8 FeedDO with KV/AI/HAK/prekidi out, L9 Metrics and `/stats`, L10 PWA, L11 Pages, copy, identity, `/prijava` |
| [W3.md](W3.md) | W3, D5 to D7 | L12 i18n sweep, L13 Budget integration, L14 Visual and e2e verification |
| [W4.md](W4.md) | W4, D7 to D9 | L15 Runner retarget and migration tooling |
| [cutover.md](cutover.md) | T0 = 13 Dec, TC about 15 to 16 Dec | Parallel run, cutover, observation, rollback, retirement |
| [spikes.md](spikes.md) | W0, plus S9 in W6 | S0 to S9 on the new Free account |
| [W6.md](W6.md) | After cutover | L16 Cloudflare-native release build (only if S9 passes) |

## Global constraints

**Where work happens:**
- Integration clone: `/data/projects/kajima/rework`, branch `rework/2026-12` (no upstream; never push to `main` before cutover).
- Lanes: worktrees at `/data/projects/kajima/rework-lanes/<lane>` on `lane/<id>`.
- Private ledger, tools and research: `/data/projects/kajima/rework-private/` (`RUN.md`, `research/`, `tools/`).

**Never touch:**
- `/data/projects/kajima/working-deployed`, `recovery-worktrees/` and `recovery-private/`;
- the VM timers `kajima-seal` and `vidikovac-transit-maintenance`;
- the old Cloudflare account. Only GETs from its R2, at T0 and TC.

**Frozen until the recovery session closes** (merged from `origin/main`, never edited here):
- `worker/city/arrival-qualifications.ts`
- `scripts/qualification/**`
- `docs/statistics-recovery-2026-11.md`
- `docs/recovery-operations.md`
- `docs/maintenance/**`
- `docs/integration/**`
- `app/public/data/**`

**Upstream and deploys:**
- Merge `origin/main` into `rework/2026-12` daily. It brings generated release data and the recovery session's commits.
- Deploy only by `git push` of the branch Cloudflare builds. Never `wrangler deploy` or `wrangler versions`. `npx wrangler deploy --dry-run --outdir .wrangler/dry` is allowed, for bundle size only.
- `rework/2026-12` is pushed for the first time at T0 ([cutover.md](cutover.md)).

**Live ZET:**
- No lane polls live ZET before T0.
- Local "live" review uses `scripts/replay-server.mjs` (L2) with `ZET_RT_URL`, which is honoured only when `APP_ENV=test`.

**Host:**
- At most 2 concurrent heavy jobs (workers pool, e2e, build) on the shared host. Wrap them in `/data/projects/kajima/rework-private/tools/gate`.
- Each lane uses a unique `E2E_PORT=187<n>0`.
- Pause heavy jobs from 03:20 to 04:30 UTC (the recovery seal) and during the 12 Dec holdout scoring.

**Copy:**
- Croatian UI copy is standard, natural Croatian, gender-neutral for things, and never uses the word "zid".
- Every new or changed Croatian string is appended to `docs/copy-hr-2026-12.md`, owned by L11, for the owner's read-through. The read-through is informational, never a gate.
- New documents: no em dash, no ellipsis character.

**Public repo:**
- Every document is intentional.
- Every Markdown file directly under `docs/` is linked from `README.md` (`test/docs/docs.test.ts`).
- Executed plans move to `docs/history/` with a line in its README.
- `review.local/` and screenshots are never committed.

**Identity:**
- Everything that names the address, operator, repository or contact reads `shared/site.json` (L0). Nothing hardcodes `zagreb.aningfilm.hr` or `kontakt@aningfilm.hr` outside the historical application documents.
- Copyright: "Matija Radeljak". Contact: `https://github.com/matijarma/vidikovac/issues`.

**Budget:**
- Every Durable Object class has a daily ceiling in `shared/free-plan-budget.ts` (L0). `test/budget/*.workers.test.ts` enforces it.
- The no-viewer baseline must stay at or below `HEADROOM = 0.6` of every Free limit.

**Visual work:**
- A UI change is done only after screenshots with live or replayed data at 360, 390, 430 and 1440 px, light and dark, `?DEV` on and off, compared against the owner's words.
- "Small, subtle" means icon-only, a 44 px hit area, no border and no new row.

## Review focus

These failure modes are implied by the spec but no single lane's tests own them. Each line names the lane that adds its test.

1. **An old link opens the right view.** A bookmarked `/d/#layer=kultura&kind=event&id=7` or a printed `/s/` QR lands on `/` with the same layer and selection; `room`, `ticket` and `label` are dropped; `layer=sigurnost` maps to `grad-sada`. Owners: L2 (unit test of the fragment mapper) and S8 (redirects keep the fragment in Chromium, WebKit and Firefox).
2. **A day when a free limit runs out.** At 00:00 UTC the twin's alarm must re-arm by itself. Until then the app shows the last vehicles as stale; it never shows an empty map as if no trams ran. Owners: L5 (watchdog test with a storage that throws on writes) and S3.
3. **First open offline, or on a slow phone network.** With no service-worker cache, the shell still renders Trg bana J. Jelačića with timetable departures once `/data/*` arrives. With a cache, it renders the last live data marked stale. Owner: L10 (`e2e/pwa.spec.ts` "offline first open" and "offline after visit").
4. **A deploy in the middle of a service day.** The twin restores its 2-minute checkpoint. Statistics coverage for the gap is honestly marked unfresh, never interpolated. Owners: L5 (cold start from checkpoint, then coverage `fresh:false` for the gap) and L6 (report shows the gap).
5. **A cache-busting query string flood.** `?x=<random>` on any public API must hit the edge cache key without the query and make no extra Durable Object call. Owner: L7 (`test/budget/router.workers.test.ts` "query noise does not reach a DO").

## Execution model

**One agent per lane** in its own worktree, created from the current `rework/2026-12` tip:
```
git -C /data/projects/kajima/rework worktree add ../rework-lanes/<lane> -b lane/<id>
```
The lane runs its own gate from its lane file. Then it reports `done:` with the commit, the gate output path and its Croatian strings.

**Integration:**
- The orchestrator merges finished lanes into `rework/2026-12` in the file-ownership order below, then runs the integrated gate G-INT ([W3.md](W3.md)) once per wave.
- A red goes to one fixer agent, with the failing row named.
- Reviews only where a lane file says so, one pass.

**Models:**
- Opus at the effort each lane file names.
- Fable at most 2 at a time, only for the L5+L6 storage review.
- Codex (`codex exec -m gpt-6.2-sol -c model_reasoning_effort=high`) at most 2 processes, as builder (L4, L12) or cross-provider reviewer (L1, L7, L15).

**Caps:** 10 Claude agents in total. Peaks: W1 runs 6 Opus plus the orchestrator plus 1 to 2 Codex; W2 runs up to 8 Opus plus 1 Fable plus 1 Codex.

**Decisions:** the orchestrator decides operational numbers itself and records the reason in `RUN.md`. Ask the owner only about vision, licence or contract reversals, never about infrastructure plumbing or page contacts. Never wait on the owner.

**File ownership** (serialised merge order for shared files):

| File | Order |
|---|---|
| `wrangler.jsonc` | L0, L1, L8 |
| `worker/env.ts` | L1, L8 |
| `worker/index.ts` | L1, L7 |
| `worker/routes/admin.ts` | L1, L5 |
| `app/src/experience/chrome.ts` | L2, L10 |
| `vite.config.ts` | L3, L10, L11 |
| `app/src/i18n/{hr,en}.json` | L2 and L3 in their own namespaces; L12 last |

DO lanes expose a `fetch()` for their own paths; L7 owns only the routing table.

**Ledger:**
- `rework-private/RUN.md` has one row per lane: wave, ID, size, status, start, end, commit.
- Append-only event lines: `start:`, `done:`, `merged:`, `red:`, `fixed:`, `pushed:`, `observed:`.
- A `/reportnow` table is derived from it.
