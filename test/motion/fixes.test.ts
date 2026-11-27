import { describe, expect, it } from 'vitest';
import type { ModuleSnapshot } from '../../worker/feed/schema';
import { routeDelayMap, vehicleFixes } from '../../app/src/motion/fixes';
import type { VehicleMotion } from '../../shared/motion/wire';
import { arrivalsAt } from '../../shared/city/arrivals';
import type { DepartureBoard } from '../../shared/city/types';

const NOW = Date.parse('2026-09-12T10:00:00Z');
const snapshot = (items: ModuleSnapshot['items'], sourceUpdatedAt?: string): ModuleSnapshot => ({
  module: 'zet-rt', tier: 'session', status: 'live', fetchedAt: new Date(NOW).toISOString(), ...(sourceUpdatedAt ? { sourceUpdatedAt } : {}),
  attribution: { text: 'Izvor: ZET', url: 'https://example.test/', licence: 'Otvorena dozvola (NN 67/17)' }, items,
});

// The wire to the integrator (R-TE13): every `vehicle:` pin becomes one Fix at
// the twin's estimate, dated by the pin's own time, carrying the join and the
// twin's scalars, its ordering register's leader where it names one, and
// its plan with knot times resolved against the snapshot's source time; a pin
// without a plan is a plain fix; the route rows become the delay map. The
// next-stop ETA is the one wire time that is absolute already (WP5: the twin
// plans an arrival, not an offset), so it is only scaled to milliseconds.
describe('vehicleFixes and routeDelayMap', () => {
  // U0's client guard uses the snapshot's source time, not the device clock:
  // small ZET timestamp skew is valid, but a midnight +24 h report is not a pin.
  it.each([
    [4_000, true],
    [30_000, true],
    [30_001, false],
    [86_400_000, false],
  ] as const)('checks a report %i ms after its source time independently of the device clock', (ahead, accepted) => {
    const at = NOW + ahead;
    const wire = snapshot([{
      id: 'vehicle:1', module: 'zet-rt', kind: 'vehicle', tier: 'session', title: '6',
      at: new Date(at).toISOString(),
      geo: { type: 'Point', coordinates: [15.98, 45.82] },
      data: { routeId: '6' },
    }], new Date(NOW).toISOString());
    for (const deviceNow of [NOW - 60_000, NOW + 60_000]) {
      const fixes = vehicleFixes(wire, deviceNow);
      expect(fixes.map(fix => fix.id)).toEqual(accepted ? ['vehicle:1'] : []);
      if (accepted) expect(fixes[0]!.at).toBe(at);
    }
  });

  it.each<VehicleMotion>([
    { path: '6_25', plan: [[0, 1400], [30, 1700]] },
    { plan: [[0, 15.98, 45.82], [20, 15.981, 45.821]] },
    { history: [[-12, 15.98, 45.82]] },
  ])('preserves graph identity and absolute generation for every motion variant: %j', motion => {
    const wire = snapshot([{
      id: 'vehicle:1', module: 'zet-rt', kind: 'vehicle', tier: 'session', title: '6',
      at: new Date(NOW - 12_000).toISOString(),
      geo: { type: 'Point', coordinates: [15.98, 45.82] },
      motion: { ...motion, network: 'deployed-graph', generatedAt: NOW },
    }], new Date(NOW - 20_000).toISOString());
    for (const now of [NOW, NOW + 60_000]) {
      const fix = vehicleFixes(structuredClone(wire), now)[0];
      expect(fix).toMatchObject({ network: 'deployed-graph', generatedAt: NOW, at: NOW - 12_000 });
      if (fix.plan) expect(fix.plan.knots[0][0]).toBe(NOW - 20_000);
    }
  });

  it('decodes path plans, free plans and plain pins, dating knots against sourceUpdatedAt', () => {
    const origin = '2026-09-12T09:59:40Z';
    const T = Date.parse(origin);
    const fixes = vehicleFixes(snapshot([
      {
        id: 'vehicle:1', module: 'zet-rt', kind: 'vehicle', tier: 'session', title: '6', at: '2026-09-12T09:59:36Z',
        geo: { type: 'Point', coordinates: [15.9792, 45.8132] },
        data: { routeId: '6', tripId: 'T1', vehicleId: '1', routeShortName: '6', routeType: 0, direction: 0, headsign: 'Sopot', shapeId: '6_25', nextStopId: '231_2', nextStopEtaSec: Date.parse('2026-09-12T10:01:15Z') / 1000, delaySeconds: 45, speed: 9.5, confidence: 0.9, held: false, behind: 'vehicle:9' },
        motion: { path: '6_25', plan: [[-20, 1200], [0, 1400], [30, 1700]] },
      },
      {
        id: 'vehicle:2', module: 'zet-rt', kind: 'vehicle', tier: 'session', title: '109',
        geo: { type: 'Point', coordinates: [15.98, 45.82] },
        data: { routeId: '109', routeType: 3, confidence: 0.4 },
        motion: { plan: [[0, 15.98, 45.82], [20, 15.981, 45.821]] },
      },
      { id: 'vehicle:3', module: 'zet-rt', kind: 'vehicle', tier: 'session', title: '12', geo: { type: 'Point', coordinates: [15.9, 45.8] }, data: { routeId: '12', routeType: 0 } },
      { id: 'route:6', module: 'zet-rt', kind: 'vehicle', tier: 'session', title: '6', data: { routeId: '6', medianDelaySeconds: 40, vehicles: 2 } },
      { id: 'vozila', module: 'zet-rt', kind: 'vehicle', tier: 'session', title: '2 vozila u pokretu', data: { vehicles: 2 } },
    ], origin), NOW);
    expect(fixes).toEqual([
      {
        id: 'vehicle:1', lon: 15.9792, lat: 45.8132, at: Date.parse('2026-09-12T09:59:36Z'), tripId: 'T1', routeId: '6', type: 0,
        shapeId: '6_25', direction: 0, headsign: 'Sopot', nextStopId: '231_2', nextStopEtaMs: Date.parse('2026-09-12T10:01:15Z'), delaySeconds: 45, speed: 9.5, confidence: 0.9, held: false,
        behind: 'vehicle:9',
        path: '6_25', plan: { on: 'path', knots: [[T - 20_000, 1200], [T, 1400], [T + 30_000, 1700]] },
      },
      { id: 'vehicle:2', lon: 15.98, lat: 45.82, at: T, routeId: '109', type: 3, confidence: 0.4, plan: { on: 'free', knots: [[T, 15.98, 45.82], [T + 20_000, 15.981, 45.821]] } },
      { id: 'vehicle:3', lon: 15.9, lat: 45.8, at: T, routeId: '12', type: 0 },
    ]);
    expect(routeDelayMap(snapshot([{ id: 'route:6', module: 'zet-rt', kind: 'vehicle', tier: 'session', title: '6', data: { routeId: '6', medianDelaySeconds: 40, vehicles: 2 } }]))).toEqual(new Map([['6', 40]]));
    // A pin without a point, or no snapshot at all, is nothing.
    expect(vehicleFixes(snapshot([{ id: 'vehicle:9', module: 'zet-rt', kind: 'vehicle', tier: 'session', title: '6' }]), NOW)).toEqual([]);
    expect(vehicleFixes(undefined, NOW)).toEqual([]);
  });

  it('reads the next-stop ETA as an absolute time, not an offset from the header', () => {
    const eta = Date.parse('2026-09-12T10:02:00Z');
    const pin = (sourceUpdatedAt: string): number | undefined => vehicleFixes(snapshot([{
      id: 'vehicle:1', module: 'zet-rt', kind: 'vehicle', tier: 'session', title: '6',
      geo: { type: 'Point', coordinates: [15.9792, 45.8132] },
      data: { routeId: '6', tripId: 'T1', nextStopId: '231_2', nextStopEtaSec: eta / 1000 },
    }], sourceUpdatedAt), NOW)[0].nextStopEtaMs;
    expect(pin('2026-09-12T09:59:40Z')).toBe(eta);
    expect(pin('2026-09-12T09:50:00Z')).toBe(eta);
    // A pin the twin could not plan a stop arrival for carries no ETA at all.
    expect(vehicleFixes(snapshot([{
      id: 'vehicle:2', module: 'zet-rt', kind: 'vehicle', tier: 'session', title: '6',
      geo: { type: 'Point', coordinates: [15.9792, 45.8132] }, data: { routeId: '6', nextStopId: '231_2' },
    }]), NOW)[0]).not.toHaveProperty('nextStopEtaMs');
  });
});

