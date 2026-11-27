// Wire contract between the Worker, the Durable Objects and the browser code.
// Shared by worker/ and app/src/ (imported by relative path from both), so it
// must stay free of runtime dependencies.
import type { Frame } from '../shared/city/frame';
import type { ScreenPlace, ScreenPlaceInput } from '../shared/city/place';
import type { PresentationCommand, PresentationResult, PresentationState, ScreenPresentation } from './presentation';

export type { Frame, FrameStops } from '../shared/city/frame';
export type { ScreenPlace, ScreenPlaceInput } from '../shared/city/place';

/** Crockford base32: 0-9 and A-Z without I, L, O, U. 32 symbols, `byte % 32` is unbiased. */
export const CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
export const CODE_LENGTH = 8;
/** Codes are displayed and typed as ABCD-EFGH. */
export const CODE_DISPLAY_SPLIT = 4;
/** Slots per batch a beacon mints at once (20 x 30 s = 10 minutes of display). */
export const CODES_PER_BATCH = 20;
/** A code is redeemable from slotStart - CODE_EARLY_MS to slotEnd + CODE_GRACE_MS. */
export const CODE_EARLY_MS = 5_000;
export const CODE_GRACE_MS = 30_000;

/** Beacon ids are 8 characters from CODE_ALPHABET (same alphabet as codes, not secret). */
export const BEACON_ID_LENGTH = 8;

export type BeaconKind = 'kiosk' | 'phone';
export type VenueType = 'kafic' | 'knjiznica' | 'cetvrt' | 'udruga' | 'zet' | 'ostalo';
export type Role = 'kiosk' | 'scanner' | 'phone';

export interface ScreenStop {
  id: string;
  name: string;
  lon: number;
  lat: number;
  routes: string[];
  /** One of the 17 gradske četvrti from the stop's coordinates; absent when the stop lies outside every polygon. */
  district?: string;
}

export interface ScreenMetadata {
  kind: 'temporary' | 'venue';
  expiresAt: number | null;
  stop: ScreenStop | null;
  /** The area the screen is set to: one of the 17 gradske četvrti, or 'zagreb' for the whole city. */
  area?: string;
  /**
   * What the screen is about: a tram or bus stop, or a typed address (shared/city/place.ts).
   * Stored as null when the operator left the field empty or chose "Cijeli grad"; the read
   * path then enriches it with Trg bana Jelačića (DEFAULT_PLACE_STOP_ID), so the list and
   * the departures always have a place. Absent on records and clients from before place-v2.
   */
  place?: ScreenPlace | null;
  /**
   * False when the place is the read-path default (the field was left empty or "Cijeli grad"
   * was chosen): `place` then carries Trg bana Jelačića for the list and the departures, but
   * the map keeps the whole-city window. True when the operator chose the place.
   */
  placeSet?: boolean;
  /** The wall's Kadar: 2 / 4 / 6 tram stops around the place, or the whole city (shared/city/frame.ts). */
  frame?: Frame;
  /**
   * A DEV screen (worker/routes/dev.ts): opened with ?DEV, never paired with a code, counted
   * nowhere. Absent on every other screen, so their records and frames keep their shape.
   */
  dev?: true;
}

/** Capabilities a kiosk socket may announce in its 'auth' frame; the DO keeps only these. */
export const BEACON_CAPABILITIES = ['city-v1', 'place-v2'] as const;
export type BeaconCapability = (typeof BEACON_CAPABILITIES)[number];

/** One 'screen-set' per socket per this window; the rest are answered 'screen-set-rate' and change nothing (a settings panel must not be a way to mint batches). */
export const SCREEN_SET_MIN_MS = 5_000;

/**
 * The error words a 'screen-set' can be answered with ({ t: 'error', error }). 'bad-area' and
 * 'bad-stop' answer version 1; 'bad-place' and 'bad-frame' only ever answer version 2;
 * 'screen-set-rate' answers either inside SCREEN_SET_MIN_MS.
 */
export type ScreenSetError = 'bad-area' | 'bad-stop' | 'bad-place' | 'bad-frame' | 'screen-set-rate';
export const SCREEN_SET_ERRORS: readonly ScreenSetError[] = ['bad-area', 'bad-stop', 'bad-place', 'bad-frame', 'screen-set-rate'];

