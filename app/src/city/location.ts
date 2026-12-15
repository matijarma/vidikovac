export interface LocationPoint { lon: number; lat: number }

export type LocationChoice =
  | { mode: 'none' }
  | { mode: 'fixed'; point: LocationPoint; label?: string; stopId?: string }
  | { mode: 'device' };

export interface DeviceFix extends LocationPoint { accuracy: number; at: number }

export interface LocationSnapshot {
  choice: LocationChoice;
  device: null | {
    status: 'acquiring' | 'available' | 'unavailable';
    fix: DeviceFix | null;
    reason?: 'permission' | 'unsupported' | 'timeout' | 'inaccurate' | 'stale' | 'hidden' | 'error';
  };
}

export interface ResolvedOrigin extends LocationPoint {
  label?: string;
  stopId?: string;
  mode: 'fixed' | 'device';
}

export const DEVICE_FIX_MAX_AGE_MS = 120_000;
export const DEVICE_FIX_MAX_ACCURACY_M = 250;

export function isLocationPoint(value: unknown): value is LocationPoint {
  if (!value || typeof value !== 'object') return false;
  const { lon, lat } = value as Partial<LocationPoint>;
  return typeof lon === 'number' && Number.isFinite(lon) && Math.abs(lon) <= 180
    && typeof lat === 'number' && Number.isFinite(lat) && Math.abs(lat) <= 90;
}

/** Shared validation for status reporting and the proximity gate. */
export function deviceFixIssue(fix: DeviceFix, now: number): 'error' | 'stale' | 'inaccurate' | undefined {
  if (!isLocationPoint(fix) || !Number.isFinite(fix.accuracy) || fix.accuracy < 0 || !Number.isFinite(fix.at)) return 'error';
  const age = now - fix.at;
  if (!Number.isFinite(age) || age < 0 || age >= DEVICE_FIX_MAX_AGE_MS) return 'stale';
  if (fix.accuracy > DEVICE_FIX_MAX_ACCURACY_M) return 'inaccurate';
}

/** The only proximity gate: recheck device age even if an expiry timer was throttled. */
export function usableOrigin({ choice, device }: LocationSnapshot, now: number): ResolvedOrigin | null {
  if (choice.mode === 'fixed' && isLocationPoint(choice.point)) {
    const { point: { lon, lat }, label, stopId } = choice;
    return { lon, lat, mode: 'fixed', ...(label !== undefined && { label }), ...(stopId !== undefined && { stopId }) };
  }
  if (choice.mode === 'device' && device?.status === 'available' && device.fix && !deviceFixIssue(device.fix, now)) {
    return { lon: device.fix.lon, lat: device.fix.lat, mode: 'device' };
  }
  return null;
}

/** @deprecated Temporary compatibility for callers not yet using optional origins. */
export interface LocationContext {
  kind: 'area' | 'device' | 'city';
  lon: number; lat: number; name: string;
}
/** @deprecated Legacy default for unmigrated callers only. No optional-origin equivalent. */
export function defaultLocation(): LocationContext {
  return {kind:'city',lon:15.97726,lat:45.81286,name:'Trg bana J. Jelačića'};
}
