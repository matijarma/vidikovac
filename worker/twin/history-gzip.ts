// A single gzip member built in resumable, dictionary-independent DEFLATE pages.
// Z_SYNC_FLUSH ends each non-final page on a byte boundary without BFINAL. Each
// next page starts a fresh dictionary, so it cannot refer to missing old state.
// Unlike concatenated gzip members, this is accepted by DecompressionStream.
import { deflateRawSync, constants } from 'node:zlib';

const TABLE = Uint32Array.from({length:256},(_,n)=>{
  let c=n;for(let i=0;i<8;i++)c=(c&1)?0xedb88320^(c>>>1):c>>>1;return c>>>0;
});
export function historyCrc32(previous:number,bytes:Uint8Array):number {
  let c=(previous^0xffffffff)>>>0;
  for(const b of bytes)c=TABLE[(c^b)&255]^(c>>>8);
  return (c^0xffffffff)>>>0;
}
export function gzipHistoryPage(bytes:Uint8Array, first:boolean, last:boolean, crc32:number, inputBytes:number):Uint8Array {
  const deflated=bytes.length?deflateRawSync(bytes,{finishFlush:constants.Z_SYNC_FLUSH}):new Uint8Array();
  const out=new Uint8Array((first?10:0)+deflated.length+(last?13:0));let at=0;
  if(first){out.set([31,139,8,0,0,0,0,0,0,255]);at=10;}
  out.set(deflated,at);at+=deflated.length;
  if(last){
    out.set([1,0,0,255,255],at);at+=5; // final empty stored DEFLATE block
    const view=new DataView(out.buffer);view.setUint32(at,crc32,true);view.setUint32(at+4,inputBytes>>>0,true);
  }
  return out;
}
