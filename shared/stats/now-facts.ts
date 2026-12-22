/** The app's own state, written once an hour (worker/stats/publish-now.ts). */
export interface NowFacts {
  version: 1;
  at: string;
  /** ZET's timetable in use: its number, when ZET published it, until when the departures cut from it reach. */
  timetable: { version: string; publishedAt: string; validUntil: string } | null;
  /** `id` is a module's, or "module/part" for one source of several behind it; `at` is when it was last read. */
  sources: { id: string; live: boolean; at: string | null }[];
  /** Timetables the app took over by itself, the newest last; `at` is when it was ready. */
  renewals?: { version: string; at: string }[];
  /** What the app looks at every ten minutes; null is not known just now. */
  checks?: {
    /** Age of ZET's newest positions, seconds. */
    liveAge: number | null;
    /** Trips on the road, and how many of them the timetable in use doesn't know. */
    trips: { total: number; unknown: number } | null;
    /** Bytes in R2, added up once a day. */
    stored: number | null;
    /** The database's free day is used up. */
    dayLimit: boolean;
    /** Problems someone would be written to about, by name, with their beginning. */
    problems: { id: string; since: string }[];
    /** When the app last wrote an email about itself. */
    wroteAt: string | null;
  };
}
