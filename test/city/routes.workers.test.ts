import {env} from 'cloudflare:test';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import type {Env} from '../../worker/env';
import {cityResponse} from '../../worker/do/city-do';
import {CITY_PREFIX,MANIFEST_KEY} from '../../worker/city/catalogue';
import {stopShard} from '../../worker/city/schedules';
import {setDeployedTransitReleaseForTest} from '../../worker/city/transit-release';
const testEnv=env as unknown as Env;
// Release 0 (no transit release deployed), whatever a previous build left in app/dist, which the pool serves as ASSETS.
beforeEach(()=>setDeployedTransitReleaseForTest({mode:'legacy'}));
afterEach(()=>setDeployedTransitReleaseForTest(null));
// CityDO's answers (worker/do/city-do.ts). The edge cache and the per-IP limit in front of it are the router's
// (test/budget/router.workers.test.ts).
async function call(path:string,method='GET',over:Partial<Env>={}){
  return cityResponse(new Request('https://city.test'+path,{method}),{...testEnv,...over} as Env);
}
describe('public UI catalogue routes',()=>{
  it('is read-only and answers only bounded IDs',async()=>{
    expect((await call('/api/city/manifest','POST'))?.status).toBe(405);
    expect((await call('/api/city/chunks/not-a-hash'))?.status).toBe(404);
    expect((await call('/api/city/departures?operator=other&stop=1'))?.status).toBe(400);
    expect((await call('/api/other'))?.status).toBe(404);
  });
  it('serves atomic R2 manifests and scheduled shards without treating them as ETA',async()=>{
    const now=Date.now(),hash='a'.repeat(64),time=new Date(now).toISOString(),day=time.slice(0,10);
    await testEnv.MAPS!.put(MANIFEST_KEY,JSON.stringify({schema:1,version:'test',generatedAt:time,sources:[{id:'hz-schedule',name:'HŽ',status:'stale',count:1,kind:'schedules',chunks:[{hash,bytes:100,part:stopShard('a')}]}]}));
    await testEnv.MAPS!.put(`${CITY_PREFIX}chunks/${hash}.json`,JSON.stringify({schema:1,operator:'hz',generatedAt:time,days:[day],validUntil:new Date(now+86400000).toISOString(),stops:{a:{name:'Zagreb',lon:15.97,lat:45.81,runs:[]}}}));
    const manifest=await call('/api/city/manifest');expect((await manifest!.json() as {version:string}).version).toBe('test');
    const chunk=await call(`/api/city/chunks/${hash}.json`);expect(chunk?.headers.get('cache-control')).toContain('immutable');
    const board=await call('/api/city/departures?operator=hz&stop=a');
    expect(await board!.json()).toMatchObject({operator:'hz',stopName:'Zagreb',status:'stale',departures:[]});
  });
  it('serves a stored content-hashed chunk from NEW R2',async()=>{
    const hash='b'.repeat(64);
    await testEnv.MAPS!.put(`${CITY_PREFIX}chunks/${hash}.json`,JSON.stringify({schema:1,source:{id:'culture'},data:{places:[]}}));
    const chunk=await call(`/api/city/chunks/${hash}.json`);
    expect(chunk.status).toBe(200);
    expect(chunk.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    await chunk.arrayBuffer();
  });
});

it('does not fetch a missing chunk from OLD even if a legacy configuration binding survived',async()=>{
  const hash='f2'.repeat(32);
  const outbound=vi.spyOn(globalThis,'fetch').mockResolvedValue(new Response(null,{status:404}));
  try {
    const response=await call(`/api/city/chunks/${hash}.json`,'GET',{LEGACY_ORIGIN:'https://zagreb.aningfilm.hr'} as Partial<Env>);
    expect(response.status).toBe(404);
    expect(outbound).not.toHaveBeenCalled();
    expect(await testEnv.MAPS!.get(`${CITY_PREFIX}chunks/${hash}.json`)).toBeNull();
  } finally { outbound.mockRestore(); }
});
