import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {describe,expect,it} from 'vitest';
import {MATCH_MARGIN,REUSE_DAYS,compareLive,cutTime,judgeUpstream,run,startsOn} from '../../scripts/ci-release.mjs';
import * as builds from '../../shared/transit-builds';
import {decodeTripIndex} from '../../shared/motion/trips';
import * as releases from '../../shared/transit-release';

const sha=(data:Uint8Array|string)=>createHash('sha256').update(data).digest('hex');
const DAY=86_400_000;
const NOW=Date.parse('2026-12-21T09:00:00.000Z');
/** A stored (uncompressed) ZIP, read by the builders as they read ZET's archive. */
function zip(files:Record<string,string>):Uint8Array{
  const locals:Buffer[]=[],directory:Buffer[]=[];let offset=0;
  for(const [name,text] of Object.entries(files)){
    const filename=Buffer.from(name),body=Buffer.from(text),local=Buffer.alloc(30),central=Buffer.alloc(46);
    local.writeUInt32LE(0x04034b50);local.writeUInt32LE(body.length,18);local.writeUInt32LE(body.length,22);local.writeUInt16LE(filename.length,26);
    central.writeUInt32LE(0x02014b50);central.writeUInt32LE(body.length,20);central.writeUInt32LE(body.length,24);central.writeUInt16LE(filename.length,28);central.writeUInt32LE(offset,42);
    locals.push(local,filename,body);directory.push(central,filename);offset+=30+filename.length+body.length;
  }
  const dir=Buffer.concat(directory),end=Buffer.alloc(22);end.writeUInt32LE(0x06054b50);end.writeUInt16LE(Object.keys(files).length,8);end.writeUInt16LE(Object.keys(files).length,10);end.writeUInt32LE(dir.length,12);end.writeUInt32LE(offset,16);
  return new Uint8Array(Buffer.concat([...locals,dir,end]));
}
const feed=(version:string,start:string,trip:string)=>zip({
  'feed_info.txt':`feed_publisher_name,feed_start_date,feed_version\nZET,${start},${version}\n`,
  'calendar.txt':`service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date\nall,1,1,1,1,1,1,1,${start},20301231\n`,
  'trips.txt':`route_id,trip_id\n${Array.from({length:40},(_,i)=>`6,${trip}_${i}`).join('\n')}\n`,
});
const OLD=feed('000399','20261210','old'),NEW=feed('000400','20261221','new');
const frame=(trip:string,n=40)=>({header:{timestamp:1_797_000_000},entity:Array.from({length:n},(_,i)=>({id:`v${i}`,vehicle:{timestamp:1_797_000_000,trip:{tripId:`${trip}_${i}`,routeId:'6'},position:{longitude:15.98,latitude:45.8}}}))});
const trips=(trip:string)=>new Set(Array.from({length:40},(_,i)=>`${trip}_${i}`));

/** The manifest and files a cut would leave, from the archive it was given. */
function cutOf(bytes:Uint8Array,builtAt:string,cutAt:string){
  const feedVersion=bytes===OLD?'000399':'000400';
  const bodies=Array.from({length:32},(_,i)=>new TextEncoder().encode(JSON.stringify({part:i,feedVersion,cutAt})));
  const day=(n:number)=>new Date(Date.parse(cutAt)+n*DAY).toISOString().slice(0,10);
  const manifest={schema:1,builderVersion:5,releaseId:`${feedVersion}-${sha(feedVersion+cutAt).slice(0,16)}`,feedVersion,sourceZipSha256:sha(bytes),builtAt,
    calendar:{start:'2026-12-10',end:'2030-12-31'},graphHash:'0123456789abcdef',
    motion:Object.fromEntries(['network','trips','expect','crossings','observationTimetable'].map(k=>[`${k}Sha256`,sha(k)])),
    departures:{from:day(-1),through:day(13),validUntil:new Date(Date.parse(cutAt)+13.5*DAY).toISOString()},
    zet:{id:'zet-schedule',name:'ZET GTFS',url:'https://www.zet.hr/',licence:'OD',kind:'schedules',status:'live',count:3,fetchedAt:cutAt,chunks:bodies.map((b,i)=>({hash:sha(b),bytes:b.byteLength,part:String(i).padStart(2,'0')}))}};
  return {manifest,relaxed:[] as {kind:string;detail:string}[],objects:bodies.map(b=>({key:`city/v1/chunks/${sha(b)}.json`,sha256:sha(b),bytes:b.byteLength,body:async()=>b}))};
}
const LIVE_CUT='2026-12-14T09:00:00.000Z',OLD_BUILT='2026-12-09T08:00:00.000Z';

