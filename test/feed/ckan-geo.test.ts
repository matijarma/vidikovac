import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  ARCGIS_CETVRTI_URL,
  CETVRTI_DATASET,
  CKAN_GEO_SOURCE_LIMIT,
  POI_CATEGORIES,
  featureCentroid,
  fetchCkanGeo,
  parseGradskeCetvrti,
  ringCentroid,
  titleCaseHr,
} from '../../worker/feed/modules/ckan-geo';
import { DATA_KEYS, type FetchContext } from '../../worker/feed/schema';

const cetvrti = JSON.parse(readFileSync(new URL('../fixtures/gradske_cetvrti.geojson', import.meta.url), 'utf8'));
const NOW = '2026-09-11T10:00:00.000Z';
const emptyCollection = { type: 'FeatureCollection', features: [] };
const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

function context(overrides: { districts?: () => Response } = {}): FetchContext {
  return {
    now: () => new Date(NOW),
    fetch: async (url) => {
      if (url === ARCGIS_CETVRTI_URL) return overrides.districts?.() ?? response(cetvrti);
      throw new Error(`unexpected source URL: ${url}`);
    },
  };
}

describe('geometry helpers', () => {
  it('computes the centroid of a closed ring by area, not by vertex count', () => {
    expect(ringCentroid([[0, 0], [4, 0], [4, 2], [0, 2], [0, 0]])).toEqual([2, 1]);
    expect(ringCentroid([[0, 0], [1, 1]])).toBeNull();
  });
  it('accepts Polygon and MultiPolygon and refuses anything else', () => {
    const square = [[[0, 0], [2, 0], [2, 2], [0, 2], [0, 0]]];
    expect(featureCentroid({ type: 'Polygon', coordinates: square })).toEqual([1, 1]);
    expect(featureCentroid({ type: 'MultiPolygon', coordinates: [square] })).toEqual([1, 1]);
    expect(featureCentroid({ type: 'Point', coordinates: [15.9, 45.8] })).toEqual([15.9, 45.8]);
    expect(featureCentroid(null)).toBeNull();
  });

  it.each([
    { type: 'Point', coordinates: null },
    { type: 'Point', coordinates: [null, null] },
    { type: 'Point', coordinates: ['15.9', '45.8'] },
    { type: 'Point', coordinates: [181, 45.8] },
    { type: 'Point', coordinates: [15.9, -91] },
    { type: 'Point', coordinates: [Infinity, 45.8] },
    { type: 'Point', coordinates: {} },
    { type: 'Polygon', coordinates: [null] },
    { type: 'Polygon', coordinates: [[null, [0, 1], [1, 1], null]] },
    { type: 'Polygon', coordinates: [[['', 0], [1, 0], [1, 1], ['', 0]]] },
    { type: 'MultiPolygon', coordinates: [null] },
    { type: 'MultiPolygon', coordinates: {} },
  ])('rejects malformed or non-WGS84 geometry without throwing: %j', (geometry) => {
    expect(featureCentroid(geometry)).toBeNull();
  });

  it('chooses the largest exterior by area, without treating a hole as a district', () => {
    const large = [[0, 0], [4, 0], [4, 4], [0, 4], [0, 0]];
    const denseSmall = [[6, 6], [6.5, 6], [7, 6], [7, 6.5], [7, 7], [6.5, 7], [6, 7], [6, 6]];
    expect(featureCentroid({ type: 'MultiPolygon', coordinates: [[large], [denseSmall]] })).toEqual([2, 2]);
    expect(featureCentroid({ type: 'Polygon', coordinates: [large, denseSmall] })).toEqual([2, 2]);
  });
});

describe('titleCaseHr', () => {
  it('turns registry shouting into readable Croatian', () => {
    expect(titleCaseHr('GORNJI GRAD - MEDVEŠČAK')).toBe('Gornji Grad - Medveščak');
    expect(titleCaseHr('TREŠNJEVKA - JUG')).toBe('Trešnjevka - Jug');
    expect(titleCaseHr('ČRNOMEREC')).toBe('Črnomerec');
  });
});

describe('parseGradskeCetvrti', () => {
  const items = parseGradskeCetvrti(cetvrti);

  it('makes one point of interest per city district', () => {
    expect(items).toHaveLength(17);
    expect(items.every((item) => item.kind === 'poi')).toBe(true);
    expect(items.every((item) => item.geo?.type === 'Point')).toBe(true);
    expect(items.every((item) => item.data?.layer === CETVRTI_DATASET)).toBe(true);
  });

  it('reads the district name, seat and poi vocabulary', () => {
    const brezovica = items.find((item) => item.id === 'cetvrt:17');
    expect(brezovica?.title).toBe('Brezovica');
    expect(brezovica?.summary).toBe('Brezovica, Brezovička cesta 100');
    expect(brezovica?.data).toEqual({ layer: CETVRTI_DATASET, category: POI_CATEGORIES[CETVRTI_DATASET] });
    const [lon, lat] = brezovica?.geo?.coordinates as number[];
    expect(lon).toBeGreaterThan(15.7);
    expect(lon).toBeLessThan(16.2);
    expect(lat).toBeGreaterThan(45.6);
    expect(lat).toBeLessThan(45.9);
  });

  it('never coerces missing district ids or object-valued seats into valid fields', () => {
    const geometry = { type: 'Point', coordinates: [15.9, 45.8] };
    const parsed = parseGradskeCetvrti({ features: [
      null,
      { properties: { IME_GC: 'DUBRAVA', RBR_GC: null }, geometry },
      { properties: { IME_GC: 'DUBRAVA', RBR_GC: false }, geometry },
      { properties: { IME_GC: { value: 'DUBRAVA' }, RBR_GC: 1 }, geometry },
      { properties: { IME_GC: 'DUBRAVA', RBR_GC: '1', sjediste_G: { address: 'unknown' } }, geometry },
    ] });
    expect(parsed).toHaveLength(1);
    expect(parsed[0]).toMatchObject({ id: 'cetvrt:1', title: 'Dubrava' });
    expect(parsed[0].summary).toBeUndefined();
  });
});

