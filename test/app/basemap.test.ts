import { describe, expect, it } from 'vitest';
import { MAP_CONFIG } from '../../app/src/core/contracts';
import {
  BASEMAP_SOURCE,
  MAP_ATTRIBUTION_HTML,
  MAP_FONTS,
  MAP_MAX_ZOOM,
  MAP_MIN_ZOOM,
  OVERLAY_DARK,
  OVERLAY_LIGHT,
  SPRITE_V4_ICONS,
  basemapLayers,
  basemapStyle,
  flavorFor,
  haloCap,
  labelLanguage,
  maxBounds,
  spriteUrl,
  styleDiff,
  textSizeAt,
  type StyleLayerLike,
} from '../../app/src/map/basemap';
import { deltaE, hexToLinear, linearToOklab } from './oklab';

const ORIGIN = 'https://zagreb.example';

/** WCAG relative luminance of a #rrggbb colour. */
function luminance(hex: string): number {
  const channel = (i: number): number => {
    const c = parseInt(hex.slice(1 + 2 * i, 3 + 2 * i), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(0) + 0.7152 * channel(1) + 0.0722 * channel(2);
}
function contrast(a: string, b: string): number {
  const [l1, l2] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (l1 + 0.05) / (l2 + 0.05);
}
/** `ink` laid over `ground` at `alpha`, as the eye sees a translucent line. */
function over(ink: string, ground: string, alpha: number): string {
  const mix = (i: number): string => {
    const a = parseInt(ink.slice(1 + 2 * i, 3 + 2 * i), 16);
    const b = parseInt(ground.slice(1 + 2 * i, 3 + 2 * i), 16);
    return Math.round(a * alpha + b * (1 - alpha)).toString(16).padStart(2, '0');
  };
  return `#${mix(0)}${mix(1)}${mix(2)}`;
}

describe('the same-origin Protomaps v4 basemap', () => {
  it('builds a style whose only source is MAP_CONFIG’s tiles, glyphs and sprite on this origin, with the linked credit', () => {
    const style = basemapStyle('light', { origin: ORIGIN });
    expect(style.version).toBe(8);
    expect(Object.keys(style.sources)).toEqual([BASEMAP_SOURCE]);
    const source = style.sources[BASEMAP_SOURCE]!;
    expect(source.tiles).toEqual([`${ORIGIN}${MAP_CONFIG.tiles}`]);
    expect(source.bounds).toEqual(MAP_CONFIG.bounds);
    expect(source.minzoom).toBe(MAP_CONFIG.minzoom);
    expect(source.maxzoom).toBe(MAP_CONFIG.maxzoom);
    expect(source.attribution).toBe(MAP_ATTRIBUTION_HTML);
    expect(MAP_ATTRIBUTION_HTML).toContain('href="https://www.openstreetmap.org/copyright"');
    expect(MAP_ATTRIBUTION_HTML).toContain('© OpenStreetMap contributors');
    expect(style.glyphs).toBe(`${ORIGIN}${MAP_CONFIG.glyphs}`);
    expect(style.sprite).toBe(`${ORIGIN}${MAP_CONFIG.sprite}`);
    expect(spriteUrl('dark', ORIGIN)).toBe(`${ORIGIN}${MAP_CONFIG.darkSprite}`);
    // Nothing reaches a third-party host: every URL in the style is ours.
    const urls = JSON.stringify(style).match(/https?:\/\/[^"'\s]+/g) ?? [];
    for (const url of urls) expect(url.startsWith(ORIGIN) || url.startsWith('https://www.openstreetmap.org/') || url.startsWith('https://protomaps.com')).toBe(true);
  });

  // D7: no reproducible glyph tooling builds on this host (fontnik needs cmake
  // and a C++ toolchain; maplibre's font-maker is a browser page with no CLI),
  // so both profiles ask for the three Noto Sans faces the glyph endpoint
  // carries and nothing else.
  it('reads only Protomaps v4 source layers and asks the glyph endpoint only for the three self-hosted Noto Sans faces, on both profiles', () => {
    const layers = basemapLayers('light', { locale: 'hr' });
    const sourceLayers = new Set(layers.map((l) => l['source-layer']).filter(Boolean));
    for (const sl of sourceLayers) expect(['earth', 'landcover', 'landuse', 'water', 'buildings', 'roads', 'boundaries', 'places', 'pois', 'transit']).toContain(sl);
    expect(sourceLayers.has('roads')).toBe(true);
    expect(sourceLayers.has('water')).toBe(true);
    expect(sourceLayers.has('places')).toBe(true);
    const fontsOf = (list: StyleLayerLike[]): string[] => {
      const fonts = new Set(JSON.stringify(list).match(/Noto Sans [A-Za-z ]+?(?=")/g));
      fonts.delete('Noto Sans Devanagari Regular v1'); // an expression branch only a Devanagari script feature could take
      return [...fonts].sort();
    };
    const stack = [MAP_FONTS.italic, MAP_FONTS.medium, MAP_FONTS.regular].sort();
    expect(fontsOf(layers)).toEqual(stack);
    for (const layer of layers) expect(layer.source ?? BASEMAP_SOURCE).toBe(BASEMAP_SOURCE);
  });

  it('labels in Croatian by default and in English for an English page', () => {
    expect(labelLanguage('hr')).toBe('hr');
    expect(labelLanguage(undefined)).toBe('hr');
    expect(labelLanguage('en-GB')).toBe('en');
    const hr = JSON.stringify(basemapLayers('light', { locale: 'hr' }));
    const en = JSON.stringify(basemapLayers('light', { locale: 'en' }));
    expect(hr).toContain('name:hr');
    expect(en).toContain('name:en');
    expect(hr).not.toBe(en);
  });

  it('the two faces share one layer list and differ only in paint, so a theme flip is a paint diff and never a setStyle', () => {
    const light = basemapLayers('light');
    const dark = basemapLayers('dark');
    expect(dark.map((l) => l.id)).toEqual(light.map((l) => l.id));
    const ops = styleDiff(light, dark);
    expect(ops.length).toBeGreaterThan(20);
    expect(ops.every((op) => op.kind === 'paint')).toBe(true);
    expect(styleDiff(light, light)).toEqual([]);
    // Product colours: charcoal ground at night and a restrained water blue by day.
    expect(flavorFor('dark').earth).toBe('#111922');
    expect(flavorFor('light').water).toBe('#bad6ea');
    expect(flavorFor('light').regular).toBe(MAP_FONTS.regular);
    expect(flavorFor('dark').bold).toBe(MAP_FONTS.medium);
  });
  it('keeps map surfaces low-chroma and labels readable in both themes, reserving saturated blue for transit', () => {
    for (const theme of ['light', 'dark'] as const) {
      const flavor = flavorFor(theme);
      for (const key of ['earth', 'buildings', 'park_a', 'park_b', 'wood_a', 'wood_b', 'scrub_a', 'scrub_b', 'runway', 'water'] as const) {
        const color = flavor[key] as string;
        const [, a, b] = linearToOklab(...hexToLinear(color));
        expect(Math.hypot(a, b), `${theme} ${key} chroma`).toBeLessThan(0.075);
        expect(contrast(flavor.roads_label_major, color), `${theme} ${key} label contrast`).toBeGreaterThanOrEqual(4.5);
      }
    }
    expect(flavorFor('dark').buildings).toBe('#23313f');
    expect(flavorFor('light').buildings).toBe('#dde5ee');
  });

  // R-D3: one Zagreb blue for trams (the accent role) and ink for buses (the
  // transit role, which equals ink in the light face); land moves from
  // mineral green to paper by day and ultramarine by night.
  it('paints trams in the accent blue and buses in ink, in both faces (R-D3)', () => {
    expect(OVERLAY_LIGHT.tram).toBe('#0751bf');
    expect(OVERLAY_LIGHT.bus).toBe('#34465c');
    expect(OVERLAY_LIGHT.routeTram).toBe('#0751bf');
    expect(OVERLAY_LIGHT.routeBus).toBe('#34465c');
    expect(OVERLAY_LIGHT.rail).toBe('#8d99a8');
    expect(OVERLAY_LIGHT.bike).toBe('#178f7f');
    expect(OVERLAY_LIGHT.bikeDisc).toBe('#0b6b5e');
    expect(OVERLAY_LIGHT.bikeText).toBe('#fbfcfe');
    expect(OVERLAY_LIGHT.closure).toBe('#b72d39');
    expect(OVERLAY_LIGHT.stopFill).toBe('#f1f4f7');
    expect(OVERLAY_LIGHT.label).toBe('#142334');
    expect(OVERLAY_LIGHT.halo).toBe('#fbfcfe');
    expect(OVERLAY_LIGHT.selection).toBe('#142334');
    expect(OVERLAY_LIGHT.screenStop).toBe('#0751bf');
    expect(OVERLAY_DARK.tram).toBe('#84b5ff');
    expect(OVERLAY_DARK.tramText).toBe('#102236');
    expect(OVERLAY_DARK.bus).toBe('#b8c9dc');
    expect(OVERLAY_DARK.busText).toBe('#102236');
    expect(OVERLAY_DARK.routeTram).toBe('#84b5ff');
    expect(OVERLAY_DARK.routeBus).toBe('#b8c9dc');
    expect(OVERLAY_DARK.rail).toBe('#5b6a7c');
    expect(OVERLAY_DARK.bike).toBe('#178f7f');
    expect(OVERLAY_DARK.bikeDisc).toBe('#0b6b5e');
    expect(OVERLAY_DARK.bikeText).toBe('#fbfcfe');
    expect(OVERLAY_DARK.closure).toBe('#ff9aa5');
    expect(OVERLAY_DARK.label).toBe('#f1f4f7');
    expect(OVERLAY_DARK.halo).toBe('#111922');
    expect(deltaE(hexToLinear(OVERLAY_LIGHT.tram), hexToLinear(OVERLAY_LIGHT.bus))).toBeGreaterThanOrEqual(0.1);
    expect(deltaE(hexToLinear(OVERLAY_DARK.tram), hexToLinear(OVERLAY_DARK.bus))).toBeGreaterThanOrEqual(0.1);
  });

  it('keeps the camera inside the archive: maxBounds pads MAP_CONFIG.bounds by a hair on every side', () => {
    const [[w, s], [e, n]] = maxBounds();
    expect(w).toBeLessThan(MAP_CONFIG.bounds[0]);
    expect(s).toBeLessThan(MAP_CONFIG.bounds[1]);
    expect(e).toBeGreaterThan(MAP_CONFIG.bounds[2]);
    expect(n).toBeGreaterThan(MAP_CONFIG.bounds[3]);
  });

  it('every route number reads at 4.5:1 on its pill, in both faces', () => {
    for (const p of [OVERLAY_LIGHT, OVERLAY_DARK]) {
      expect(contrast(p.tram, p.tramText)).toBeGreaterThanOrEqual(4.5);
      expect(contrast(p.bus, p.busText)).toBeGreaterThanOrEqual(4.5);
      expect(contrast(p.other, p.otherText)).toBeGreaterThanOrEqual(4.5);
      // The inverted pill of a route that is not the selected one: its own colour as the number on the surface.
      expect(contrast(p.tram, p.stopFill)).toBeGreaterThanOrEqual(4.5);
      expect(contrast(p.bus, p.stopFill)).toBeGreaterThanOrEqual(4.5);
      expect(contrast(p.other, p.stopFill)).toBeGreaterThanOrEqual(4.5);
      expect(contrast(p.label, p.halo)).toBeGreaterThanOrEqual(4.5);
      expect(contrast(p.closure, p.closureCasing)).toBeGreaterThanOrEqual(3);
    }
  });

  // One peacock and one blue on the map. A route line has no shape to help it
  // the way a badge does, so the two fills have to stay apart in the space a
  // person perceives (OKLab distance, the same maths the contrast test uses).
  // The plan asks for 0.10 in both faces (R-D6: the dark bus carries the blue
  // the dark map already drew, #b8c9dc, so badge, pill and route line agree).
  it('keeps the tram and bus route fills apart in OKLab, so a glance tells the mode', () => {
    const apart = (p: { routeTram: string; routeBus: string }): number => deltaE(hexToLinear(p.routeTram), hexToLinear(p.routeBus));
    expect(apart(OVERLAY_LIGHT)).toBeGreaterThanOrEqual(0.1);
    expect(apart(OVERLAY_DARK)).toBeGreaterThanOrEqual(0.1);
  });

  it('asks the sprite only for icons it carries: the pois layer names a kind as its icon only when SPRITE_V4_ICONS has it, and the one kind upstream admits without an image (townhall) keeps its label alone', () => {
    const pois = basemapLayers('light').find((l) => l.id === 'pois')!;
    const icon = pois.layout!['icon-image'] as unknown[];
    expect(icon[0]).toBe('case');
    expect(JSON.stringify(icon)).toContain(JSON.stringify(['in', ['get', 'kind'], ['literal', SPRITE_V4_ICONS]]));
    expect(icon[icon.length - 1]).toBe('');
    // ['all', ['in', ['get','kind'], ['literal', [...kinds]]], ...]: the admitted kinds sit inside the literal.
    const inClause = (pois.filter as unknown[])[1] as unknown[];
    const admitted = (inClause[2] as unknown[])[1] as string[];
    expect(admitted.length).toBeGreaterThan(30);
    const withoutImage = admitted.filter((kind) => kind !== 'station' && !SPRITE_V4_ICONS.includes(kind));
    expect(withoutImage).toEqual(['townhall']);
    expect(SPRITE_V4_ICONS).toContain('train_station');
  });
});

describe('place labels on a thumbnail (kajimafix 01.8)', () => {
  it('drops every places_* layer when asked, and keeps them by default; both faces drop the same layers so the theme diff stays whole', () => {
    const all = basemapLayers('light', { origin: ORIGIN });
    const places = all.filter((l) => l.id.startsWith('places_'));
    expect(places.length).toBeGreaterThan(0);
    const bare = basemapLayers('light', { origin: ORIGIN, placeLabels: false });
    expect(bare.some((l) => l.id.startsWith('places_'))).toBe(false);
    expect(bare).toHaveLength(all.length - places.length);
    expect(styleDiff(bare, basemapLayers('dark', { origin: ORIGIN, placeLabels: false })).every((op) => !op.id.startsWith('places_'))).toBe(true);
  });
});

// The public screen's basemap (plan D3, D12; R-KP3): the tram rails, the
// vehicles and the screen's stop are the figure, drawn by the overlays; this
// profile is the ground under them. Two landuse tones, hairline streets,
// faint blocks, no POIs, no minor labels, the neighbourhood names kept.
