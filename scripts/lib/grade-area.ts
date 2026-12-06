// The central Zagreb subset used in the replay grading reports. Keep its
// bounds fixed so runs remain comparable.
export const TEASER_BOX_CENTRE = { lon: 15.9769, lat: 45.813 } as const;
export const TEASER_BOX_HALF_M = 1900;
const METRES_PER_DEG_LAT = 111_320;
const HALF_LAT_DEG = TEASER_BOX_HALF_M / METRES_PER_DEG_LAT;

/** Whether a coordinate lies in the central grading area. */
export function inTeaserBox(lon: number, lat: number, centre: { lon: number; lat: number } = TEASER_BOX_CENTRE): boolean {
  const halfLon = TEASER_BOX_HALF_M / (METRES_PER_DEG_LAT * Math.cos((centre.lat * Math.PI) / 180));
  return Math.abs(lon - centre.lon) <= halfLon && Math.abs(lat - centre.lat) <= HALF_LAT_DEG;
}