// The civil-protection assembly points went with the safety page (rework, December 2026): one layer, the districts.
describe('fetchCkanGeo', () => {
  it('reads only the districts, straight from the City\'s ArcGIS service, never through CKAN /api/', async () => {
    const asked: string[] = [];
    const payload = await fetchCkanGeo({
      now: () => new Date(NOW),
      fetch: async (url) => { asked.push(url); return response(cetvrti); },
    });
    expect(asked).toEqual([ARCGIS_CETVRTI_URL]);
    expect(asked[0]).not.toContain('data.zagreb.hr/api/');
    expect(payload.items).toHaveLength(17);
    expect(payload.items.every((item) => item.data?.layer === CETVRTI_DATASET)).toBe(true);
    expect(payload.sourceUpdatedAt).toBeUndefined();
    expect(payload.sources).toEqual({ 'gradske-cetvrti': { status: 'live', itemCount: 17, totalItems: 17, fetchedAt: NOW } });
    expect(payload.coverage).toEqual({ shown: 17, total: 17, limited: false });
  });

  it('accepts a successful empty collection as live zero', async () => {
    const payload = await fetchCkanGeo(context({ districts: () => response(emptyCollection) }));
    expect(payload.items).toEqual([]);
    expect(payload.sources?.['gradske-cetvrti']).toEqual({ status: 'live', itemCount: 0, totalItems: 0, fetchedAt: NOW });
    expect(payload.coverage).toEqual({ shown: 0, total: 0, limited: false });
  });

  it.each([
    ['HTTP 503 with valid-looking JSON', () => response(emptyCollection, 503)],
    ['HTTP 404 with valid-looking JSON', () => response(emptyCollection, 404)],
    ['HTTP 204 with no JSON', () => new Response(null, { status: 204 })],
    ['invalid JSON', () => new Response('<html>upstream failed</html>')],
    ['API error', () => response({ error: { code: 400 }, features: [] })],
    ['API errors array', () => response({ errors: ['failed'], features: [] })],
    ['API failure flag', () => response({ success: false, features: [] })],
    ['missing collection', () => response({})],
    ['null collection', () => response(null)],
    ['wrong features shape', () => response({ features: {} })],
    ['wrong GeoJSON type', () => response({ type: 'Feature', features: [] })],
    ['unreadable nonempty collection', () => response({ type: 'FeatureCollection', features: [{ unexpected: true }] })],
  ] as const)('throws on %s, so the last good copy serves, never a successful zero', async (_label, failedResponse) => {
    await expect(fetchCkanGeo(context({ districts: failedResponse }))).rejects.toThrow();
  });

  it.each([
    { exceededTransferLimit: true },
    { properties: { exceededTransferLimit: true } },
    { totalFeatures: 'unknown' },
    { numberMatched: -1 },
    { numberMatched: 1.5 },
    { numberMatched: 0 },
    { exceededTransferLimit: true, numberMatched: 17 },
  ])('omits unknown or implausible upstream totals: %j', async (metadata) => {
    const payload = await fetchCkanGeo(context({ districts: () => response({ ...cetvrti, ...metadata }) }));
    expect(payload.sources?.['gradske-cetvrti']?.totalItems).toBeUndefined();
    expect(payload.coverage).toEqual({ shown: 17, limited: true });
  });

  it('can report an explicit upstream total larger than the received page', async () => {
    const payload = await fetchCkanGeo(context({ districts: () => response({
      ...cetvrti, exceededTransferLimit: true, numberMatched: 30,
    }) }));
    expect(payload.sources?.['gradske-cetvrti']?.totalItems).toBe(30);
    expect(payload.coverage).toEqual({ shown: 17, total: 30, limited: true });
  });
});

describe('spatial and gazette catalogue descriptions', () => {
  const catalogue = JSON.parse(readFileSync(new URL('../../app/src/data/izvori.json', import.meta.url), 'utf8'));
  const docs = readFileSync(new URL('../../docs/izvori.md', import.meta.url), 'utf8');

  it('describes exactly the implemented spatial layers, not unimplemented POI categories', () => {
    const name = catalogue.sources.find((source: { module: string }) => source.module === 'ckan-geo').naziv;
    const row = docs.split('\n').find((line) => line.startsWith('| `ckan-geo` |'))!;
    for (const description of [name, row]) {
      expect(description).toContain('gradske četvrti');
      expect(description).not.toContain('zborna mjesta');
      expect(description).not.toMatch(/ljekarne|vatrogasci|policija|zdenci|knjižnice|muzeji|javni WC/);
    }
    expect(row).not.toContain('data.zagreb.hr/api/');
    expect(row).toContain(ARCGIS_CETVRTI_URL);
    expect(docs).toContain(`najviše ${CKAN_GEO_SOURCE_LIMIT} čitljivih stavki po sloju`);
  });

  it('makes clear the gazette supplies names/links, not full text', () => {
    const name = catalogue.sources.find((source: { module: string }) => source.module === 'glasnik').naziv;
    const row = docs.split('\n').find((line) => line.startsWith('| `glasnik` |'))!;
    expect(name).toContain('nazivi akata najnovijeg broja');
    expect(name).toContain('bez punog teksta');
    expect(row).toContain('bez dohvata punog teksta');
    expect(row).not.toContain('šifarnici, pretraga akata, puni tekst akta');
  });
});
