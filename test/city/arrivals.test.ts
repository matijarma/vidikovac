import { describe, expect, it } from 'vitest';
import { arrivalsAt, type LiveVehicleRef } from '../../shared/city/arrivals';
import type { DepartureBoard, ScheduledDeparture } from '../../shared/city/types';

const NOW = Date.parse('2026-09-19T10:00:00Z');
const at = (minutes: number): string => new Date(NOW + minutes * 60_000).toISOString();

const dep = (over: Partial<ScheduledDeparture> & { tripId: string; at: string }): ScheduledDeparture => ({
  operator: 'zet', routeId: '6', routeName: '6', headsign: 'Sopot', ...over,
});

const board = (stopId: string, departures: ScheduledDeparture[], status: DepartureBoard['status'] = 'live'): DepartureBoard => ({
  operator: 'zet', stopId, stopName: 'Trg', status, generatedAt: new Date(NOW).toISOString(), departures,
});

const vehicle = (over: Partial<LiveVehicleRef> & { id: string }): LiveVehicleRef => ({ ...over });

// arrivalsAt is the one place the scheduled board and the live fleet meet
// (owner ruling: a tapped stop first says which trams come next and in how
// many minutes). It is pure: boards in, vehicles in, a clock in, rows out.
describe('arrivalsAt', () => {
  it('pushes a late trip back by the reported delay and keeps it live', () => {
    const boards = [board('100_1', [dep({ tripId: 'T1', at: at(3) })])];
    const vehicles = [vehicle({ id: 'vehicle:1', tripId: 'T1', routeId: '6', delaySeconds: 180, nextStopId: '999_1' })];
    const out = arrivalsAt(boards, vehicles, NOW, { stopIds: ['100_1'] });
    expect(out.status).toBe('live');
    expect(out.rows).toEqual([
      { tripId: 'T1', routeId: '6', routeName: '6', headsign: 'Sopot', atMs: NOW + 6 * 60_000, live: true, vehicleId: 'vehicle:1', minutes: 6 },
    ]);
  });

  it('pulls an early trip forward: a negative delay moves the ETA earlier', () => {
    const boards = [board('100_1', [dep({ tripId: 'T1', at: at(5) })])];
    const vehicles = [vehicle({ id: 'vehicle:1', tripId: 'T1', delaySeconds: -120 })];
    const out = arrivalsAt(boards, vehicles, NOW, { stopIds: ['100_1'] });
    expect(out.rows.map((r) => [r.atMs, r.minutes, r.live])).toEqual([[NOW + 3 * 60_000, 3, true]]);
  });

  it('drops a departure whose ETA is further in the past than the grace, and keeps one inside it at sada', () => {
    const boards = [board('100_1', [
      dep({ tripId: 'GONE', at: at(-5) }),
      // Scheduled two minutes ago, running four minutes early: 6 min in the past.
      dep({ tripId: 'ALSO-GONE', at: at(-2), routeName: '11' }),
      dep({ tripId: 'JUST', at: at(-0.5) }),
      dep({ tripId: 'SOON', at: at(4) }),
    ])];
    const vehicles = [vehicle({ id: 'vehicle:9', tripId: 'ALSO-GONE', delaySeconds: -240 })];
    const out = arrivalsAt(boards, vehicles, NOW, { stopIds: ['100_1'] });
    expect(out.rows.map((r) => r.tripId)).toEqual(['JUST', 'SOON']);
    // Inside the grace but already due: zero minutes, never a negative count.
    expect(out.rows[0].minutes).toBe(0);
  });

  // The board now carries a quarter of an hour of scheduled past
  // (DEPARTURES_PAST_WINDOW_MS, worker/city/schedules.ts). Those rows are
  // exactly the ones a rider still cares about, and exactly the ones only the
  // live fleet can sort out: the schedule cannot tell a tram that is seven
  // minutes late from one that left on time five minutes ago.
  it('sorts the board’s scheduled past by what the fleet is doing: the late tram stays, the one that left goes', () => {
    const boards = [board('100_1', [
      // Scheduled five minutes ago, running seven minutes late: still two minutes away.
      dep({ tripId: 'LATE', at: at(-5) }),
      // Scheduled five minutes ago and on time: long gone.
      dep({ tripId: 'LEFT', at: at(-5), routeId: '11', routeName: '11', headsign: 'Dubec' }),
      // Scheduled five minutes ago with no vehicle on the wire at all: the
      // schedule alone says it has gone, and nothing here says otherwise.
      dep({ tripId: 'UNTRACKED', at: at(-5), routeId: '12', routeName: '12', headsign: 'Ljubljanica' }),
    ])];
    const vehicles = [
      vehicle({ id: 'vehicle:1', tripId: 'LATE', delaySeconds: 420 }),
      vehicle({ id: 'vehicle:2', tripId: 'LEFT', delaySeconds: 0 }),
    ];
    const out = arrivalsAt(boards, vehicles, NOW, { stopIds: ['100_1'] });
    expect(out.rows.map((r) => [r.tripId, r.minutes, r.live])).toEqual([['LATE', 2, true]]);
  });

  it('shows the clock time beyond the horizon: minutes is null, atMs still carries the moment', () => {
    const boards = [board('100_1', [dep({ tripId: 'T1', at: at(4) }), dep({ tripId: 'T2', at: at(10) }), dep({ tripId: 'T3', at: at(22) })])];
    const out = arrivalsAt(boards, [], NOW, { stopIds: ['100_1'] });
    expect(out.rows.map((r) => [r.tripId, r.minutes])).toEqual([['T1', 4], ['T2', 10], ['T3', null]]);
    expect(out.rows[2].atMs).toBe(NOW + 22 * 60_000);
    // The horizon is an option, not a constant.
    const narrow = arrivalsAt(boards, [], NOW, { stopIds: ['100_1'], horizonMin: 5 });
    expect(narrow.rows.map((r) => r.minutes)).toEqual([4, null, null]);
  });

  it('merges the sibling platforms of one stop and keeps one row per trip, at its earliest ETA', () => {
    const boards = [
      board('100_1', [dep({ tripId: 'T1', at: at(6) }), dep({ tripId: 'T2', at: at(2), routeId: '11', routeName: '11', headsign: 'Dubec' })]),
      board('100_2', [dep({ tripId: 'T1', at: at(4) }), dep({ tripId: 'T3', at: at(8), routeId: '12', routeName: '12', headsign: 'Ljubljanica' })]),
    ];
    const out = arrivalsAt(boards, [], NOW, { stopIds: ['100_1', '100_2'] });
    expect(out.rows.map((r) => [r.tripId, r.minutes])).toEqual([['T2', 2], ['T1', 4], ['T3', 8]]);
  });

  it('lets the twin ETA win when the vehicle is coming to this very platform', () => {
    const boards = [board('100_1', [dep({ tripId: 'T1', at: at(5) })]), board('100_2', [dep({ tripId: 'T2', at: at(5), routeName: '11' })])];
    const vehicles = [
      // Next stop is a sibling platform of the tapped stop: the twin's own ETA replaces schedule + delay.
      vehicle({ id: 'vehicle:1', tripId: 'T1', delaySeconds: 300, nextStopId: '100_2', nextStopEtaMs: NOW + 2 * 60_000 }),
      // Same trick, but the vehicle's next stop is somewhere else entirely: the delay stands.
      vehicle({ id: 'vehicle:2', tripId: 'T2', delaySeconds: 60, nextStopId: '500_1', nextStopEtaMs: NOW + 30_000 }),
    ];
    const out = arrivalsAt(boards, vehicles, NOW, { stopIds: ['100_1', '100_2'] });
    expect(out.rows.map((r) => [r.tripId, r.minutes, r.live])).toEqual([['T1', 2, true], ['T2', 6, true]]);
  });

  it('keeps a matched vehicle without a twin ETA on schedule plus delay', () => {
    const boards = [board('100_1', [dep({ tripId: 'T1', at: at(5) })])];
    const vehicles = [vehicle({ id: 'vehicle:1', tripId: 'T1', delaySeconds: 60, nextStopId: '100_1' })];
    expect(arrivalsAt(boards, vehicles, NOW, { stopIds: ['100_1'] }).rows[0].minutes).toBe(6);
  });

  it('takes the first vehicle of a duplicated trip id and ignores vehicles without one', () => {
    const boards = [board('100_1', [dep({ tripId: 'T1', at: at(5) })])];
    const vehicles = [
      vehicle({ id: 'vehicle:ghost' }),
      vehicle({ id: 'vehicle:1', tripId: 'T1', delaySeconds: 60 }),
      vehicle({ id: 'vehicle:2', tripId: 'T1', delaySeconds: 600 }),
    ];
    const out = arrivalsAt(boards, vehicles, NOW, { stopIds: ['100_1'] });
    expect(out.rows[0].vehicleId).toBe('vehicle:1');
    expect(out.rows[0].minutes).toBe(6);
  });

  it('cuts the list to the row budget, sorted by ETA', () => {
    const boards = [board('100_1', Array.from({ length: 12 }, (_, i) => dep({ tripId: `T${11 - i}`, at: at(11 - i) })))];
    const out = arrivalsAt(boards, [], NOW, { stopIds: ['100_1'] });
    expect(out.rows.map((r) => r.tripId)).toEqual(['T0', 'T1', 'T2', 'T3', 'T4', 'T5']);
    expect(arrivalsAt(boards, [], NOW, { stopIds: ['100_1'], rows: 3 }).rows.map((r) => r.tripId)).toEqual(['T0', 'T1', 'T2']);
  });

  it('reads an HŽ board as clock times: no live vehicle can ever match it, whatever the trip id says', () => {
    const hz: DepartureBoard = {
      operator: 'hz', stopId: 'HZ-GK', stopName: 'Glavni kolodvor', status: 'live', generatedAt: new Date(NOW).toISOString(),
      departures: [
        { operator: 'hz', tripId: '2201', routeId: 'R1', routeName: 'R1', headsign: 'Savski Marof', at: at(9) },
        { operator: 'hz', tripId: '2203', routeId: 'R1', routeName: 'R1', headsign: 'Dugo Selo', at: at(40) },
      ],
    };
    // The tram numbered 2201 is on the wire with ten minutes of delay; the train numbered 2201 keeps its timetable.
    const out = arrivalsAt([hz], [vehicle({ id: 'vehicle:1', tripId: '2201', delaySeconds: 600 })], NOW, { stopIds: ['HZ-GK'] });
    expect(out.rows.map((r) => [r.tripId, r.minutes, r.live, r.vehicleId])).toEqual([['2201', 9, false, undefined], ['2203', null, false, undefined]]);
  });

  it('answers none without a board and down when every board failed', () => {
    expect(arrivalsAt([], [], NOW, { stopIds: ['100_1'] })).toEqual({ rows: [], status: 'none', cancelledRoutes: [] });
    const downs = [board('100_1', [], 'down'), board('100_2', [], 'down')];
    expect(arrivalsAt(downs, [], NOW, { stopIds: ['100_1', '100_2'] })).toEqual({ rows: [], status: 'down', cancelledRoutes: [] });
  });

  it('grades a partial answer: live when every board answered live or a live board put a row up, stale otherwise', () => {
    const rowsOn = [dep({ tripId: 'T1', at: at(3) })];
    // Every board live, nothing left to come today: still live -- the source is answering.
    expect(arrivalsAt([board('100_1', [])], [], NOW, { stopIds: ['100_1'] }).status).toBe('live');
    // A live platform with rows beside a stale sibling: what is on the list is live.
    expect(arrivalsAt([board('100_1', rowsOn), board('100_2', [], 'stale')], [], NOW, { stopIds: ['100_1', '100_2'] }).status).toBe('live');
    // The rows came from the stale sibling; the live one had nothing.
    expect(arrivalsAt([board('100_1', []), board('100_2', rowsOn, 'stale')], [], NOW, { stopIds: ['100_1', '100_2'] }).status).toBe('stale');
    // No live board at all.
    expect(arrivalsAt([board('100_1', rowsOn, 'stale')], [], NOW, { stopIds: ['100_1'] }).status).toBe('stale');
    expect(arrivalsAt([board('100_1', rowsOn, 'stale'), board('100_2', [], 'down')], [], NOW, { stopIds: ['100_1', '100_2'] }).status).toBe('stale');
    // A live platform beside a dead sibling, and the live one carries the list.
    expect(arrivalsAt([board('100_1', rowsOn), board('100_2', [], 'down')], [], NOW, { stopIds: ['100_1', '100_2'] }).status).toBe('live');
  });

  it('ignores a departure with an unreadable time and never collapses two untripped rows into one', () => {
    const boards = [board('100_1', [
      dep({ tripId: 'T1', at: 'not a time' }),
      dep({ tripId: '', at: at(2) }),
      dep({ tripId: '', at: at(3), routeId: '11', routeName: '11', headsign: 'Dubec' }),
    ])];
    const out = arrivalsAt(boards, [], NOW, { stopIds: ['100_1'] });
    expect(out.rows.map((r) => [r.routeName, r.minutes])).toEqual([['6', 2], ['11', 3]]);
  });

  it('takes the grace as an option', () => {
    const boards = [board('100_1', [dep({ tripId: 'T1', at: at(-2) })])];
    expect(arrivalsAt(boards, [], NOW, { stopIds: ['100_1'] }).rows).toEqual([]);
    expect(arrivalsAt(boards, [], NOW, { stopIds: ['100_1'], pastGraceS: 300 }).rows.map((r) => r.minutes)).toEqual([0]);
  });
});

