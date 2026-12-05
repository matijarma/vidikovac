import type { FetchContext, SourceAvailability } from '../schema';
import type { FeedPayload, ItemInput } from '../payload';
import { compactData, sourceCoverage } from '../payload';

// One spatial layer, one direct download: the seventeen city districts from
// the City's ArcGIS FeatureServer as polygons, reduced to one labelled
// centroid each. The civil-protection assembly points went with the safety
// page (rework, December 2026). data.zagreb.hr/robots.txt disallows /api/, so
// CKAN package_show is never called (R-P5).

export const ARCGIS_CETVRTI_URL =
  'https://services8.arcgis.com/Usi0jGQwMmBUpFjr/arcgis/rest/services/Gradske_cetvrti/FeatureServer/0/query?where=1%3D1&outFields=*&outSR=4326&f=geojson';
export const CETVRTI_DATASET = 'gradske-cetvrti';
/** Per layer, after parsing. Coverage counts the source rows before this cap. */
export const CKAN_GEO_SOURCE_LIMIT = 500;

// FeedItem.data.layer is the stable slug a consumer filters on; data.category
// is the Croatian label the panel prints under the name. Both are the whole poi
// vocabulary (R-22, R-50).
export const POI_CATEGORIES: Record<string, string> = {
  [CETVRTI_DATASET]: 'Gradska četvrt',
};

export function titleCaseHr(value: string): string {
  return value
    .toLocaleLowerCase('hr')
    .replace(/(^|[\s\-/])(\p{L})/gu, (_match, prefix: string, letter: string) => prefix + letter.toLocaleUpperCase('hr'));
}

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function coordinate(value: unknown): value is [number, number] {
  return Array.isArray(value)
    && typeof value[0] === 'number' && Number.isFinite(value[0]) && Math.abs(value[0]) <= 180
    && typeof value[1] === 'number' && Number.isFinite(value[1]) && Math.abs(value[1]) <= 90;
}

function ringMeasure(ring: unknown): { centroid: [number, number]; area: number } | null {
  if (!Array.isArray(ring) || ring.length < 4 || !ring.every(coordinate)) return null;
  if (ring[0][0] !== ring[ring.length - 1][0] || ring[0][1] !== ring[ring.length - 1][1]) return null;
  let twiceArea = 0;
  let x = 0;
  let y = 0;
  for (let index = 0; index < ring.length - 1; index += 1) {
    const [x0, y0] = ring[index];
    const [x1, y1] = ring[index + 1];
    const cross = x0 * y1 - x1 * y0;
    twiceArea += cross;
    x += (x0 + x1) * cross;
    y += (y0 + y1) * cross;
  }
  if (!Number.isFinite(twiceArea) || twiceArea === 0) return null;
  const centroid: [number, number] = [x / (3 * twiceArea), y / (3 * twiceArea)];
  return coordinate(centroid) ? { centroid, area: Math.abs(twiceArea) / 2 } : null;
}

/** Area-weighted centroid of a closed WGS84 ring; null for invalid geometry. */
export function ringCentroid(ring: unknown): [number, number] | null {
  return ringMeasure(ring)?.centroid ?? null;
}

export function featureCentroid(geometry: unknown): [number, number] | null {
  const geo = recordOf(geometry);
  if (!geo) return null;
  if (geo.type === 'Point') {
    return coordinate(geo.coordinates) ? [geo.coordinates[0], geo.coordinates[1]] : null;
  }
  if (!Array.isArray(geo.coordinates)) return null;
  // Holes are not standalone polygons. For a multipolygon use the largest
  // exterior by area, never the most densely sampled ring.
  const rings: unknown[] =
    geo.type === 'Polygon'
      ? [geo.coordinates[0]]
      : geo.type === 'MultiPolygon'
        ? geo.coordinates.map((polygon: unknown) => Array.isArray(polygon) ? polygon[0] : undefined)
        : [];
  let best: [number, number] | null = null;
  let bestSize = -1;
  for (const ring of rings) {
    const measured = ringMeasure(ring);
    if (measured && measured.area > bestSize) {
      best = measured.centroid;
      bestSize = measured.area;
    }
  }
  return best;
}