/** Minted code slot, sent to the beacon client in batches. */
export interface CodeSlot {
  code: string;
  /** Unix ms. */
  slotStart: number;
  slotEnd: number;
}

// ---- HTTP: POST /api/scan ------------------------------------------------

export interface ScanRequest {
  code: string;
}

export type ScanError =
  | 'bad-request'
  | 'code-unknown'
  | 'code-expired'
  | 'code-used'
  | 'screen-offline'
  | 'same-network'
  | 'slow-down'
  | 'rate-limited'
  | 'revoked';

export interface ScanOk {
  roomId: string;
  ticket: string;
  beaconType: BeaconKind;
  venueType: VenueType | null;
  /** One of the 17 gradske četvrti, or null for a phone beacon. */
  area: string | null;
  /** Unix ms. */
  expiresAt: number;
  participants: number;
  /** Operator label of the screen, e.g. "Kavana Velebit"; null for a phone. */
  screenLabel: string | null;
  screen?: ScreenMetadata;
}

export interface ScanFail {
  error: ScanError;
  /** Human message in Croatian, safe to show. */
  message: string;
}

// ---- HTTP: POST /api/admin/beacons (Access-gated) -------------------------

export interface CreateBeaconRequest {
  venueType: VenueType;
  area: string;
  operatorLabel: string;
  /** Optional GTFS stop id shown on the kiosk teaser. */
  stopId?: string;
  /** The screen's place (place-v2); the server resolves a stop's name and point from its own table. */
  place?: ScreenPlaceInput;
  frame?: Frame;
}

export interface CreateBeaconResponse {
  beaconId: string;
  /** Shown once; the kiosk stores it in localStorage. */
  secret: string;
  provisionUrl: string;
  screen?: ScreenMetadata;
}

// ---- WebSocket: /ws/beacon/:beaconId (kiosk <-> BeaconDO) ------------------

export type BeaconClientMessage =
  | { t: 'auth'; hmac: string; presentationVersion?: 1; capabilities?: string[] }
  | { t: 'presented'; version: 1; revision: number; status: 'displayed' | 'unavailable' }
  | { t: 'presentation-stop'; version: 1; revision: number }
  // The screen's own settings panel: the stop it centres on (null for none)
  // and the area it frames. The DO validates both (screenStop, isAreaSlug),
  // stores them and answers with a 'codes' frame carrying the new screen.
  // Version 1 stays accepted indefinitely (open tabs and venue screens keep
  // sending it); errors 'bad-area', 'bad-stop', 'screen-set-rate'.
  | { t: 'screen-set'; version: 1; stopId: string | null; area: string }
  // Version 2 (capability 'place-v2'): the place (null = the whole city, read
  // back as Trg bana Jelačića with placeSet false) and the frame. A stop place
  // carries only its id; the DO fills name and point from its own table.
  // Errors 'bad-place', 'bad-frame', 'screen-set-rate'.
  | { t: 'screen-set'; version: 2; place: ScreenPlaceInput | null; frame: Frame }
  | { t: 'more' } // request the next code batch
  | { t: 'ping' } // keepalive, answered by the DO's auto-response without waking it
  | { t: 'pong' };

export type BeaconServerMessage =
  | { t: 'challenge'; nonce: string }
  | { t: 'codes'; batch: CodeSlot[]; serverNow: number; screen?: ScreenMetadata }
  | { t: 'unlocked'; roomId: string; ticket: string; expiresAt: number }
  | { t: 'paired'; expiresAt: number }
  | { t: 'presentation'; presentation: ScreenPresentation }
  | { t: 'revoked' }
  | { t: 'pong' }
  | { t: 'error'; error: string };

/** Keepalive pair for every socket: client sends KEEPALIVE_REQUEST, the DO auto-responds KEEPALIVE_RESPONSE. */
export const KEEPALIVE_REQUEST = '{"t":"ping"}';
export const KEEPALIVE_RESPONSE = '{"t":"pong"}';

