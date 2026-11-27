import {describe,expect,it} from 'vitest';
import {decodeRetainedReleases,decodeTransitRelease,encodeTransitRelease,transitReleaseId,transitReleaseIdMaterial,RETAINED_CHUNKS_MAX,TRANSIT_RELEASE_SHARDS} from '../../shared/transit-release';
const hex=(n:number)=>n.toString(16).padStart(64,'0');
function fixture(){
  return {schema:1,releaseId:'000400-0123456789abcdef',feedVersion:'000400',sourceZipSha256:'d'.repeat(64),builtAt:'2026-11-20T08:00:00.000Z',
    calendar:{start:'2026-11-01',end:'2027-01-31'},graphHash:'0123456789abcdef',
    motion:{networkSha256:'1'.repeat(64),tripsSha256:'2'.repeat(64),expectSha256:'3'.repeat(64)},
    departures:{from:'2026-11-25',through:'2026-12-09',validUntil:'2026-12-10T00:30:00.000Z'},
    zet:{id:'zet-schedule',name:'ZET GTFS',url:'https://www.zet.hr/odredbe/datoteke-u-gtfs-formatu/669',licence:'OD',kind:'schedules',status:'live',count:120,
      fetchedAt:'2026-11-26T09:00:00.000Z',updatedAt:'Fri, 20 Nov 2026 08:00:00 GMT',
      chunks:[...Array.from({length:TRANSIT_RELEASE_SHARDS},(_,i)=>({hash:hex(i+1),bytes:100+i,part:String(i).padStart(2,'0')})),{hash:hex(99),bytes:40}] as {hash:string;bytes:number;part?:string}[]}};
}
type Fixture=ReturnType<typeof fixture>;
const broken=(edit:(r:Fixture)=>void)=>{const r=fixture();edit(r);return r;};
describe('transit release decoder',()=>{
  it('decodes a release into a fresh object in canonical order, so its encoding depends on the release alone',()=>{
    const r=fixture(),decoded=decodeTransitRelease(r);
    expect(decoded).toEqual(r);expect(decoded).not.toBe(r);expect(decoded.zet.chunks).not.toBe(r.zet.chunks);
    const {zet,graphHash,motion,departures,...rest}=r;
    const reordered={zet:{...zet,chunks:zet.chunks.map(({part,bytes,hash})=>part?{part,bytes,hash}:{bytes,hash})},departures,graphHash,motion,...rest};
    expect(encodeTransitRelease(decodeTransitRelease(reordered))).toBe(encodeTransitRelease(decoded));
    expect(JSON.parse(encodeTransitRelease(decoded))).toEqual(r);
  });
  it('accepts identical empty content shared by distinct partition IDs',()=>{
    const r=fixture();
    for (const c of r.zet.chunks) if(c.part!==undefined){c.hash=hex(1);c.bytes=100;}
    const decoded=decodeTransitRelease(r);
    expect(decoded.zet.chunks.filter(c=>c.part!==undefined)).toHaveLength(32);
    expect(new Set(decoded.zet.chunks.filter(c=>c.part!==undefined).map(c=>c.hash)).size).toBe(1);
  });
  it('accepts the multi-year ZET 000398 calendar, with departures cut from its first weeks',()=>{
    const current=broken(r=>{r.calendar={start:'2026-11-26',end:'2030-12-31'};r.builtAt='2026-11-25T08:00:00.000Z';
      r.departures={from:'2026-11-25',through:'2026-12-09',validUntil:'2026-12-10T00:30:00.000Z'};});
    expect(decodeTransitRelease(current).calendar).toEqual({start:'2026-11-26',end:'2030-12-31'});
    // Ten years (3660 days) is the bound, inclusive.
    // 2026-11-01 to 2036-11-01 is 3653 days (three leap days), so 2036-11-07 closes day 3660.
    expect(decodeTransitRelease(broken(r=>{r.calendar={start:'2026-11-01',end:'2036-11-07'};})).calendar.end).toBe('2036-11-07');
    expect(()=>decodeTransitRelease(broken(r=>{r.calendar={start:'2026-11-01',end:'2036-11-08'};}))).toThrow('transit-release-calendar-span');
  });
  it.each<[string,(r:Fixture)=>void,string]>([
    ['another schema',r=>{(r as {schema:number}).schema=2;},'transit-release-schema'],
    ['an unknown field',r=>{(r as Record<string,unknown>).extra=1;},'transit-release-manifest-unknown-extra'],
    ['a releaseId of another feed',r=>{r.releaseId='000399-0123456789abcdef';},'transit-release-release-id'],
    ['a releaseId without its digest',r=>{r.releaseId='000400-latest';},'transit-release-release-id'],
    ['an unsafe feed version',r=>{r.feedVersion='../x';r.releaseId='../x-0123456789abcdef';},'transit-release-feed-version'],
    ['an uppercase archive hash',r=>{r.sourceZipSha256='D'.repeat(64);},'transit-release-source-zip-sha256'],
    ['a short archive hash',r=>{r.sourceZipSha256='d'.repeat(63);},'transit-release-source-zip-sha256'],
    ['a graph hash of the wrong length',r=>{r.graphHash='0123456789abcdef0';},'transit-release-graph-hash'],
    ['a non-canonical builtAt',r=>{r.builtAt='2026-11-20T08:00:00Z';},'transit-release-built-at'],
    ['an impossible calendar date',r=>{r.calendar.end='2027-02-30';},'transit-release-calendar-end'],
    ['a calendar that ends before it starts',r=>{r.calendar={start:'2027-02-01',end:'2027-01-31'};},'transit-release-calendar-order'],
    ['an archive published after its last service day',r=>{r.builtAt='2027-02-01T08:00:00.000Z';r.zet.fetchedAt='2027-02-01T09:00:00.000Z';},'transit-release-built-at-after-calendar'],
    ['shards cut before the archive was published',r=>{r.zet.fetchedAt='2026-11-19T09:00:00.000Z';},'transit-release-zet-fetched-before-built'],
    ['shards cut after the calendar ran out',r=>{r.zet.fetchedAt='2027-02-01T09:00:00.000Z';},'transit-release-zet-fetched-after-calendar'],
    ['no motion identity',r=>{delete (r as Partial<Fixture>).motion;},'transit-release-motion'],
    ['a motion hash that is no SHA-256',r=>{r.motion.tripsSha256='x'.repeat(64);},'transit-release-motion-trips-sha256'],
    ['an unknown motion field',r=>{(r.motion as Record<string,string>).schema='4'.repeat(64);},'transit-release-motion-unknown-schema'],
    ['no departure window',r=>{delete (r as Partial<Fixture>).departures;},'transit-release-departures'],
    ['a departure window that ends before it starts',r=>{r.departures.through='2026-11-24';},'transit-release-departures-order'],
    ['a departure window over a month long',r=>{r.departures.through='2026-12-26';},'transit-release-departures-span'],
    ['a non-canonical validUntil',r=>{r.departures.validUntil='2026-12-10T00:30:00Z';},'transit-release-departures-valid-until'],
    ['departures outside the source calendar',r=>{r.calendar={start:'2026-10-01',end:'2026-11-24'};r.builtAt='2026-11-01T08:00:00.000Z';r.zet.fetchedAt='2026-11-20T09:00:00.000Z';},'transit-release-departures-outside-calendar'],
    ['departures not cut when the shards were',r=>{r.departures={from:'2026-11-27',through:'2026-12-10',validUntil:'2026-12-11T00:30:00.000Z'};},'transit-release-departures-not-cut-at-fetch'],
    ['departures that expired before they were cut',r=>{r.departures.validUntil='2026-11-26T08:00:00.000Z';},'transit-release-departures-valid-until'],
    ['departures valid long past their last day',r=>{r.departures.validUntil='2026-12-12T00:30:00.000Z';},'transit-release-departures-valid-until'],
    ['departures valid past the calendar\'s last day',r=>{r.calendar.end='2026-12-01';r.departures.validUntil='2026-12-05T00:00:00.000Z';},'transit-release-departures-valid-until'],
    ['another source',r=>{r.zet.id='hz-schedule';},'transit-release-zet-id'],
    ['a stale entry',r=>{r.zet.status='stale';},'transit-release-zet-status'],
    ['a missing shard',r=>{r.zet.chunks=r.zet.chunks.filter(c=>c.part!=='17');},'transit-release-zet-shards'],
    ['a duplicated shard',r=>{r.zet.chunks[1].part='00';},'transit-release-zet-chunk-part'],
    ['a shard past the last',r=>{r.zet.chunks[31].part='32';},'transit-release-zet-chunk-part'],
    ['inconsistent sizes for a shared chunk hash',r=>{r.zet.chunks[1].hash=r.zet.chunks[0].hash;},'transit-release-zet-chunk-hash'],
    ['a chunk hash that is no SHA-256',r=>{r.zet.chunks[0].hash='a'.repeat(40);},'transit-release-zet-chunk-hash'],
    ['an empty chunk',r=>{r.zet.chunks[0].bytes=0;},'transit-release-zet-chunk-bytes'],
    ['an unknown chunk field',r=>{(r.zet.chunks[0] as Record<string,unknown>).url='https://elsewhere';},'transit-release-zet-chunk-unknown-url'],
    ['an entry without fetchedAt',r=>{delete (r.zet as Partial<Fixture['zet']>).fetchedAt;},'transit-release-zet-fetched-at'],
  ])('refuses %s',(_,edit,error)=>{
    expect(()=>decodeTransitRelease(broken(edit))).toThrow(error);
  });
  it('refuses what is not a release at all',()=>{
    for(const value of [null,[],'{}',42])expect(()=>decodeTransitRelease(value)).toThrow('transit-release-manifest');
  });
});
describe('transit release identity',()=>{
  const input={feedVersion:'000400',sourceZipSha256:'d'.repeat(64),builtAt:'2026-11-20T08:00:00.000Z',generatedAt:'2026-11-26T09:00:00.000Z',
    calendar:{start:'2026-11-01',end:'2027-01-31'},graphHash:'0123456789abcdef',builderSha256:'e'.repeat(64),
    motion:{networkSha256:'1'.repeat(64),tripsSha256:'2'.repeat(64),expectSha256:'3'.repeat(64)}};
  it('is the same for the same inputs and changes with every one of them',()=>{
    expect(transitReleaseIdMaterial({...input,calendar:{...input.calendar},motion:{...input.motion}})).toBe(transitReleaseIdMaterial(input));
    const changed=[
      {...input,feedVersion:'000401'},{...input,sourceZipSha256:'c'.repeat(64)},{...input,builtAt:'2026-11-20T08:00:01.000Z'},
      {...input,generatedAt:'2026-11-27T09:00:00.000Z'},{...input,calendar:{...input.calendar,end:'2027-02-01'}},
      {...input,graphHash:'fedcba9876543210'},{...input,builderSha256:'f'.repeat(64)},
      {...input,motion:{...input.motion,networkSha256:'4'.repeat(64)}},{...input,motion:{...input.motion,tripsSha256:'4'.repeat(64)}},
      {...input,motion:{...input.motion,expectSha256:'4'.repeat(64)}},
    ].map(transitReleaseIdMaterial);
    expect(new Set([transitReleaseIdMaterial(input),...changed]).size).toBe(changed.length+1);
  });
  it('names the feed and sixteen digits of the digest, and refuses anything that would not decode',()=>{
    expect(transitReleaseId('000400','ab'.repeat(32))).toBe('000400-'+'ab'.repeat(8));
    expect(()=>transitReleaseId('000 400','ab'.repeat(32))).toThrow('transit-release-feed-version');
    expect(()=>transitReleaseId('000400','xyz')).toThrow('transit-release-release-digest');
    expect(decodeTransitRelease({...fixture(),releaseId:transitReleaseId('000400','ab'.repeat(32))}).releaseId).toBe('000400-abababababababab');
  });
});
describe('retained release registry',()=>{
  const registry=()=>({schema:1,releases:[
    {releaseId:'000398-0123456789abcdef',createdAt:'2026-11-01T08:00:00.000Z',chunks:[hex(1),hex(2)]},
    {releaseId:'000400-fedcba9876543210',createdAt:'2026-11-26T09:00:00.000Z',chunks:[hex(3)]},
  ]});
  type Registry=ReturnType<typeof registry>;
  it('decodes the publisher\'s registry into a fresh object',()=>{
    const r=registry(),decoded=decodeRetainedReleases(r);
    expect(decoded).toEqual(r);expect(decoded.releases).not.toBe(r.releases);
    expect(decodeRetainedReleases({schema:1,releases:[]}).releases).toEqual([]);
  });
  it.each<[string,(r:Registry)=>void,string]>([
    ['another schema',r=>{(r as {schema:number}).schema=2;},'transit-release-retained-schema'],
    ['an unknown field',r=>{(r as Record<string,unknown>).note='x';},'transit-release-retained-unknown-note'],
    ['releases that are no list',r=>{(r as Record<string,unknown>).releases={};},'transit-release-retained-releases'],
    ['too many releases',r=>{r.releases=Array.from({length:513},(_,i)=>({releaseId:`000400-${i.toString(16).padStart(16,'0')}`,createdAt:'2026-11-01T08:00:00.000Z',chunks:[hex(i+1)]}));},'transit-release-retained-releases'],
    ['a malformed releaseId',r=>{r.releases[0].releaseId='000398-latest';},'transit-release-retained-release-id'],
    ['a repeated releaseId',r=>{r.releases[1].releaseId=r.releases[0].releaseId;},'transit-release-retained-release-id'],
    ['a non-canonical createdAt',r=>{r.releases[0].createdAt='2026-11-01';},'transit-release-retained-created-at'],
    ['a release without chunks',r=>{r.releases[0].chunks=[];},'transit-release-retained-chunks'],
    ['a release with too many chunks',r=>{r.releases[0].chunks=Array.from({length:RETAINED_CHUNKS_MAX+1},(_,i)=>hex(i+1));},'transit-release-retained-chunks'],
    ['a chunk that is no SHA-256',r=>{r.releases[0].chunks[0]='A'.repeat(64);},'transit-release-retained-chunk-hash'],
    ['a repeated chunk',r=>{r.releases[0].chunks[1]=r.releases[0].chunks[0];},'transit-release-retained-chunk-hash'],
    ['an unknown release field',r=>{(r.releases[0] as Record<string,unknown>).key='city/v1/x';},'transit-release-retained-release-unknown-key'],
  ])('refuses %s',(_,edit,error)=>{
    const r=registry();edit(r);
    expect(()=>decodeRetainedReleases(r)).toThrow(error);
  });
});
