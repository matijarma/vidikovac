import { DEVICE_FIX_MAX_AGE_MS, deviceFixIssue, isLocationPoint, type DeviceFix, type LocationChoice, type LocationSnapshot } from '../city/location';
import type { ScreenStop } from './contracts';
import type { SavedRef } from './saved-store';

export type FixedLocationInput = Omit<Extract<LocationChoice, { mode: 'fixed' }>, 'mode'>;

export interface LocationStoreDeps {
  storage?: Pick<Storage, 'getItem' | 'setItem'> | null;
  geolocation?: Pick<Geolocation, 'watchPosition' | 'clearWatch'> | null;
  permissions?: Pick<Permissions, 'query'> | null;
  now?: () => number;
  setTimeout?: (fn: () => void, delay: number) => ReturnType<typeof setTimeout>;
  clearTimeout?: (id: ReturnType<typeof setTimeout>) => void;
  initiallyVisible?: boolean;
}

export interface LocationStore {
  snapshot(): LocationSnapshot;
  subscribe(listener: (snapshot: LocationSnapshot) => void): () => void;
  setNone(): void;
  setFixed(input: FixedLocationInput): void;
  useDevice(): void;
  resume(): Promise<void>;
  suspend(): void;
  /** Call at startup before bookmarks can change, then retry when the catalogue arrives. */
  migrateSavedStop(stops: readonly ScreenStop[] | null | undefined, initialSavedRefs: readonly SavedRef[]): void;
  destroy(): void;
}

export const LOCATION_STORAGE_KEY = 'kajima:location:v1';
const ACQUISITION_TIMEOUT_MS = 15_000;

type FixedChoice = Extract<LocationChoice, { mode: 'fixed' }>;
type DeviceChoice = Extract<LocationChoice, { mode: 'device' }>;
type DeviceState = NonNullable<LocationSnapshot['device']>;
type DeviceReason = NonNullable<DeviceState['reason']>;
type Timer = ReturnType<typeof setTimeout>;
type Migration = 'new' | readonly string[] | 'done';

// Each acquisition has its own generation token, including while a permission query is pending.
interface Acquisition {
  watch?: number;
  expiry?: Timer;
  unobserve?: () => void;
}

function fixedChoice(value: unknown): FixedChoice | null {
  if (!value || typeof value !== 'object') return null;
  const { point, label, stopId } = value as Partial<FixedLocationInput>;
  if (!isLocationPoint(point)) return null;
  return {
    mode: 'fixed', point: { lon: point.lon, lat: point.lat },
    ...(typeof label === 'string' && { label }), ...(typeof stopId === 'string' && { stopId }),
  };
}

function readStored(storage: LocationStoreDeps['storage']): { choice: LocationChoice; migration: Migration } {
  const fresh = { choice: { mode: 'none' } as const, migration: 'new' as const };
  try {
    const raw = storage?.getItem(LOCATION_STORAGE_KEY);
    if (!raw) return fresh;
    const stored = JSON.parse(raw);
    if (stored?.version !== 1) return fresh;
    const choice: LocationChoice = stored.choice?.mode === 'fixed' ? fixedChoice(stored.choice) ?? fresh.choice
      : stored.choice?.mode === 'device' ? { mode: 'device' } : fresh.choice;
    if (stored.migrationComplete === true || choice.mode !== 'none') return { choice, migration: 'done' };
    if (stored.migrationComplete === false) {
      const pending: unknown = stored.pendingStopIds;
      const ids = Array.isArray(pending) ? pending.filter((id): id is string => typeof id === 'string' && id.length > 0) : [];
      // A damaged pending record cannot safely capture bookmarks a second time.
      return { choice, migration: ids.length ? ids : 'done' };
    }
    return { choice, migration: 'new' };
  } catch {
    return fresh;
  }
}

const unavailable = (reason: DeviceReason, fix: DeviceFix | null = null): DeviceState => ({ status: 'unavailable', fix, reason });

