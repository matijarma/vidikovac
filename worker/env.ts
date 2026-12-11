export interface RateLimiter {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

export interface Env {
  CF_VERSION_METADATA?: { id: string; tag?: string; timestamp?: string };
  ASSETS: Fetcher;
  FEED: KVNamespace;
  BEACON_DO: DurableObjectNamespace;
  ROOM_DO: DurableObjectNamespace;
  INDEX_DO: DurableObjectNamespace;
  METRICS_DO: DurableObjectNamespace;
  TWIN_DO: DurableObjectNamespace;
  HISTORY_DO?: DurableObjectNamespace;
  /** OLD-only cutover guard; leaves ingestion and hourly waiting estimates intact. */
  OLD_HISTORY_EXPORTS_PAUSED?: string;
  CATALOGUE_DO?: DurableObjectNamespace;
  RL_SCAN: RateLimiter;
  RL_DATA: RateLimiter;
  RL_OPEN: RateLimiter;
  MAPS?: R2Bucket;
  /** Raw ZET realtime frames for replay (worker/twin/record.ts); absent in a worktree without the bucket. */
  RECORDINGS?: R2Bucket;
  /** Workers AI, used only by the live sentence service that picks the header
   *  sentence's templates (worker/feed/sentences.ts); the per-item brief pass is
   *  retired (WP5 B1). Optional: unit tests and a `wrangler dev` without the
   *  binding must keep working, and the service then answers from its template fallback. */
  AI?: Ai;
  /** Unset means production. Test bypasses require exactly "test". */
  APP_ENV?: string;
  /** "off" pauses optional engagement ingestion; nonce cleanup remains active. */
  ENGAGEMENT_ENABLED?: string;
  // Runtime values, all optional: code falls back to the defaults in config.ts.
  SESSION_SECRET?: string;
  NET_KEY_SECRET?: string;
  SESSION_MINUTES?: string;
  PEER_MINUTES?: string;
  CODE_ROTATE_SECONDS?: string;
  NETWORK_CHECK?: string; // retired, ignored; retained only for old deployment configuration
  SCAN_TURNSTILE?: string; // on | off
  CF_ACCESS_TEAM_DOMAIN?: string;
  CF_ACCESS_AUD?: string;
  /** Separate Access app audience: accepted only for GET of the exact raw-relay path. Never an operator/admin audience. */
  CF_ACCESS_RELAY_AUD?: string;
  /**
   * Test-only admin bypass: verifyAccess accepts a request carrying header
   * `x-e2e-admin-bypass` equal to this value, and ONLY when networkCheck(env)
   * is explicitly APP_ENV=test. The retired NETWORK_CHECK flag cannot enable it.
   */
  E2E_ADMIN_BYPASS?: string;
}
