import {describe,expect,it,vi} from 'vitest';
import {CONFIRM_SHARE,EMPTY_STATE,MAX_BUILDS_A_DAY,REJECT_LOOKS,askForBuild,decide,expireReleases,waitAfter,type KeeperSight,type KeeperState} from '../../worker/city/release-keeper';
import type {BuildStatus,UpstreamDecision} from '../../shared/transit-builds';
import type {TransitRelease} from '../../shared/transit-release';

const MIN=60_000,HOUR=60*MIN,DAY=24*HOUR,NOW=Date.parse('2026-12-22T12:00:00.000Z');
const iso=(ms:number)=>new Date(ms).toISOString();
const MODIFIED='2026-12-21T09:54:55.000Z',A='a'.repeat(64),B='b'.repeat(64);
const release=(over:Partial<TransitRelease>={},daysLeft=12)=>({releaseId:'000400-1111111111111111',feedVersion:'000400',sourceZipSha256:A,builtAt:MODIFIED,
  departures:{from:'2026-12-21',through:'2027-01-04',validUntil:iso(NOW+daysLeft*DAY)},zet:{chunks:[]},...over}) as unknown as TransitRelease;
const built=(over:{decision?:UpstreamDecision;startsOn?:string;releaseId?:string;finishedAt?:number;lastModified?:string|null;outcome?:'released'|'failed'}={}):BuildStatus=>{
  const finished=over.finishedAt??NOW-3*HOUR,outcome=over.outcome??'released';
  return {schema:1,buildId:'b',commit:'c',startedAt:iso(finished-3*MIN),finishedAt:iso(finished),outcome,relaxed:[],errors:[],
    upstream:{decision:over.decision??'same',sha256:A,feedVersion:'000400',lastModified:over.lastModified===undefined?MODIFIED:over.lastModified,startsOn:over.startsOn??'2026-12-21',reason:null},
    release:outcome==='failed'?null:{releaseId:over.releaseId??'000400-1111111111111111',feedVersion:'000400',sourceSha256:A,builtAt:MODIFIED,cutAt:iso(finished),validUntil:iso(NOW+12*DAY),origin:'upstream'}};
};
const confirmed=(releaseId='000400-1111111111111111',sha=A)=>({schema:1 as const,releaseId,sourceSha256:sha,feedVersion:'000400',builtAt:MODIFIED,at:MODIFIED});
/** A quiet day: the live release is confirmed, ZET has nothing new, every trip is known. */
const sight=(over:Partial<KeeperSight>={}):KeeperSight=>({now:NOW,today:'2026-12-22',live:release(),build:built(),confirmed:confirmed(),rejected:[],trips:{total:300,unknown:0},departuresStored:null,...over});
const state=(over:Partial<KeeperState>={}):KeeperState=>({...EMPTY_STATE,archiveModified:MODIFIED,share:1,...over});
/** Ten-minute looks from NOW on; what each decided. */
function watch(looks:number,from:KeeperState,see:(at:number)=>KeeperSight){
  let current=from;const out:ReturnType<typeof decide>[]=[];
  for(let i=0;i<looks;i++){const d=decide(current,see(NOW+i*10*MIN));out.push(d);current=d.state;}
  return out;
}

