import { describe, expect, it } from 'vitest';
import { assessJoins, gradeFrame, sampleKeys } from '../../scripts/check-transit-joins.mjs';

const vehicle = (id: string, trip: string, route = '6', stamp = 1000) => ({ id, vehicle: { vehicle: { id }, trip: { tripId: trip, routeId: route }, timestamp: stamp, position: { longitude: 15.97, latitude: 45.81 } } });
describe('transit release join gate', () => {
  it('counts eligible reports once and reports excluded evidence instead of improving its denominator silently', () => {
    const feed = { header: { timestamp: 1000 }, entity: [vehicle('a', 'known'), vehicle('a', 'old', '6', 990), vehicle('b', 'unknown'), vehicle('c', 'known', '6', 700), vehicle('d', 'known', '6', 2000)] };
    expect(gradeFrame(feed, new Map([['known', {}]]))).toMatchObject({ eligible: 2, joined: 1, excluded: { stale: 1, future: 1 } });
    expect(gradeFrame(feed, new Map(), () => true)).toMatchObject({ eligible: 0, joined: 0, excluded: { depot: 2 } });
  });
  it('does not let a future-dated duplicate hide a valid unmatched vehicle', () => {
    const feed = { header: { timestamp: 1000 }, entity: [vehicle('a', 'unknown'), vehicle('a', 'known', '6', 9999)] };
    expect(gradeFrame(feed, new Map([['known', {}]]))).toMatchObject({ eligible: 1, joined: 0, excluded: { future: 1 } });
  });
  const frame = (at: number, bad = 0) => ({ at, eligible: 100, joined: 100 - bad, routes: { '6': { eligible: 100, joined: 100 - bad } }, excluded: {} });
  it('requires current observations over enough time; repeated copies of one frame do not qualify', () => {
    const good = Array.from({ length: 11 }, (_, i) => frame(1000 + i * 60));
    expect(assessJoins(good, 1601).pass).toBe(true);
    expect(assessJoins(Array.from({ length: 20 }, () => good[0]), 1001).reasons).toContain('observation-span-too-short');
    expect(assessJoins(good, 1800).reasons).toContain('latest-frame-not-current');
  });
  it('rejects globally plausible joins that hide a broken route', () => {
    const samples = Array.from({ length: 11 }, (_, i) => ({ ...frame(1000 + i * 60), eligible: 1003, joined: 1000, routes: { '6': { eligible: 1000, joined: 1000 }, '7': { eligible: 3, joined: 0 } } }));
    const report = assessJoins(samples, 1601);
    expect(report.share).toBeGreaterThan(0.98);
    expect(report.reasons).toContain('route-join-below-95-percent:7');
    expect(report.pass).toBe(false);
  });
  it('does not pass an empty or mostly unmatched feed', () => {
    expect(assessJoins([], 1000).pass).toBe(false);
    expect(assessJoins(Array.from({ length: 11 }, (_, i) => frame(1000 + i * 60, 3)), 1601).reasons).toContain('overall-join-below-98-percent');
  });
  it('samples only valid recording keys within the window, once per minute', () => {
    const key = (t: number) => `zet-rt/2026/11/27/000000-${t}.pb`;
    expect(sampleKeys([{ key: key(600) }, { key: key(610) }, { key: key(670) }, { key: key(800) }, { key: '../../bad.pb' }], 600, 700).map(x => x.at)).toEqual([610, 670]);
  });
});
