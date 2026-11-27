/** Source-built permission and ORIGINAL occurrence ledger. Missing legacy
 * columns remain unknown. No pattern medians are scheduled opportunities. */
export interface ObservationTimetable {
  version: 1;
  feedVersion: string;
  sourceSha256: string;
  services: Record<string, { start: string; end: string; weekdays: number[]; exceptions: Record<string, boolean> }>;
  trips: Record<
    string,
    { service: string; stops: [id: string, arrivalSec: number, departureSec: number, pickup: boolean | null][] }
  >;
}
export function operates(table: ObservationTimetable, service: string, date: string): boolean {
  const s = table.services[service];
  if (!s) return false;
  if (date in s.exceptions) return s.exceptions[date];
  return date >= s.start && date <= s.end && s.weekdays.includes(new Date(date + 'T12:00:00Z').getUTCDay());
}
