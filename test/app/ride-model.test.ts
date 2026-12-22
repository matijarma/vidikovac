import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { along, modelOf, type Ride } from '../../app/src/statistika/ride-model';

const ride = JSON.parse(readFileSync(fileURLToPath(new URL('../../app/public/data/ride.json', import.meta.url)), 'utf8')) as Ride, model = modelOf(ride);

describe('the recorded ride', () => {
  it('never runs backwards, nor faster than a tram that catches up', () => {
    for (let t = 0.25; t <= model.length; t += 0.25) {
      const step = model.drawn(t) - model.drawn(t - 0.25);
      expect(step).toBeGreaterThanOrEqual(0);
      expect(step).toBeLessThan(8);
    }
  });
  it('shows a report only once it has arrived', () => {
    for (let t = 0; t <= model.length; t += 7) { const r = ride.reports[model.report(t)]; expect(r[5]).toBeLessThanOrEqual(Math.max(t, ride.reports[0][5])); expect(r[0]).toBeLessThanOrEqual(r[5]); }
  });
  it('stops at six moments inside the ride, one of them behind another tram', () => {
    expect(model.moments.map((m) => m.id)).toEqual(['report', 'track', 'plan', 'stop', 'ahead', 'correct']);
    for (const { at } of model.moments) { expect(at).toBeGreaterThan(0); expect(at).toBeLessThan(model.length); }
    expect(model.headway(model.moments[4].at)!.metres).toBeGreaterThan(0);
  });
  it('reads a line of points between them and holds its ends', () => { expect([along([[0, 0], [10, 100]], 5), along([[0, 3], [10, 100]], -1), along([[0, 0], [10, 100]], 20)]).toEqual([50, 3, 100]); });
});
