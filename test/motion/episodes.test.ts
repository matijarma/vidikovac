import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { censorEpisodeCheckpoint, emptyEpisodeCheckpoint, extractEpisodeStep, gtfsServiceDate } from '../../shared/motion/episodes';
import { projectBoardingProxy, validateTransitEpisode } from '../../shared/transit-observations';
import { createJunctionTable, junctionsOnPath } from '../../shared/motion/junction';
import { emptyAggregates, extractEvidence, recordEvidence } from '../../shared/motion/learn';
import { decodeNetwork } from '../../shared/motion/network';
import { dist } from '../../shared/motion/geo';
import { newTrack } from '../../shared/motion/track';
import { zagrebBands } from '../../shared/motion/bands';
import { context, extract, lookupOf, report, START, stopContext } from './episode-fixture';

describe('source passage episodes', () => {
  it('retains a single-fix short stop and a between-reports visit as bounds', () => {
    const ctx = stopContext();
    const one = extract([report(0, 80, ctx), report(10, 140, ctx), report(20, 210, ctx)], lookupOf([]))[0];
    expect(one.episode).toMatchObject({ kind: 'stop', status: 'ambiguous', dwell: { lowerSec: 0, upperSec: 20 }, observations: 3 });
    const skipped = extract([report(0, 80, ctx), report(20, 210, ctx)], lookupOf([]))[0];
    expect(skipped.episode).toMatchObject({ status: 'ambiguous', dwell: { lowerSec: 0, upperSec: 20 } });
    expect(projectBoardingProxy(skipped.episode).kind).toBe('guaranteed');
  });
  it('separates platform dwell from a crossing stand in overlapping geography', () => {
    const ctx = stopContext();
    const out = extract([report(0, 80, ctx), report(10, 140, ctx), report(50, 140, ctx), report(60, 220, ctx)]);
    expect(out).toHaveLength(2);
    expect(out.find((v) => v.episode.kind === 'stop')!.episode).toMatchObject({ dwell: { lowerSec: 40, upperSec: 60 } });
    expect(out.find((v) => v.episode.kind === 'crossing')!.episode).toMatchObject({ stopped: false, wait: { lowerSec: 0, upperSec: 10 } });
  });
  it.each(['outbound', 'inbound'] as const)('classifies %s terminal layover separately', (terminal) => {
    const ctx = stopContext();
    ctx.platforms = ctx.platforms.map((p) => ({ ...p, terminal }));
    const out = extract([report(0, 80, ctx), report(10, 140, ctx), report(50, 140, ctx), report(60, 220, ctx)], lookupOf([]));
    expect(out[0].classification).toBe('terminal-layover');
    const proxy = projectBoardingProxy(out[0].episode);
    expect(proxy.kind).toBe(terminal === 'inbound' ? 'excluded' : 'guaranteed');
    if (proxy.kind === 'guaranteed') expect(proxy.value.time).toEqual({ lowerMs: START + 50_000, upperMs: START + 60_000 });
  });
  it('keeps a >=300 second blockage separate without clipping', () => {
    const reports = [report(0, 80), report(10, 140)];
    for (let sec = 60; sec <= 410; sec += 50) reports.push(report(sec, 140));
    reports.push(report(420, 220));
    expect(extract(reports)[0]).toMatchObject({ classification: 'blockage', episode: { wait: { lowerSec: 300, upperSec: 420 } } });
  });
  it.each([{ revenue: false }, { depot: true }])('excludes resolved non-service %j', (overrides) => {
    const ctx = context(overrides);
    expect(extract([report(0, 80, ctx), report(10, 140, ctx), report(50, 140, ctx), report(60, 220, ctx)])).toEqual([]);
  });
  it('censors at last actual witness and does not invent a timer endpoint', () => {
    let checkpoint = emptyEpisodeCheckpoint();
    for (const r of [report(0, 80), report(10, 140), report(30, 140)]) checkpoint = extractEpisodeStep(checkpoint, r, lookupOf(), 'stream').checkpoint;
    const censored = censorEpisodeCheckpoint(checkpoint, START + 340_000, 'stream');
    expect(censored.finalized[0].episode).toMatchObject({ status: 'censored', exit: null, wait: { lowerSec: 0, upperSec: null }, evidenceThroughMs: START + 30_000 });
    expect(censorEpisodeCheckpoint(censored.checkpoint, START + 200_000, 'stream').finalized).toEqual([]);
  });
  it('keeps a definite arrival when departure is censored', () => {
    const ctx = stopContext();
    let checkpoint = emptyEpisodeCheckpoint();
    for (const r of [report(0, 80, ctx), report(10, 140, ctx)]) checkpoint = extractEpisodeStep(checkpoint, r, lookupOf([]), 'stream').checkpoint;
    const e = censorEpisodeCheckpoint(checkpoint, START + 320_000, 'stream').finalized[0].episode;
    expect(projectBoardingProxy(e).kind).toBe('guaranteed');
  });
  it('does not bridge outages, reversed arcs, or incompatible calendars', () => {
    const changed = context({ runKey: 'next-run' });
    const out = extract([report(0, 80), report(10, 140), report(80, 145), report(90, 220, changed)]);
    expect(out).toHaveLength(1);
    expect(out.every((v) => v.episode.status === 'censored')).toBe(true);
    out.forEach((v) => expect(() => validateTransitEpisode(v.episode)).not.toThrow());
  });
  it('ignores repeated/delayed source stamps across a serialized restart', () => {
    const reports = [report(0, 80), report(10, 140), report(50, 140), report(60, 220)];
    let checkpoint = emptyEpisodeCheckpoint();
    const out = [];
    for (const r of [reports[0], reports[1], reports[1], reports[0], reports[2], reports[3], reports[3]]) {
      const step = extractEpisodeStep(JSON.parse(JSON.stringify(checkpoint)), r, lookupOf(), 'stream');
      checkpoint = step.checkpoint;
      out.push(...step.finalized);
    }
    expect(out).toHaveLength(1);
    expect(out[0].episode).toMatchObject({ observations: 4, wait: { lowerSec: 0, upperSec: 60 } });
  });
  it('does not reopen the traversal after GPS jitter across its exit', () => {
    expect(extract([report(0, 80), report(10, 140), report(50, 140), report(60, 202), report(65, 198), report(70, 202)])).toHaveLength(1);
  });
  it.each([0, NaN, START + 86_400_000, START - 200_000])('rejects invalid/stale/future source clock %s', (sourceAtMs) => {
    const r = { ...report(0, 140), sourceAtMs };
    expect(extractEpisodeStep(emptyEpisodeCheckpoint(), r, lookupOf(), 'stream').accepted).toBe(false);
  });
  it('rejects overlapping canonical windows and skips unresolved approaches', () => {
    const a = lookupOf().traversalsOnPath(0)[0];
    expect(() => extract([report(0, 140)], lookupOf([a, { ...a, crossingId: 'other' }]))).toThrow('overlapping');
    expect(extract([report(0, 80), report(10, 220)], lookupOf([{ ...a, approachId: null }]))).toEqual([]);
    const ctx = stopContext();
    ctx.platforms = [...ctx.platforms, { ...ctx.platforms[0], platformId: 'overlapping-platform' }];
    expect(() => extract([report(0, 140, ctx)])).toThrow('overlapping platform windows');
  });
  it('uses elapsed source seconds over Zagreb spring-forward, retaining the overnight service date', () => {
    const origin = Date.parse('2026-03-29T00:59:50Z');
    const ctx = stopContext({ serviceDate: '2026-03-28' });
    const reports = [report(0, 80, ctx), report(10, 140, ctx), report(20, 220, ctx)]
      .map((r) => ({ ...r, sourceAtMs: r.sourceAtMs - START + origin, receivedAtMs: r.receivedAtMs - START + origin }));
    expect(extract(reports, lookupOf([]))[0].episode).toMatchObject({ serviceDate: '2026-03-28', dwell: { lowerSec: 0, upperSec: 20 } });
  });
  it('preserves overnight GTFS date through both Zagreb DST folds', () => {
    expect(gtfsServiceDate('20261024')).toBe('2026-10-24');
    expect(gtfsServiceDate('20260230')).toBeNull();
    for (const origin of [Date.parse('2026-10-25T00:30:00Z'), Date.parse('2026-10-25T01:30:00Z')]) {
      const ctx = context({ serviceDate: gtfsServiceDate('20261024') });
      const reports = [report(0, 80, ctx), report(10, 140, ctx), report(50, 140, ctx), report(60, 220, ctx)]
        .map((r) => ({ ...r, sourceAtMs: r.sourceAtMs - START + origin, receivedAtMs: r.receivedAtMs - START + origin }));
      expect(extract(reports)[0].episode).toMatchObject({ serviceDate: '2026-10-24', wait: { lowerSec: 0, upperSec: 60 } });
    }
  });
});

