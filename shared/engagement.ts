// The closed, identifier-free aggregate dimensions and wire messages for the
// optional first-party page-engagement collector. A token is valid for one
// document only; it is never a visitor identifier or a cross-page session.

// `dashboard` is the app at / (the wire value kept from when the app lived at /d/); `about` is /o-aplikaciji/.
export const ENGAGEMENT_SURFACES = [
  'dashboard', 'about', 'statistika', 'snimka', 'proposal', 'sources', 'privacy', 'accessibility',
] as const;
export type EngagementSurface = (typeof ENGAGEMENT_SURFACES)[number];

/** One cohort: everyone is the public. The two session cohorts left with the screens (December 2026). */
export const ENGAGEMENT_COHORTS = ['public'] as const;
export type EngagementCohort = (typeof ENGAGEMENT_COHORTS)[number];

export const ENGAGEMENT_MILESTONES = ['visible', 'engaged'] as const;
export type EngagementMilestone = (typeof ENGAGEMENT_MILESTONES)[number];
export const ENGAGEMENT_EVENTS = ['page_visible', 'page_engaged'] as const;
export type EngagementEvent = (typeof ENGAGEMENT_EVENTS)[number];

export const ENGAGEMENT_START_PATH = '/api/engagement/start';
export const ENGAGEMENT_EVENT_PATH = '/api/engagement/event';
export const ENGAGEMENT_VISIBLE_MS = 10_000;
export const ENGAGEMENT_TOKEN_TTL_MS = 15 * 60_000;
export const ENGAGEMENT_BODY_MAX_BYTES = 512;
/**
 * The most SQL rows page engagement may write in one Zagreb day (the nonce rows, the counter cells, the meter and the
 * cleanup of expired nonces, as the storage counts them). Past it MetricsDO stops counting until the next day: one
 * event costs a few rows, so this is a few thousand openings, and a capped day on top of every class's baseline stays
 * inside the Free limit's headroom (test/budget/metrics.workers.test.ts).
 */
export const ENGAGEMENT_DAY_ROWS_CAP = 20_000;

export interface EngagementStartRequest {
  surface: EngagementSurface;
}

export interface EngagementStartResponse {
  token: string;
  serverNow: number;
  notBefore: number;
  expiresAt: number;
}

export interface EngagementEventRequest {
  token: string;
  milestone: EngagementMilestone;
}

/** Signed by the Worker. No room, user, address, referrer or device identity. */
export interface EngagementClaims {
  nonce: string;
  surface: EngagementSurface;
  cohort: EngagementCohort;
  issuedAt: number;
  notBefore: number;
  expiresAt: number;
}

export function isEngagementSurface(value: unknown): value is EngagementSurface {
  return typeof value === 'string' && (ENGAGEMENT_SURFACES as readonly string[]).includes(value);
}

export function isEngagementCohort(value: unknown): value is EngagementCohort {
  return typeof value === 'string' && (ENGAGEMENT_COHORTS as readonly string[]).includes(value);
}

export function isEngagementMilestone(value: unknown): value is EngagementMilestone {
  return value === 'visible' || value === 'engaged';
}