function world(over:{live?:any;archive?:()=>Promise<any>;frames?:()=>Promise<any[]>;cut?:(a:any)=>any;check?:()=>Promise<void>;stored?:Record<string,unknown>;now?:number}={}){
  const objects=new Map<string,Uint8Array>([[builds.sourceKey(sha(OLD)),OLD]]);
  for(const [key,value] of Object.entries(over.stored??{}))objects.set(key,new TextEncoder().encode(JSON.stringify(value)));
  const cuts:{bytes:Uint8Array;builtAt:string;cutAt:string}[]=[],puts:string[]=[],removed:string[]=[];
  const live=over.live===undefined?cutOf(OLD,OLD_BUILT,LIVE_CUT).manifest:over.live;
  const deps={
    now:()=>over.now??NOW,log:()=>{},env:{WORKERS_CI_BUILD_UUID:'b-1',WORKERS_CI_COMMIT_SHA:'c-1'},
    shared:{...builds,...releases,CITY_PREFIX:'city/v1/',RETAINED_RELEASES_KEY:'transit/releases/retained.json',inDepot:()=>false,decodeTripIndex:(x:string)=>({tripsById:trips(x)})},
    store:{
      get:async(key:string)=>objects.get(key)??null,
      put:async(key:string,body:Uint8Array|string)=>{puts.push(key);objects.set(key,typeof body==='string'?new TextEncoder().encode(body):body);},
      list:async(prefix:string)=>new Map([...objects].filter(([k])=>k.startsWith(prefix)).map(([k,b])=>[k,{size:b.byteLength,etag:createHash('md5').update(b).digest('hex')}])),
      remove:async(key:string)=>{removed.push(key);objects.delete(key);},
    },
    zet:{archive:over.archive??(async()=>({bytes:NEW,lastModified:'Mon, 21 Dec 2026 08:00:00 GMT'})),frames:over.frames??(async()=>[frame('new')])},
    live:{json:async(path:string)=>{if(!live)throw new Error('site down');return path.endsWith('zet-trips.json')?'old':live;},text:async()=>'{}'},
    prepare:async()=>{},
    cut:async(a:any)=>{cuts.push(a);return (over.cut??((x:any)=>cutOf(x.bytes,x.builtAt,x.cutAt)))(a);},
    check:over.check??(async()=>{}),builtTrips:async()=>trips('new'),
  };
  const json=(key:string)=>JSON.parse(new TextDecoder().decode(objects.get(key)));
  return {deps,cuts,puts,removed,objects,json,status:()=>builds.decodeBuildStatus(json(builds.BUILD_STATUS_KEY))!};
}

