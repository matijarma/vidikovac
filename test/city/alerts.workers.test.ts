import { renewals } from '../../worker/stats/publish-now';
import {env,runInDurableObject} from 'cloudflare:test';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import type {Env} from '../../worker/env';
import {ALERTS_OBJECT,CatalogueDO,catalogueStub,setAlertSeamForTest} from '../../worker/do/catalogue-do';
import {setDeployedTransitReleaseForTest} from '../../worker/city/transit-release';
import type {SourceState} from '../../worker/city/alerts';
import type {TransitRelease} from '../../shared/transit-release';
// The alerts in CatalogueDO: what is remembered between looks and what happens when a message cannot be sent. What is
// said and when is tested in alerts.test.ts.
const testEnv=env as unknown as Env,HOUR=3_600_000,DAY=24*HOUR,START=Date.parse('2026-12-22T12:00:00.000Z');
const ending=(ms:number)=>setDeployedTransitReleaseForTest({mode:'release',release:{releaseId:'000400-1111111111111111',departures:{validUntil:new Date(ms).toISOString()}} as unknown as TransitRelease});
let now=START,to='a@example.test',broken=false,sources:SourceState[]=[];
const mails:string[]=[],readSources=vi.fn(async()=>sources);
const look=(minutes=10)=>{now+=minutes*60_000;return runInDurableObject(catalogueStub(testEnv)!,(o)=>(o as unknown as CatalogueDO).sendAlerts());};
const alerts=()=>runInDurableObject(catalogueStub(testEnv)!,async(o)=>(await (o as unknown as CatalogueDO).keeperView()).alerts);
beforeEach(async()=>{
  now=START;to='a@example.test';broken=false;sources=[{id:'emsc',name:'potresi',live:true}];mails.length=0;readSources.mockClear();ending(START+14*DAY);
  setAlertSeamForTest({now:()=>now,get to(){return to;},live:async()=>({ageSeconds:9,trips:300}),sources:readSources,
    storage:async()=>({bytes:1e9,removed:0}),send:async(mail)=>{if(broken)throw new Error('email down');mails.push(mail.subject);}});
  await testEnv.RECORDINGS!.delete(ALERTS_OBJECT);
  await runInDurableObject(catalogueStub(testEnv)!,async(_,state)=>{await state.storage.deleteAll();});
});
afterEach(async()=>{
  setAlertSeamForTest(null);setDeployedTransitReleaseForTest(null);vi.restoreAllMocks();
  await runInDurableObject(catalogueStub(testEnv)!,async(_,state)=>{await state.storage.deleteAlarm();});
});
describe('alert emails from CatalogueDO',()=>{
  it('says so when even the greeting cannot be sent, and greets once it can',async()=>{
    broken=true;await expect(look()).rejects.toThrow('email down');
    expect(await alerts()).toMatchObject({lastSentAt:null,failure:{error:'email down'}});
    broken=false;await look();expect(mails).toHaveLength(1);expect((await alerts()).failure).toBeNull();
  });
  it('greets a new address once, then stays quiet, reading the sources once an hour',async()=>{
    for(let i=0;i<12;i++)await look();
    expect(mails).toEqual(['Obavijesti za Kaj ima? su uključene']);
    expect(readSources).toHaveBeenCalledTimes(2);
    to='b@example.test';await look();await look();
    expect(mails).toHaveLength(2);
  });
  it('writes once about departures that run out and once when they are renewed',async()=>{
    await look();mails.length=0;ending(START+3*DAY);
    await look();await look();await look();
    expect(mails).toEqual(['Vozni red ističe za 2 dana']);
    ending(START+16*DAY);await look();await look();
    expect(mails).toEqual(['Vozni red ističe za 2 dana','Riješeno: Vozni red je opet u redu']);
  });
  it('tries again on the next look when a message could not be sent',async()=>{
    vi.spyOn(console,'error').mockImplementation(()=>undefined);
    await look();mails.length=0;ending(START+3*DAY);broken=true;
    await look();expect(mails).toEqual([]);expect(await alerts()).toMatchObject({failure:{at:now,error:'email down'}});
    broken=false;await look();expect(await alerts()).toMatchObject({lastSentAt:now,failure:null});await look();
    expect(mails).toEqual(['Vozni red ističe za 2 dana']);
  });
  it('writes on the day the databases are refused, and only once',async()=>{
    vi.spyOn(console,'error').mockImplementation(()=>undefined);
    await look();mails.length=0;
    await runInDurableObject(catalogueStub(testEnv)!,async(o,state)=>{
      const refused=()=>{throw new Error('Exceeded allowed rows read in Durable Objects free tier.');};
      const spies=[vi.spyOn(state.storage.sql,'exec').mockImplementation(refused),vi.spyOn(state.storage,'get').mockImplementation(async()=>refused()),vi.spyOn(state.storage,'put').mockImplementation(async()=>refused())];
      const catalogue=o as unknown as CatalogueDO;
      await catalogue.ensureRunning();await catalogue.ensureRunning();
      expect(mails).toEqual(['Potrošen je dnevni besplatni limit baze']);
      spies.forEach((spy)=>spy.mockRestore());
      await catalogue.ensureRunning();
      expect(mails).toEqual(['Potrošen je dnevni besplatni limit baze','Riješeno: Dnevni limit baze je obnovljen']);
    });
  });
  it('takes over what it had said before its memory moved to R2',async()=>{
    await look();mails.length=0;
    const said=JSON.parse(await (await testEnv.RECORDINGS!.get(ALERTS_OBJECT))!.text());
    await testEnv.RECORDINGS!.delete(ALERTS_OBJECT);
    await runInDurableObject(catalogueStub(testEnv)!,async(_,state)=>{await state.storage.put('alerts',said);});
    await look();expect(mails).toEqual([]);
  });
  it('leaves the state for the statistics page once an hour, also while the databases are refused',async()=>{
    vi.spyOn(console,'error').mockImplementation(()=>undefined);
    await testEnv.MAPS!.delete('stats/now.json');
    now=Date.now();sources=[{id:'emsc',name:'potresi',live:true,at:'2026-12-22T11:59:00.000Z'}];
    const publish=()=>runInDurableObject(catalogueStub(testEnv)!,async(o,state)=>{
      const refused=()=>{throw new Error('Exceeded allowed rows read in Durable Objects free tier.');};
      const spies=[vi.spyOn(state.storage.sql,'exec').mockImplementation(refused),vi.spyOn(state.storage,'get').mockImplementation(async()=>refused()),vi.spyOn(state.storage,'put').mockImplementation(async()=>refused())];
      await (o as unknown as CatalogueDO).publishNow();
      spies.forEach((spy)=>spy.mockRestore());
    });
    await publish();
    const facts=async()=>(await (await testEnv.MAPS!.get('stats/now.json'))!.json()) as {at:string;sources:unknown};
    const first=await facts();
    expect(first).toMatchObject({at:new Date(now).toISOString(),sources:[{id:'emsc',live:true,at:'2026-12-22T11:59:00.000Z'}],timetable:{validUntil:expect.any(String)}});
    now+=10*60_000;await publish();expect((await facts()).at).toBe(first.at);
    now+=50*60_000;await publish();expect((await facts()).at).toBe(new Date(now).toISOString());
  });
});

