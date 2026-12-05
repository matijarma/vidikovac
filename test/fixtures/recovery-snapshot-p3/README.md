# Profile-3 recovery snapshot (synthetic)

**Test fixture only.** A small synthetic twin, exported by the recovery snapshot writer that the old deployment's transit runner triggered through `/api/admin/recovery/snapshots` (`worker/recovery/store.ts`, profile 3, format `kajima-recovery-snapshot/1`). The files sit at their R2 keys, so this folder is a local mirror of the old bucket's `private/recovery/snapshots/` for one snapshot:

```
private/recovery/snapshots/5f0c1d2e-3a4b-4c5d-8e6f-7a8b9c0d1e2f/twin/manifest.json
private/recovery/snapshots/5f0c1d2e-3a4b-4c5d-8e6f-7a8b9c0d1e2f/twin/chunks/0.bin
```

`test/scripts/export-learned-state.test.ts` turns it into the import blob of `POST /api/admin/twin/import` with `scripts/export-learned-state.mjs --dir test/fixtures/recovery-snapshot-p3`.

| | |
|---|---|
| snapshot id | `5f0c1d2e-3a4b-4c5d-8e6f-7a8b9c0d1e2f` |
| manifest SHA-256 (the runner's receipt) | `2e30c7b29dd43e8ce67bb2c6034d8507049fe1f6e09247f422b1505c2367f1be` |
| rows | `meta` 4 (graph `7ad4834435980e22`), `edge_time` 6, `stop_dwell` 4, `node_wait` 3, `stop_dwell_recent` 3, `forecast_daily` 3, `transit_observation_meta` 1; every other profile-3 table empty |
| chunks | 1 |

The rows are invented (histograms from a fixed formula, a forecast cell set in the shape `forecast_daily` stores), not observations. The bytes are the writer's own: they were captured in rework lane L5 by a one-off workers test (`test/scripts/recovery-snapshot-capture.workers.test.ts` in commit history) that seeded a twin's tables and ran `SnapshotStore.start` and `step` into an in-memory bucket, on the code as it stood before the writer was removed. Never edit these files; a different fixture needs that commit's writer.