export function createLocationStore(deps: LocationStoreDeps = {}): LocationStore {
  const { storage, geolocation, permissions, now = Date.now } = deps;
  const setTimer = deps.setTimeout ?? ((fn, delay) => globalThis.setTimeout(fn, delay));
  const clearTimer = deps.clearTimeout ?? ((id) => globalThis.clearTimeout(id));
  const stored = readStored(storage);
  let visible = deps.initiallyVisible ?? true;
  let destroyed = false;
  let active: Acquisition | null = null;
  let migration = stored.migration;
  let snapshot: LocationSnapshot = {
    choice: stored.choice,
    device: stored.choice.mode === 'device' ? unavailable(visible ? 'permission' : 'hidden') : null,
  };
  const listeners = new Set<(value: LocationSnapshot) => void>();

  function publish(next: LocationSnapshot): void {
    snapshot = next;
    for (const listener of listeners) {
      // A listener may synchronously clear the choice. Don't publish the superseded value to others.
      if (snapshot !== next) break;
      listener(next);
    }
  }

  function persist(choice: LocationChoice, pendingStopIds?: readonly string[]): void {
    try {
      storage?.setItem(LOCATION_STORAGE_KEY, JSON.stringify({
        version: 1, choice, migrationComplete: pendingStopIds === undefined,
        ...(pendingStopIds && { pendingStopIds }),
      }));
    } catch {
      // Blocked storage or a full quota must not undo the current session's choice.
    }
  }

  function cancelExpiry(session: Acquisition): void {
    if (session.expiry !== undefined) clearTimer(session.expiry);
    session.expiry = undefined;
  }

  function stop(): void {
    const session = active;
    active = null; // Invalidate before cleanup, even if a callback is already queued.
    if (!session) return;
    cancelExpiry(session);
    session.unobserve?.();
    if (session.watch !== undefined) geolocation?.clearWatch(session.watch);
  }

  function finish(session: Acquisition, reason: DeviceReason): void {
    if (active !== session) return;
    stop();
    publish({ ...snapshot, device: unavailable(reason) });
  }

  function setDevice(session: Acquisition, device: DeviceState): void {
    if (active !== session) return;
    cancelExpiry(session);
    publish({ ...snapshot, device });
    if (device.status !== 'available' || !device.fix) return;
    const fix = device.fix;
    const expire = (): void => {
      if (active !== session || snapshot.device !== device) return;
      const time = now();
      const issue = deviceFixIssue(fix, time);
      if (issue) setDevice(session, unavailable(issue, issue === 'error' ? null : fix));
      else session.expiry = setTimer(expire, DEVICE_FIX_MAX_AGE_MS - (time - fix.at));
    };
    expire();
  }

  function watch(session: Acquisition, geo: NonNullable<LocationStoreDeps['geolocation']>): void {
    let id: number;
    try {
      id = geo.watchPosition(
        ({ coords, timestamp }) => {
          if (active !== session) return;
          const fix = { lon: coords.longitude, lat: coords.latitude, accuracy: coords.accuracy, at: timestamp };
          const issue = deviceFixIssue(fix, now());
          setDevice(session, issue ? unavailable(issue, issue === 'error' ? null : fix) : { status: 'available', fix });
        },
        ({ code }) => {
          if (code === 1) finish(session, 'permission');
          else setDevice(session, unavailable(code === 3 ? 'timeout' : 'error'));
        },
        { maximumAge: 0, timeout: ACQUISITION_TIMEOUT_MS },
      );
    } catch {
      finish(session, 'error');
      return;
    }
    if (active === session) session.watch = id;
    else geo.clearWatch(id);
  }

  async function acquire(choice: DeviceChoice, explicit: boolean): Promise<void> {
    if (!visible || !geolocation) {
      publish({ choice, device: unavailable(visible ? 'unsupported' : 'hidden') });
      return;
    }
    const session: Acquisition = {};
    active = session;
    publish({ choice, device: { status: 'acquiring', fix: null } });
    if (active !== session) return;
    // Only the explicit action can reach watchPosition without a granted query result.
    // Start before awaiting permission so the call stays in the user's action.
    if (explicit) watch(session, geolocation);
    if (active !== session) return;
    let permission: PermissionStatus | undefined;
    try {
      permission = await permissions?.query({ name: 'geolocation' });
    } catch {
      // Some browsers expose Permissions but do not implement this descriptor.
    }
    if (active !== session) return;
    if (!permission) {
      if (!explicit) finish(session, 'unsupported');
      return;
    }
    if (permission.state === 'denied' || (!explicit && permission.state !== 'granted')) {
      finish(session, 'permission');
      return;
    }
    const onPermissionChange = (): void => {
      if (permission.state !== 'granted') finish(session, 'permission');
    };
    permission.addEventListener('change', onPermissionChange);
    session.unobserve = () => permission.removeEventListener('change', onPermissionChange);
    if (!explicit) watch(session, geolocation);
  }

  function commitChoice(choice: LocationChoice): void {
    stop();
    migration = 'done';
    persist(choice);
  }

  function setFixed(input: FixedLocationInput): void {
    if (destroyed) return;
    const choice = fixedChoice(input);
    if (!choice) return;
    commitChoice(choice);
    publish({ choice, device: null });
  }

  return {
    snapshot: () => snapshot,
    subscribe(listener) {
      if (destroyed) return () => {};
      listeners.add(listener);
      listener(snapshot);
      return () => { listeners.delete(listener); };
    },
    setNone() {
      if (destroyed) return;
      const choice = { mode: 'none' } as const;
      commitChoice(choice);
      if (snapshot.choice.mode !== 'none') publish({ choice, device: null });
    },
    setFixed,
    useDevice() {
      if (destroyed) return;
      const choice = { mode: 'device' } as const;
      commitChoice(choice);
      void acquire(choice, true);
    },
    async resume() {
      if (destroyed) return;
      visible = true;
      if (snapshot.choice.mode === 'device' && !active) await acquire(snapshot.choice, false);
    },
    suspend() {
      if (destroyed || !visible) return;
      visible = false;
      stop();
      if (snapshot.choice.mode === 'device') publish({ ...snapshot, device: unavailable('hidden') });
    },
    migrateSavedStop(stops, initialSavedRefs) {
      if (destroyed || migration === 'done') return;
      const first = migration === 'new';
      if (migration === 'new') {
        const ids = initialSavedRefs.filter((ref) => ref.kind === 'stop').map((ref) => ref.id);
        if (!ids.length) {
          migration = 'done';
          persist(snapshot.choice);
          return;
        }
        migration = ids;
      }
      for (const id of migration) {
        const found = stops?.find((stop) => stop.id === id && isLocationPoint(stop));
        if (found) {
          setFixed({ point: found, label: found.name, stopId: found.id });
          return;
        }
      }
      // Retain only the original IDs until the catalogue resolves one or an explicit choice wins.
      if (first) persist(snapshot.choice, migration);
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      stop();
      migration = 'done';
      listeners.clear();
      if (snapshot.choice.mode === 'device') snapshot = { ...snapshot, device: unavailable('hidden') };
    },
  };
}
