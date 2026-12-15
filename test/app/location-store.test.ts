import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { usableOrigin, type LocationSnapshot } from '../../app/src/city/location';
import { createLocationStore, type LocationStoreDeps } from '../../app/src/core/location-store';
import type { ScreenStop } from '../../app/src/core/contracts';
import type { SavedRef } from '../../app/src/core/saved-store';

const KEY = 'kajima:location:v1';
const NOW = 1_800_000_000_000;
const POINT = { lon: 15.950123, lat: 45.801234 };
const STOP: ScreenStop = { ...POINT, id: '120_1', name: 'Savski most', routes: ['11'] };
const OTHER: ScreenStop = { lon: 15.96, lat: 45.82, id: '132_2', name: 'Trešnjevka', routes: ['12'] };
const bookmark = (id: string): SavedRef => ({ kind: 'stop', id });

function makeStorage(raw?: string) {
  const values = new Map(raw === undefined ? [] : [[KEY, raw]]);
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
  };
}

function makeGeolocation() {
  const watches = new Map<number, { success: PositionCallback; error?: PositionErrorCallback | null }>();
  let id = 0;
  const geolocation = {
    watchPosition: vi.fn((success: PositionCallback, error?: PositionErrorCallback | null, _options?: PositionOptions) => {
      watches.set(++id, { success, error });
      return id;
    }),
    clearWatch: vi.fn((_id: number) => {}),
  };
  // Keep callbacks available even after clearWatch, modelling a queued delivery.
  const fix = (watch: number, accuracy = 20, at = Date.now(), point = POINT) => watches.get(watch)!.success({
    coords: {
      longitude: point.lon, latitude: point.lat, accuracy, altitude: null, altitudeAccuracy: null, heading: null, speed: null,
      toJSON() { return { ...this }; },
    },
    timestamp: at,
    toJSON() { return { coords: this.coords.toJSON(), timestamp: this.timestamp }; },
  });
  const fail = (watch: number, code: number) => watches.get(watch)!.error?.({
    code, message: '', PERMISSION_DENIED: 1, POSITION_UNAVAILABLE: 2, TIMEOUT: 3,
  });
  return { geolocation, fix, fail };
}

function makePermission(state: PermissionState) {
  const status = Object.assign(new EventTarget(), { state, name: 'geolocation' as const, onchange: null });
  const permissions = { query: vi.fn(async (_descriptor: PermissionDescriptor): Promise<PermissionStatus> => status) };
  const change = (next: PermissionState) => {
    status.state = next;
    status.dispatchEvent(new Event('change'));
  };
  return { permissions, change };
}

const deviceStorage = () => makeStorage(JSON.stringify({ version: 1, choice: { mode: 'device' }, migrationComplete: true }));

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});
afterEach(() => vi.useRealTimers());

