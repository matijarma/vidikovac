// The recorded ride (app/public/data/ride.json, scripts/build-ride.mjs) as something to ask: where the tram was drawn at a
// moment, what it had reported by then, what the plan said, who was ahead, and which moments are worth stopping at.
import { catchUpCap } from '../motion/integrator';

export type Knots = [sec: number, metres: number][];
export interface Ride {
  line: string; start: number; from: number; step: number; track: [lon: number, lat: number][]; /** The other tracks around it. */ rails: [lon: number, lat: number][][]; stops: [name: string, metres: number][];
  /** Reported at, lon, lat, metres along the track, metres off it, arrived at; seconds from the start. */
  reports: [number, number, number, number, number, number][];
  /** Frame at, tram ahead (index of `ahead`) or -1, the plan from that frame on. */
  plans: [number, number, Knots][];
  ahead: { line: string; at: [sec: number, metres: number][] }[];
}
export interface Moment { id: 'report' | 'track' | 'plan' | 'stop' | 'ahead' | 'correct'; at: number }

/** Value of a line of points at `t`, straight between them. */
export function along(points: readonly (readonly [number, number])[], t: number): number {
  if (t <= points[0][0]) return points[0][1];
  for (let i = 1; i < points.length; i++) if (t <= points[i][0]) { const [a, b] = points[i - 1], [c, d] = points[i]; return c === a ? d : b + ((t - a) / (c - a)) * (d - b); }
  return points[points.length - 1][1];
}
const lastUntil = <T>(rows: readonly T[], at: (row: T) => number, t: number): number => { let k = -1; for (let i = 0; i < rows.length && at(rows[i]) <= t; i++) k = i; return k; };

const TICK = 0.25, TAU = 1.5;
export interface RideModel { ride: Ride; length: number; drawn(t: number): number; report(t: number): number; plan(t: number): number; headway(t: number): { line: string; metres: number } | null; errors: { at: number; metres: number }[]; moments: Moment[] }

export function modelOf(ride: Ride): RideModel {
  const length = ride.plans[ride.plans.length - 1][0], drawnAt = new Float32Array(Math.ceil(length / TICK) + 2);
  const plan = (t: number): number => Math.max(0, lastUntil(ride.plans, (p) => p[0], t)), report = (t: number): number => Math.max(0, lastUntil(ride.reports, (r) => r[5], t));
  const planned = (t: number): number => { const [at, , knots] = ride.plans[plan(t)]; return along(knots, t - at); };
  // As the app glides (app/src/motion/integrator.ts): towards the plan, the faster the further behind, never backwards.
  drawnAt[0] = planned(0);
  for (let i = 1, before = drawnAt[0]; i < drawnAt.length; i++) {
    const t = i * TICK, target = planned(t), gap = target - before, speed = Math.max(0, (target - planned(t - TICK)) / TICK);
    drawnAt[i] = before = gap <= 1 ? before : before + Math.min(gap * (1 - Math.exp(-TICK / TAU)), catchUpCap(gap, Math.min(speed, 15)) * TICK);
  }
  const drawn = (t: number): number => { const i = Math.max(0, Math.min(drawnAt.length - 2, Math.floor(t / TICK))), f = Math.max(0, Math.min(1, t / TICK - i)); return drawnAt[i] + (drawnAt[i + 1] - drawnAt[i]) * f; };
  const headway = (t: number): { line: string; metres: number } | null => {
    const k = ride.plans[plan(t)][1], other = k < 0 ? null : ride.ahead[k];
    if (!other || t < other.at[0][0] || t > other.at[other.at.length - 1][0]) return null;
    const metres = along(other.at, t) - drawn(t);
    return metres > 0 ? { line: other.line, metres } : null;
  };
  // Each report grades the drawing of the very second it speaks of.
  const errors = ride.reports.filter((r) => r[0] >= 0 && r[0] <= length).map((r) => ({ at: r[5], metres: drawn(r[0]) - r[3] }));

  const middle = ride.reports.filter((r) => r[5] > 60 && r[5] < length - 90), stand = ride.stops.map(([, s]) => { let from = -1; for (let t = 30; t < length - 60; t++) if (Math.abs(drawn(t) - s) < 25 && drawn(t + 8) - drawn(t) < 2) { from = t; break; } return from; }).filter((t) => t > 0);
  const near = Array.from({ length: Math.floor(length) - 120 }, (_, i) => i + 60).flatMap((t) => { const h = headway(t); return h && h.metres > 25 && drawn(t + 6) - drawn(t) > 8 ? [{ t, m: h.metres }] : []; }).sort((a, b) => a.m - b.m)[0];
  const held = errors.filter((e) => e.at > 60 && e.at < length - 60).sort((a, b) => b.metres - a.metres).find((e) => e.metres < 90), busiest = ride.plans.filter((p) => p[0] > 60 && p[0] < length - 120).sort((a, b) => b[2].length - a[2].length)[0];
  const moments: Moment[] = [
    { id: 'report', at: middle[0]?.[5] ?? 60 }, { id: 'track', at: [...middle].sort((a, b) => b[4] - a[4])[0]?.[5] ?? 90 }, { id: 'plan', at: busiest?.[0] ?? 120 },
    { id: 'stop', at: (stand[Math.floor(stand.length / 2)] ?? 150) + 3 }, { id: 'ahead', at: near?.t ?? 180 }, { id: 'correct', at: held?.at ?? 240 }];
  return { ride, length, drawn, report, plan, headway, errors, moments };
}
