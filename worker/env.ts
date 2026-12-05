export interface RateLimiter {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

export interface Env {
  CF_VERSION_METADATA?: { id: string; tag?: string; timestamp?: string };
  ASSETS: Fetcher;
  FEED: KVNamespace;
  METRICS_DO: DurableObjectNamespace;
  TWIN_DO: DurableObjectNamespace;
  HISTORY_DO?: DurableObjectNamespace;
  CATALOGUE_DO?: DurableObjectNamespace;
  /** Stub until the rework's feed lane (worker/do/feed-do.ts). */
  FEED_DO?: DurableObjectNamespace;
  /** Stub until the rework's city lane (worker/do/city-do.ts). */
  CITY_DO?: DurableObjectNamespace;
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
  /** Keys the page-engagement tokens (worker/engagement.ts); a secret, at least 16 characters. */
  ENGAGEMENT_SECRET?: string;
  CF_ACCESS_TEAM_DOMAIN?: string;
  CF_ACCESS_AUD?: string;
  /**
   * Test-only admin bypass: verifyAccess accepts a request carrying header
   * `x-e2e-admin-bypass` equal to this value, and ONLY when APP_ENV is
   * explicitly "test".
   */
  E2E_ADMIN_BYPASS?: string;
}
