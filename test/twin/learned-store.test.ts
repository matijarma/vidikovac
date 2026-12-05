// worker/twin/learned-store.ts: the learned aggregates as partitions per
// (table, day type, hour band), rewritten only where the hour's evidence fell,
// read back to exactly the cells the per-cell tables held.
import { describe, expect, it } from 'vitest';
import { emptyAggregates, emptyHistogram, type LearnedAggregates } from '../../shared/motion/learn';
import {
  LEARNED_PART_MAX_BYTES, allPartitions, dropGraphPartitions, encodePartition, ensureLearnedSchema, loadLearnedPartitions, touchedPartitions, writePartitions,
} from '../../worker/twin/learned-store';
import { sqliteStorage } from './sqlite-storage';

const hist = (seed: number) => emptyHistogram().map((_, i) => ((i + seed) % 7 === 0 ? seed + i : 0));

function sample(): LearnedAggregates {
  const agg = emptyAggregates();
  agg.edges['10|17|0'] = hist(1);
  agg.edges['11|17|0'] = hist(2);
  agg.edges['10|8|1'] = hist(3);
  agg.stops['106_1|17|0'] = hist(4);
  agg.stops['214_3|7|0'] = hist(5);
  agg.nodes['5|17|0'] = hist(6);
  agg.nodePasses['5|17|0'] = 40;
  agg.nodePasses['6|17|0'] = 3; // passes without a wait
  return agg;
}

describe('learned partitions', () => {
  it('names the partitions a pending hour touched', () => {
    const pending = emptyAggregates();
    pending.edges['10|17|0'] = hist(1);
    pending.nodePasses['6|17|0'] = 1;
    pending.stops['106_1|17|0'] = hist(2);
    expect(touchedPartitions(pending)).toEqual([
      { tbl: 'edge', daytype: 0, band: 17 },
      { tbl: 'node', daytype: 0, band: 17 },
      { tbl: 'stop', daytype: 0, band: 17 },
    ]);
  });

  it('writes and reads back every cell, passes-only junctions as the old tables did', () => {
    const storage = sqliteStorage();
    ensureLearnedSchema(storage.sql);
    const learned = sample();
    expect(writePartitions(storage, learned, allPartitions(learned))).toBe(5);
    const back = loadLearnedPartitions(storage.sql);
    expect(back.edges).toEqual(learned.edges);
    expect(back.stops).toEqual(learned.stops);
    expect(back.nodes).toEqual({ '5|17|0': hist(6), '6|17|0': emptyHistogram() });
    expect(back.nodePasses).toEqual(learned.nodePasses);
  });

  it('rewrites only touched partitions, and a graph change drops edges and nodes but keeps stops', () => {
    const storage = sqliteStorage();
    ensureLearnedSchema(storage.sql);
    const learned = sample();
    writePartitions(storage, learned, allPartitions(learned));
    learned.edges['12|17|0'] = hist(9);
    learned.edges['10|8|1'] = hist(10); // changed, but not in the touched set: stays as stored
    expect(writePartitions(storage, learned, [{ tbl: 'edge', daytype: 0, band: 17 }])).toBe(1);
    const back = loadLearnedPartitions(storage.sql);
    expect(back.edges['12|17|0']).toEqual(hist(9));
    expect(back.edges['10|8|1']).toEqual(hist(3));
    dropGraphPartitions(storage);
    const after = loadLearnedPartitions(storage.sql);
    expect(after.edges).toEqual({});
    expect(after.nodes).toEqual({});
    expect(after.stops).toEqual(learned.stops);
  });

  it('cuts a partition into parts under the row budget, and a shrunk partition leaves no stale part', () => {
    const many = Array.from({ length: 20_000 }, (_, i) => [String(i).padStart(6, '0'), JSON.stringify(hist(i % 50))] as [string, string]);
    const parts = encodePartition(many);
    expect(parts.length).toBeGreaterThan(1);
    for (const part of parts) expect(part.byteLength).toBeLessThan(LEARNED_PART_MAX_BYTES);
    const storage = sqliteStorage();
    ensureLearnedSchema(storage.sql);
    const big = emptyAggregates();
    for (let i = 0; i < 20_000; i++) big.stops[`s${i}|7|0`] = hist(i % 50);
    writePartitions(storage, big, [{ tbl: 'stop', daytype: 0, band: 7 }]);
    const stored = () => storage.sql.exec<{ n: number }>("SELECT count(*) AS n FROM learned WHERE tbl = 'stop'").one().n;
    expect(stored()).toBeGreaterThan(1);
    const small = emptyAggregates();
    small.stops['s1|7|0'] = hist(1);
    writePartitions(storage, small, [{ tbl: 'stop', daytype: 0, band: 7 }]);
    expect(stored()).toBe(1);
    expect(loadLearnedPartitions(storage.sql).stops).toEqual(small.stops);
  });
});
