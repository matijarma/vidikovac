import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { decodeCrossings } from '../../shared/motion/crossings';
import { decodeNetwork } from '../../shared/motion/network';
import { junctionsOnPath } from '../../shared/motion/junction';
import { context, extract, report } from './episode-fixture';
const read = (path: string) => { const bytes = readFileSync(new URL(path, import.meta.url)); return JSON.parse((path.endsWith('.gz') ? gunzipSync(bytes) : bytes).toString()); };
for (const feed of ['000396', '000398'])
  describe(`real D1 ${feed} catalogue (inverted R1/R2)`, () => {
    const net = decodeNetwork(
      read(feed === '000396' ? '../fixtures/networks/zet-network-000396.json.gz' : `../fixtures/crossings/network-${feed}.json`),
    );
    const index = decodeCrossings(read(`../fixtures/crossings/catalogue-${feed}.json`), net);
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
