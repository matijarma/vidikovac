import {createExecutionContext,env,runInDurableObject} from 'cloudflare:test';
import {afterEach,describe,expect,it,vi} from 'vitest';
import type {Env} from '../../worker/env';
import {handleCity} from '../../worker/routes/city';
import {catalogueStub} from '../../worker/do/catalogue-do';
import {CITY_PREFIX,MANIFEST_KEY,emptyManifest,importSchedule,readManifest} from '../../worker/city/catalogue';
import {contentHash} from '../../worker/city/normalize';
import {scheduleInstant,stopShard,zagrebDay} from '../../worker/city/schedules';
import {REFERENCE_SOURCES,type ReferenceSource} from '../../worker/city/sources';
import {loadTransitRelease,TRANSIT_RELEASE_UNAVAILABLE,type TransitReleaseState} from '../../worker/city/transit-release';
import {decodeTransitRelease} from '../../shared/transit-release';
import type {CatalogueEntry,CatalogueManifest,DepartureBoard} from '../../shared/city/types';
const testEnv=env as unknown as Env;
afterEach(()=>vi.restoreAllMocks());
const RELEASE_ID='000400-0123456789abcdef';
const hex=(seed:string,n:number)=>(seed+n.toString(16)).padStart(64,'0').slice(-64);
type Shard={hash:string;bytes:number;part?:string};
/** A decodable release whose 32 shards are `seed` hashes, with `own` laid over the parts they name. */
function release(seed:string,own:Shard[]=[],releaseId=RELEASE_ID){
  const chunks=Array.from({length:32},(_,i):Shard=>{
    const part=String(i).padStart(2,'0'),mine=own.find(c=>c.part===part);
    return mine?{hash:mine.hash,bytes:mine.bytes,part}:{hash:hex(seed,i+1),bytes:10,part};
  });
  return {schema:1,releaseId,feedVersion:releaseId.split('-')[0],sourceZipSha256:'d'.repeat(64),builtAt:'2026-01-01T08:00:00.000Z',
    calendar:{start:'2026-01-01',end:'2099-12-31'},graphHash:'0123456789abcdef',
    zet:{id:'zet-schedule',name:'ZET GTFS',url:'https://www.zet.hr/odredbe/datoteke-u-gtfs-formatu/669',licence:'OD',kind:'schedules',status:'live',count:1,fetchedAt:new Date().toISOString(),chunks}};
}
/** An ASSETS binding that answers the release path with `body` (a 404 for null) and 404 to everything else. */
function assets(body:string|null|(()=>Response)){
  const calls:string[]=[];
  const fetcher={fetch:vi.fn(async(input:RequestInfo|URL)=>{
    const url=new URL(input instanceof Request?input.url:String(input));calls.push(url.pathname);
    if(url.pathname!=='/data/transit-release.json'||body===null)return new Response('not found',{status:404});
    return typeof body==='function'?body():new Response(body,{headers:{'content-type':'application/json'}});
  })};
  return {binding:fetcher as unknown as Fetcher,calls};
}
/** A one-run shard for `stop`, ten minutes from now, cut for `releaseId` (none: a legacy import). */
async function shard(stop:string,releaseId?:string){
  const now=Date.now(),day=zagrebDay(now),seconds=Math.round((now-scheduleInstant(day,0))/1000)+600;
  const part={schema:1,operator:'zet',generatedAt:new Date(now).toISOString(),days:[day],validUntil:new Date(now+2*86_400_000).toISOString(),
    ...(releaseId?{releaseId}:{}),stops:{[stop]:{name:'Trg bana Jelačića',lon:15.977,lat:45.813,runs:[[1,seconds,'t-'+stop,'6','6','Sopot',4]]}}};
  const body=JSON.stringify(part),hash=await contentHash(body);
  await testEnv.MAPS!.put(`${CITY_PREFIX}chunks/${hash}.json`,body);
  return {hash,bytes:body.length,part:stopShard(stop),day};
}
function legacyEntry(chunks:Shard[]):CatalogueEntry{
  return {id:'zet-schedule',name:'ZET GTFS',url:'https://www.zet.hr',licence:'OD',kind:'schedules',status:'live',count:1,fetchedAt:new Date().toISOString(),chunks};
}
async function storeManifest(sources:CatalogueEntry[]){
  const manifest:CatalogueManifest={schema:1,version:'stored',generatedAt:new Date().toISOString(),sources};
  await testEnv.MAPS!.put(MANIFEST_KEY,JSON.stringify(manifest));
}
const culture:CatalogueEntry={id:'culture',name:'Kultura',url:'https://data.zagreb.hr',licence:'OD',kind:'places',status:'live',count:1,fetchedAt:new Date().toISOString(),chunks:[{hash:'c'.repeat(64),bytes:5}]};
async function board(binding:Fetcher,operator:'zet'|'hz',stop:string){
  const url=new URL(`https://city.test/api/city/departures?operator=${operator}&stop=${stop}`);
  const response=await handleCity(new Request(url),{...testEnv,ASSETS:binding,RL_OPEN:{limit:async()=>({success:true})}} as Env,createExecutionContext(),url);
  expect(response?.status).toBe(200);
  return await response!.json() as DepartureBoard;
}
describe('transit release loader',()=>{
  it('reads no release from a 404, a release from valid JSON, and keeps both answers for the deployment',async()=>{
    const missing=assets(null);
    expect(await loadTransitRelease({ASSETS:missing.binding})).toEqual({mode:'legacy'});
    await loadTransitRelease({ASSETS:missing.binding});expect(missing.calls).toHaveLength(1);
    const deployed=assets(JSON.stringify(release('1')));
    const state=await loadTransitRelease({ASSETS:deployed.binding});
    expect(state.mode).toBe('release');expect(state.mode==='release'&&state.release.releaseId).toBe(RELEASE_ID);
    await loadTransitRelease({ASSETS:deployed.binding});expect(deployed.calls).toHaveLength(1);
  });
  it('reads a malformed, mis-shaped or unreachable release as unavailable, never as no release',async()=>{
    expect(await loadTransitRelease({ASSETS:assets('{"schema":1,').binding})).toEqual({mode:'invalid',error:'transit-release-json'});
    expect(await loadTransitRelease({ASSETS:assets(JSON.stringify({...release('2'),schema:2})).binding})).toEqual({mode:'invalid',error:'transit-release-schema'});
    expect(await loadTransitRelease({ASSETS:assets(()=>new Response('busy',{status:503})).binding})).toEqual({mode:'invalid',error:'transit-release-http-503'});
    // A failed fetch is not remembered: the next request asks again.
    let fail=true;
    const flaky=assets(()=>{if(fail)throw new Error('down');return new Response(JSON.stringify(release('3')));});
    expect((await loadTransitRelease({ASSETS:flaky.binding})).mode).toBe('invalid');
    fail=false;expect((await loadTransitRelease({ASSETS:flaky.binding})).mode).toBe('release');
  });
});
describe('catalogue overlay',()=>{
  it('lays the release over the stored ZET entry and leaves every other source and the version alone',async()=>{
    const stored=legacyEntry([{hash:'a'.repeat(64),bytes:5,part:'00'}]);
    await storeManifest([culture,stored]);
    const deployed=release('4');
    const served=await readManifest({...testEnv,ASSETS:assets(JSON.stringify(deployed)).binding});
    expect(served.version).toBe('stored');
    expect(served.sources.find(s=>s.id==='culture')).toEqual(culture);
    const zet=served.sources.find(s=>s.id==='zet-schedule')!;
    expect(zet).toMatchObject({releaseId:RELEASE_ID,status:'live',chunks:deployed.zet.chunks});
    expect(zet.chunks.some(c=>c.hash==='a'.repeat(64))).toBe(false);
  });
  it('serves the stored manifest unchanged without a release, and an unavailable ZET entry for a malformed one',async()=>{
    const stored=legacyEntry([{hash:'a'.repeat(64),bytes:5,part:'00'}]);
    await storeManifest([culture,stored]);
    const legacy=await readManifest({...testEnv,ASSETS:assets(null).binding});
    expect(legacy.sources).toEqual([culture,stored]);
    const broken=await readManifest({...testEnv,ASSETS:assets('not json').binding});
    expect(broken.sources.find(s=>s.id==='culture')).toEqual(culture);
    expect(broken.sources.find(s=>s.id==='zet-schedule')).toMatchObject({status:'down',chunks:[],count:0,note:TRANSIT_RELEASE_UNAVAILABLE});
  });
});
describe('ZET departures under a release',()=>{
  it('reads the shard the release names, tags the board with the release, and leaves HŽ to the stored catalogue',async()=>{
    const own=await shard('101_1',RELEASE_ID);
    const hz=await shard('hz-a');
    await storeManifest([legacyEntry([]),{...legacyEntry([{hash:hz.hash,bytes:hz.bytes,part:hz.part}]),id:'hz-schedule'}]);
    const binding=assets(JSON.stringify(release('5',[own]))).binding;
    const zet=await board(binding,'zet','101_1');
    expect(zet).toMatchObject({status:'live',releaseId:RELEASE_ID});
    expect(zet.departures).toHaveLength(1);
    expect(zet.departures[0]).toMatchObject({tripId:'t-101_1',serviceDate:own.day,stopSequence:4});
    // HŽ is still a CatalogueDO import: no release, and its shard (cut as 'zet' here, no matter) is read as before.
    const rail=await board(binding,'hz','hz-a');
    expect(rail.status).toBe('live');expect(rail.releaseId).toBeUndefined();
  });
  it('refuses a shard of another release and bytes that do not hash to the name the release gave them',async()=>{
    const foreign=await shard('102_1','000399-fedcba9876543210');
    await storeManifest([legacyEntry([])]);
    const other=await board(assets(JSON.stringify(release('6',[foreign]))).binding,'zet','102_1');
    expect(other).toMatchObject({status:'down',releaseId:RELEASE_ID,departures:[]});
    const good=await shard('103_1',RELEASE_ID);
    await testEnv.MAPS!.put(`${CITY_PREFIX}chunks/${good.hash}.json`,JSON.stringify({schema:1,operator:'zet',releaseId:RELEASE_ID,generatedAt:new Date().toISOString(),days:[good.day],validUntil:new Date(Date.now()+86_400_000).toISOString(),stops:{}}));
    const tampered=await board(assets(JSON.stringify(release('7',[good]))).binding,'zet','103_1');
    expect(tampered).toMatchObject({status:'down',releaseId:RELEASE_ID,departures:[]});
  });
  it('serves ZET as down under a malformed release, even with a good legacy timetable stored, and as before without one',async()=>{
    const legacy=await shard('104_1');
    await storeManifest([legacyEntry([{hash:legacy.hash,bytes:legacy.bytes,part:legacy.part}])]);
    const broken=await board(assets('{"schema":1}').binding,'zet','104_1');
    expect(broken).toMatchObject({status:'down',departures:[]});expect(broken.releaseId).toBeUndefined();
    const before=await board(assets(null).binding,'zet','104_1');
    expect(before.status).toBe('live');expect(before.releaseId).toBeUndefined();expect(before.departures[0].serviceDate).toBe(legacy.day);
  });
});
type Seams={importSource(source:ReferenceSource,now:number,previous?:CatalogueEntry):Promise<{chunks:{body:string;hash:string}[];entry:CatalogueEntry}>;transitRelease():Promise<TransitReleaseState>};
describe('CatalogueDO under a release',()=>{
  const stub=()=>catalogueStub(testEnv)!;
  async function install(state:{current:TransitReleaseState},imported:string[]){
    await runInDurableObject(stub(),instance=>{
      const seams=instance as unknown as Seams;
      vi.spyOn(seams,'transitRelease').mockImplementation(async()=>state.current);
      vi.spyOn(seams,'importSource').mockImplementation(async source=>{
        imported.push(source.id);
        return {chunks:[],entry:{id:source.id,name:source.name,url:source.catalogue,licence:source.licence,kind:source.kind,status:'live',count:1,fetchedAt:new Date().toISOString(),chunks:[]}};
      });
    });
  }
  const due=(id:string)=>runInDurableObject(stub(),async(_,state)=>{
    await state.storage.put('attempts',Object.fromEntries(REFERENCE_SOURCES.map(s=>[s.id,s.id===id?0:Date.now()])));
  });
  const alarm=()=>runInDurableObject(stub(),instance=>instance.alarm());
  it('never imports ZET on its own while a release, readable or not, is deployed',async()=>{
    await testEnv.MAPS!.put(MANIFEST_KEY,JSON.stringify(emptyManifest()));
    const state={current:{mode:'release',release:decodeTransitRelease(release('8'))} as TransitReleaseState},imported:string[]=[];
    await install(state,imported);
    await due('zet-schedule');await alarm();
    state.current={mode:'invalid',error:'transit-release-json'};
    await due('zet-schedule');await alarm();
    expect(imported).toEqual([]);
    // HŽ and the reference sources still refresh under a release.
    state.current={mode:'release',release:decodeTransitRelease(release('8'))};
    await due('hz-schedule');await alarm();
    expect(imported).toEqual(['hz-schedule']);
    // Without a release, ZET is CatalogueDO's again.
    state.current={mode:'legacy'};
    await due('zet-schedule');await alarm();
    expect(imported).toEqual(['hz-schedule','zet-schedule']);
  });
  it('never collects a chunk the release owns, and collects nothing while the release cannot be read',async()=>{
    const now=Date.now(),old=now-8*86_400_000;
    const owned=hex('e',1),garbage=hex('f',1),later=hex('f',2);
    for(const hash of [owned,garbage,later])await testEnv.MAPS!.put(`${CITY_PREFIX}chunks/${hash}.json`,'{}');
    await testEnv.MAPS!.put(MANIFEST_KEY,JSON.stringify(emptyManifest(now)));
    const deployed=decodeTransitRelease(release('9',[{hash:owned,bytes:2,part:'00'}]));
    const state={current:{mode:'release',release:deployed} as TransitReleaseState};
    await install(state,[]);
    await runInDurableObject(stub(),async(_,s)=>{await s.storage.put('retired',[{at:old,hash:owned},{at:old,hash:garbage}]);});
    await due('culture');await alarm();
    expect(await testEnv.MAPS!.get(`${CITY_PREFIX}chunks/${owned}.json`)).not.toBeNull();
    expect(await testEnv.MAPS!.get(`${CITY_PREFIX}chunks/${garbage}.json`)).toBeNull();
    state.current={mode:'invalid',error:'transit-release-unreachable'};
    await runInDurableObject(stub(),async(_,s)=>{await s.storage.put('retired',[{at:old,hash:owned},{at:old,hash:later}]);});
    await due('culture');await alarm();
    expect(await testEnv.MAPS!.get(`${CITY_PREFIX}chunks/${owned}.json`)).not.toBeNull();
    expect(await testEnv.MAPS!.get(`${CITY_PREFIX}chunks/${later}.json`)).not.toBeNull();
  });
});
describe('release shards',()=>{
  function zip(files:Record<string,string>):Uint8Array{
    const locals:Uint8Array[]=[],directory:Uint8Array[]=[];let offset=0;
    const encoder=new TextEncoder(),u16=(v:DataView,at:number,n:number)=>v.setUint16(at,n,true),u32=(v:DataView,at:number,n:number)=>v.setUint32(at,n,true);
    for(const [name,text] of Object.entries(files)){
      const filename=encoder.encode(name),body=encoder.encode(text),local=new Uint8Array(30),central=new Uint8Array(46);
      const l=new DataView(local.buffer),c=new DataView(central.buffer);
      u32(l,0,0x04034b50);u32(l,18,body.length);u32(l,22,body.length);u16(l,26,filename.length);
      u32(c,0,0x02014b50);u32(c,20,body.length);u32(c,24,body.length);u16(c,28,filename.length);u32(c,42,offset);
      locals.push(local,filename,body);directory.push(central,filename);offset+=30+filename.length+body.length;
    }
    const dirLength=directory.reduce((n,b)=>n+b.length,0),end=new Uint8Array(22),e=new DataView(end.buffer);
    u32(e,0,0x06054b50);u16(e,8,Object.keys(files).length);u16(e,10,Object.keys(files).length);u32(e,12,dirLength);u32(e,16,offset);
    const out=new Uint8Array(offset+dirLength+22);let at=0;
    for(const piece of [...locals,...directory,end]){out.set(piece,at);at+=piece.length;}
    return out;
  }
  const NOW=Date.parse('2026-11-26T09:00:00Z');
  const archive=zip({
    'calendar_dates.txt':'service_id,date,exception_type\ns,20261126,1\n',
    'routes.txt':'route_id,route_short_name,route_long_name\n6,6,Črnomerec - Sopot\n',
    'trips.txt':'route_id,service_id,trip_id,trip_headsign\n6,s,t1,Sopot\n',
    'stops.txt':'stop_id,stop_name,stop_lat,stop_lon\na,Trg,45.81,15.97\nb,Sopot,45.79,15.99\n',
    'stop_times.txt':'trip_id,departure_time,stop_id,stop_sequence\nt1,10:00:00,a,3\nt1,10:20:00,b,4\n',
  });
  const zet=REFERENCE_SOURCES.find(s=>s.id==='zet-schedule')!;
  it('are the same bytes and entry for the same archive, clock and release, each stamped and decodable',async()=>{
    const first=await importSchedule(zet,archive,NOW,{releaseId:RELEASE_ID,updatedAt:'Fri, 20 Nov 2026 08:00:00 GMT'});
    const second=await importSchedule(zet,archive,NOW,{releaseId:RELEASE_ID,updatedAt:'Fri, 20 Nov 2026 08:00:00 GMT'});
    expect(second).toEqual(first);
    for(const chunk of first.chunks){
      expect(await contentHash(chunk.body)).toBe(chunk.hash);
      if(chunk.part)expect(JSON.parse(chunk.body)).toMatchObject({releaseId:RELEASE_ID,operator:'zet',generatedAt:new Date(NOW).toISOString()});
    }
    const a=JSON.parse(first.chunks.find(c=>c.part===stopShard('a'))!.body);
    expect(a.stops.a.runs[0]).toEqual([expect.any(Number),36000,'t1','6','6','Sopot',3]);
    const decoded=decodeTransitRelease({...release('a'),builtAt:'2026-11-20T08:00:00.000Z',zet:first.entry});
    expect(decoded.zet.chunks).toEqual(first.entry.chunks);
    const other=await importSchedule(zet,archive,NOW,{releaseId:'000400-fedcba9876543210'});
    expect(other.chunks.filter(c=>c.part).map(c=>c.hash)).not.toEqual(first.chunks.filter(c=>c.part).map(c=>c.hash));
    // Without a release it is the CatalogueDO import, unstamped.
    const legacy=await importSchedule(zet,archive,NOW);
    expect(JSON.parse(legacy.chunks[0].body).releaseId).toBeUndefined();
  });
});
