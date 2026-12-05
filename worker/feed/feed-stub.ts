// The contract between FeedDO (worker/do/feed-do.ts) and its callers: the
// header that carries an answer's edge lifetime, and the origin of a request
// a caller makes to the object itself. The router addresses the one instance
// as FEED_DO_NAME (worker/do/names.ts).

/** Seconds the edge may keep a FeedDO answer; the router turns it into s-maxage and never forwards it. */
export const TTL_HEADER = 'x-kajima-ttl';
/** The origin of a request a caller makes to FeedDO itself (the path is what it reads). */
export const FEED_ORIGIN = 'https://feed.kajima.internal';
