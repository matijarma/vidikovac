import { describe, expect, it } from 'vitest';
import { gunzipSync } from 'node:zlib';
import { historyCrc32, gzipHistoryPage } from '../../worker/twin/history-gzip';

describe('resumable single-member history gzip', () => {
  it('carries the standard CRC32 across independently checkpointed pages', () => {
    const encode = (x:string) => new TextEncoder().encode(x);
    expect(historyCrc32(0, encode('123456789'))).toBe(0xcbf43926);
    expect(historyCrc32(historyCrc32(0, encode('1234')), encode('56789'))).toBe(0xcbf43926);
  });
  it('uses one gzip member even when the last checkpoint contains no rows', () => {
    const values = ['{"kind":"cell","value":{"name":"Črnomerec"}}\n', 'more '.repeat(25000), '\nlast\n'];
    const compressed:Uint8Array[]=[];let crc=0,size=0;
    for (let n=0;n<values.length;n++) {
      const bytes=new TextEncoder().encode(values[n]);crc=historyCrc32(crc,bytes);size+=bytes.length;
      compressed.push(gzipHistoryPage(bytes,n===0,false,crc,size));
    }
    compressed.push(gzipHistoryPage(new Uint8Array(),false,true,crc,size));
    const combined=Buffer.concat(compressed);
    expect(gunzipSync(combined).toString()).toBe(values.join(''));
    expect(Buffer.concat(compressed).readUInt32LE(combined.length-8)).toBe(crc);
    expect(Buffer.concat(compressed).readUInt32LE(combined.length-4)).toBe(size);
  });
});
