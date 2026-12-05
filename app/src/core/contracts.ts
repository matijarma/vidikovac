import type { FeedItem, ModuleId, ModuleSnapshot } from '../../../worker/feed/schema';
import type { LayerId } from '../../../shared/layers';
import type { ScreenStop } from '../../../shared/stop-ref';
import type { PublicSelection } from '../../../worker/public-selection';
import type { LocaleCode } from '../i18n/i18n';
import type { ResolvedTheme, ThemePreference } from '../ui/theme';
import type { MobilitySnapshot, WasteSnapshot } from './mobility';
import type { LastRunSnapshot } from './lastrun';
import type { NotifyFlags } from './notify-store';
import type { SavedStore } from './saved-store';
import type { CityState } from '../../../shared/city/types';
import type { LocationContext } from '../city/location';
import type { PlaceContext } from '../city/place';
import type { BoardCache } from '../city/boards';
import type { Frame, FrameLine } from '../../../shared/city/frame';
import type { WrittenSentence } from '../../../shared/kiosk/sentence';
import type { ExternalTextKind } from '../../../shared/kiosk/external-text';

export { publicItemKey, parseSelection, selectionParams } from '../../../worker/public-selection';
export type { PublicSelection } from '../../../worker/public-selection';

export type { ScreenStop } from '../../../shared/stop-ref';

export interface ViewState {
  layer: LayerId;
  selection: PublicSelection | null;
  filters: Readonly<Record<string, string>>;
}

export interface ScreenContext {
  surface: 'phone' | 'desktop' | 'kiosk';
  locale: LocaleCode;
  theme: ResolvedTheme;
  themePreference: ThemePreference;
  lightweight: boolean;
  reducedMotion: boolean;
  stop?: ScreenStop;
}

export type FeedSnapshots = Partial<Record<ModuleId, ModuleSnapshot>>;
export type FeedErrors = Partial<Record<ModuleId, string>>;

/** Why the cast button is disabled, when it is (D5): no screen on the session, a one-hop
 *  peer (never the driver), the session frozen, or the socket still connecting. */
export type CastReason = 'no-screen' | 'peer' | 'frozen' | 'connecting' | 'screen-offline' | 'unsupported';

/** The cast button's state, computed once by the dashboard and read by the presentation
 *  panel and the transport detail head alike (D5). */
export interface CastState {
  can: boolean;
  reason: CastReason | null;
  screenLabel: string | null;
  stopName: string | null;
}

/** The place's "U blizini" list as a personal surface prints it (§12, probe §15.6): WP1's rows for
 *  `place` (city/nearby.ts selectNearby over city/feed.ts nearbyInput) in the shared nearby markup. */
export interface NearbyList {
  /** section[data-testid=nearby] > [data-testid=nearby-head] + ol[data-testid=nearby-rows]. */
  html: string;
  /** The measured circle as the head prints it, "2 km · ~15 min" (kiosk.nearby.pill). */
  pill: string;
  /** The measured circle, metres (shared/city/frame.ts frameRadiusM): what the map frames around the place. */
  radiusM: number;
  /** The points of the shown rows of kinds open, opening, cut, road and rail, for Karta's marks (R0; a rain row's
   *  point is a station, not the rain). */
  marks?: readonly NearbyMark[];
}

/** One breadth row's point on Karta: a catalogue place or a rail station by its own id, any other `nearby:<row id>`. */
export interface NearbyMark {
  id: string; title: string; lon: number; lat: number; kind: string;
  /** A `nearby:` mark's row as the sheet opens it on a tap (city/nearby-markup.ts nearbyRowDetail): a mark without a
   *  record of its own, so the sheet shows the row it stands for (F5). */
  detail?: string;
  /** The text kind the row's title was vetted under, for the sheet's peek, which prints the title again. */
  titleKind?: ExternalTextKind;
}

