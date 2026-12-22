/** The app's own state, written once an hour (worker/stats/publish-now.ts). */
export interface NowFacts {
  version: 1;
  at: string;
  /** ZET's timetable in use: its number, when ZET published it, until when the departures cut from it reach. */
  timetable: { version: string; publishedAt: string; validUntil: string } | null;
  /** `id` is a module's, or "module/part" for one source of several behind it; `at` is when it was last read. */
  sources: { id: string; live: boolean; at: string | null }[];
}
