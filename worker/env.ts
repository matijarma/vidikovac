export interface RateLimiter {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

export interface Env {
  CF_VERSION_METADATA?: { id: string; tag?: string; timestamp?: string };
  ASSETS: Fetcher;
  METRICS_DO: DurableObjectNamespace;
  TWIN_DO: DurableObjectNamespace;
  HISTORY_DO?: DurableObjectNamespace;
  CATALOGUE_DO?: DurableObjectNamespace;
  /** Every feed module, radar, city live data and /open/ (worker/do/feed-do.ts). */
  FEED_DO: DurableObjectNamespace;
  /** Manifest, departures, arrivals, the statistics catalogue and readiness (worker/do/city-do.ts). */
  CITY_DO?: DurableObjectNamespace;
  RL_OPEN: RateLimiter;
  /** Map tile misses per IP (worker/routes/maps.ts), a larger budget than RL_OPEN's: one map view loads many tiles.
   *  Optional: without it the tile route charges RL_OPEN under its own key. */
  RL_TILES?: RateLimiter;
  MAPS?: R2Bucket;
  /** Raw ZET realtime frames for replay (worker/twin/record.ts); absent in a worktree without the bucket. */
  RECORDINGS?: R2Bucket;
  /** Unset means production. Test bypasses require exactly "test". */
  APP_ENV?: string;
  /** Only "live" permits autonomous producers; absent/invalid values keep migration bootstrap closed. */
  DEPLOYMENT_MODE?: string;
  /** Production source: off, old-raw-relay, or direct-zet. Unknown means off. */
  ZET_ACQUISITION_SOURCE?: string;
  /** First canonical NEW Europe/Zagreb civil day; legacy imports own earlier days. Required for live mode. */
  HISTORY_CANONICAL_FROM?: string;
  /** OLD Access service credentials, sent solely to the fixed private raw relay. Never use NEW admin credentials here. */
  ZET_RELAY_ACCESS_CLIENT_ID?: string;
  ZET_RELAY_ACCESS_CLIENT_SECRET?: string;
  /** The twin's phase on its poll grid (epoch % interval === phase), ms (worker/twin/poll.ts pollPhaseMs); default 5000. */
  ZET_POLL_PHASE_MS?: string;
  /** The twin's poll and alarm interval, ms (worker/twin/poll.ts pollIntervalMs): 10000 to 30000 in steps of 5000,
   *  default 10000; anything else is clamped to 10000 and logged once. The S1/S2 fallback valve (docs/free-plan-budget.md). */
  ZET_POLL_INTERVAL_MS?: string;
  /** "off" pauses optional engagement ingestion; nonce cleanup remains active. */
  ENGAGEMENT_ENABLED?: string;
  /** Keys the page-engagement tokens (worker/engagement.ts); a secret, at least 16 characters. */
  ENGAGEMENT_SECRET?: string;
  /** Workers Builds deploy hook, a secret address: a POST starts the build that renews ZET's timetable (worker/city/release-keeper.ts). */
  RELEASE_DEPLOY_HOOK?: string;
  /** Cloudflare's email binding and the one verified address alerts go to, a secret (worker/city/alerts.ts). Without both, none are sent. */
  EMAIL?: SendEmail;
  ALERT_EMAIL_TO?: string;
  CF_ACCESS_TEAM_DOMAIN?: string;
  CF_ACCESS_AUD?: string;
  /**
   * Test-only admin bypass: verifyAccess accepts a request carrying header
   * `x-e2e-admin-bypass` equal to this value, and ONLY when APP_ENV is
   * explicitly "test".
   */
  E2E_ADMIN_BYPASS?: string;
}