export function parseGradskeCetvrti(json: unknown): ItemInput[] {
  const features = (json as { features?: unknown })?.features;
  if (!Array.isArray(features)) return [];
  const items: ItemInput[] = [];

  for (const feature of features) {
    const object = recordOf(feature);
    const properties = recordOf(object?.properties);
    if (!properties) continue;
    const name = text(properties.IME_GC);
    const number = pickNumber(properties, ['RBR_GC']);
    const centroid = featureCentroid(object?.geometry);
    if (!name || number === undefined || !Number.isSafeInteger(number) || number <= 0 || !centroid) continue;
    const seat = text(properties.sjediste_G);
    items.push({
      id: `cetvrt:${number}`,
      kind: 'poi',
      title: titleCaseHr(name),
      ...(seat ? { summary: seat } : {}),
      geo: { type: 'Point', coordinates: centroid },
      data: { layer: CETVRTI_DATASET, category: POI_CATEGORIES[CETVRTI_DATASET]! },
    });
  }

  items.sort((a, b) => a.title.localeCompare(b.title, 'hr'));
  return items;
}

function pickNumber(record: Record<string, unknown>, keys: string[]): number | undefined {
  for (const key of keys) {
    const raw = record[key];
    // Number(null), Number('') and Number(false) are zero, not coordinates.
    if (typeof raw !== 'number' && (typeof raw !== 'string' || !raw.trim())) continue;
    const value = Number(raw);
    if (Number.isFinite(value)) return value;
  }
  return undefined;
}

async function readJson(ctx: FetchContext, url: string): Promise<unknown> {
  const response = await ctx.fetch(url);
  if (!response.ok) throw new Error(`ckan-geo: HTTP ${response.status}`);
  const json: unknown = await response.json();
  const envelope = recordOf(json);
  if (envelope?.success === false || envelope?.error != null || envelope?.errors != null) {
    throw new Error('ckan-geo: upstream API error');
  }
  return json;
}

interface SpatialResult {
  items: ItemInput[];
  availability: SourceAvailability;
}

function spatialResult(json: unknown, ctx: FetchContext): SpatialResult {
  const collection = recordOf(json);
  const rows = collection?.features;
  if (!Array.isArray(rows) || (collection?.type !== undefined && collection.type !== 'FeatureCollection')) {
    throw new Error('ckan-geo: invalid spatial collection');
  }
  const parsed = parseGradskeCetvrti(json);
  // Non-empty, wholly unreadable data is a schema failure, not an empty source.
  if (rows.length > 0 && parsed.length === 0) throw new Error('ckan-geo: no readable spatial records');
  const items = parsed.slice(0, CKAN_GEO_SOURCE_LIMIT);
  const exceeded = collection?.exceededTransferLimit === true
    || recordOf(collection?.properties)?.exceededTransferLimit === true;
  // ArcGIS can truncate even a GeoJSON response. Never turn a partial page's
  // length into an asserted dataset total. Explicit totals must be plausible.
  const reportedTotal = collection?.numberMatched ?? collection?.totalFeatures;
  const totalItems = reportedTotal !== undefined
    ? typeof reportedTotal === 'number' && Number.isSafeInteger(reportedTotal) && reportedTotal >= rows.length
      && (!exceeded || reportedTotal > rows.length)
      ? reportedTotal : undefined
    : exceeded ? undefined : rows.length;
  return {
    items,
    availability: {
      status: 'live',
      itemCount: items.length,
      fetchedAt: ctx.now().toISOString(),
      ...(totalItems !== undefined ? { totalItems } : {}),
    },
  };
}

export async function fetchCkanGeo(ctx: FetchContext): Promise<FeedPayload> {
  // A failed read throws, so FeedDO serves the last good copy as stale.
  const districts = spatialResult(await readJson(ctx, ARCGIS_CETVRTI_URL), ctx);
  const sources: Record<string, SourceAvailability> = { [CETVRTI_DATASET]: districts.availability };
  return { items: districts.items, sources, coverage: sourceCoverage(sources) };
}
