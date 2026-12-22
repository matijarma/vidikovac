import type { ObservationTimetableV2, ObservationTrip } from '../shared/motion/observation-timetable';
export function compactTrips(trips: Record<string, ObservationTrip>): Pick<ObservationTimetableV2, 'patterns' | 'pickups' | 'profiles' | 'trips'>;
export function buildObservationTimetable(zip: Uint8Array, feedVersion: string): Promise<ObservationTimetableV2>;
