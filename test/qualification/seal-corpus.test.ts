import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { incompleteFrameAudit, withoutIncompleteFrames, type CorpusManifest } from '../../scripts/qualification/corpus';

const script = resolve('scripts/qualification/seal-corpus.py');
function python(code: string) {
  return JSON.parse(execFileSync('python3', ['-c', `import importlib.util,json,datetime as dt,struct\ns=importlib.util.spec_from_file_location('seal',${JSON.stringify(script)})\nm=importlib.util.module_from_spec(s);s.loader.exec_module(m)\n${code}`], { encoding: 'utf8' }));
}

describe('corpus seal', () => {
  it('uses Zagreb noon minus twelve elapsed hours across both DST changes', () => {
    const anchors = python("print(json.dumps([m.service_anchor(dt.date.fromisoformat(d)) for d in ['2026-03-28','2026-03-29','2026-03-30','2026-10-24','2026-10-25','2026-10-26']]))") as number[];
    expect(anchors[1] - anchors[0]).toBe(23 * 3600);
    expect(anchors[2] - anchors[1]).toBe(24 * 3600);
    expect(anchors[4] - anchors[3]).toBe(25 * 3600);
    expect(anchors[5] - anchors[4]).toBe(24 * 3600);
  });
  it('does not double-count overlapping fresh intervals or bridge blind gaps', () => {
    expect(python('print(json.dumps(m.union_length([(10,30),(20,40),(60,70)])))')).toBe(40);
  });
  it('rejects corrupt protobuf fields instead of manufacturing observations', () => {
    expect(() => python("m.decode_raw(b'\\x0a\\x05\\x01')")).toThrow();
  });
  it('retains absent timestamps as unknown and decodes raw GPS float fields', () => {
    const decoded = python("def field(n,b): return bytes([n*8+2,len(b)])+b\np=bytes([13])+struct.pack('<f',45.8)+bytes([21])+struct.pack('<f',16.0)\nv=field(2,p)+field(8,field(1,b'123'))\ne=field(1,b'e')+field(4,v)\nprint(json.dumps(m.decode_raw(field(1,bytes([24,100]))+field(2,e))))");
    expect(decoded[0]).toBe(100);
    expect(decoded[1][0]).toMatchObject({ id: '123', at: null, lon: 16 });
    expect(decoded[1][0].lat).toBeCloseTo(45.8, 4);
  });
});

it('seals a complete synthetic service day, resumes without GETs and refuses corrupt local bytes', () => {
  const output = execFileSync('python3', [resolve('test/qualification/seal_fixture.py')], { encoding: 'utf8' });
  const result = JSON.parse(output.split('\n').find(line => line.startsWith('RESULT:'))!.slice(7));
  expect(result).toEqual({ qualified: true, coverage: 1, joins: 1, objects: 9, sameManifest: true, gets: 9, corruptRefused: true });

  const d12 = JSON.parse(output.split('\n').find(line => line.startsWith('D12:'))!.slice(4));
  expect(d12.atThreshold).toMatchObject({ qualified: true, reasons: [], freshFeedCoverage: 1, receiptCount: 100, acceptedFreshFrames: 3,
    incompleteFrames: { count: 1, share: 0.01 }, evidenceIssues: [expect.stringMatching(/^missing-processing:/)] });
  expect(d12.overThreshold).toMatchObject({ qualified: false, reasons: ['incomplete-receipt-evidence'], freshFeedCoverage: 1,
    incompleteFrames: { count: 2, share: 2 / 101 }, evidenceIssues: expect.arrayContaining([expect.stringMatching(/^missing-raw:/)]) });
  expect(d12.lowCoverage).toMatchObject({ qualified: false, reasons: ['fresh-feed-coverage-below-0.95', 'incomplete-receipt-evidence'],
    freshFeedCoverage: 56 / 60, incompleteFrames: { count: 1, share: 0.01 } });
  expect(d12.requalified).toEqual(d12.atThreshold);
  expect(d12.changedFields).toEqual(['qualified', 'reasons', 'incompleteFrames']);
  expect(d12).toMatchObject({ idempotent: true, untouched: true, corruptRefused: true });
});

it('excludes marked receipt keys from replay clocks and audits the excluded share', () => {
  const frame = (receiptKey: string, receivedAtMs: number) => ({
    receiptKey, receivedAtMs, rawKey: 'raw', processingKey: 'processing', releaseId: 'test', headerSec: 10, accepted: true, fresh: true,
  });
  const bad = frame('receipt:bad', 10_000), good = frame('receipt:good', 11_000);
  const manifest = { frames: [bad, good], receiptCount: 100, evidenceIssues: ['missing-processing:receipt:bad'] } as CorpusManifest;
  expect(withoutIncompleteFrames(manifest).frames).toEqual([good]);
  expect(incompleteFrameAudit(manifest)).toEqual({ count: 1, share: 0.01 });
  expect(manifest.frames).toHaveLength(2);
});