/** Additive controller hooks used by all new surfaces; no global browser dependency. */
export interface ExperienceActions {
  location?: LocationContext;
  /** The phone's place (city/place.ts resolvePlace): the screen's place or stop, a saved stop, the stop
   *  nearest the reference, or Trg bana J. Jelačića; titles Sada and names the stop its departures come from. */
  place?: PlaceContext;
  /** The place's "U blizini" list, at most `cap` rows, the same rows Sada lists; the Karta sheet shows
   *  it while nothing is typed or selected. Supplied by the page; null while the rows are not in hand
   *  yet. Absent where no list exists (the kiosk's paired board, a unit context). */
  nearby?: (cap: number) => NearbyList | null;
  /** Karta is the map half of the desk pair: Sada stands beside it with the same departures and "U blizini" rows,
   *  so the idle sheet lists nothing of its own (round 2, desktop F3). */
  pair?: boolean;
  setLocation?: (location: LocationContext) => void;
  boards?: BoardCache;
  onLocalData?: () => void;
  city?: CityState;
  ensureCity?: (ids: readonly string[]) => void;
  /** Disposes persistent workspace listeners when the owning surface ends. */
  onDispose?: (dispose:()=>void)=>void;
  view?: ViewState;
  screen?: ScreenContext;
  errors?: FeedErrors;
  navigate?: (layer: LayerId, selection?: PublicSelection | null) => void;
  setFilter?: (key: string, value: string) => void;
  onRetry?: (module: ModuleId) => void;
  onItemExport?: (kind: 'ics' | 'geojson' | 'print', item: FeedItem, snapshot: ModuleSnapshot) => void;
  onItemCopy?: (item: FeedItem, snapshot: ModuleSnapshot) => void;
  onItemShare?: (item: FeedItem, snapshot: ModuleSnapshot) => void;
  /** Local tile highlighting only, never a push (spec §4.9). */
  notify?: NotifyFlags;
  /** Read-only: a layer only checks and lists what is saved, it never mutates the store directly. */
  saved?: Pick<SavedStore, 'list' | 'has'>;
  cast?: CastState;
  /** The stop catalogue (`loadStops`), fetched once per session: the place and its departures stop are resolved from it (D16). */
  stops?: readonly ScreenStop[];
  /** The stop catalogue's last load failed (the page asks again a bounded number of times); absent or false while it loads or once it is in hand. */
  stopsDown?: boolean;
  /** The nearest bike-share and parking stations (plan T3.2, D7): undefined until
   *  FEED_BIKES / FEED_PARKING turn on with their worker module. */
  bikes?: MobilitySnapshot;
  parking?: MobilitySnapshot;
  /** The city's waste pickups (plan T3.2, D7): undefined until FEED_WASTE turns on. */
  waste?: WasteSnapshot;
  /** The screen stop's last scheduled departures per line (T3.1, behind FEED_LASTRUN): loaded once per
   *  session from GTFS static, null until it answers or without a stop; never read from zet-rt. */
  lastRun?: LastRunSnapshot | null;
  /** Sada's sentence card (seam S6, the page's rotation of fetchSentences / templateSentences): null says there is none
   *  to show; 'busy' holds the card while the city's fleet is on its way (its state decides the first sentence);
   *  absent, Sada writes the first template sentence of its own facts (city/feed.ts). */
  sentence?: WrittenSentence | 'busy' | null;
  /** The screen's Kadar (ScreenMetadata.frame): how many stops around the place the circle counts; the whole city or
   *  an absent Kadar count the default's stops (shared/city/frame.ts frameStopsOf). */
  frame?: Frame;
  /** The tram lines in call order (shared/city/frame.ts frameLinesOf, from the network the map loads), so the phone's
   *  circle is measured along the lines as the wall's is; absent, frameRadiusM answers its fallback among trams. */
  frameLines?: readonly FrameLine[];
}

/** Versioned regional basemap; hosting and source credits are not supplied by feeds. */
export const MAP_CONFIG = Object.freeze({
  version: 'zagreb-v1',
  tiles: '/maps/zagreb-v1/{z}/{x}/{y}.mvt',
  glyphs: '/maps/fonts/{fontstack}/{range}.pbf',
  sprite: '/maps/sprites/light',
  darkSprite: '/maps/sprites/dark',
  bounds: [15.70, 45.50, 16.30, 46.02] as [number, number, number, number],
  minzoom: 0,
  maxzoom: 14,
  attribution: '© OpenStreetMap contributors · Protomaps',
});