describe('the timetable keeper starts a build',()=>{
  it('not on a quiet day',()=>{
    expect(watch(144,state(),now=>sight({now,live:release({},14)})).every(d=>d.build===null&&d.confirm===null&&d.reject===null)).toBe(true);
  });
  it('for a file no build has looked at, once, and again only if the build never came',()=>{
    const fresh=state({archiveModified:'2026-12-22T11:00:00.000Z'});
    const looks=watch(12,fresh,now=>sight({now}));
    expect(looks.map(d=>d.build).filter(Boolean)).toEqual(['new-archive','new-archive']);
    expect(looks.findIndex((d,i)=>i>0&&d.build)*10).toBeGreaterThanOrEqual(60);
    // The build looked at it: nothing more to ask.
    expect(decide(looks[0].state,sight({now:NOW+20*MIN,build:built({lastModified:'2026-12-22T11:00:00.000Z',finishedAt:NOW+5*MIN})})).state.pending).toBeNull();
    expect(decide(looks[0].state,sight({now:NOW+20*MIN,build:built({lastModified:'2026-12-22T11:00:00.000Z',finishedAt:NOW+5*MIN})})).build).toBeNull();
  });
  it('when nothing says a build ever ran',()=>{
    expect(decide(state(),sight({build:null})).build).toBe('new-archive');
  });
  it('on the day a waiting timetable starts, not before',()=>{
    const build=built({decision:'waiting',startsOn:'2026-12-23'});
    expect(decide(state(),sight({build})).build).toBeNull();
    expect(decide(state(),sight({build,today:'2026-12-23'})).build).toBe('timetable-starts');
  });
  it('when over half of the live trips stay unknown for 15 minutes',()=>{
    const looks=watch(4,state(),now=>sight({now,trips:{total:300,unknown:290}}));
    expect(looks.map(d=>d.build)).toEqual([null,null,'trips-unmatched',null]);
    const blip=watch(6,state(),now=>sight({now,trips:{total:300,unknown:now===NOW||now===NOW+20*MIN?300:0}}));
    expect(blip.every(d=>d.build===null)).toBe(true);
    // Three night trams are no evidence, and neither is silence.
    expect(watch(6,state(),now=>sight({now,trips:{total:3,unknown:3}})).every(d=>d.build===null)).toBe(true);
    expect(watch(6,state(),now=>sight({now,trips:null})).every(d=>d.build===null)).toBe(true);
  });
  it('when departure files of the live release are gone from R2, not when R2 did not answer',()=>{
    expect(decide(state(),sight({departuresStored:false})).build).toBe('files-missing');
    expect(decide(state(),sight({departuresStored:null})).build).toBeNull();
  });
  it('when departures cover less than a week',()=>{
    expect(decide(state(),sight({live:release({},7.1)})).build).toBeNull();
    expect(decide(state(),sight({live:release({},6.9)})).build).toBe('departures-short');
  });
  it('when a finished build never went live, after giving its deploy time',()=>{
    const build=(finishedAt:number)=>built({releaseId:'000400-2222222222222222',finishedAt});
    expect(decide(state(),sight({build:build(NOW-10*MIN)})).build).toBeNull();
    expect(decide(state(),sight({build:build(NOW-21*MIN)})).build).toBe('not-deployed');
  });
  it('to look again at a file that could not be judged, sooner than at one that failed',()=>{
    const at=(decision:UpstreamDecision,ago:number)=>decide(state(),sight({build:built({decision,finishedAt:NOW-ago})})).build;
    expect(at('unproven',30*MIN)).toBeNull();
    for(const decision of ['unproven','worse','unavailable'] as const)expect(at(decision,61*MIN)).toBe('archive-again');
    expect(at('failed',5*HOUR)).toBeNull();
    expect(at('failed',25*HOUR)).toBe('archive-again');
    expect(at('rejected',25*HOUR)).toBeNull();
  });
  it('for the next cause while one waits for its retry',()=>{
    const waiting=state({causes:{[`again:failed:${A}`]:{times:3,at:NOW-MIN}}});
    expect(decide(waiting,sight({build:built({decision:'failed',finishedAt:NOW-30*HOUR}),live:release({},5)})).build).toBe('departures-short');
  });
  it('waits 1, 2, 4 … 24 hours between tries, one at a time, and never more than eight a day',()=>{
    expect([1,2,3,4,5,6,7].map(n=>waitAfter(n)/HOUR)).toEqual([1,2,4,8,16,24,24]);
    // Every try fails, for days.
    const looks=watch(6*24*4,state(),now=>sight({now,live:release({},3),build:built({outcome:'failed',decision:'same',finishedAt:now-1})}));
    const asked=looks.flatMap((d,i)=>d.build?[i*10/60]:[]);
    expect(asked.slice(0,5).map(Math.round)).toEqual([0,1,3,7,15]);
    // Different causes at once still stay under the day's limit.
    const busy=state({asked:Array.from({length:MAX_BUILDS_A_DAY},(_,i)=>NOW-i*HOUR)});
    expect(decide(busy,sight({live:release({},3)})).build).toBeNull();
    expect(decide({...busy,asked:busy.asked.map(t=>t-DAY)},sight({live:release({},3)})).build).toBe('departures-short');
    expect(decide(state({pending:{at:NOW-5*MIN,reason:'new-archive'}}),sight({live:release({},3)})).build).toBeNull();
    expect(decide(state({pending:{at:NOW-41*MIN,reason:'new-archive'}}),sight({live:release({},3)})).build).toBe('departures-short');
  });
});