// Wave 2: the trip occurrence under the deployed transit release rides from the
// twin's wire to arrivalsAt, which a release-tagged board requires before it
// takes a vehicle's time.
describe('the trip occurrence on the wire', () => {
  it('carries releaseId, serviceDate and nextStopSequence into the fix, and a release-tagged board takes the live time with them only', () => {
    const at = NOW - 5_000, due = NOW + 6 * 60_000;
    const item = (data: Record<string, string | number>): ModuleSnapshot['items'][number] => ({
      id: 'vehicle:1', module: 'zet-rt', kind: 'vehicle', tier: 'session', title: '6', at: new Date(at).toISOString(),
      geo: { type: 'Point', coordinates: [15.98, 45.82] },
      data: { routeId: '6', tripId: 't6', nextStopId: '101_1', nextStopEtaSec: Math.floor((NOW + 2 * 60_000) / 1000), delaySeconds: 60, ...data },
    });
    const tagged = vehicleFixes(snapshot([item({ releaseId: '000398-0123456789abcdef', serviceDate: '2026-09-12', nextStopSequence: 4 })], new Date(NOW).toISOString()), NOW);
    expect(tagged[0]).toMatchObject({ releaseId: '000398-0123456789abcdef', serviceDate: '2026-09-12', nextStopSequence: 4 });
    const bare = vehicleFixes(snapshot([item({})], new Date(NOW).toISOString()), NOW);
    expect(bare[0]).not.toHaveProperty('releaseId');expect(bare[0]).not.toHaveProperty('nextStopSequence');
    const board: DepartureBoard = { operator: 'zet', stopId: '101_1', stopName: 'Trg', status: 'live', generatedAt: new Date(NOW).toISOString(), releaseId: '000398-0123456789abcdef',
      departures: [{ operator: 'zet', tripId: 't6', routeId: '6', routeName: '6', headsign: 'Sopot', at: new Date(due).toISOString(), serviceDate: '2026-09-12', stopSequence: 4 }] };
    const live = arrivalsAt([board], tagged, NOW, { stopIds: ['101_1'] }).rows[0];
    expect(live).toMatchObject({ live: true, minutes: 2 });
    // The same vehicle without its occurrence (an older twin, or no release deployed) keeps the timetable.
    expect(arrivalsAt([board], bare, NOW, { stopIds: ['101_1'] }).rows[0]).toMatchObject({ live: false, minutes: 6 });
  });
});