it('rebuilds Zagrepčanka from deployed geometry: eight node waits become one passage wait', () => {
  const net = decodeNetwork(JSON.parse(gunzipSync(readFileSync(new URL('../fixtures/networks/zet-network-000396.json.gz', import.meta.url))).toString()));
  const platforms = net.stops.filter((s) => s.name.includes('Zagrepčanka'));
  expect(platforms.length).toBeGreaterThan(0);
  let found: { path: number; nodes: { node: number; s: number }[] } | null = null;
  for (let path = 0; path < net.paths.length && !found; path++) {
    const nodes = junctionsOnPath(net, path);
    for (let i = 0; i + 7 < nodes.length; i++) {
      const group = nodes.slice(i, i + 8);
      const span = group[7].s - group[0].s;
      if (span < 25 || span > 33) continue;
      if (platforms.some((p) => dist(p.p, net.toPathPoint(path, group[0].s)) < 500)) { found = { path, nodes: group }; break; }
    }
  }
  expect(found).not.toBeNull();
  const { path, nodes } = found!;
  const first = nodes[0].s;
  const last = nodes[7].s;
  const before = first - 90;
  const stand = first - 20;
  const after = last + 30;
  // Forty seconds of witnessed stationarity, plus eight seconds of slow
  // approach/departure. The restored travel proxy attributes 48 seconds to
  // EACH graph node, whose histogram median totals approximately 382 s.
  const positions = [[before, 0], [stand, (stand - before) / 10], [stand, (stand - before) / 10 + 40], [after, (after - before) / 10 + 48]];
  const track = newTrack('synthetic-vehicle', net.paths[path].route, 'synthetic-trip', 'tram');
  track.fixes = positions.map(([s, t]) => ({ x: 0, y: 0, lon: 0, lat: 0, atSec: START / 1000 + t, arc: { key: `p${path}`, s, atStop: false } }));
  const old = extractEvidence(net, track, 0, () => 0, (_p, a, b) => (b - a) / 10);
  const reproduced = old.waits.filter((w) => nodes.some((n) => n.node === w.node));
  expect(reproduced).toHaveLength(8);
  const learned = emptyAggregates();
  for (let i = 0; i < 30; i++) recordEvidence(learned, old);
  const bands = zagrebBands(START / 1000);
  const booked = createJunctionTable({ net, aggregates: learned }).waitsAhead(path, before, bands.hourBand, bands.dayType)
    .filter((w) => nodes.some((n) => n.node === w.node));
  expect(booked.reduce((sum, w) => sum + w.waitSec, 0)).toBeCloseTo(381.58375, 4);
  // The real-catalogue half is in crossings-episodes.test.ts for both
  // 000396 and 000398 builds, with dense witnesses and edge discounting.
});

it('uses the full standing range once when GPS scatters across adjacent crossing windows', () => {
  const first = { crossingId: 'first', approachId: 'west', entryS: 100, stopLineS: 140, exitS: 150 };
  const second = { crossingId: 'second', approachId: 'west', entryS: 150, stopLineS: 180, exitS: 210 };
  const ranges: number[][] = [];
  const lookup = { ...lookupOf([first, second]), standOwner: (_path: number, from: number, to: number) => {
    ranges.push([from, to]);
    return to >= second.entryS && from < second.exitS ? second : from >= first.entryS && to < first.exitS ? first : null;
  } };
  const out = extract([report(0, 80), report(10, 149), report(20, 149), report(30, 151),
    report(40, 150), report(50, 151), report(60, 152), report(70, 230)], lookup);
  expect(ranges).toContainEqual([149, 151]);
  const stopped = out.filter(x => x.episode.kind === 'crossing' && x.episode.stopped);
  expect(stopped).toHaveLength(1);
  expect(stopped[0].episode).toMatchObject({ canonicalCrossingId: 'second', wait: { lowerSec: 30 } });
});
