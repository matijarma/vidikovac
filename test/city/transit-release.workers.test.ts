import {env,runInDurableObject} from 'cloudflare:test';
import {afterEach,beforeAll,describe,expect,it,vi} from 'vitest';
import type {Env} from '../../worker/env';
import {cityResponse} from '../../worker/do/city-do';
import {catalogueStub} from '../../worker/do/catalogue-do';
import {CITY_PREFIX,MANIFEST_KEY,emptyManifest,importSchedule,readManifest} from '../../worker/city/catalogue';
import {contentHash} from '../../worker/city/normalize';
import {departuresFrom,scheduleInstant,stopShard,zagrebDay,type SchedulePart} from '../../worker/city/schedules';
import {REFERENCE_SOURCES,type ReferenceSource} from '../../worker/city/sources';
import {loadTransitRelease,overlayTransitRelease,releaseSchedulePart,RETAINED_RELEASES_KEY,TRANSIT_RELEASE_EXPIRED,TRANSIT_RELEASE_NOT_YET_VALID,TRANSIT_RELEASE_UNAVAILABLE,type TransitReleaseState} from '../../worker/city/transit-release';
import {decodeTransitRelease} from '../../shared/transit-release';
import type {CatalogueEntry,CatalogueManifest,DepartureBoard} from '../../shared/city/types';
const testEnv=env as unknown as Env;
afterEach(()=>vi.restoreAllMocks());
const RELEASE_ID='000400-0123456789abcdef';
const DAY_MS=86_400_000;
const hex=(seed:string,n:number)=>(seed+n.toString(16)).padStart(64,'0').slice(-64);
const shiftDay=(day:string,n:number)=>new Date(Date.parse(day+'T00:00:00Z')+n*DAY_MS).toISOString().slice(0,10);
const utf8=(text:string)=>new TextEncoder().encode(text).length;
/** The release clock: shards are cut now, over the Zagreb day before today and fourteen after it. */
const NOW_MS=Date.now();
const FETCHED=new Date(NOW_MS).toISOString();
const BUILT=new Date(NOW_MS-DAY_MS).toISOString();
const TODAY=zagrebDay(NOW_MS);
const DAYS=Array.from({length:15},(_,i)=>shiftDay(TODAY,i-1));
const WINDOW={from:DAYS[0],through:DAYS[14],validUntil:new Date(scheduleInstant(DAYS[14],0)+DAY_MS).toISOString()};
/** The motion artefacts ASSETS serves by default: small, stating the release's feed, stamp and graph. */
const MOTION_BODIES:Record<string,string>={
  '/data/zet-network.json':JSON.stringify({version:3,feedVersion:'000400',graphHash:'0123456789abcdef',builtAt:BUILT}),
  '/data/zet-trips.json':JSON.stringify({version:1,feedVersion:'000400',builtAt:BUILT}),
  '/data/zet-expect.json':JSON.stringify({version:1,feedVersion:'000400',builtAt:BUILT}),
};
const MOTION={networkSha256:'',tripsSha256:'',expectSha256:''};
beforeAll(async()=>{
  MOTION.networkSha256=await contentHash(MOTION_BODIES['/data/zet-network.json']);
  MOTION.tripsSha256=await contentHash(MOTION_BODIES['/data/zet-trips.json']);
  MOTION.expectSha256=await contentHash(MOTION_BODIES['/data/zet-expect.json']);
});
type Shard={hash:string;bytes:number;part?:string};
/** A decodable release whose 32 shards are `seed` hashes, with `own` laid over the parts they name. */
function release(seed:string,own:Shard[]=[],motion:typeof MOTION=MOTION){
  const chunks=Array.from({length:32},(_,i):Shard=>{
    const part=String(i).padStart(2,'0'),mine=own.find(c=>c.part===part);
    return mine?{hash:mine.hash,bytes:mine.bytes,part}:{hash:hex(seed,i+1),bytes:10,part};
  });
  return {schema:1,releaseId:RELEASE_ID,feedVersion:'000400',sourceZipSha256:'d'.repeat(64),builtAt:BUILT,
    calendar:{start:shiftDay(TODAY,-30),end:shiftDay(TODAY,365)},graphHash:'0123456789abcdef',motion:{...motion},departures:{...WINDOW},
    zet:{id:'zet-schedule',name:'ZET GTFS',url:'https://www.zet.hr/odredbe/datoteke-u-gtfs-formatu/669',licence:'OD',kind:'schedules',status:'live',count:1,fetchedAt:FETCHED,chunks}};
}
type Body=string|null|(()=>Response);
const answer=(body:Body)=>body===null?new Response('not found',{status:404}):typeof body==='function'?body():new Response(body,{headers:{'content-type':'application/json'}});
/** An ASSETS binding that answers the release path with `body` (a 404 for null), the motion
 *  paths with MOTION_BODIES unless `motion` says otherwise, and 404 to everything else. */
