import type { OverlayPalette, StyleLayerLike } from './basemap';
import { MAP_FONTS } from './basemap';
import { nameAnchorOffsets, STOP_LABEL_ZOOM, STOP_ZOOM } from './overlays';
export const CITY_POINTS = 'city-places';
export const CITY_PATHS = 'city-paths';
export const CITY_LAYERS = ['city-place-dots','city-place-badges','city-place-labels','city-place-selection','city-path-lines'] as const;
/** The one city-place layer that belongs OVER the vehicles: a selection ring
 *  marks what a person just tapped and a pill passing through must not hide
 *  it. Every other city layer goes under the vehicle marks (city-map.ts). */
export const CITY_SELECTION = 'city-place-selection';
/** A BAJS station is a disc with its count in it at every zoom: 10 px before
 *  the surface's symbol scale, 20 px on the wall's scale 2, room for two
 *  digits of BIKE_COUNT_PX (24 px there). A count is the one thing about a
 *  station a passer-by can act on from across a room. */
export const BIKE_DISC_RADIUS_PX = 10;
/** The count inside the disc: the size of a pill's line number. */
export const BIKE_COUNT_PX = 12;
/** The unframed window onto the whole city (points carrying `far`, from
 *  city/curated.ts) keeps each station a small dot without its number: a
 *  hundred counted discs over the whole town would bury the trams. */
export const BIKE_FAR_RADIUS_PX = 3;
/** The radius city-place-dots draws a point with, in CSS px before the symbol scale, when the point carries a
 *  number a reader must be able to see (the badge layer's own rule: no text for a far or an empty station,
 *  none for a blank disc); null for a mark with nothing written on it. The `radius` expression in cityLayers
 *  says the same in MapLibre's words; a vehicle mark steps aside for these (round 2 F6, motion/pills.ts). */
export function discRadiusPx(props: Readonly<Record<string, unknown>>): number | null {
  const badge = String(props.badge ?? '');
  const bike = props.category === 'bikes';
  if (bike && (props.far === true || badge === '0')) return null;
  if (!badge) return null;
  if (bike) return BIKE_DISC_RADIUS_PX;
  const events = Number(props.eventCount ?? 0);
  return events > 0 ? Math.min(18, 11 + Math.sqrt(events)) : 8;
}
/* Decision 60 (owner, 24 Sep): a station with no bike now is the same teal at
 * the same small size and without its "0" -- a station is there, and nothing
 * to rent. Its disc as big as a counted one, in a grey of its own, read as a
 * different kind of mark. The spent grey stays for a station whose count is
 * not known or which is not renting. */
/** What shared/city/bikes.ts bikeAvailability writes for a station with
 *  nothing to give (no bike, not renting, a source gone quiet). A point from
 *  city/curated.ts says so with `spent` instead; both read in the station's
 *  own grey (OverlayPalette.bikeSpent), which recedes behind the teal. */
const SPENT_BADGES: readonly string[] = ['0', '—', '?'];
/** Which of the city places' own names the map draws: 'all'; 'venues', the
 *  framed wall's, where a venue with a programme tonight is named and a BAJS
 *  station or an air station is its disc alone; 'none', the unframed window
 *  onto the whole city, badges and dots only, because a hundred names over
 *  the tram network is a list, not a map. A boolean is the older switch:
 *  true is 'all', false is 'none'. */
export type CityLabels = 'all' | 'venues' | 'none';
/** The city places whose own name is not what says them: a station's count does, an air station's mark does. */
export const NOT_VENUES: readonly string[] = ['bikes', 'air'];
/** From this zoom a surface that names every city place names the stations too ('all'). */
export const PLACE_NAMES_ZOOM = 13;
/** A rail station (the catalogue's hz-schedule, category 'rail') is drawn as a
 *  stop is, not as a place: the stops' own bead in the stops' own ink from the
 *  stops' own zoom, its name from the stop names' zoom (owner, 5 Oct 2026: a
 *  handful of commuter stations is no landmark, and a place disc on each read
 *  as something important). A tap still opens the station's board, as a tap
 *  on a stop opens the stop's (city/markup.ts, map-pointer.ts). */
