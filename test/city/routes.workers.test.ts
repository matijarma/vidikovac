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
  it('serves a stored content-hashed chunk from R2 without asking LEGACY_ORIGIN',async()=>{
    const hash='b'.repeat(64);
    await testEnv.MAPS!.put(`${CITY_PREFIX}chunks/${hash}.json`,JSON.stringify({schema:1,source:{id:'culture'},data:{places:[]}}));
    const chunk=await cityResponse(new Request(`https://city.test/api/city/chunks/${hash}.json`),testEnv,{fetch:async()=>{throw new Error('must not pull');}});
    expect(chunk.status).toBe(200);
    expect(chunk.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    await chunk.arrayBuffer();
  });
});

describe('the LEGACY_ORIGIN pull-through (OD6, until cutover)',()=>{
  const body='{"schema":1,"operator":"zet","stops":{}}';
  async function hashOf(text:string){
    const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(text));
    return [...new Uint8Array(digest)].map(b=>b.toString(16).padStart(2,'0')).join('');
  }
  it('is configured to the old deployment',()=>{
    expect(testEnv.LEGACY_ORIGIN).toBe('https://zagreb.aningfilm.hr');
  });
  it('pulls a chunk missing from R2 and ASSETS through from the old origin once, verified by its hash, and keeps it in R2',async()=>{
    const hash=await hashOf(body);
    const asked:string[]=[];
    const fakeFetch=(async(input:RequestInfo|URL,init?:RequestInit)=>{
      expect(new Request(input,init).redirect).toBe('manual');
      asked.push(String(input));
      return new Response(body,{headers:{'content-type':'application/json'}});
    }) as typeof fetch;
    const first=await cityResponse(new Request(`https://city.test/api/city/chunks/${hash}.json`),testEnv,{fetch:fakeFetch});
    expect(first.status).toBe(200);
    expect(first.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    expect(await first.text()).toBe(body);
    expect(asked).toEqual([`https://zagreb.aningfilm.hr/api/city/chunks/${hash}.json`]);
    expect(await (await testEnv.MAPS!.get(`${CITY_PREFIX}chunks/${hash}.json`))!.text()).toBe(body);
    const again=await cityResponse(new Request(`https://city.test/api/city/chunks/${hash}`),testEnv,{fetch:fakeFetch});
    expect(await again.text()).toBe(body);
    expect(asked).toHaveLength(1);
  });
  it('refuses bytes that do not hash to the name, an upstream miss, and anything without LEGACY_ORIGIN',async()=>{
    const hash='f'.repeat(64);
    const forged=(async()=>new Response('{"forged":true}')) as typeof fetch;
    expect((await cityResponse(new Request(`https://city.test/api/city/chunks/${hash}.json`),testEnv,{fetch:forged})).status).toBe(404);
    expect(await testEnv.MAPS!.get(`${CITY_PREFIX}chunks/${hash}.json`)).toBeNull();
    const missing=(async()=>new Response('not found',{status:404})) as typeof fetch;
    expect((await cityResponse(new Request(`https://city.test/api/city/chunks/${hash}.json`),testEnv,{fetch:missing})).status).toBe(404);
    const redirected=vi.fn<typeof fetch>().mockResolvedValue(new Response(null,{status:302,headers:{location:'https://elsewhere.test/'}}));
    expect((await cityResponse(new Request(`https://city.test/api/city/chunks/${hash}.json`),testEnv,{fetch:redirected})).status).toBe(404);
    expect(redirected).toHaveBeenCalledOnce();
    expect(await testEnv.MAPS!.get(`${CITY_PREFIX}chunks/${hash}.json`)).toBeNull();
    const never=(async()=>{throw new Error('must not pull');}) as typeof fetch;
    const unset=await cityResponse(new Request(`https://city.test/api/city/chunks/${hash}.json`),{...testEnv,LEGACY_ORIGIN:undefined} as Env,{fetch:never});
    expect(unset.status).toBe(404);
    const down=(async()=>{throw new Error('connect failed');}) as typeof fetch;
    const unreachable=await cityResponse(new Request(`https://city.test/api/city/chunks/${hash}.json`),testEnv,{fetch:down});
    expect(unreachable.status).toBe(503);
    expect(unreachable.headers.get('cache-control')).toBe('no-store');
  });
  it('gives up after one deadline over headers and body, and cancels the stream',async()=>{
    const hash='a1'.repeat(32);
    const hang=(()=>new Promise<Response>(()=>undefined)) as unknown as typeof fetch;
    const started=Date.now();
    const noHeaders=await cityResponse(new Request(`https://city.test/api/city/chunks/${hash}.json`),testEnv,{fetch:hang,legacyDeadlineMs:50});
    expect(noHeaders.status).toBe(503);
    let cancelled=false;
    const stalled=(async()=>new Response(new ReadableStream<Uint8Array>({
      start(controller){controller.enqueue(new TextEncoder().encode('{"schema":'));},
      cancel(){cancelled=true;},
    }))) as typeof fetch;
    const slowBody=await cityResponse(new Request(`https://city.test/api/city/chunks/${hash}.json`),testEnv,{fetch:stalled,legacyDeadlineMs:50});
    expect(slowBody.status).toBe(503);
    expect(cancelled).toBe(true);
    expect(Date.now()-started).toBeLessThan(5_000);
    expect(await testEnv.MAPS!.get(`${CITY_PREFIX}chunks/${hash}.json`)).toBeNull();
  });
  it('counts a body without Content-Length while it streams and cancels it past the cap, buffering nothing more',async()=>{
    const hash='b2'.repeat(32);
    let pulled=0,cancelled=false;
    const endless=(async()=>new Response(new ReadableStream<Uint8Array>({
      pull(controller){pulled++;controller.enqueue(new Uint8Array(10));},
      cancel(){cancelled=true;},
    }))) as typeof fetch;
    const response=await cityResponse(new Request(`https://city.test/api/city/chunks/${hash}.json`),testEnv,{fetch:endless,legacyMaxBytes:25});
    expect(response.status).toBe(404);
    expect(cancelled).toBe(true);
    expect(pulled).toBeLessThan(10);
    const declared=(async()=>new Response('x'.repeat(30),{headers:{'content-length':'30'}})) as typeof fetch;
    expect((await cityResponse(new Request(`https://city.test/api/city/chunks/${hash}.json`),testEnv,{fetch:declared,legacyMaxBytes:25})).status).toBe(404);
    expect(await testEnv.MAPS!.get(`${CITY_PREFIX}chunks/${hash}.json`)).toBeNull();
  });
});