describe('local location choice', () => {
  it('is none on a fresh install and never queries or watches at startup in that mode', async () => {
    const { geolocation } = makeGeolocation();
    const { permissions } = makePermission('granted');
    const store = createLocationStore({ storage: makeStorage(), geolocation, permissions });
    await store.resume();
    expect(store.snapshot()).toEqual({ choice: { mode: 'none' }, device: null });
    expect(usableOrigin(store.snapshot(), NOW)).toBeNull();
    expect(permissions.query).not.toHaveBeenCalled();
    expect(geolocation.watchPosition).not.toHaveBeenCalled();
  });

  it('round-trips an exact arbitrary point and a fixed stop; clear persists none and notifies immediately', () => {
    const storage = makeStorage();
    const store = createLocationStore({ storage });
    const seen: LocationSnapshot[] = [];
    const unsubscribe = store.subscribe((value) => seen.push(value));
    store.setFixed({ point: POINT, label: 'Ilica 10' });
    expect(usableOrigin(createLocationStore({ storage }).snapshot(), NOW)).toEqual({
      lon: 15.950123, lat: 45.801234, label: 'Ilica 10', mode: 'fixed',
    });
    store.setFixed({ point: STOP, label: STOP.name, stopId: STOP.id });
    expect(usableOrigin(createLocationStore({ storage }).snapshot(), NOW)).toEqual({
      ...POINT, label: 'Savski most', stopId: '120_1', mode: 'fixed',
    });
    store.setNone();
    expect(seen.map(({ choice }) => choice.mode)).toEqual(['none', 'fixed', 'fixed', 'none']);
    expect(createLocationStore({ storage }).snapshot()).toEqual({ choice: { mode: 'none' }, device: null });
    unsubscribe();
    store.setFixed({ point: POINT });
    expect(seen).toHaveLength(4);
  });

  it.each([
    '{', 'null', '[]',
    '{"version":2,"choice":{"mode":"fixed","point":{"lon":15,"lat":45}}}',
    '{"version":1,"choice":{"mode":"fixed","point":{"lon":15,"lat":91}}}',
    '{"version":1,"choice":{"mode":"fixed","point":{"lon":1e999,"lat":45}}}',
  ])('takes no origin from malformed storage %s', (raw) => {
    const store = createLocationStore({ storage: makeStorage(raw) });
    expect(store.snapshot()).toEqual({ choice: { mode: 'none' }, device: null });
  });

  it('keeps current-tab choice and migration protection if storage reads and writes are blocked', () => {
    const storage = {
      getItem: () => { throw new Error('Storage disabled'); },
      setItem: () => { throw new Error('QuotaExceededError'); },
    };
    const store = createLocationStore({ storage });
    store.setFixed({ point: POINT });
    expect(usableOrigin(store.snapshot(), NOW)).toEqual({ ...POINT, mode: 'fixed' });
    store.setFixed({ point: { lon: NaN, lat: 45 } });
    expect(usableOrigin(store.snapshot(), NOW)).toEqual({ ...POINT, mode: 'fixed' });
    store.setNone();
    store.migrateSavedStop([STOP], [bookmark(STOP.id)]);
    expect(store.snapshot()).toEqual({ choice: { mode: 'none' }, device: null });
  });
});