function assets(body:Body,motion:Record<string,Body>={}){
  const calls:string[]=[];
  const fetcher={fetch:vi.fn(async(input:RequestInfo|URL)=>{
    const url=new URL(input instanceof Request?input.url:String(input));calls.push(url.pathname);
    if(url.pathname==='/data/transit-release.json')return answer(body);
    if(url.pathname in motion)return answer(motion[url.pathname]);
    return answer(MOTION_BODIES[url.pathname]??null);
  })};
  return {binding:fetcher as unknown as Fetcher,calls};
}
const decoded=(seed:string,own:Shard[]=[])=>decodeTransitRelease(release(seed,own));
/** A one-run shard for `stop`, ten minutes from now, cut for `releaseId` (none: a legacy import). */
async function shard(stop:string,releaseId?:string,over:Partial<SchedulePart>={}){
  const now=Date.now(),seconds=Math.round((now-scheduleInstant(TODAY,0))/1000)+600;
  const part={schema:1,operator:'zet',generatedAt:FETCHED,days:DAYS,validUntil:WINDOW.validUntil,
    ...(releaseId?{releaseId}:{}),stops:{[stop]:{name:'Trg bana Jelačića',lon:15.977,lat:45.813,runs:[[1<<DAYS.indexOf(TODAY),seconds,'t-'+stop,'6','6','Sopot',4]]}},...over};
  const body=JSON.stringify(part),hash=await contentHash(body);
  await testEnv.MAPS!.put(`${CITY_PREFIX}chunks/${hash}.json`,body);
  return {hash,bytes:utf8(body),part:stopShard(stop),day:TODAY,body};
}
function legacyEntry(chunks:Shard[]):CatalogueEntry{
  return {id:'zet-schedule',name:'ZET GTFS',url:'https://www.zet.hr',licence:'OD',kind:'schedules',status:'live',count:1,fetchedAt:new Date().toISOString(),chunks};
}
function storedManifest(sources:CatalogueEntry[]):CatalogueManifest{
  return {schema:1,version:'stored',generatedAt:new Date().toISOString(),sources};
}
async function storeManifest(sources:CatalogueEntry[]){
  await testEnv.MAPS!.put(MANIFEST_KEY,JSON.stringify(storedManifest(sources)));
}
const culture:CatalogueEntry={id:'culture',name:'Kultura',url:'https://data.zagreb.hr',licence:'OD',kind:'places',status:'live',count:1,fetchedAt:new Date().toISOString(),chunks:[{hash:'c'.repeat(64),bytes:5}]};
const rail:CatalogueEntry={...legacyEntry([{hash:'b'.repeat(64),bytes:5,part:'00'}]),id:'hz-schedule',name:'HŽPP GTFS'};
async function board(binding:Fetcher,operator:'zet'|'hz',stop:string,appEnv='test'){
  const url=new URL(`https://city.test/api/city/departures?operator=${operator}&stop=${stop}`);
  const response=await cityResponse(new Request(url),{...testEnv,APP_ENV:appEnv,ASSETS:binding} as Env);
  expect(response?.status).toBe(200);
  return await response!.json() as DepartureBoard;
}
describe('transit release loader',()=>{
  it('reads a missing manifest as no release (release 0 as stored) in every environment',async()=>{
    const missing=assets(null);
    expect(await loadTransitRelease({ASSETS:missing.binding})).toEqual({mode:'legacy'});
    expect(await loadTransitRelease({ASSETS:missing.binding})).toEqual({mode:'legacy'});
    // The 404 is one fact of the deployment, asked once.
    expect(missing.calls).toEqual(['/data/transit-release.json']);
    const production=assets(null);
    expect(await loadTransitRelease({ASSETS:production.binding,APP_ENV:'production'} as Pick<Env,'ASSETS'>)).toEqual({mode:'legacy'});
  });
  it('reads a release whose motion artefacts are the bytes it names, once per deployment',async()=>{
    const deployed=assets(JSON.stringify(release('1')));
    const state=await loadTransitRelease({ASSETS:deployed.binding});
    expect(state.mode).toBe('release');expect(state.mode==='release'&&state.release.releaseId).toBe(RELEASE_ID);
    await loadTransitRelease({ASSETS:deployed.binding});
    expect(deployed.calls).toEqual(['/data/transit-release.json','/data/zet-network.json','/data/zet-trips.json','/data/zet-expect.json']);
  });
  it('verifies the immutable motion artefacts only once for concurrent cold manifest and departure reads',async()=>{
    const stop='106_1';
    const own=await shard(stop,RELEASE_ID);
    const deployed=assets(JSON.stringify(release('1',[own])));
    const scoped={...testEnv,ASSETS:deployed.binding} as Env;
    const [manifest,departures]=await Promise.all([
      cityResponse(new Request('https://city.test/api/city/manifest'),scoped),
      board(deployed.binding,'zet',stop),
    ]);
    expect(manifest?.status).toBe(200);
    expect((await manifest!.json<CatalogueManifest>()).sources.find(s=>s.id==='zet-schedule')?.chunks).toContainEqual({hash:own.hash,part:own.part,bytes:own.bytes});
    expect(departures).toMatchObject({status:'live',releaseId:RELEASE_ID,stopId:stop});
    expect(deployed.calls.filter(path=>path!=='/data/city/manifest.json')).toEqual(['/data/transit-release.json','/data/zet-network.json','/data/zet-trips.json','/data/zet-expect.json']);
  });
  it('does not remember a transient failure shared by concurrent cold readers',async()=>{
    let busy=true;
    const deployed=assets(()=>busy?new Response('busy',{status:503}):new Response(JSON.stringify(release('1'))));
    const load=()=>loadTransitRelease({ASSETS:deployed.binding});
    const results=await Promise.all([load(),load()]);
    expect(results).toEqual(Array(2).fill({mode:'invalid',error:'transit-release-http-503',transient:true}));
    expect(deployed.calls).toEqual(['/data/transit-release.json']);
    busy=false;
    expect((await load()).mode).toBe('release');
    expect(deployed.calls.filter(path=>path==='/data/transit-release.json')).toHaveLength(2);
  });
  it('refuses a release whose motion artefacts are missing or not the ones it was built with',async()=>{
    const load=async(motion:Record<string,Body>,over:typeof MOTION=MOTION)=>loadTransitRelease({ASSETS:assets(JSON.stringify(release('e',[],over)),motion).binding});
    expect(await load({'/data/zet-trips.json':null})).toEqual({mode:'invalid',error:'transit-release-motion-trips-missing'});
    expect(await load({'/data/zet-expect.json':MOTION_BODIES['/data/zet-expect.json']+' '})).toEqual({mode:'invalid',error:'transit-release-motion-expect-sha256'});
    // The very bytes the release names, but of another feed or another graph.
    const otherFeed=JSON.stringify({version:1,feedVersion:'000399',builtAt:BUILT});
    expect(await load({'/data/zet-trips.json':otherFeed},{...MOTION,tripsSha256:await contentHash(otherFeed)})).toEqual({mode:'invalid',error:'transit-release-motion-trips-feed-version'});
    const otherGraph=JSON.stringify({version:3,feedVersion:'000400',graphHash:'fedcba9876543210',builtAt:BUILT});
    expect(await load({'/data/zet-network.json':otherGraph},{...MOTION,networkSha256:await contentHash(otherGraph)})).toEqual({mode:'invalid',error:'transit-release-motion-network-graph-hash'});
    const otherStamp=JSON.stringify({version:1,feedVersion:'000400',builtAt:FETCHED});
    expect(await load({'/data/zet-expect.json':otherStamp},{...MOTION,expectSha256:await contentHash(otherStamp)})).toEqual({mode:'invalid',error:'transit-release-motion-expect-built-at'});
    // A motion artefact that cannot be fetched right now is not remembered.
    let busy=true;
    const flaky=assets(JSON.stringify(release('e')),{'/data/zet-network.json':()=>busy?new Response('busy',{status:503}):new Response(MOTION_BODIES['/data/zet-network.json'])});
    // A motion artefact that cannot be fetched right now is transient: not remembered, and unknown to the readiness contract.
    expect(await loadTransitRelease({ASSETS:flaky.binding})).toEqual({mode:'invalid',error:'transit-release-motion-http-503',transient:true});
    busy=false;expect((await loadTransitRelease({ASSETS:flaky.binding})).mode).toBe('release');
  });
  it('keeps a failed manifest body transient and retries the same binding', async () => {
    let failed = false;
    const flaky = assets(() => {
      if (failed) return new Response(JSON.stringify(release('3')));
      failed = true;
      return new Response(new ReadableStream({ start(controller) { controller.error(new Error('interrupted')); } }));
    });
    expect(await loadTransitRelease({ ASSETS: flaky.binding })).toEqual({ mode: 'invalid', error: 'transit-release-body-unreadable', transient: true });
    expect((await loadTransitRelease({ ASSETS: flaky.binding })).mode).toBe('release');
  });
  it('verifies crossing graph and original timetable source as well as their bytes', async () => {
    const crossing = JSON.stringify({ version: 2, feedVersion: '000400', graphHash: '0123456789abcdef' });
    const observation = JSON.stringify({ version: 1, feedVersion: '000400', sourceSha256: 'd'.repeat(64) });
    const motion = { ...MOTION, crossingsSha256: await contentHash(crossing), observationTimetableSha256: await contentHash(observation) };
    const manifest = { ...release('3', [], motion), builderVersion: 2 };
    const load = (cross = crossing, obs = observation, hashes = motion) => loadTransitRelease({ ASSETS: assets(JSON.stringify({ ...manifest, motion: hashes }), {
      '/data/zet-crossings.json': cross, '/data/zet-observation-timetable.json': obs,
    }).binding });
    expect((await load()).mode).toBe('release');
    expect(await load(crossing + ' ')).toMatchObject({ mode: 'invalid', error: 'transit-release-motion-crossings-sha256' });
    const otherGraph = crossing.replace('0123456789abcdef', '1111111111111111');
    expect(await load(otherGraph, observation, { ...motion, crossingsSha256: await contentHash(otherGraph) })).toMatchObject({ error: 'transit-release-motion-crossings-graph-hash' });
    const otherSource = observation.replace('d'.repeat(64), 'e'.repeat(64));
    const compact = observation.replace('"version":1', '"version":2');
    expect((await load(crossing, compact, { ...motion, observationTimetableSha256: await contentHash(compact) })).mode).toBe('release');
    const unknownLayout = observation.replace('"version":1', '"version":3');
    expect(await load(crossing, unknownLayout, { ...motion, observationTimetableSha256: await contentHash(unknownLayout) })).toMatchObject({ error: 'transit-release-motion-observation-timetable-source' });
    expect(await load(crossing, otherSource, { ...motion, observationTimetableSha256: await contentHash(otherSource) })).toMatchObject({ error: 'transit-release-motion-observation-timetable-source' });
  });
  it('reads a malformed, mis-shaped or unreachable release as unavailable, never as no release',async()=>{
    expect(await loadTransitRelease({ASSETS:assets('{"schema":1,').binding})).toEqual({mode:'invalid',error:'transit-release-json'});
    expect(await loadTransitRelease({ASSETS:assets(JSON.stringify({...release('2'),schema:2})).binding})).toEqual({mode:'invalid',error:'transit-release-schema'});
    expect(await loadTransitRelease({ASSETS:assets(()=>new Response('busy',{status:503})).binding})).toEqual({mode:'invalid',error:'transit-release-http-503',transient:true});
    // A manifest that was read and is wrong is not transient.
    expect(await loadTransitRelease({ASSETS:assets('{"schema":1,').binding})).not.toHaveProperty('transient');
    // A failed fetch is not remembered: the next request asks again.
    let fail=true;
    const flaky=assets(()=>{if(fail)throw new Error('down');return new Response(JSON.stringify(release('3')));});
    expect((await loadTransitRelease({ASSETS:flaky.binding})).mode).toBe('invalid');
    fail=false;expect((await loadTransitRelease({ASSETS:flaky.binding})).mode).toBe('release');
  });
  it('reads a manifest body that fails mid-stream as transient, not remembered, and recovers on the same binding',async()=>{
    // Review B2 residual: the fetch resolves, the body stream errors once; the deployed bytes are fine.
    let broken=true;
    const once=assets(()=>{
      if(!broken)return new Response(JSON.stringify(release('9')));
      broken=false;
      return new Response(new ReadableStream({start(c){c.error(new Error('transient ASSETS body disconnect'));}}),{status:200});
    });
    expect(await loadTransitRelease({ASSETS:once.binding})).toEqual({mode:'invalid',error:'transit-release-body-unreadable',transient:true});
    const again=await loadTransitRelease({ASSETS:once.binding});
    expect(again.mode).toBe('release');
    expect(once.calls.filter(p=>p==='/data/transit-release.json')).toHaveLength(2);
    // Read bytes that do not decode are the deployment's: remembered, definitive.
    const malformed=assets('{"schema":1,');
    expect(await loadTransitRelease({ASSETS:malformed.binding})).toEqual({mode:'invalid',error:'transit-release-json'});
    await loadTransitRelease({ASSETS:malformed.binding});
    expect(malformed.calls).toEqual(['/data/transit-release.json']);
  });
});
describe('catalogue overlay',()=>{
  it('lays the release over the stored ZET entry under a composite version, leaving every other source and the stored version alone',async()=>{
    const stored=legacyEntry([{hash:'a'.repeat(64),bytes:5,part:'00'}]);
    await storeManifest([culture,stored]);
    const deployed=release('4');
    const served=await readManifest({...testEnv,ASSETS:assets(JSON.stringify(deployed)).binding});
    expect(served.version).toBe(`stored+zet:${RELEASE_ID}`);
    expect(served.sources.find(s=>s.id==='culture')).toEqual(culture);
    const zet=served.sources.find(s=>s.id==='zet-schedule')!;
    expect(zet).toMatchObject({releaseId:RELEASE_ID,status:'live',chunks:deployed.zet.chunks});
    expect(zet.chunks.some(c=>c.hash==='a'.repeat(64))).toBe(false);
    // The raw catalogue CatalogueDO keeps is never rewritten by the overlay.
    expect((await (await testEnv.MAPS!.get(MANIFEST_KEY))!.json<CatalogueManifest>()).version).toBe('stored');
  });
  it('serves the stored manifest unchanged without a release, in production too, and an unavailable ZET entry for a malformed one',async()=>{
    const stored=legacyEntry([{hash:'a'.repeat(64),bytes:5,part:'00'}]);
    await storeManifest([culture,stored]);
    const legacy=await readManifest({...testEnv,ASSETS:assets(null).binding});
    expect(legacy.sources).toEqual([culture,stored]);expect(legacy.version).toBe('stored');
    const broken=await readManifest({...testEnv,ASSETS:assets('not json').binding});
    expect(broken.version).toBe('stored+zet:unavailable');
    expect(broken.sources.find(s=>s.id==='culture')).toEqual(culture);
    expect(broken.sources.find(s=>s.id==='zet-schedule')).toMatchObject({status:'down',chunks:[],count:0,note:TRANSIT_RELEASE_UNAVAILABLE});
    const production=await readManifest({...testEnv,APP_ENV:undefined,ASSETS:assets(null).binding});
    expect(production.sources).toEqual([culture,stored]);expect(production.version).toBe('stored');
  });
  it('marks ZET down with no chunks outside the release\'s departure window, whatever its calendar says, and leaves HŽ alone',()=>{
    const state:TransitReleaseState={mode:'release',release:decoded('5')};
    const manifest=storedManifest([culture,rail,legacyEntry([])]);
    const zet=(m:CatalogueManifest)=>m.sources.find(s=>s.id==='zet-schedule')!;
    const live=overlayTransitRelease(manifest,state,NOW_MS);
    expect(zet(live)).toMatchObject({status:'live',releaseId:RELEASE_ID});expect(zet(live).chunks).toHaveLength(32);
    const expired=overlayTransitRelease(manifest,state,Date.parse(WINDOW.validUntil));
    expect(zet(expired)).toMatchObject({status:'down',chunks:[],count:0,note:TRANSIT_RELEASE_EXPIRED,releaseId:RELEASE_ID});
    expect(expired.version).toBe(`stored+zet:${RELEASE_ID}:expired`);
    const early=overlayTransitRelease(manifest,state,scheduleInstant(WINDOW.from,0)-1);
    expect(zet(early)).toMatchObject({status:'down',chunks:[],note:TRANSIT_RELEASE_NOT_YET_VALID});
    expect(early.version).toBe(`stored+zet:${RELEASE_ID}:not-yet-valid`);
    for(const m of [live,expired,early])expect(m.sources.filter(s=>s.id!=='zet-schedule')).toEqual([culture,rail]);
    expect(new Set([live.version,expired.version,early.version,manifest.version]).size).toBe(4);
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
    const train=await board(binding,'hz','hz-a');
    expect(train.status).toBe('live');expect(train.releaseId).toBeUndefined();
  });
  it('refuses a shard of another release and bytes that do not hash to the name the release gave them',async()=>{
    const foreign=await shard('102_1','000399-fedcba9876543210');
    await storeManifest([legacyEntry([])]);
    const other=await board(assets(JSON.stringify(release('6',[foreign]))).binding,'zet','102_1');
    expect(other).toMatchObject({status:'down',releaseId:RELEASE_ID,departures:[]});
    const good=await shard('103_1',RELEASE_ID);
    await testEnv.MAPS!.put(`${CITY_PREFIX}chunks/${good.hash}.json`,JSON.stringify({schema:1,operator:'zet',releaseId:RELEASE_ID,generatedAt:FETCHED,days:DAYS,validUntil:WINDOW.validUntil,stops:{}}));
    const tampered=await board(assets(JSON.stringify(release('7',[good]))).binding,'zet','103_1');
    expect(tampered).toMatchObject({status:'down',releaseId:RELEASE_ID,departures:[]});
  });
  it('refuses a shard whose declared size, window or cut is not the release\'s, and any shard outside the window',async()=>{
    const good=await shard('105_1',RELEASE_ID);
    const state=(own:Shard):TransitReleaseState=>({mode:'release',release:decoded('8',[own])});
    expect(await releaseSchedulePart(state(good),good.hash,good.body,NOW_MS)).not.toBeNull();
    expect(await releaseSchedulePart(state({...good,bytes:good.bytes+1}),good.hash,good.body,NOW_MS)).toBeNull();
    expect(await releaseSchedulePart(state(good),good.hash,good.body,Date.parse(WINDOW.validUntil))).toBeNull();
    expect(await releaseSchedulePart(state(good),good.hash,good.body,scheduleInstant(WINDOW.from,0)-1)).toBeNull();
    for(const over of [{validUntil:new Date(Date.parse(WINDOW.validUntil)+1000).toISOString()},{days:DAYS.slice(1)},{days:[...DAYS.slice(0,7),DAYS[8],DAYS[7],...DAYS.slice(9)]},{generatedAt:BUILT}] as Partial<SchedulePart>[]){
      const off=await shard('105_1',RELEASE_ID,over);
      expect(await releaseSchedulePart(state(off),off.hash,off.body,NOW_MS)).toBeNull();
    }
    // Through the route: a declared size the bytes do not have is a down board.
    await storeManifest([legacyEntry([])]);
    const sized=await board(assets(JSON.stringify(release('8',[{...good,bytes:good.bytes-1}]))).binding,'zet','105_1');
    expect(sized).toMatchObject({status:'down',departures:[]});
  });
  it('serves ZET as down under a malformed release even with a good legacy timetable stored, and that timetable (release 0) with no release at all',async()=>{
    const legacy=await shard('104_1');
    await storeManifest([legacyEntry([{hash:legacy.hash,bytes:legacy.bytes,part:legacy.part}])]);
    const broken=await board(assets('{"schema":1}').binding,'zet','104_1');
    expect(broken).toMatchObject({status:'down',departures:[]});expect(broken.releaseId).toBeUndefined();
    for(const appEnv of ['production','test']){
      const before=await board(assets(null).binding,'zet','104_1',appEnv);
      expect(before.status).toBe('live');expect(before.releaseId).toBeUndefined();expect(before.departures[0].serviceDate).toBe(legacy.day);
    }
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
  const retire=(hashes:string[],at:number)=>runInDurableObject(stub(),async(_,s)=>{await s.storage.put('retired',hashes.map(hash=>({at,hash})));});
  const retired=()=>runInDurableObject(stub(),async(_,s)=>(await s.storage.get<{at:number;hash:string}[]>('retired')??[]).map(r=>r.hash));
  const stored=async(hash:string)=>(await testEnv.MAPS!.get(`${CITY_PREFIX}chunks/${hash}.json`))!==null;
  const registry=(chunks:string[])=>JSON.stringify({schema:1,releases:[{releaseId:'000398-fedcba9876543210',createdAt:new Date(NOW_MS-40*DAY_MS).toISOString(),chunks}]});
  it('never imports ZET on its own: under a release, readable or not, nor with no release deployed',async()=>{
    await testEnv.MAPS!.put(MANIFEST_KEY,JSON.stringify(emptyManifest()));
    const state={current:{mode:'release',release:decoded('8')} as TransitReleaseState},imported:string[]=[];
    await install(state,imported);
    await due('zet-schedule');await alarm();
    state.current={mode:'invalid',error:'transit-release-json'};
    await due('zet-schedule');await alarm();
    expect(imported).toEqual([]);
    // HŽ and the reference sources still refresh under a release, with or without a registry.
    state.current={mode:'release',release:decoded('8')};
    await due('hz-schedule');await alarm();
    expect(imported).toEqual(['hz-schedule']);
    // Without a release the stored ZET entry is release 0: it stays as it is,
    // and a newer timetable is never activated beside the deployed network.
    state.current={mode:'legacy'};
    await due('zet-schedule');await alarm();
    expect(imported).toEqual(['hz-schedule']);
    await due('hz-schedule');await alarm();
    expect(imported).toEqual(['hz-schedule','hz-schedule']);
  });
  it('never collects a chunk of the deployed release or of a retained prior release, and collects other garbage',async()=>{
    const old=Date.now()-8*DAY_MS;
    const owned=hex('e',1),prior=hex('e',2),garbage=hex('f',1);
    for(const hash of [owned,prior,garbage])await testEnv.MAPS!.put(`${CITY_PREFIX}chunks/${hash}.json`,'{}');
    await testEnv.MAPS!.put(MANIFEST_KEY,JSON.stringify(emptyManifest()));
    await testEnv.MAPS!.put(RETAINED_RELEASES_KEY,registry([prior]));
    await install({current:{mode:'release',release:decoded('9',[{hash:owned,bytes:2,part:'00'}])}},[]);
    await retire([owned,prior,garbage],old);
    await due('culture');await alarm();
    expect(await stored(owned)).toBe(true);expect(await stored(prior)).toBe(true);expect(await stored(garbage)).toBe(false);
    // What is kept stays on the retired list, to be looked at again.
    expect(await retired()).toEqual([owned,prior]);
  });
  it('collects nothing under a release without a readable registry, nor while the release cannot be read, yet still ingests',async()=>{
    const old=Date.now()-8*DAY_MS,garbage=hex('f',2);
    await testEnv.MAPS!.put(`${CITY_PREFIX}chunks/${garbage}.json`,'{}');
    await testEnv.MAPS!.put(MANIFEST_KEY,JSON.stringify(emptyManifest()));
    const state={current:{mode:'release',release:decoded('a')} as TransitReleaseState},imported:string[]=[];
    await install(state,imported);
    const pass=async()=>{await retire([garbage],old);await due('culture');await alarm();expect(await stored(garbage)).toBe(true);};
    // No registry; this file shares its local R2 store between cases.
    await testEnv.MAPS!.delete(RETAINED_RELEASES_KEY);
    await pass();
    // A registry that does not decode, or is no JSON at all.
    await testEnv.MAPS!.put(RETAINED_RELEASES_KEY,registry(['A'.repeat(64)]));
    await pass();
    await testEnv.MAPS!.put(RETAINED_RELEASES_KEY,'{"schema":1,');
    await pass();
    // A good registry, but the release itself cannot be read.
    await testEnv.MAPS!.put(RETAINED_RELEASES_KEY,registry([hex('e',3)]));
    state.current={mode:'invalid',error:'transit-release-unreachable'};
    await pass();
    expect(imported).toEqual(['culture','culture','culture','culture']);
    const manifest=await (await testEnv.MAPS!.get(MANIFEST_KEY))!.json<CatalogueManifest>();
    expect(manifest.sources.find(s=>s.id==='culture')?.status).toBe('live');
    // With no release deployed no registry is needed: garbage goes.
    state.current={mode:'legacy'};
    await testEnv.MAPS!.delete(RETAINED_RELEASES_KEY);
    await retire([garbage],old);await due('culture');await alarm();
    expect(await stored(garbage)).toBe(false);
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
  const files={
    'calendar_dates.txt':'service_id,date,exception_type\ns,20261126,1\n',
    'routes.txt':'route_id,route_short_name,route_long_name\n6,6,Črnomerec - Sopot\n',
    'trips.txt':'route_id,service_id,trip_id,trip_headsign\n6,s,t1,Sopot\n',
    'stops.txt':'stop_id,stop_name,stop_lat,stop_lon\na,Trg,45.81,15.97\nb,Sopot,45.79,15.99\n',
    'stop_times.txt':'trip_id,departure_time,stop_id,stop_sequence\nt1,10:00:00,a,3\nt1,10:20:00,b,4\n',
  };
  const archive=zip(files);
  const zet=REFERENCE_SOURCES.find(s=>s.id==='zet-schedule')!;
  it('are the same bytes and entry for the same archive, clock and release, each stamped and decodable',async()=>{
    const first=await importSchedule(zet,archive,NOW,{releaseId:RELEASE_ID,updatedAt:'Fri, 20 Nov 2026 08:00:00 GMT'});
    const second=await importSchedule(zet,archive,NOW,{releaseId:RELEASE_ID,updatedAt:'Fri, 20 Nov 2026 08:00:00 GMT'});
    expect(second).toEqual(first);
    for(const chunk of first.chunks){
      expect(await contentHash(chunk.body)).toBe(chunk.hash);
      if(chunk.part)expect(JSON.parse(chunk.body)).toMatchObject({releaseId:RELEASE_ID,operator:'zet',generatedAt:new Date(NOW).toISOString()});
    }
    const a=JSON.parse(first.chunks.find(c=>c.part===stopShard('a'))!.body) as SchedulePart;
    // A ZET call keeps its exact boarding tail (lane producers), so a direction the feed does not state is null before it.
    expect(a.stops.a.runs[0]).toEqual([expect.any(Number),36000,'t1','6','6','Sopot',3,null,[36000,'terminal-departure',true]]);
    const departures={from:a.days[0],through:a.days[a.days.length-1],validUntil:a.validUntil};
    const release0=decodeTransitRelease({...release('a'),builtAt:'2026-11-20T08:00:00.000Z',calendar:{start:'2026-11-26',end:'2030-12-31'},departures,zet:first.entry});
    expect(release0.zet.chunks).toEqual(first.entry.chunks);
    // Each shard the release names reads back as its own, inside the window.
    const body=first.chunks.find(c=>c.part===stopShard('a'))!;
    expect(await releaseSchedulePart({mode:'release',release:release0},body.hash,body.body,NOW)).not.toBeNull();
    const other=await importSchedule(zet,archive,NOW,{releaseId:'000400-fedcba9876543210'});
    expect(other.chunks.filter(c=>c.part).map(c=>c.hash)).not.toEqual(first.chunks.filter(c=>c.part).map(c=>c.hash));
    // Without a release it is the CatalogueDO import, unstamped.
    const legacy=await importSchedule(zet,archive,NOW);
    expect(JSON.parse(legacy.chunks[0].body).releaseId).toBeUndefined();
  });
  it('carry each call\'s stop sequence and its trip\'s direction onto the board',async()=>{
    const directed=zip({...files,'trips.txt':'route_id,service_id,trip_id,trip_headsign,direction_id\n6,s,t1,Sopot,1\n'});
    const imported=await importSchedule(zet,directed,NOW);
    const a=JSON.parse(imported.chunks.find(c=>c.part===stopShard('a'))!.body) as SchedulePart;
    expect(a.stops.a.runs[0]).toEqual([expect.any(Number),36000,'t1','6','6','Sopot',3,1,[36000,'terminal-departure',true]]);
    const departures=departuresFrom(a,'zet','a',Date.parse('2026-11-26T08:55:00Z')).departures;
    expect(departures).toHaveLength(1);
    expect(departures[0]).toMatchObject({tripId:'t1',serviceDate:'2026-11-26',stopSequence:3,directionId:1});
  });
});
