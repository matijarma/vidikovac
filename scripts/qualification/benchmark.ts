// Simulated load only. Use the verified pre-calibration excerpt at the same
// Zagreb clock on seven distinct service dates. No corpus/seals are modified.
import type { CorpusManifest, ReplayFrame } from './corpus';

const DAY_MS = 86_400_000;
export function benchmarkClock(sourceDay: string, day: string) {
  return Math.round((Date.parse(day + 'T12:00:00Z') - Date.parse(sourceDay + 'T12:00:00Z')) / DAY_MS) * DAY_MS;
}

export function benchmarkManifest(manifest: CorpusManifest, day: string, blocks: number): CorpusManifest {
  const elapsed = benchmarkClock(manifest.serviceDate, day);
  const span = blockSpan(manifest);
  return { ...manifest, serviceDate: day, complete: false, qualified: false, reasons: ['synthetic-load-only'],
    frames: Array.from({ length: blocks }, (_, i) => manifest.frames.map(f => ({
      ...f, receivedAtMs: f.receivedAtMs + elapsed + i * span, headerSec: f.headerSec + (elapsed + i * span) / 1000,
    }))).flat() };
}

function blockSpan(manifest: CorpusManifest) {
  const times = manifest.frames.map(f => f.receivedAtMs);
  // Keep individual block plans and future truth bounded by a real gap.
  return Math.ceil((Math.max(...times) - Math.min(...times)) / 1000) * 1000 + 310_000;
}

export async function* benchmarkFrames(source: AsyncIterable<ReplayFrame>, manifest: CorpusManifest, day: string, blocks: number) {
  const originals: ReplayFrame[] = [], offset = benchmarkClock(manifest.serviceDate, day), span = blockSpan(manifest);
  for await (const frame of source) {
    if (blocks > 1) originals.push(frame);
    yield shift(frame, offset, manifest.serviceDate, day);
  }
  for (let i = 1; i < blocks; i++)
    for (const frame of originals) yield shift(frame, offset + i * span, manifest.serviceDate, day);
}
function shift(frame: ReplayFrame, elapsed: number, sourceDay: string, day: string): ReplayFrame {
  const seconds = elapsed / 1000;
  const source = sourceDay.replaceAll('-', ''), date = day.replaceAll('-', '');
  const at = (t: number | null) => t === null ? t : t + seconds;
  const fix = (v: ReplayFrame['rawVehicles'][number]) => ({ ...v, atSec: at(v.atSec),
    startDate: v.startDate === source ? date : v.startDate });
  return { ...frame, receivedAtMs: frame.receivedAtMs + elapsed, headerSec: frame.headerSec + seconds,
    rawVehicles: frame.rawVehicles.map(fix), updateServiceDates: frame.updateServiceDates.map(d => d === source ? date : d),
    feed: { headerTs: at(frame.feed.headerTs), vehicles: frame.feed.vehicles.map(fix),
      tripUpdates: frame.feed.tripUpdates.map(u => ({ ...u, atSec: at(u.atSec),
        stops: u.stops.map(s => ({ ...s, timeSec: at(s.timeSec) })) })),
      alerts: frame.feed.alerts?.map(a => ({ ...a, periods: a.periods.map(([from, to]) => [at(from), at(to)]) })) } };
}