describe('foreground device location', () => {
  it('does not prompt on resume; explicit use starts a watch from the user action and stores only the choice', async () => {
    const storage = deviceStorage();
    const { geolocation, fix } = makeGeolocation();
    const { permissions } = makePermission('prompt');
    const store = createLocationStore({ storage, geolocation, permissions });
    await store.resume();
    expect(permissions.query).toHaveBeenCalledWith({ name: 'geolocation' });
    expect(geolocation.watchPosition).not.toHaveBeenCalled();
    expect(store.snapshot().device).toEqual({ status: 'unavailable', fix: null, reason: 'permission' });
    store.useDevice();
    expect(geolocation.watchPosition).toHaveBeenCalledTimes(1);
    expect(store.snapshot().device).toEqual({ status: 'acquiring', fix: null });
    fix(1);
    expect(store.snapshot().device).toEqual({ status: 'available', fix: { ...POINT, accuracy: 20, at: NOW } });
    expect(usableOrigin(store.snapshot(), NOW)).toEqual({ ...POINT, mode: 'device' });
    expect(JSON.parse(storage.getItem(KEY)!)).toEqual({ version: 1, choice: { mode: 'device' }, migrationComplete: true });
    expect(usableOrigin(createLocationStore({ storage }).snapshot(), NOW)).toBeNull();
  });

  it.each(['absent', 'rejecting'] as const)('uses only an explicit retry when the permission query is %s', async (which) => {
    const { geolocation, fix } = makeGeolocation();
    const permissions = which === 'absent' ? null : { query: async () => { throw new TypeError('Unknown permission'); } };
    const store = createLocationStore({ storage: deviceStorage(), geolocation, permissions });
    await store.resume();
    expect(geolocation.watchPosition).not.toHaveBeenCalled();
    expect(store.snapshot().device).toEqual({ status: 'unavailable', fix: null, reason: 'unsupported' });
    store.useDevice();
    await Promise.resolve();
    fix(1);
    expect(usableOrigin(store.snapshot(), NOW)).toEqual({ ...POINT, mode: 'device' });
  });

  it('keeps an unsupported device choice without assigning an origin', () => {
    const store = createLocationStore();
    store.useDevice();
    expect(store.snapshot()).toEqual({ choice: { mode: 'device' }, device: { status: 'unavailable', fix: null, reason: 'unsupported' } });
  });

  it('does not start automatically on a denied query and stops on a browser denial after explicit use', async () => {
    const { geolocation, fail, fix } = makeGeolocation();
    const { permissions } = makePermission('denied');
    const store = createLocationStore({ storage: deviceStorage(), geolocation, permissions });
    await store.resume();
    expect(geolocation.watchPosition).not.toHaveBeenCalled();
    expect(store.snapshot().device?.reason).toBe('permission');
    store.useDevice();
    fail(1, 1);
    expect(geolocation.clearWatch).toHaveBeenCalledWith(1);
    fix(1);
    expect(store.snapshot().device).toEqual({ status: 'unavailable', fix: null, reason: 'permission' });
  });

  it.each(['prompt', 'denied'] as const)('drops a usable fix immediately if permission is revoked to %s', async (revoked) => {
    const { geolocation, fix } = makeGeolocation();
    const { permissions, change } = makePermission('granted');
    const store = createLocationStore({ storage: deviceStorage(), geolocation, permissions });
    await store.resume();
    fix(1);
    expect(usableOrigin(store.snapshot(), NOW)).not.toBeNull();
    change(revoked);
    expect(geolocation.clearWatch).toHaveBeenCalledWith(1);
    fix(1);
    expect(usableOrigin(store.snapshot(), NOW)).toBeNull();
    expect(store.snapshot().device).toEqual({ status: 'unavailable', fix: null, reason: 'permission' });
  });

  it('continues a foreground watch after timeouts, inaccurate or old fixes', () => {
    const { geolocation, fix, fail } = makeGeolocation();
    const store = createLocationStore({ geolocation });
    store.useDevice();
    expect(geolocation.watchPosition.mock.calls[0]?.[2]).toMatchObject({ maximumAge: 0, timeout: 15_000 });
    expect(usableOrigin(store.snapshot(), NOW)).toBeNull();
    fail(1, 3);
    expect(store.snapshot().device).toEqual({ status: 'unavailable', fix: null, reason: 'timeout' });
    fix(1, 251);
    expect(store.snapshot().device).toEqual({ status: 'unavailable', fix: { ...POINT, accuracy: 251, at: NOW }, reason: 'inaccurate' });
    expect(usableOrigin(store.snapshot(), NOW)).toBeNull();
    fix(1, 20, NOW - 120_000);
    expect(store.snapshot().device?.reason).toBe('stale');
    expect(usableOrigin(store.snapshot(), NOW)).toBeNull();
    fix(1, 250, NOW - 119_999);
    expect(usableOrigin(store.snapshot(), NOW)).toEqual({ ...POINT, mode: 'device' });
  });

  it('notifies on age expiry from the fix timestamp, without a feed poll, and rearms for a new fix', () => {
    const { geolocation, fix } = makeGeolocation();
    const store = createLocationStore({ geolocation });
    const seen: LocationSnapshot[] = [];
    store.subscribe((value) => seen.push(value));
    store.useDevice();
    fix(1, 25, NOW - 30_000);
    vi.advanceTimersByTime(89_999);
    expect(seen.at(-1)?.device?.status).toBe('available');
    vi.advanceTimersByTime(1);
    expect(seen.at(-1)?.device).toEqual({ status: 'unavailable', fix: { ...POINT, accuracy: 25, at: NOW - 30_000 }, reason: 'stale' });
    fix(1);
    expect(seen.at(-1)?.device?.status).toBe('available');
    vi.advanceTimersByTime(120_000);
    expect(seen.at(-1)?.device?.reason).toBe('stale');
  });

  it('does not let a superseded fix timer expire a replacement fix', () => {
    const { geolocation, fix } = makeGeolocation();
    const store = createLocationStore({ geolocation });
    store.useDevice();
    fix(1, 20, NOW - 119_000);
    vi.advanceTimersByTime(500);
    fix(1);
    vi.advanceTimersByTime(500);
    expect(store.snapshot().device?.status).toBe('available');
  });

  it('does not watch while hidden; on show it reacquires only after checking permission again', async () => {
    const { geolocation, fix } = makeGeolocation();
    const { permissions, change } = makePermission('granted');
    const store = createLocationStore({ storage: deviceStorage(), geolocation, permissions, initiallyVisible: false });
    expect(store.snapshot().device?.reason).toBe('hidden');
    store.useDevice();
    expect(geolocation.watchPosition).not.toHaveBeenCalled();
    await store.resume();
    await store.resume();
    expect(geolocation.watchPosition).toHaveBeenCalledTimes(1);
    fix(1);
    store.suspend();
    expect(geolocation.clearWatch).toHaveBeenCalledWith(1);
    fix(1);
    vi.advanceTimersByTime(120_000);
    expect(store.snapshot().device).toEqual({ status: 'unavailable', fix: null, reason: 'hidden' });
    change('prompt');
    await store.resume();
    expect(geolocation.watchPosition).toHaveBeenCalledTimes(1);
    expect(store.snapshot().device?.reason).toBe('permission');
    change('granted');
    await store.resume();
    expect(geolocation.watchPosition).toHaveBeenCalledTimes(2);
  });

  it.each(['clear', 'fixed', 'retry', 'destroy'] as const)('ignores a late watch fix or error after %s', (action) => {
    const { geolocation, fix, fail } = makeGeolocation();
    const store = createLocationStore({ geolocation });
    store.useDevice();
    fix(1);
    if (action === 'clear') store.setNone();
    if (action === 'fixed') store.setFixed({ point: POINT });
    if (action === 'retry') store.useDevice();
    if (action === 'destroy') store.destroy();
    const expected = store.snapshot();
    expect(geolocation.clearWatch).toHaveBeenCalledWith(1);
    fix(1, 22, NOW, { lon: 16, lat: 45 });
    fail(1, 1);
    vi.advanceTimersByTime(120_000);
    expect(store.snapshot()).toEqual(expected);
    if (action === 'destroy') expect(usableOrigin(store.snapshot(), NOW)).toBeNull();
  });

  it.each(['clear', 'hide', 'destroy'] as const)('discards a late granted permission query after %s', async (action) => {
    const { geolocation } = makeGeolocation();
    const status = await makePermission('granted').permissions.query({ name: 'geolocation' });
    let complete!: (status: PermissionStatus) => void;
    const permissions = { query: () => new Promise<PermissionStatus>((resolve) => { complete = resolve; }) };
    const store = createLocationStore({ storage: deviceStorage(), geolocation, permissions });
    const resume = store.resume();
    if (action === 'clear') store.setNone();
    if (action === 'hide') store.suspend();
    if (action === 'destroy') store.destroy();
    const expected = store.snapshot();
    complete(status);
    await resume;
    expect(geolocation.watchPosition).not.toHaveBeenCalled();
    expect(store.snapshot()).toEqual(expected);
  });

  it('does not resurrect a watch when a subscriber clears during the acquiring notification', () => {
    const { geolocation } = makeGeolocation();
    const store = createLocationStore({ geolocation });
    store.subscribe(({ device }) => { if (device?.status === 'acquiring') store.setNone(); });
    store.useDevice();
    expect(geolocation.watchPosition).not.toHaveBeenCalled();
    expect(store.snapshot()).toEqual({ choice: { mode: 'none' }, device: null });
  });
});