describe('the timetable keeper watches a new release',()=>{
  const live=release({releaseId:'000401-3333333333333333',sourceZipSha256:B,feedVersion:'000401'});
  const on=(now:number,over:Partial<KeeperSight>={})=>sight({now,live,confirmed:confirmed(),build:built({releaseId:live.releaseId}),departuresStored:true,...over});
  it('confirms it after two good looks, with its departure files in place',()=>{
    const looks=watch(3,state(),now=>on(now));
    expect(looks.map(d=>d.confirm?.releaseId??null)).toEqual([null,live.releaseId,null]);
    expect(looks[1].confirm).toMatchObject({sourceSha256:B,feedVersion:'000401'});
    expect(watch(5,state(),now=>on(now,{departuresStored:false})).every(d=>d.confirm===null)).toBe(true);
    expect(watch(5,state(),now=>on(now,{trips:{total:100,unknown:Math.ceil(100*(1-CONFIRM_SHARE))+1}})).every(d=>d.confirm===null)).toBe(true);
  });
  it('rejects one that lost the trips the last one knew, and asks for the confirmed file\'s build at once',()=>{
    const looks=watch(REJECT_LOOKS,state(),now=>on(now,{trips:{total:300,unknown:300}}));
    expect(looks.slice(0,-1).every(d=>d.reject===null)).toBe(true);
    expect(looks.at(-1)!.reject).toMatchObject({sha256:B,releaseId:live.releaseId});
    // The unmatched trips asked first; the rejection has its own say once that build is heard of.
    const after=decide({...looks.at(-1)!.state,pending:null},on(NOW+40*MIN,{rejected:[looks.at(-1)!.reject!],trips:{total:300,unknown:300}}));
    expect([looks.at(-1)!.build,after.build]).toContain('release-rejected');
  });
  it('does not blame a release for what it did not cause',()=>{
    const bad={total:300,unknown:300},never=(from:KeeperState,over:Partial<KeeperSight>)=>watch(8,from,now=>on(now,{trips:bad,...over})).every(d=>d.reject===null);
    expect(never(state({share:0.02}),{})).toBe(true); // ZET had already moved on before it
    expect(never(state({archiveModified:'2026-12-22T11:00:00.000Z'}),{})).toBe(true); // ZET has a newer file still
    expect(never(state(),{confirmed:null})).toBe(true); // nothing to go back to
    expect(never(state(),{confirmed:confirmed('000401-4444444444444444',B)})).toBe(true); // the same file worked before
  });
});

describe('old departure files',()=>{
  const entry=(releaseId:string,days:number,chunks:string[])=>({releaseId,createdAt:iso(NOW-days*DAY),chunks});
  it('go with releases over 14 days old, never the live, confirmed or two newest ones, nor a file another release uses',()=>{
    const registry={schema:1 as const,releases:[entry('legacy-0000000000000000',90,['l']),entry('000390-1',40,['old','shared']),entry('000391-1',30,['live']),entry('000392-1',25,['confirmed']),entry('000393-1',10,['recent']),entry('000394-1',2,['shared','new'])]};
    const out=expireReleases(registry,NOW,['000391-1','000392-1',null]);
    expect(out.gone).toEqual(['000390-1']);
    expect(out.chunks).toEqual(['old']);
    expect(out.registry.releases.map(r=>r.releaseId)).toEqual(['legacy-0000000000000000','000391-1','000392-1','000393-1','000394-1']);
    const quiet={schema:1 as const,releases:[entry('000390-1',60,['a']),entry('000391-1',50,['b'])]};
    expect(expireReleases(quiet,NOW,[]).gone).toEqual([]);
  });
});

describe('the deploy hook',()=>{
  it('is posted to once and never named in what comes back',async()=>{
    const hook='https://api.cloudflare.com/client/v4/workers/builds/deploy_hooks/secret-id';
    const ok=vi.fn(async()=>new Response('{}',{status:200}));
    expect(await askForBuild(hook,ok as unknown as typeof fetch)).toBeNull();
    expect(ok).toHaveBeenCalledExactlyOnceWith(hook,expect.objectContaining({method:'POST'}));
    expect(await askForBuild(undefined)).toBe('no-deploy-hook');
    expect(await askForBuild(hook,(async()=>new Response('',{status:404})) as unknown as typeof fetch)).toBe('deploy-hook-http-404');
    expect(await askForBuild(hook,(async()=>{throw new Error(hook);}) as unknown as typeof fetch)).toBe('deploy-hook-unreachable');
  });
});