// ---- WebSocket: /ws/room/:roomId (scanner, kiosk, phone <-> RoomDO) --------

export type RoomClientMessage =
  | { t: 'join'; ticket: string }
  | { t: 'resume'; resumeToken: string }
  | { t: 'view'; layer: LayerId; params?: Record<string, string> }
  | { t: 'present'; command: PresentationCommand }
  | { t: 'presentation-get' }
  | { t: 'share' }
  | { t: 'event'; name: ClientEvent; dim?: string }
  | { t: 'ping' };

export type RoomServerMessage =
  | {
      t: 'joined';
      role: Role;
      expiresAt: number;
      serverNow: number;
      resumeToken: string;
      dataToken: string;
      participants: number;
      screen?: ScreenMetadata;
      presentation?: PresentationState;
    }
  | { t: 'view'; layer: LayerId; params?: Record<string, string> }
  | { t: 'presentation'; state: PresentationState }
  | { t: 'presentation-result'; result: PresentationResult }
  | { t: 'codes'; batch: CodeSlot[]; serverNow: number }
  | { t: 'count'; participants: number }
  | { t: 'expiring'; secondsLeft: number }
  | { t: 'expired' }
  | { t: 'pong' }
  | { t: 'error'; error: string };

/** WebSocket close code sent with 'expired'. */
export const CLOSE_SESSION_EXPIRED = 4000;
/** Beacon socket closed after three failed challenge answers. */
export const CLOSE_AUTH_EXHAUSTED = 4002;
/** Beacon revoked by the operator; codes are void. */
export const CLOSE_REVOKED = 4003;
/** A newer socket replaced this one (same beacon or same resume token). */
export const CLOSE_REPLACED = 4004;

/**
 * Kiosk challenge answer: hmac = base64url_unpadded(HMAC-SHA256(key = utf8(secret),
 * message = utf8(nonce))). The secret is the raw provisioning secret string;
 * no hashing of the secret before use. Implemented identically in
 * worker/do/beacon-do.ts and app/src/beacon.ts.
 */
export const BEACON_AUTH = 'HMAC-SHA256(utf8(secret), utf8(nonce)) as unpadded base64url';

export type LayerId =
  | 'grad-sada'
  | 'u-pokretu'
  | 'zrak-i-nebo'
  | 'sigurnost'
  | 'uprava-i-pravo'
  | 'kultura';

export const LAYERS: readonly LayerId[] = [
  'grad-sada',
  'u-pokretu',
  'zrak-i-nebo',
  'sigurnost',
  'uprava-i-pravo',
  'kultura',
];

/** Client-side counter events; anything else is dropped by the room. */
export const CLIENT_EVENTS = ['panel_open', 'export'] as const;
export type ClientEvent = (typeof CLIENT_EVENTS)[number];

/** The dim of an 'export' event; shared by the room's allowlist and the app's export actions. */
export const EXPORT_KINDS = ['copy', 'share', 'ics', 'geojson', 'print'] as const;
export type ExportKind = (typeof EXPORT_KINDS)[number];

/**
 * Croatian sentences for every ScanError, the single source for the Worker's
 * ScanFail.message and for app/src/i18n/hr.json (scan.errors.*), which a test
 * asserts equal. English lives only in en.json.
 */
export const SCAN_MESSAGES_HR: Record<ScanError, string> = {
  'bad-request': 'Kod nije u ispravnom obliku.',
  'code-unknown': 'Taj kod ne postoji ili je prošao. Pogledaj zaslon i skeniraj ponovno.',
  'code-expired': 'Kod je istekao. Zaslon već pokazuje novi.',
  'code-used': 'Taj je kod već iskorišten. Pričekaj novi na zaslonu.',
  'screen-offline': 'Zaslon je trenutačno bez veze. Pokušaj za minutu.',
  'same-network': 'Ovaj kod trenutačno nije moguće iskoristiti s ove veze. Skeniraj ponovno.',
  'slow-down': 'Previše pokušaja. Pričekaj minutu.',
  'rate-limited': 'Previše pokušaja s ove mreže. Pričekaj minutu.',
  revoked: 'Ovaj je zaslon isključen.',
};

