import type { ObservationTimetable } from '../shared/motion/observation-timetable';
export function buildObservationTimetable(zip: Uint8Array, feedVersion: string): Promise<ObservationTimetable>;
