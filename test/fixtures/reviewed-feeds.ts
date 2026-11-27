// Exact measurements of the committed transit artefacts, pinned per reviewed feed.
//
// app/public/data is rewritten from every new ZET archive by the transit
// maintenance runner (docs/maintenance/transit-maintenance.md), and `npm test`
// is one of its gates. A count that is a fact about one feed (412 rail edges,
// 141 tram patterns) therefore cannot be a bare pin: the next feed would fail
// the gate merely by being newer. Each such test keeps its properties for every
// feed and checks its exact numbers only on a feed listed here, each number
// checked against that feed's own GTFS archive.
//
// Feed 000398 (26 Nov 2026), reviewed 27 Nov 2026 against the archives of 000396
// (Last-Modified 28 Sep 2026 06:34:58 GMT) and 000398 (26 Nov 2026 11:01:12 GMT):
// - today's builder rebuilds 000396's zet-network.json, zet-schema.json,
//   zet-expect.json, stops.json and zet-routes.json byte for byte, so every
//   difference below comes from the archive, not from the build;
// - 000396 ran 141 tram shapes, 000398 runs 109. All 109 are shapes of 000396,
//   108 with identical points. The 32 that left were run only by services 0_31
//   and 0_32, i.e. on 3 and 4 October 2026 alone (a weekend diversion: line 4
//   Kvaternikov trg - Dubec, 9 round Ljubljanica, 12 Ljubljanica - Savski most,
//   6 and 14 to Zapruđe and Selska, 2 to Savišće via Selska, 5 to Žitnjak, 17
//   round Prečko); 000398 starts on 26 November and no longer carries them;
// - the one changed shape is 3_3 (line 3 towards Savišće): 286 points with
//   repeated shape_pt_sequence values in 000396, which the builder drops
//   (repeatedSequences) and replaced with a synthetic path; 157 valid points in
//   000398, so 3/0 runs its own shape and no tram path is synthetic any more;
// - platform 236_1 (Kvaternikov trg) moved from 45.814575 N 15.995921 E to
//   45.814959 N 15.997048 E (97.7 m), and 000398 gives 236_10/236_13/236_14 real
//   coordinates (000396 put 236_10 in the Kara Sea and 236_13 in Belarus).
// Each test cites the consequence it pins.

export const REVIEWED_FEEDS = ['000396', '000398'] as const;
export type ReviewedFeed = (typeof REVIEWED_FEEDS)[number];

/** The pin for `feedVersion` when that feed was reviewed, else undefined: the caller then holds the artefact to its properties alone. */
export function pinFor<T>(feedVersion: string, pins: Readonly<Record<ReviewedFeed, T>>): T | undefined {
  return (REVIEWED_FEEDS as readonly string[]).includes(feedVersion) ? pins[feedVersion as ReviewedFeed] : undefined;
}
