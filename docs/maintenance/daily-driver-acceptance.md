# Daily-driver first-pass acceptance

Implementation of the approved 14 December 2026 D1–D6 direction, based on `d52ca825a6b209f378e3efece318c7d19f0de26f`. The user subsequently authorized a push to `main` after verification. The publisher and operator configuration were not changed; no production transit collector was started.

## Evidence boundaries

Static call-path evidence, automated regressions, inspected browser renders and physical-device checks are different evidence. Simulated invalid CAP documents and frozen weather observations do not establish a current upstream incident. Headless Chromium does not certify Android task dismissal or iOS keyboard/gesture behavior.

Ignored local logs, screenshots and execution decisions are retained under `.superpowers/sdd/implement-the-approved-kaj-bubbly-hearth/` and `.wrangler/`. README contains two inspected current viewport captures, explicitly labelled as replay data.

## Integrated verification

- App/Worker typecheck: **PASS**.
- All four test-type programs: **PASS, 0 errors**. A discovered core-to-DOM type dependency was repaired by keeping shared location interfaces in core contracts.
- Final release `npm test -- --maxWorkers=4`: **6,922 passed, 5 skipped; 426 files passed, 2 skipped** (376.88 seconds). App/Worker types, all four test-type programs and the production build were rerun successfully on the release tree.
- Production build: **PASS**; the existing large MapLibre chunk advisory remains.
- Independent whole-diff review found three Important product gaps and unused Sada polling, regraded Important for the free-plan/quiet-client objective. One regression-backed fix wave addressed all four; scoped review approved it with no remaining Critical/Important/Minor findings in that delta.
- Navigation/location actual-app regression run after the fix wave: **18 passed**, including skip-link recovery, paused evidence ageing and device evidence disclosure. Earlier integrated navigation/location/companion/adapter runs also passed; those counts overlap and are not summed.
- Broad targeted browser pass: **43 passed, 4 failed, 1 skipped**. Four failures were remaining old implicit-place expectations in lightweight/PWA tests. They were corrected using explicit fixed-stop fixtures or none-mode unavailable-source assertions, retaining positive boarding/offline checks.
- Fresh PWA/lightweight rerun: **8 passed**, including the manual-update test (the local build waits for an explicit update click).
- Real map transfer through local HTTP: **473,075 received tile bytes at both 390px and 1440px**, four actual tile responses each, below the 1.5MB gate. The local gateway relays only allowlisted immutable public map tiles through the credential/header-stripping helper; application APIs remain on the local Worker with a closed-loopback ZET upstream. This is not an empty/404 map substituted for a transfer test.
- Rendered isolation gate: **4 passed** (tram 6 and bus 150, 390px and 1440px), using real basemap tiles and BAJS fixtures. Inspected before/after captures show unrelated city/POI clutter suppressed, the reference marker retained, and city presentation restored. Theme rebuild, fresh data, schematic round-trip and unchanged bike/location preferences are asserted. The desktop fixture explicitly frames the route against its settled detail-column geometry before measuring visibility.
- Complete configured Chromium/mobile browser suite: **254 passed, 88 skipped, zero failures** (12.0 minutes). The 88 skips are existing opt-in statistics screenshot matrices (`SV_LOCAL_SCREENS_DIR`, `SV_SCREENS_DIR`, `SV_TODAY_SCREENS_DIR`, `SV_USAGE_SCREENS_DIR`), not skipped daily-driver assertions. The previous run's sole failure was a pre-existing archive test race: pause freezes the clock and URL synchronously, while the plate paints on the next frame. The test now waits for the plate to match that frozen instant before the unchanged stability/status/scrubber checks. Archive production behavior was not changed. The corrected case also passed **5/5 repeated runs**.

## Finding coverage

