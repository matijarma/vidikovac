import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { decodeCrossings } from '../../shared/motion/crossings';
import { decodeNetwork } from '../../shared/motion/network';
import { junctionsOnPath } from '../../shared/motion/junction';
import { context, extract, report } from './episode-fixture';
import { observationCrossings } from '../../worker/twin/transit-context';
const read = (path: string) => { const bytes = readFileSync(new URL(path, import.meta.url)); return JSON.parse((path.endsWith('.gz') ? gunzipSync(bytes) : bytes).toString()); };
for (const feed of ['000396', '000398'])
  describe(`real D1 ${feed} catalogue (inverted R1/R2)`, () => {
    const net = decodeNetwork(
      read(feed === '000396' ? '../fixtures/networks/zet-network-000396.json.gz' : `../fixtures/crossings/network-${feed}.json`),
    );
    const index = decodeCrossings(read(`../fixtures/crossings/catalogue-${feed}.json`), net);
    it('classifies Sarajevska east on a terminal loop with one projected platform as layover', () => {
      let checked = 0;
      for (let p = 0; p < net.paths.length; p++) {
        if (net.paths[p].direction !== -1) continue;
        for (const t of index.traversalsOnPath(p)) {
          if (index.byId(t.crossingId)?.name !== 'Sarajevska (Zapruđe), jug' || !t.approachId?.endsWith(':E')) continue;
          expect(t.betweenTrips).toBe(true);
          const c = context({ pathIdx: p });
          const out = extract([report(0, t.entryS - 10, c), ...[10, 20, 30, 40, 50].map(at => report(at, t.stopLineS - 10, c)),
            report(60, t.exitS + 10, c)], observationCrossings(index));
          expect(out.find(f => f.episode.kind === 'crossing' && f.episode.approachId === t.approachId)?.classification).toBe('terminal-layover');
          checked++;
        }
      }
      expect(checked).toBeGreaterThan(0);
    });
    it('the audit eight-node stand belongs to one physical crossing', () => {
      const path = net.paths.findIndex((p) => p.id === '13_30');
      expect(path).toBeGreaterThanOrEqual(0);
      const main = index.crossings.find((c) => c.name === 'Savska / Vukovarska')!;
      expect(main).toBeDefined();
      const traversal = index.traversalsOnPath(path).find((t) => t.crossingId === main.id)!;
      if (feed === '000396')
        expect(
          junctionsOnPath(net, path).filter((j) => [92, 93, 94, 95, 96, 173, 174, 175].includes(j.node)),
        ).toHaveLength(8);
      const ctx = context({ pathIdx: path, routeId: net.paths[path].route });
      const out = extract(
        [
          report(0, traversal.entryS - 30, ctx),
          ...Array.from({ length: 5 }, (_, i) => report(10 + i * 10, traversal.stopLineS - 20, ctx)),
          report(60, traversal.exitS + 100, ctx),
        ],
        index,
      );
      const stopped = out.filter((v) => v.episode.kind === 'crossing' && v.episode.stopped === true);
      expect(stopped).toHaveLength(1);
      expect(stopped[0].episode).toMatchObject({ canonicalCrossingId: main.id, wait: { lowerSec: 20 } });
    });
    it('south-west approaches retain one wait with R2a boundary scatter', () => {
      const main = index.crossings.find((c) => c.name === 'Savska / Vukovarska')!;
      let tested = 0;
      for (let path = 0; path < net.paths.length; path++) {
        const traversal = index
          .traversalsOnPath(path)
          .find((t) => t.crossingId === main.id && t.approachId?.endsWith(':SW'));
        if (!traversal) continue;
        const ctx = context({ pathIdx: path, routeId: net.paths[path].route }),
          stand = traversal.stopLineS - 26;
        const out = extract(
          [
            report(0, stand - 120, ctx),
            ...[-3, -2, 4, 3, 2].map((d, i) => report(10 + i * 10, stand + d, ctx)),
            report(60, traversal.exitS + 140, ctx),
          ],
          index,
        );
        const stopped = out.filter((v) => v.episode.kind === 'crossing' && v.episode.stopped === true);
        expect(stopped.map((v) => v.episode.kind === 'crossing' && v.episode.canonicalCrossingId)).toEqual([main.id]);
        tested++;
      }
      expect(tested).toBeGreaterThan(0);
    });
  });