// A release-tagged ZET board (shared/transit-release.ts) is enriched only by a
// vehicle that names the same release and the same service date; without that
// identity a row keeps its timetable time. Rows are one per call (operator,
// service date, trip, stop sequence) whenever the board carries that metadata.
describe('arrivalsAt on a release-tagged board', () => {
  const RELEASE = '000400-0123456789abcdef';
  const DAY = '2026-09-19';
  const tagged = (departures: ScheduledDeparture[], stopId = '100_1'): DepartureBoard => ({ ...board(stopId, departures), releaseId: RELEASE });
  const call = (over: Partial<ScheduledDeparture> & { tripId: string; at: string }) => dep({ serviceDate: DAY, stopSequence: 5, ...over });
  const live = (over: Partial<LiveVehicleRef> & { id: string }) => vehicle({ tripId: 'T1', releaseId: RELEASE, serviceDate: DAY, ...over });

  it('takes a vehicle of the same release and service date, and nothing less', () => {
    const boards = [tagged([call({ tripId: 'T1', at: at(3) })])];
    const row = (vehicles: LiveVehicleRef[]) => arrivalsAt(boards, vehicles, NOW, { stopIds: ['100_1'] }).rows.map((r) => [r.minutes, r.live]);
    expect(row([live({ id: 'v', delaySeconds: 120 })])).toEqual([[5, true]]);
    // Another release, another service date, or no identity at all: the timetable stands.
    expect(row([live({ id: 'v', delaySeconds: 120, releaseId: '000399-0123456789abcdef' })])).toEqual([[3, false]]);
    expect(row([live({ id: 'v', delaySeconds: 120, serviceDate: '2026-09-18' })])).toEqual([[3, false]]);
    expect(row([live({ id: 'v', delaySeconds: 120, serviceDate: undefined })])).toEqual([[3, false]]);
    expect(row([vehicle({ id: 'v', tripId: 'T1', delaySeconds: 120 })])).toEqual([[3, false]]);
    // A departure without its service date cannot be matched either.
    const undated = [tagged([dep({ tripId: 'T1', at: at(3), stopSequence: 5 })])];
    expect(arrivalsAt(undated, [live({ id: 'v', delaySeconds: 120 })], NOW, { stopIds: ['100_1'] }).rows.map((r) => r.live)).toEqual([false]);
  });

  it('takes the twin next-stop ETA only for the very call the vehicle is heading to', () => {
    const boards = [tagged([call({ tripId: 'T1', at: at(5) })])];
    const eta = (over: Partial<LiveVehicleRef>) => arrivalsAt(boards, [live({ id: 'v', delaySeconds: 60, nextStopId: '100_1', nextStopEtaMs: NOW + 2 * 60_000, ...over })], NOW, { stopIds: ['100_1'] }).rows[0].minutes;
    expect(eta({ nextStopSequence: 5 })).toBe(2);
    expect(eta({ nextStopSequence: 9 })).toBe(6);
    expect(eta({})).toBe(6);
    const unsequenced = [tagged([dep({ tripId: 'T1', at: at(5), serviceDate: DAY })])];
    expect(arrivalsAt(unsequenced, [live({ id: 'v', delaySeconds: 60, nextStopId: '100_1', nextStopEtaMs: NOW + 2 * 60_000, nextStopSequence: 5 })], NOW, { stopIds: ['100_1'] }).rows[0].minutes).toBe(6);
  });

  it('keeps one trip id on two service dates (around midnight) two rows, and times only the one the vehicle runs', () => {
    const boards = [tagged([
      call({ tripId: 'T1', at: at(2), serviceDate: '2026-09-18' }),
      call({ tripId: 'T1', at: at(8) }),
    ])];
    const out = arrivalsAt(boards, [live({ id: 'v', delaySeconds: 60 })], NOW, { stopIds: ['100_1'] });
    expect(out.rows.map((r) => [r.minutes, r.live])).toEqual([[2, false], [9, true]]);
  });

  it('keeps a loop that comes back to the platform two rows, the ETA on the call it names', () => {
    const loop = [call({ tripId: 'T1', at: at(2), stopSequence: 3 }), call({ tripId: 'T1', at: at(30), stopSequence: 17 })];
    const out = arrivalsAt([tagged(loop)], [live({ id: 'v', nextStopId: '100_1', nextStopSequence: 3, nextStopEtaMs: NOW + 60_000 })], NOW, { stopIds: ['100_1'] });
    expect(out.rows.map((r) => [r.minutes, r.live, r.atMs - NOW])).toEqual([[1, true, 60_000], [null, true, 30 * 60_000]]);
    // An old board without the metadata folds the trip into one row, as before.
    const old = [board('100_1', loop.map(({ stopSequence: _s, serviceDate: _d, ...rest }) => rest))];
    expect(arrivalsAt(old, [], NOW, { stopIds: ['100_1'] }).rows).toHaveLength(1);
  });

  it('leaves an old ZET board on trip-id matching and an HŽ board on clock times, and never folds the two operators', () => {
    const old = [board('100_1', [dep({ tripId: 'T1', at: at(3) })])];
    expect(arrivalsAt(old, [vehicle({ id: 'v', tripId: 'T1', delaySeconds: 120 })], NOW, { stopIds: ['100_1'] }).rows.map((r) => [r.minutes, r.live])).toEqual([[5, true]]);
    const hz: DepartureBoard = { operator: 'hz', stopId: 'HZ-GK', stopName: 'Glavni kolodvor', status: 'live', generatedAt: new Date(NOW).toISOString(),
      departures: [{ operator: 'hz', tripId: 'T1', routeId: 'R1', routeName: 'R1', headsign: 'Dugo Selo', at: at(3), serviceDate: DAY, stopSequence: 5 }] };
    const both = arrivalsAt([hz, tagged([call({ tripId: 'T1', at: at(3) })])], [live({ id: 'v', delaySeconds: 120 })], NOW, { stopIds: ['HZ-GK', '100_1'] });
    expect(both.rows.map((r) => [r.routeName, r.minutes, r.live])).toEqual([['R1', 3, false], ['6', 5, true]]);
  });
});