export const RAIL_CATEGORY = 'rail';
export function cityLayers(p:OverlayPalette, selected:string|null,scale=1,labels:CityLabels|boolean='all',isolatedRouteId?:string|null):StyleLayerLike[] {
  const mode:CityLabels=labels===true?'all':labels===false?'none':labels;
  const isBike=['==',['get','category'],'bikes'];
  const isRail=['==',['get','category'],RAIL_CATEGORY];
  /** A station or an air station: its count or its mark says it; every other city place is a venue, named. */
  const notVenue=['in',['get','category'],['literal',NOT_VENUES]];
  /** A station's name comes in with the stop names (STOP_LABEL_ZOOM), later than a BAJS station's. */
  const notVenueOrRail=['in',['get','category'],['literal',[...NOT_VENUES,RAIL_CATEGORY]]];
  const far=['all',isBike,['==',['get','far'],true]];
  const empty=['all',isBike,['==',['get','badge'],'0']];
  const small=['any',far,empty];
  const spent=['all',isBike,['!',empty],['any',['==',['get','spent'],true],['in',['get','badge'],['literal',SPENT_BADGES]]]];
  // Every city place is drawn at full strength at every zoom: a station with
  // nothing to give is grey, never faded, and no mark is a merged cluster.
  const color=['case',isRail,p.stopFill,spent,p.bikeSpent,small,p.bike,['match',['get','category'],'bikes',p.bikeDisc,'culture',p.event,'heritage',p.other,'air',p.other,p.place]];
  // The rail bead is the stops' own (overlays.ts LAYERS.stops off the wall): it grows with the zoom as a stop does
  // and is the one mark here that follows the camera.
  // MapLibre admits one zoom curve per property and only at the top (style-spec: "zoom" may only be the input of a
  // top-level step or interpolate), so the curve is the outer expression and the rail/place choice sits at each
  // of its stops; an invalid paint drops the whole layer, BAJS discs and venues with it (test/app/map.test.ts runs
  // the spec's validator over these layers).
  const placeRadius=['*',scale,['case',small,BIKE_FAR_RADIUS_PX,isBike,BIKE_DISC_RADIUS_PX,['>',['get','eventCount'],0],['min',18,['+',11,['sqrt',['get','eventCount']]]],8]];
  const radius=['interpolate',['linear'],['zoom'],STOP_ZOOM,['case',isRail,1.5*scale,placeRadius],14,['case',isRail,2.6*scale,placeRadius],16,['case',isRail,4.5*scale,placeRadius]];
  // The rail bead fades in from STOP_ZOOM (0 below it, 0.5 there, 1 by zoom 14); every other place is drawn at full strength.
  const alpha=['interpolate',['linear'],['zoom'],STOP_ZOOM-0.01,['case',isRail,0,1],STOP_ZOOM,['case',isRail,0.5,1],14,1];
  const placeStroke=['case',small,1,2];
  const stroke=['interpolate',['linear'],['zoom'],STOP_ZOOM,['case',isRail,0.8,placeStroke],16,['case',isRail,1.6,placeStroke]];
  const layers: StyleLayerLike[] = [
    {id:'city-path-lines',type:'line',source:CITY_PATHS,paint:{'line-color':p.bike,'line-width':2*scale,'line-dasharray':[2,2]}},
    {id:'city-place-dots',type:'circle',source:CITY_POINTS,paint:{
      'circle-radius':radius,'circle-color':color,'circle-stroke-color':['case',isRail,p.stopStroke,p.halo],
      'circle-stroke-width':stroke,'circle-opacity':alpha,'circle-stroke-opacity':alpha}},
    // A count is never dropped by a collision (text-allow-overlap takes no
    // per-feature value, so it holds for every badge): each disc keeps its number.
    {id:'city-place-badges',type:'symbol',source:CITY_POINTS,layout:{
      'text-field':['case',small,'',['get','badge']],'text-font':[MAP_FONTS.medium],'text-size':['*',scale,['case',isBike,BIKE_COUNT_PX,12]],'text-allow-overlap':true,
      'symbol-sort-key':['get','priority']},paint:{'text-color':['case',spent,p.bikeSpentText,isBike,p.bikeText,p.halo],'text-halo-width':0}},
    // A venue is named at every zoom a surface draws it (the framed wall's
    // Kadar 8 on 1920 is about 12.86, the phone's Karta frames its "U
    // blizini" circle at about 12.7): a venue without its name is a
    // programme count nobody can place (review-w P2; lane p-map, production
    // 24 Sep). The framed wall names nothing else; everywhere else a
    // station's and an air station's names come in from PLACE_NAMES_ZOOM,
    // where the stations stop being a crowd -- their count or their mark
    // says them below it. Every venue name moves before it yields to a
    // passing pill (overlays.ts decision 17).
    {id:'city-place-labels',type:'symbol',source:CITY_POINTS,
      ...(mode==='venues'?{filter:['!',notVenueOrRail]}:{}),layout:{
      visibility:mode==='none'?'none':'visible',
      'text-field':mode==='venues'?['get','title']:['step',['zoom'],['case',notVenueOrRail,'',['get','title']],PLACE_NAMES_ZOOM,['case',isRail,'',['get','title']],STOP_LABEL_ZOOM,['get','title']],
      'text-font':[MAP_FONTS.medium],'text-size':12*scale,
      'text-variable-anchor-offset':nameAnchorOffsets(1.5),'text-justify':'auto',
      'text-max-width':12,'text-optional':true,'symbol-sort-key':['get','priority']},
      paint:{'text-color':p.label,'text-halo-color':p.halo,'text-halo-width':2}},
    {id:'city-place-selection',type:'circle',source:CITY_POINTS,filter:['==',['get','id'],selected??''],
      paint:{'circle-radius':20*scale,'circle-opacity':0,'circle-stroke-color':p.selection,'circle-stroke-width':3}},
  ];
  // Layout visibility, not opacity: these features neither render nor occupy symbol placement.
  return isolatedRouteId == null ? layers : layers.map((layer) => ({ ...layer, layout: { ...layer.layout, visibility: 'none' } }));
}