it('dates a timetable by when it was first taken over, however often it is built again', async () => {
  const files = new Map<string, string>(), listed = [['000398-a', '2026-12-09T22:54:20Z'], ['000400-b', '2026-12-23T00:45:51Z'], ['000401-c', '2026-12-29T18:00:00Z']];
  const bucket = { get: async (key: string) => (files.has(key) ? { json: async () => JSON.parse(files.get(key)!) as unknown } : null), list: async ({ prefix }: { prefix: string }) => ({ objects: listed.map(([id, at]) => ({ key: `${prefix}${id}.json`, uploaded: new Date(at) })) }) } as unknown as R2Bucket;
  expect(await renewals(bucket)).toEqual([{ version: '000400', at: '2026-12-23T00:45:51.000Z' }, { version: '000401', at: '2026-12-29T18:00:00.000Z' }]);
  files.set('stats/now.json', JSON.stringify({ renewals: [{ version: '000399', at: '2026-12-15T13:38:02.000Z' }, { version: '000400', at: '2026-12-22T19:00:41.000Z' }] }));
  expect((await renewals(bucket)).map((r) => r.at)).toEqual(['2026-12-15T13:38:02.000Z', '2026-12-22T19:00:41.000Z', '2026-12-29T18:00:00.000Z']);
});
