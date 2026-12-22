import {env,runInDurableObject} from 'cloudflare:test';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import type {Env} from '../../worker/env';
import {CatalogueDO,catalogueStub,setKeeperSeamForTest,setStaticWatchHeadForTest} from '../../worker/do/catalogue-do';
import {RETAINED_RELEASES_KEY,setDeployedTransitReleaseForTest} from '../../worker/city/transit-release';
import {CONFIRMED_KEY,decodeConfirmed} from '../../shared/transit-builds';
import type {TransitRelease} from '../../shared/transit-release';
// The keeper in its own object, over a real R2 bucket and Durable Object storage. Its decisions are tested in
// release-keeper.test.ts; here: that they are remembered, written down, asked for and cleaned up after.
const testEnv=env as unknown as Env,maps=()=>testEnv.MAPS!;
const DAY=86_400_000,MIN=60_000,START=Date.parse('2026-12-22T12:00:00.000Z'),hash=(c:string)=>c.repeat(64),chunk=(c:string)=>`city/v1/chunks/${hash(c)}.json`;
const LIVE='000400-1111111111111111',OLD='000390-2222222222222222';
const release={releaseId:LIVE,feedVersion:'000400',sourceZipSha256:hash('a'),builtAt:'2026-12-21T09:54:55.000Z',graphHash:'0123456789abcdef',motion:{},
  departures:{from:'2026-12-21',through:'2027-01-04',validUntil:new Date(START+13*DAY).toISOString()},zet:{chunks:[{hash:hash('c'),bytes:4,part:'00'}]}} as unknown as TransitRelease;
let now=START,problem:string|null=null;const ask=vi.fn(async()=>problem);
const look=(minutes=10)=>{now+=minutes*MIN;return runInDurableObject(catalogueStub(testEnv)!,(o)=>(o as unknown as CatalogueDO).ensureRunning());};
const view=()=>runInDurableObject(catalogueStub(testEnv)!,(o)=>(o as unknown as CatalogueDO).keeperView());
beforeEach(async()=>{
  now=START;problem=null;ask.mockClear();
  setDeployedTransitReleaseForTest({mode:'release',release});
  setKeeperSeamForTest({now:()=>now,trips:async()=>({total:300,unknown:3}),ask});
  setStaticWatchHeadForTest(async()=>new Response(null,{headers:{'last-modified':'Mon, 21 Dec 2026 09:54:55 GMT'}}));
  await runInDurableObject(catalogueStub(testEnv)!,async(_,state)=>{await state.storage.deleteAll();await state.storage.put('attempts',{});});
  for(const object of (await maps().list({prefix:'transit/'})).objects)await maps().delete(object.key);
  await maps().put(chunk('c'),'live');
});
afterEach(async()=>{
  setDeployedTransitReleaseForTest(null);setKeeperSeamForTest(null);setStaticWatchHeadForTest(null);vi.restoreAllMocks();
  await runInDurableObject(catalogueStub(testEnv)!,async(_,state)=>{await state.storage.deleteAlarm();});
});
describe('the timetable keeper in CatalogueDO',()=>{
  it('asks for a build no one has made, once, and remembers it',async()=>{
    await look();expect(ask).toHaveBeenCalledTimes(1);
    expect(await view()).toMatchObject({checkedAtMs:now,live:{releaseId:LIVE},pending:{reason:'new-archive'},buildsToday:expect.any(Number),hookError:null});
    await look();await look();expect(ask).toHaveBeenCalledTimes(1);
  });
  it('says so when the build could not be asked for, and tries again later',async()=>{
    problem='deploy-hook-http-404';
    await look();expect(await view()).toMatchObject({pending:null,hookError:'deploy-hook-http-404'});
    await look();expect(ask).toHaveBeenCalledTimes(1);
    problem=null;await look(60);
    expect(ask).toHaveBeenCalledTimes(2);expect((await view()).hookError).toBeNull();
  });
  it('confirms the live release once it works and its files are there, not before',async()=>{
    await maps().delete(chunk('c'));
    await look();await look();await look();
    expect(await maps().get(CONFIRMED_KEY)).toBeNull();
    await maps().put(chunk('c'),'live');
    await look();
    expect(decodeConfirmed(await (await maps().get(CONFIRMED_KEY))!.json())).toMatchObject({releaseId:LIVE,sourceSha256:hash('a')});
    expect(await view()).toMatchObject({confirmedReleaseId:LIVE});
  });
  it('deletes what only an expired release used, and nothing the live one or a newer one needs',async()=>{
    const entry=(releaseId:string,days:number,chunks:string[])=>({releaseId,createdAt:new Date(START-days*DAY).toISOString(),chunks:chunks.map(hash)});
    await maps().put(RETAINED_RELEASES_KEY,JSON.stringify({schema:1,releases:[entry(OLD,40,['d','e']),entry(LIVE,30,['c']),entry('000401-3333333333333333',3,['e']),entry('000402-4444444444444444',1,['f'])]}));
    for(const c of ['d','e','f'])await maps().put(chunk(c),c);
    await maps().put(`transit/releases/manifests/${OLD}.json`,'{}');await maps().put(`transit/releases/artefacts/${OLD}/zet-trips.json`,'{}');
    await look();                                     // a build is pending: nothing is deleted under it
    expect(await maps().head(chunk('d'))).not.toBeNull();
    await look(41);
    for(let i=0;i<3&&await maps().head(chunk('d'));i++)await look(41);
    expect(await maps().head(chunk('d'))).toBeNull();
    for(const c of ['c','e','f'])expect(await maps().head(chunk(c)),c).not.toBeNull();
    expect((await maps().list({prefix:'transit/releases/manifests/'})).objects).toEqual([]);
    expect((await maps().list({prefix:'transit/releases/artefacts/'})).objects).toEqual([]);
    const kept=await (await maps().get(RETAINED_RELEASES_KEY))!.json<{releases:{releaseId:string}[]}>();
    expect(kept.releases.map(r=>r.releaseId)).toEqual([LIVE,'000401-3333333333333333','000402-4444444444444444']);
  });
});
