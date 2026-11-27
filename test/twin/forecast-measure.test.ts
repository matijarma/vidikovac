import { describe, expect, it } from 'vitest';
import { forecastMaturesAt, forecastMovement, nearestForecastTruth } from '../../shared/forecast-measurement';

describe('issued forecast measurement', () => {
  const issued = 200_000;
  const target = issued + 10_000;
  const r = (offset: number, receivedAtMs: number) => ({ observedAtMs: target + offset, receivedAtMs });

  it('uses only later raw observations and receipts, breaking ties towards the earlier observation and first receipt', () => {
    const best = r(-1_000, target + 6_000);
    const options = [
      r(0, issued), r(-10_000, issued + 20_000), r(0, target - 1),
      r(1_000, target + 1_000), r(-1_000, target + 7_000), best, r(-5_001, target + 1_000),
    ];
    expect(nearestForecastTruth(options, issued, target)).toBe(best);
  });

  it('includes truth at the cutoff and excludes overdue, stale and outside-window receipts', () => {
    const boundary = r(5_000, forecastMaturesAt(target));
    expect(nearestForecastTruth([boundary], issued, target)).toBe(boundary);
    expect(nearestForecastTruth([
      r(5_000, boundary.receivedAtMs + 1), r(5_001, boundary.receivedAtMs - 1), r(0, boundary.receivedAtMs - 1),
    ], issued, target)).toBeNull();
  });

  it('stratifies movement using the observed interval, with unknown for implausible or long gaps', () => {
    const from = { x: 0, y: 0 };
    expect(forecastMovement({ x: 15, y: 0 }, from, 10, null)).toBe('moving');
    expect(forecastMovement({ x: 5, y: 0 }, from, 3, null)).toBe('standing');
    expect(forecastMovement({ x: 500, y: 0 }, from, 10, null)).toBe('unknown');
    expect(forecastMovement({ x: 150, y: 0 }, from, 91, null)).toBe('unknown');
  });
});