// ZET's own no-service alerts (upgrade U1): the twin publishes the trips they
// name that no tracked vehicle carries, and a ZET departure on one of them is
// not a departure. The CANCELED marker on a normal day marks trips ZET drives
// (114 of 143), so it is not an input here at all.
describe('arrivalsAt and the trips ZET cancelled', () => {
  const boards = [board('100_1', [
    dep({ tripId: 'GONE', at: at(2), routeName: '11', routeId: '11', headsign: 'Dubec' }),
    dep({ tripId: 'RAN', at: at(3) }),
    dep({ tripId: 'OK', at: at(5), routeName: '14', routeId: '14', headsign: 'Mihaljevac' }),
  ])];
  const cancelled = new Set(['GONE', 'RAN']);

  it('leaves a cancelled trip off the list and names its line', () => {
    const out = arrivalsAt(boards, [], NOW, { stopIds: ['100_1'], cancelled });
    expect(out.rows.map((r) => r.tripId)).toEqual(['OK']);
    expect(out.cancelledRoutes).toEqual(['11', '6']);
  });

  it('keeps the row live when a vehicle carries the cancelled trip, and names no line for it', () => {
    const out = arrivalsAt(boards, [vehicle({ id: 'vehicle:9', tripId: 'RAN', delaySeconds: 60 })], NOW, { stopIds: ['100_1'], cancelled });
    expect(out.rows.map((r) => [r.tripId, r.live, r.minutes])).toEqual([['RAN', true, 4], ['OK', false, 5]]);
    expect(out.cancelledRoutes).toEqual(['11']);
  });

  it('removes nothing without the set: the CANCELED marker is not an input', () => {
    const out = arrivalsAt(boards, [], NOW, { stopIds: ['100_1'] });
    expect(out.rows.map((r) => r.tripId)).toEqual(['GONE', 'RAN', 'OK']);
    expect(out.cancelledRoutes).toEqual([]);
    expect(arrivalsAt(boards, [], NOW, { stopIds: ['100_1'], cancelled: new Set() }).rows).toHaveLength(3);
  });

  it('never touches an HŽ departure whose id collides with a cancelled ZET trip', () => {
    const hz: DepartureBoard = {
      operator: 'hz', stopId: 'HZ-GK', stopName: 'Glavni kolodvor', status: 'live', generatedAt: new Date(NOW).toISOString(),
      departures: [{ operator: 'hz', tripId: 'GONE', routeId: 'R1', routeName: 'R1', headsign: 'Savski Marof', at: at(9) }],
    };
    const out = arrivalsAt([hz], [], NOW, { stopIds: ['HZ-GK'], cancelled });
    expect(out.rows.map((r) => r.tripId)).toEqual(['GONE']);
    expect(out.cancelledRoutes).toEqual([]);
  });

  it('never matches an untripped departure against the set', () => {
    const untripped = [board('100_1', [dep({ tripId: '', at: at(2) })])];
    expect(arrivalsAt(untripped, [], NOW, { stopIds: ['100_1'], cancelled: new Set(['']) }).rows).toHaveLength(1);
  });

  it('folds the sibling platforms: one line named once', () => {
    const siblings = [board('100_1', [dep({ tripId: 'GONE', at: at(2) })]), board('100_2', [dep({ tripId: 'GONE', at: at(2) }), dep({ tripId: 'RAN', at: at(4) })])];
    expect(arrivalsAt(siblings, [], NOW, { stopIds: ['100_1', '100_2'], cancelled }).cancelledRoutes).toEqual(['6']);
  });

  describe('cancelledRoutes only within the window the list shows', () => {
    const many = (n: number) => board('100_1', Array.from({ length: n }, (_, i) => dep({ tripId: `T${i}`, at: at(i + 1) })));
    const line = (tripId: string, minutes: number, name: string) => dep({ tripId, at: at(minutes), routeName: name, routeId: name });

    it('drops a cancelled departure later than the last shown row when the list is full, and any time when it is not', () => {
      const b = [board('100_1', [
        ...many(3).departures,
        line('X-EARLY', 0.5, '5'),
        line('X-INSIDE', 2.5, '7'),
        line('X-LATE', 30, '9'),
      ])];
      const set = new Set(['X-EARLY', 'X-INSIDE', 'X-LATE']);
      const full = arrivalsAt(b, [], NOW, { stopIds: ['100_1'], rows: 3, cancelled: set });
      expect(full.rows.map((r) => r.tripId)).toEqual(['T0', 'T1', 'T2']);
      expect(full.cancelledRoutes).toEqual(['5', '7']);
      const roomy = arrivalsAt(b, [], NOW, { stopIds: ['100_1'], rows: 6, cancelled: set });
      expect(roomy.cancelledRoutes).toEqual(['5', '7', '9']);
    });

    it('U1 review: includes both window boundaries and uses the final live ETA', () => {
      const b = [board('100_1', [
        line('SHOWN', 3, '6'),
        line('BEFORE', -1 - 1 / 60, '1'),
        line('CUTOFF', -1, '2'),
        line('LAST', 5, '3'),
        line('AFTER', 5 + 1 / 60, '4'),
      ])];
      const out = arrivalsAt(b, [vehicle({ id: 'vehicle:1', tripId: 'SHOWN', delaySeconds: 120 })], NOW, {
        stopIds: ['100_1'], rows: 1, cancelled: new Set(['BEFORE', 'CUTOFF', 'LAST', 'AFTER']),
      });
      expect(out.rows[0].atMs).toBe(NOW + 5 * 60_000);
      expect(out.cancelledRoutes).toEqual(['2', '3']);
    });

    it('skips a cancelled departure past the grace, orders by time, and names at most three lines', () => {
      const b = [board('100_1', [
        line('C-OLD', -5, '1'),
        line('C4', 4, '4'),
        line('C2', 2, '2'),
        line('C3', 3, '3'),
        line('C1', 1, '8'),
      ])];
      const out = arrivalsAt(b, [], NOW, { stopIds: ['100_1'], cancelled: new Set(['C-OLD', 'C4', 'C2', 'C3', 'C1']) });
      expect(out.rows).toEqual([]);
      expect(out.cancelledRoutes).toEqual(['8', '2', '3']);
    });
  });
});

describe('cached timetable release boundaries', () => {
  it('does not enrich a legacy cached board from a newly tagged vehicle', () => {
    const b = board('100_1', [dep({ tripId: 'T1', at: at(5) })]);
    const v = vehicle({ id: 'v', tripId: 'T1', releaseId: 'new-release', serviceDate: '2026-09-19',
      delaySeconds: 180, nextStopId: '100_1', nextStopSequence: 3, nextStopEtaMs: NOW + 60_000 });
    expect(arrivalsAt([b], [v], NOW, { stopIds: ['100_1'] }).rows[0]).toMatchObject({ live: false, atMs: NOW + 300_000 });
  });

  it('does not silently fold mixed-release occurrences into one arrival', () => {
    const d = dep({ tripId: 'T1', at: at(5), serviceDate: '2026-09-19', stopSequence: 3 });
    const old = { ...board('100_1', [d], 'stale'), releaseId: 'old-release' };
    const current = { ...board('100_1', [{ ...d, at: at(6) }]), releaseId: 'new-release' };
    expect(arrivalsAt([old, current], [], NOW, { stopIds: ['100_1'] }).rows.map(r => r.atMs))
      .toEqual([NOW + 300_000, NOW + 360_000]);
  });
});