describe('ci-release picks the timetable',()=>{
  it('publishes ZET\'s newest file once it has started and the vehicles match it',async()=>{
    const w=world();const result=await run(w.deps as any);
    expect(result.ok).toBe(true);
    expect(w.status()).toMatchObject({outcome:'released',buildId:'b-1',upstream:{decision:'used',feedVersion:'000400',startsOn:'2026-12-21',lastModified:'2026-12-21T08:00:00.000Z'},release:{feedVersion:'000400',origin:'upstream',sourceSha256:sha(NEW),cutAt:new Date(NOW).toISOString()},errors:[]});
    expect([...w.objects.keys()].filter(k=>k.includes('/chunks/'))).toHaveLength(32);
    expect(w.json('transit/releases/retained.json').releases.map((r:any)=>r.releaseId)).toEqual([result.release!.releaseId]);
    expect(w.json(builds.SOURCE_INDEX_KEY).sources.map((s:any)=>s.sha256)).toEqual([sha(NEW)]);
    expect(w.objects.has(builds.sourceKey(sha(NEW)))).toBe(true);
    // Registered before its files, its files before its manifest, the status last.
    const order=(k:string)=>w.puts.findIndex(p=>p.includes(k));
    expect(order('retained.json')).toBeLessThan(order('/chunks/'));
    expect(w.puts.map(p=>p.includes('/chunks/')).lastIndexOf(true)).toBeLessThan(order('/manifests/'));
    expect(w.puts.at(-1)).toBe(builds.BUILD_STATUS_KEY);
  });
  it('keeps the live timetable, same release and all, while the new one has not started',async()=>{
    const w=world({archive:async()=>({bytes:feed('000400','20261222','new'),lastModified:'Fri, 18 Dec 2026 08:00:00 GMT'}),live:cutOf(OLD,OLD_BUILT,new Date(NOW-2*DAY).toISOString()).manifest});
    const result=await run(w.deps as any);
    expect(result.ok).toBe(true);
    expect(w.status().upstream).toMatchObject({decision:'waiting',startsOn:'2026-12-22'});
    expect(w.status().release).toMatchObject({feedVersion:'000399',origin:'kept',cutAt:new Date(NOW-2*DAY).toISOString()});
  });
  it('keeps the live timetable when the vehicles still run it',async()=>{
    const w=world({frames:async()=>[frame('old')]});
    expect((await run(w.deps as any)).ok).toBe(true);
    expect(w.status().upstream).toMatchObject({decision:'worse'});
    expect(w.status().release).toMatchObject({feedVersion:'000399',origin:'kept'});
  });
  it('goes back to the confirmed file when the new one cannot be cut or fails its checks',async()=>{
    for(const over of [{cut:(a:any)=>{if(a.bytes===NEW)throw new Error('no shapes');return cutOf(a.bytes,a.builtAt,a.cutAt);}},{check:(()=>{let n=0;return async()=>{if(n++===0)throw new Error('over 25 MiB');};})()}]){
      const w=world(over);
      expect((await run(w.deps as any)).ok).toBe(true);
      expect(w.status().upstream.decision).toBe('failed');
      expect(w.status().errors).toHaveLength(1);
      expect(w.status().release).toMatchObject({feedVersion:'000399',origin:'kept'});
    }
  });
  it('goes on without ZET, and with an archive that is not one',async()=>{
    for(const [archive,decision] of [[async()=>{throw new Error('HTTP 503');},'unavailable'],[async()=>({bytes:new TextEncoder().encode('<html>'),lastModified:null}),'failed']] as const){
      const w=world({archive:archive as any});
      expect((await run(w.deps as any)).ok).toBe(true);
      expect(w.status().upstream.decision).toBe(decision);
      expect(w.status().release).toMatchObject({feedVersion:'000399',origin:'kept'});
    }
  });
  it('never uses a file the Worker rejected, and falls back to the confirmed one rather than the live one',async()=>{
    const live=cutOf(NEW,'2026-12-21T08:00:00.000Z',new Date(NOW).toISOString()).manifest;
    const w=world({live,stored:{[builds.REJECTED_KEY]:{schema:1,sources:[{sha256:sha(NEW),releaseId:'000400-x',reason:'fewer trips match',at:new Date(NOW).toISOString()}]},
      [builds.CONFIRMED_KEY]:{schema:1,releaseId:'000399-x',sourceSha256:sha(OLD),feedVersion:'000399',builtAt:OLD_BUILT,at:LIVE_CUT}}});
    expect((await run(w.deps as any)).ok).toBe(true);
    expect(w.cuts.map(c=>c.builtAt)).toEqual([OLD_BUILT]);
    expect(w.status().release).toMatchObject({feedVersion:'000399',origin:'kept'});
  });
  it('stops, and says why, when nothing can be cut',async()=>{
    const w=world({cut:()=>{throw new Error('no service today');}});
    const result=await run(w.deps as any);
    expect(result.ok).toBe(false);
    expect(w.status()).toMatchObject({outcome:'failed',release:null});
    expect(w.status().errors).toHaveLength(2);
    expect(w.puts).toEqual([builds.BUILD_STATUS_KEY]);
  });
  it('publishes with no live site to compare with (its first run, or the site down)',async()=>{
    const w=world({live:null});
    expect((await run(w.deps as any)).ok).toBe(true);
    expect(w.status().release).toMatchObject({feedVersion:'000400',origin:'upstream'});
  });
  it('uploads nothing twice, and never drops the archive a next build may need',async()=>{
    const w=world();await run(w.deps as any);
    const before=w.puts.length;await run(w.deps as any);
    expect(w.puts.slice(before).filter(k=>k.includes('/chunks/')||k.endsWith('.zip'))).toEqual([]);
    const old=Array.from({length:7},(_,i)=>({sha256:sha(`z${i}`),feedVersion:`00039${i}`,builtAt:OLD_BUILT,bytes:1,firstSeenAt:new Date(NOW-(20-i)*DAY).toISOString()}));
    const confirmed={schema:1,releaseId:'r',sourceSha256:old[0].sha256,feedVersion:'000390',builtAt:OLD_BUILT,at:LIVE_CUT};
    const v=world({stored:{[builds.SOURCE_INDEX_KEY]:{schema:1,sources:old},[builds.CONFIRMED_KEY]:confirmed}});
    await run(v.deps as any);
    const kept=v.json(builds.SOURCE_INDEX_KEY).sources.map((s:any)=>s.sha256);
    expect(kept).toHaveLength(builds.KEPT_SOURCES);
    expect(kept).toEqual(expect.arrayContaining([sha(NEW),old[0].sha256,old[6].sha256]));
    expect(v.removed).toHaveLength(3);
  });
});
describe('ci-release rules',()=>{
  it('asks the real trip index the way the app does',()=>{
    const index=decodeTripIndex(JSON.parse(readFileSync('app/public/data/zet-trips.json','utf8')));
    const id=[...index.tripsById.keys()][0];
    expect(compareLive([{header:{timestamp:100},entity:[{id:'v',vehicle:{timestamp:100,trip:{tripId:id,routeId:'6'},position:{longitude:15.98,latitude:45.8}}}]}],index.tripsById,new Set())).toEqual({reports:1,candidate:1,live:0});
  });
  const base={sha:'a',starts:'2026-12-21',today:'2026-12-21',liveSha:'b',rejected:[]};
  it('compares only when it has to, and waits for evidence no longer than a day',async()=>{
    const never=async()=>{throw new Error('compared');};
    expect((await judgeUpstream({...base,liveSha:'a',compare:never})).decision).toBe('same');
    expect((await judgeUpstream({...base,starts:'2026-12-22',compare:never})).decision).toBe('waiting');
    const few=async()=>({reports:3,candidate:1,live:0});
    expect((await judgeUpstream({...base,compare:few})).decision).toBe('unproven');
    expect((await judgeUpstream({...base,today:'2026-12-22',compare:few})).decision).toBe('used');
    const at=(candidate:number)=>async()=>({reports:300,candidate,live:0.99});
    expect((await judgeUpstream({...base,compare:at(0.99-MATCH_MARGIN)})).decision).toBe('used');
    expect((await judgeUpstream({...base,compare:at(0.98)})).decision).toBe('worse');
  });
  it('counts the same reports for both sides',()=>{
    expect(compareLive([frame('new'),frame('new',20)],trips('new'),trips('old'))).toEqual({reports:60,candidate:1,live:0});
    expect(compareLive([],trips('new'),trips('old'))).toEqual({reports:0,candidate:null,live:null});
  });
  it('reuses the live cut only for the same archive with enough days left',()=>{
    const live=cutOf(OLD,OLD_BUILT,LIVE_CUT).manifest,source={sha256:sha(OLD),builtAt:OLD_BUILT};
    const lastDay=Date.parse(live.departures.validUntil)-REUSE_DAYS*DAY;
    expect(cutTime(source,live,lastDay)).toBe(LIVE_CUT);
    expect(cutTime(source,live,lastDay+1)).toBe(new Date(lastDay+1).toISOString());
    expect(cutTime({...source,sha256:sha(NEW)},live,lastDay)).toBe(new Date(lastDay).toISOString());
    expect(cutTime(source,null,NOW)).toBe(new Date(NOW).toISOString());
  });
  it('reads the day an archive is meant for',()=>{
    expect(startsOn(NEW)).toBe('2026-12-21');
    expect(startsOn(zip({'calendar.txt':'service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date\nall,1,1,1,1,1,1,1,20261228,20301231\n'}))).toBe('2026-12-28');
  });
});