/** Server-truth counter events written by the Worker and the DOs. */
export const SERVER_EVENTS = [
  'session_start',
  'session_end',
  'scan_fail',
  'kiosk_online',
  'source_fetch',
  'hitno_view',
  'over_cap',
  'evaluation',
  // R-TE3: the twin's tick outcome (dim1 ok|unchanged|error|stale_index|regressed|future, dim2 cold|warm)
  // and its hindsight error histogram (dim1 horizon 10s|30s|60s, dim2 bucket
  // lt25|lt50|lt100|lt200|ge200 metres); percentiles on /stats derive from the buckets.
  // dim1 also carries `overrides_unreadable`, written once per attempt to load
  // the owner's stop-dwell-overrides.json when it would not parse (I3): not an
  // outcome of the tick but a fault of the same object, and every hand-written
  // dwell default is out of the planner for as long as it counts.
  'twin_tick',
  'twin_measurement',
  // Actual acquisition attempts and independent model-processing outcomes.
  'twin_acquisition',
  'twin_processing',
  'twin_hindsight',
  // Round F: the same graded fixes by sign (dim1 horizon, dim2
  // ahead_ge50|within50|behind_ge50): the plan ahead of the tram is the
  // failure the round forbids, so its share is the number /stats leads with.
  'twin_hindsight_sign',
  // E3: what the ordering register did this tick (dim1
  // established|dropped|hold|push|concession|swap, dim2 the kind). Every one
  // is an EVENT of the tick, because this table sums over the hour: the
  // standing count of relations is a gauge and stays off the wire. A
  // concession and a swap are the only two ways a standing order may
  // reverse, which is what makes an overtake countable at all.
  'twin_order',
  // F11: what the planner had to intervene about this tick (dim1
  // floor|junction_wait|stand_fix|eta_bound_skipped, dim2 the kind). `floor`
  // is an anchor inside the GPS scatter behind the plan already published,
  // `junction_wait` a wait booked at a crossing trams actually stop at,
  // `stand_fix` a tram kept at its platform that the old rule would have
  // driven off, `eta_bound_skipped` a TripUpdate's "you have departed" the
  // planner refused to believe about the very next stop.
  'twin_plan',
  // R-TE18: the hourly HEAD of ZET's static GTFS against the artefacts' build
  // time (dim1 current|newer|unknown|error); "newer" is the call to rebuild.
  'static_watch',
  // The optional page-engagement collector (shared/engagement.ts ENGAGEMENT_EVENTS;
  // dim1 the surface, dim2 the cohort public|session-venue|session-evaluation).
  // Written ONLY by MetricsDO.recordEngagement, once per signed one-document
  // token, in the token's opening Zagreb hour; recordMany drops them. Server
  // events, never CLIENT_EVENTS: a room socket cannot write them. Outside the
  // City's set (worker/stats/export.ts CITY_EXCLUDED_EVENTS) and publicCells.
  'page_visible',
  'page_engaged',
] as const;
export type ServerEvent = (typeof SERVER_EVENTS)[number];

/** Every dim1 the twin writes under `twin_tick`: the outcomes of a tick
 *  (worker/do/twin-do.ts TickOutcome, which is this list less
 *  `overrides_unreadable`) plus `overrides_unreadable`, which is not an
 *  outcome of a tick but a fault of the same object -- the owner's
 *  stop-dwell-overrides.json would not parse, so every hand-written dwell
 *  default is out of the planner (I3). `regressed` (a header older than the
 *  last) and `future` (a header more than 30 s ahead of the clock) were
 *  appended in October 2026: frames the twin does not take as new. */
export const TWIN_TICK_DIMS = ['ok', 'unchanged', 'error', 'stale_index', 'overrides_unreadable', 'regressed', 'future', 'deferred'] as const;
export type TwinTickDim = (typeof TWIN_TICK_DIMS)[number];

// ---- Data token (stateless, verified by the Worker) -------------------------

/** base64url(roomId) + '.' + expiresAtMs + '.' + base64url(HMAC-SHA256(SESSION_SECRET, roomId + '|' + expiresAtMs)) */
export type DataToken = string;
