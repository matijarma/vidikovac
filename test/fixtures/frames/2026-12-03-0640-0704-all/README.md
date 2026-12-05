# ZET GTFS-RT frame sample, 2026-12-03, 07:40–08:04 Zagreb, all modes

**Test fixture only.** These 137 frames are a fixture of this repository's tests and nothing else: the Worker never serves them (its static assets are `app/dist`, built from `app/`), no client downloads them and no page links to them. They let the tests named under "What it is for" replay a busy, normal weekday hour of every mode on any machine without the full recordings, which are never committed.

Written by hand, not by `scripts/frames-sample.mjs`: that script writes plain `.pb` files, and these are gzipped one by one to keep the sample under 5 MB. The cut is described below.

## Source and licence

ZET GTFS-Realtime (https://www.zet.hr/gtfs-rt-protobuf), the `zet-rt` source of `docs/izvori.md`, recorded frame by frame by the twin (`worker/twin/record.ts`) into R2 on Thursday 3 December 2026, a normal service day, and sealed as the December 2026 rework's calibration day (a local copy kept outside the repository). The static artefacts are those of the transit release deployed that day. ZET publishes both under the Croatian Open Licence (Otvorena dozvola). Attribution, verbatim:

> Public dataset by ZET provided under Open license, dataset source http://www.zet.hr/odredbe/datoteke-u-gtfs-formatu/669

## What is in it

| | |
|---|---|
| window (UTC, from the file names, inclusive) | 2026-12-03 06:40:00–07:04:59 |
| window (Zagreb, UTC+1) | 07:40:00–08:04:59, the morning peak; crosses the hour at 08:00 |
| frames | 137 (header timestamps 1796280001–1796281490), every frame the recorder kept in the window |
| cadence | header gap median 11 s, max 12 s, as recorded |
| file names | the recorder's own `HHMMSS-<headerTs>.pb` (UTC time of the header), each gzipped: `HHMMSS-<headerTs>.pb.gz` |
| filter | none: every entity of every frame, bytes unchanged before the gzip |
| every mode, per frame | on average 153.5 tram and 225.7 bus vehicle reports, 630.8 trip updates |
| distinct vehicles | 156 trams, 234 buses |
| operator signals | 187 CANCELED trip updates over the window; no Alert entities |
| bytes | **12,863,513 B** of frames (`.pb`), **3,706,131 B** gzipped |

## The static world: `artefacts/`

The trips in these frames join feed **000398**, transit release `000398-42e4f883e197290b` (graph `58bec3e1a395efce`). Its artefacts are kept here, gzipped, so the replay does not depend on `app/public/data`:

| file | raw bytes | SHA-256 of the raw file |
|---|---|---|
| `zet-trips.json.gz` | 1,839,891 | `749374bf6e7f76b15cc087cde7fd01a87ff838a323cc6e3b32a2242f0561860b` |
| `zet-network.json.gz` | 571,258 | `151054a058bfb3b9585cef311af7fbfccc2994183bc8369e79269df4f6b94434` |
| `zet-expect.json.gz` | 556,908 | `cc747b292b9bf75b8850e44b2cca9e20d702b1f676ac6f4952956f72d97d77b0` |
| `zet-crossings.json.gz` | 41,522 | `7fa7980a3f95e0a101db6219d20cafd32e5c6e33e69aedfdb1a009267da1ca3f` |

344,422 B gzipped. The observation timetable of that release (10 MB) is not kept: the replay derives a synthetic one from the trip index and the calendar (`test/twin/golden-harness.ts`).

## The cut

```
for f in $(ls <recordings>/zet-rt/2026/12/03/ | awk -F- '$1>="064000" && $1<="070459"'); do
  gzip -9 -n -c <recordings>/zet-rt/2026/12/03/$f > $f.gz
done
for f in zet-trips.json zet-network.json zet-expect.json zet-crossings.json; do
  gzip -9 -n -c <release>/$f > artefacts/$f.gz
done
```

`-n` leaves no name or time in the gzip header, so the same frames give the same bytes.

## What it is for

- `test/twin/golden.workers.test.ts`: the twin's all-modes golden (`test/fixtures/golden/twin/2026-12-03-0640-0704-all.*`), captured on the code before the free-plan storage rewrite; the rewritten twin must publish the same payloads, grade and learn the same, and deliver the same history. Its hour boundary also pins where the hourly counters are filed.
- `test/twin/eviction.workers.test.ts`: the same replay with the object evicted in the middle (it must yield the golden) and after an hourly flush (the hour must count once).