| ID | Original evidence | Implemented verification |
|---|---|---|
| B1 | Dead highlights controls, code trace | Removed active UI/wiring; store history retained; unit and rendered Još checks |
| B2 | Prior mixed-response reproduction | Resource-scoped SW regressions, old-worker compatibility, real SW offline/recovery path |
| B3 | Silent thirteenth save | Explicit result status, duplicate/limit tests, localized toast/polite feedback |
| B4 / R1 | Separate refresh lifecycle / hidden polling | Effective pause, abort generations, per-resource retries, visibility/return and zero-request render-clock tests |
| B5 / B6 | Renderer-owned/frozen arrival evidence | Current-feed evidence, occurrence-aware map/schema/map-free parity, paused renderer regressions |
| B7 | Multi-module venue/detail mismatch | Common programme joins and original module identity; parser/renderer and city browser paths |
| B8 | Immortal pollutant HTML/error | Observation-keyed data cache, TTL/retry/locale/pause tests; no invented observation timestamp |
| B9 | Permanent lagano route loading | Generated data-only route index; ordered tram/bus → stop-board browser journey, no geometry/fonts/canvas |
| B10 | Conditional invalid CAP acceptance | Real XML structural rejection, valid no-Zagreb empty case, last-good/down/recovery tests |
| B11 | Frozen observations promoted live | Shared observation-age policy, cache/restart/expiry and rendered freshness tests |
| B12 | User-reported click-log Back | Baseline reproduced three peer entries; reducer, actual browser/app hierarchy, root guard, direct links, bfcache, skip-link and transient regressions |
| B13 | User report plus missing isolation path | Baseline BAJS clutter reproduced on tram/bus; real-layer tests plus four inspected real-tile browser scenarios cover visibility/style/data/renderer changes, marker retention and restoration |
| R2 | Superseded fixed-place model | None/fixed/device, exact point vs boarding, pending migration/reopen, permission/fix lifecycle, draft/caret, private share/ICS and useful-now browser checks |
| R3 | Old OSM extract, not proven wrong venue hours | 30-day source-age suppression, daily bounded revalidation, venue lookup retention, weekly maintenance instructions; no source refresh claimed |
| L1 | Old README screenshots | Current inspected phone Sada and desktop Weather captures; historical images/material remain intact |
| L2 / L3 | Stale readiness / unused second server | Current root+health readiness, one local server, safe upstream override, actual start/status/stop |
| L4 | Retired checkpoint documentation | Current strict twin checkpoint protocol documented; five existing checkpoint tests pass; publisher code unchanged |
| L5 | Retired public map bridge origin | Current allowlisted origin, two red→green credential-isolation tests; public immutable tile availability checked without credentials |

## Review fixes and test preservation

The fix wave repaired skip-link/unmarked-fragment recovery, ageing on paused non-transport pages, passive accessible GPS accuracy/age, and seven unused Sada subscriptions. The aggregate's seven archive failures were a fake event emitter that ignored persistent `on()` listeners; **archive assertions were retained unchanged**. Other old Sada/geometry/translation expectations were migrated without removing parser, boarding, no-WebGL, keyboard or unknown-prefix protections.

The remaining desk/experience/mobile/refit contracts now positively verify city-wide answers without an origin and boarding with an explicitly chosen stop. All three phone departures must fit wholly above the actual tab bar without scrolling, clipping or occlusion, replacing an old partial-intersection check at an arbitrary 700px line. Fixed-context labels may wrap but must remain contained alongside usable controls. The Grad fixture now pins its previously uncontrolled consultation feed to the same clock as its other data, retaining four consultation rows, eight works, pagination and the original 3000px height limit. The uncontrolled December long-title sample measured 3100px; that live-content case is not claimed to meet the fixture-specific limit. No production layout change was made for these contract migrations.

## Environment and limitations

- Node 22.23.4; lockfile installation succeeded. The initial audit reported **20 existing dependency vulnerabilities** (6 moderate, 14 high); no unrelated dependency upgrade was performed.
- The initial full suite had two crossing-generator timeouts; all 29 tests passed unchanged in isolation. Bounded final concurrency passed the full suite.
- The logs contain expected corrupt-protobuf rejection output, SQLite experimental warnings and a non-failing workerd `pump canceled` diagnostic. They are not hidden test failures.
- The existing OSM extract is dated **2026-09-28T20:23:05Z**. Expired opening recommendations are suppressed; venue lookup remains. See [maintenance policy](osm-hours.md).
- A regional PMTiles archive was not present locally. Overlay/location fixtures deliberately use 404 tiles; the separate real-transfer check uses actual immutable tiles through local HTTP. These results are not conflated.

## Device checks still required

- Installed Android PWA: detail → parent → Sada; first root Back hints, second within two seconds releases to the platform, including a launch with no preceding browser entry. Repeat after expiry, reload, foreground return, open modal and keyboard.
- iOS Safari: native dialog/keyboard dismissal, browser gesture Back/Forward, reload/bfcache and visible fallback controls.

No physical Android/iOS device was connected. These remain **not run—device required**, for the user's deployment check.