describe('usableOrigin', () => {
  it.each([
    { lon: Infinity }, { lon: 180.01 }, { lat: -90.01 }, { accuracy: NaN }, { accuracy: -1 },
    { accuracy: 250.01 }, { at: NOW - 120_000 }, { at: NOW + 1 }, { at: Infinity },
  ])('rejects an available snapshot whose fix is invalid: %j', (invalid) => {
    expect(usableOrigin({
      choice: { mode: 'device' }, device: { status: 'available', fix: { ...POINT, accuracy: 250, at: NOW, ...invalid } },
    }, NOW)).toBeNull();
  });

  it('checks age again at read time even if the timer has not run', () => {
    const { geolocation, fix } = makeGeolocation();
    const deps: LocationStoreDeps = { geolocation, now: () => NOW };
    const store = createLocationStore(deps);
    store.useDevice();
    fix(1);
    const current = store.snapshot();
    expect(usableOrigin(current, NOW + 119_999)).toEqual({ ...POINT, mode: 'device' });
    expect(usableOrigin(current, NOW + 120_000)).toBeNull();
  });
});

describe('startup saved stop migration', () => {
  it('migrates the first resolvable startup bookmark, not the first catalogue row, and leaves bookmarks untouched', () => {
    const storage = makeStorage();
    const refs = [{ kind: 'route' as const, id: '11' }, bookmark('gone'), bookmark(STOP.id), bookmark(OTHER.id)];
    const store = createLocationStore({ storage });
    store.migrateSavedStop([OTHER, STOP], refs);
    expect(usableOrigin(store.snapshot(), NOW)).toEqual({ ...POINT, label: 'Savski most', stopId: '120_1', mode: 'fixed' });
    expect(refs.map(({ id }) => id)).toEqual(['11', 'gone', '120_1', '132_2']);
    const restored = createLocationStore({ storage });
    restored.migrateSavedStop([OTHER], [bookmark(OTHER.id)]);
    expect(restored.snapshot()).toEqual(store.snapshot());
  });

  it('can retry catalogue failure without considering new bookmarks or inventing an origin', () => {
    const refs = [bookmark(STOP.id)];
    const store = createLocationStore();
    const { migrateSavedStop } = store;
    migrateSavedStop(undefined, refs);
    refs.unshift(bookmark(OTHER.id));
    migrateSavedStop([OTHER], refs);
    expect(usableOrigin(store.snapshot(), NOW)).toBeNull();
    migrateSavedStop([OTHER, STOP], refs);
    expect(usableOrigin(store.snapshot(), NOW)?.stopId).toBe(STOP.id);
  });

  it.each(['unchanged bookmarks', 'a new first bookmark'] as const)('retries a pending migration after reopening with %s', (scenario) => {
    const storage = makeStorage();
    const refs = [bookmark(STOP.id)];
    const first = createLocationStore({ storage });
    first.migrateSavedStop(undefined, refs);
    expect(usableOrigin(first.snapshot(), NOW)).toBeNull();
    first.destroy();

    const reopened = createLocationStore({ storage });
    if (scenario === 'a new first bookmark') refs.unshift(bookmark(OTHER.id));
    reopened.migrateSavedStop([OTHER, STOP], refs);
    expect(usableOrigin(reopened.snapshot(), NOW)).toEqual({ ...POINT, label: 'Savski most', stopId: '120_1', mode: 'fixed' });
  });

  it.each(['no legacy refs', 'catalogue never arrived'] as const)('does not migrate later bookmarks on reload when %s', (scenario) => {
    const storage = makeStorage();
    createLocationStore({ storage }).migrateSavedStop(undefined, scenario === 'no legacy refs' ? [] : [bookmark(STOP.id)]);
    const restored = createLocationStore({ storage });
    restored.migrateSavedStop([OTHER], [bookmark(OTHER.id)]);
    expect(usableOrigin(restored.snapshot(), NOW)).toBeNull();
  });

  it.each(['none', 'fixed', 'device'] as const)('does not let the catalogue override an explicit %s choice', (mode) => {
    const storage = makeStorage();
    const store = createLocationStore({ storage });
    const refs = [bookmark(STOP.id)];
    store.migrateSavedStop(undefined, refs);
    if (mode === 'none') store.setNone();
    if (mode === 'fixed') store.setFixed({ point: { lon: 15.9, lat: 45.9 } });
    if (mode === 'device') store.useDevice();
    const choice = store.snapshot().choice;
    store.migrateSavedStop([STOP], refs);
    expect(store.snapshot().choice).toEqual(choice);
    const restored = createLocationStore({ storage });
    restored.migrateSavedStop([STOP], refs);
    expect(restored.snapshot().choice).toEqual(choice);
  });
});
