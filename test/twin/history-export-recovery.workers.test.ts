import { env, runInDurableObject, createExecutionContext } from 'cloudflare:test';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../../worker/env';
import type { HistoryDO } from '../../worker/do/history-do';
import { HistoryArchive } from '../../worker/twin/history-archive';
import { HistoryExporter, historyDayWindow } from '../../worker/twin/history-export';
import { type HistoryBatch, zagrebMidnight } from '../../worker/twin/history-batch';
import { HOUR_MS, durationCell, passengerWaitCell } from '../../shared/motion/transit-history';
import { gatePassengerWaitSummary, PassengerWaitInputError } from '../../shared/passenger-wait';
import { arrivalPartition } from '../../shared/motion/arrival-opportunities';
import { emptyEpisodeCheckpoint, extractEpisodeStep } from '../../shared/motion/episodes';
import { handleAdmin } from '../../worker/routes/admin';
import { context, extract, report, START, stopContext, lookupOf } from '../motion/episode-fixture';

const E = env as unknown as Env;
const NOW = Date.parse('2026-11-26T12:00:00Z');
const DAY = '2026-11-23';
const scope = { platformId:'platform', routeId:'3', direction:0 as const, mode:'tram' as const, proxy:'arrival' as const };
const versions = { learningVersion:'restored', catalogueVersion:'catalogue' };
function stub() { return E.HISTORY_DO!.get(E.HISTORY_DO!.idFromName('history-export-test-'+crypto.randomUUID())) as DurableObjectStub<HistoryDO>; }
function batch(ambiguous=true): HistoryBatch {
  const c=stopContext();
  const visits = extract([report(0,80,c),report(10,140,c),report(20,220,c)],lookupOf([])).map(x=>x.episode).filter(x=>x.kind==='stop');
  // A report at the service-day boundary uses a different spell from the scheduled exposure.
  const visit={...visits[0], serviceSpellId:'other-service-spell', expectedKey:undefined};
  return { version:1, source:'d'.repeat(64),sequence:1,month:'2026-11',cells:[],visits:ambiguous?[visit]:[],coverage:[],
    expected:[0,1].map(h=>({key:'expected-'+h,scope,serviceSpellId:'scheduled-spell',serviceDate:DAY,
      epoch:context().epoch,originalScheduledMs:START+h*HOUR_MS+10_000,eventId:null,eligibility:'eligible' as const,
      observedService:false,trustedActiveTripNoService:false,genericCanceled:false})) };
}
afterEach(()=>vi.restoreAllMocks());

describe('old finalizer failure isolation',()=>{
  it('archives the real null-time headway refusal as unknown, retaining source evidence and prior diagnostic counts',async()=>{
    const fromMs=zagrebMidnight(DAY),shift=(fromMs-START)/1000;
    const visits=[0,40].map((offset,n)=>{
      const c=stopContext({runKey:'bounded-'+n,serviceSpellId:'bounded-spell',serviceDate:DAY});
      let checkpoint=emptyEpisodeCheckpoint();const finalized=[];
      for(const [seconds,position] of [[0,80],[10,140],[20,220]]) {
        const step=extractEpisodeStep(checkpoint,report(shift+offset+seconds,position,c),lookupOf([]),'bounded-'+n);
        checkpoint=step.checkpoint;finalized.push(...step.finalized);
      }
      const visit=finalized[0].episode;if(visit.kind!=='stop')throw new Error('invalid stop fixture');return visit;
    });
    const expected:HistoryBatch['expected']=visits.map((v,n)=>({...batch(false).expected[0],key:'bounded-'+n,serviceSpellId:v.serviceSpellId,
      serviceDate:v.serviceDate!,epoch:v.epoch,originalScheduledMs:fromMs+10_000+n*40_000,eventId:v.eventId,observedService:true}));
    expected.push({...batch(false).expected[0],key:'unbounded-night',serviceSpellId:'unbounded-spell',serviceDate:'2026-11-22',
      originalScheduledMs:fromMs+30_000,eventId:null,observedService:false});
    const coverage=[{fromMs:fromMs+5000,toMs:fromMs+15_000,fresh:true,joined:true,sourceThroughMs:fromMs+15_000}];
    const input={scope,methodVersion:expected[0].epoch.methodVersion,compatibilityKey:expected[0].epoch.compatibilityKey!,
      query:{fromMs,toMs:fromMs+HOUR_MS},episodes:visits,expected,scheduleComplete:false,
      coverage:coverage.map(c=>({...c,serviceSpellId:expected[0].serviceSpellId,epoch:expected[0].epoch,status:'qualified' as const,reason:'feed-and-trip-join'})),
      exposure:[{fromMs,toMs:fromMs+HOUR_MS,serviceSpellId:expected[0].serviceSpellId,epoch:expected[0].epoch}]};
    let refusal:unknown;try{arrivalPartition(input);}catch(error){refusal=error;}
    expect(refusal).toBeInstanceOf(PassengerWaitInputError);
    expect((refusal as Error).message).toBe('evidence: a null-time possible opportunity lies in a service spell with no bounded evidence');
    await runInDurableObject(stub(),(_i,ctx)=>{
      const a=new HistoryArchive(ctx.storage);a.ingest({...batch(false),visits,expected,coverage});
      const originals=()=>({visits:ctx.storage.sql.exec('SELECT * FROM history_visits ORDER BY event').toArray(),
        expected:ctx.storage.sql.exec('SELECT * FROM history_expected ORDER BY id').toArray(),
        coverage:ctx.storage.sql.exec('SELECT * FROM history_coverage ORDER BY route,start').toArray()});
      const before=originals();const key='finalization-refusal:'+DAY;
      // Existing deployed counters must remain attributable to overlaps, not to this new subtype.
      ctx.storage.sql.exec('INSERT INTO history_meta VALUES (?,?)',key,JSON.stringify({reason:'overlapping-service-spells',count:6,firstHourMs:fromMs,lastHourMs:fromMs}));
      expect(a.finalizeHours(NOW,32)).toBe(1);
      expect(ctx.storage.sql.exec('SELECT * FROM history_wait_jobs').toArray()).toEqual([]);
      const cells=a.readCells({fromMs,toMs:fromMs+HOUR_MS,windows:[{fromMs,toMs:fromMs+HOUR_MS}],resolution:'hour'}).cells;
      expect(cells).toHaveLength(1);const c=cells[0];if(c.kind!=='passenger-wait')throw new Error('wrong cell');
      expect(gatePassengerWaitSummary(c.summary).status).toBe('insufficient');
      expect(c.summary.whole).toMatchObject({meanLowerSec:0,meanUpperSec:null,unknownMs:HOUR_MS,freshJoinedMs:0});
      expect(c.summary.accounting).toMatchObject({qualifiedHeadways:0,relevantExpected:3,observed:0,supportedNonOperation:0});
      expect(originals()).toEqual(before);
      const audit=JSON.parse(ctx.storage.sql.exec<{value:string}>('SELECT value FROM history_meta WHERE key=?',key).one().value);
      expect(audit).toMatchObject({reason:'waiting-estimate-refused',count:7,firstHourMs:fromMs,lastHourMs:fromMs,
        bySubtype:{'overlapping-service-spells':6,'unbounded-service-spell':1,'other-input-refusal':0},
        lastSubtype:'unbounded-service-spell',lastFingerprint:createHash('sha256').update((refusal as Error).message).digest('hex')});
      expect(JSON.stringify(audit)).not.toContain('unbounded-night');
      expect(a.finalizeHours(NOW,32)).toBe(0);
      expect(JSON.parse(ctx.storage.sql.exec<{value:string}>('SELECT value FROM history_meta WHERE key=?',key).one().value)).toEqual(audit);
    });
  });
  it('handles a different typed estimate refusal without claiming that it was an overlap',async()=>{
    const expected=batch(false).expected.map((e,n)=>({...e,originalScheduledMs:START+10_000+n*10_000,
      epoch:{...e.epoch,compatibilityKey:n?'different-comparison-cohort':e.epoch.compatibilityKey}}));
    const input=arrivalPartition({scope,methodVersion:expected[0].epoch.methodVersion,compatibilityKey:expected[0].epoch.compatibilityKey!,
      query:{fromMs:START,toMs:START+HOUR_MS},episodes:[],expected,coverage:[],scheduleComplete:false,
      exposure:[{fromMs:START,toMs:START+HOUR_MS,serviceSpellId:expected[0].serviceSpellId,epoch:expected[0].epoch}]});
    let refusal:unknown;try{passengerWaitCell(input,versions,START+HOUR_MS);}catch(error){refusal=error;}
    expect(refusal).toBeInstanceOf(PassengerWaitInputError);
    expect((refusal as Error).message).toBe('schedule.times[1] epoch does not match the partition method/compatibilityKey');
    await runInDurableObject(stub(),(_i,ctx)=>{
      const a=new HistoryArchive(ctx.storage);a.ingest({...batch(false),expected});
      const original=ctx.storage.sql.exec('SELECT * FROM history_expected ORDER BY id').toArray();
      expect(a.finalizeHours(NOW,32)).toBe(1);
      const cells=a.readCells({fromMs:START,toMs:START+HOUR_MS,windows:[{fromMs:START,toMs:START+HOUR_MS}],resolution:'hour'}).cells;
      expect(cells).toHaveLength(1);const c=cells[0];if(c.kind!=='passenger-wait')throw new Error('wrong cell');
      expect(gatePassengerWaitSummary(c.summary).status).toBe('insufficient');
      expect(c.summary.whole).toMatchObject({meanLowerSec:0,meanUpperSec:null,unknownMs:HOUR_MS,freshJoinedMs:0});
      expect(c.summary.accounting).toMatchObject({relevantExpected:2,observed:0,supportedNonOperation:0});
      expect(ctx.storage.sql.exec('SELECT * FROM history_expected ORDER BY id').toArray()).toEqual(original);
      const audit=JSON.parse(ctx.storage.sql.exec<{value:string}>("SELECT value FROM history_meta WHERE key LIKE 'finalization-refusal:%'").one().value);
      expect(audit).toMatchObject({reason:'waiting-estimate-refused',count:1,
        bySubtype:{'overlapping-service-spells':0,'unbounded-service-spell':0,'other-input-refusal':1},lastSubtype:'other-input-refusal',
        lastFingerprint:createHash('sha256').update((refusal as Error).message).digest('hex')});
    });
  });
  it.each([null,''])('does not fabricate a fallback identity for compatibilityKey %s',async compatibilityKey=>{
    await runInDurableObject(stub(),(_i,ctx)=>{
      const a=new HistoryArchive(ctx.storage);const expected=batch(false).expected.map(e=>({...e,epoch:{...e.epoch,compatibilityKey}}));
      a.ingest({...batch(false),expected});
      const jobs=ctx.storage.sql.exec('SELECT * FROM history_wait_jobs ORDER BY bucket').toArray();
      const original=ctx.storage.sql.exec('SELECT * FROM history_expected ORDER BY id').toArray();
      expect(()=>a.finalizeHours(NOW,32)).toThrow(compatibilityKey===null?'history: unknown hour has no identity':PassengerWaitInputError);
      expect(ctx.storage.sql.exec('SELECT * FROM history_wait_jobs ORDER BY bucket').toArray()).toEqual(jobs);
      expect(ctx.storage.sql.exec('SELECT * FROM history_expected ORDER BY id').toArray()).toEqual(original);
      expect(ctx.storage.sql.exec('SELECT * FROM history_cells').toArray()).toEqual([]);
      expect(ctx.storage.sql.exec("SELECT * FROM history_meta WHERE key LIKE 'finalization-refusal:%'").toArray()).toEqual([]);
    });
  });
  it('does not convert an ordinary TypeError inside estimate construction into an unknown hour',async()=>{
    await runInDurableObject(stub(),(_i,ctx)=>{
      const a=new HistoryArchive(ctx.storage);a.ingest(batch(false));
      const e={...batch(false).expected[0],scope:{...scope,routeId:'different-route'}};
      ctx.storage.sql.exec('UPDATE history_expected SET body=? WHERE id=?',JSON.stringify(e),e.key);
      const jobs=ctx.storage.sql.exec('SELECT * FROM history_wait_jobs ORDER BY bucket').toArray();
      expect(()=>a.finalizeHours(NOW,32)).toThrow('arrival opportunities: scope mismatch');
      expect(ctx.storage.sql.exec('SELECT * FROM history_wait_jobs ORDER BY bucket').toArray()).toEqual(jobs);
      expect(ctx.storage.sql.exec('SELECT * FROM history_cells').toArray()).toEqual([]);
      expect(ctx.storage.sql.exec("SELECT * FROM history_meta WHERE key LIKE 'finalization-refusal:%'").toArray()).toEqual([]);
    });
  });
  it('drains the real evidence-stage overlap from two extracted boardings across a service-date boundary',async()=>{
    const fromMs=zagrebMidnight(DAY),shift=(fromMs-START)/1000;
    const visits=[['night-old','2026-11-22',0],['day-new',DAY,5]].map(([stream,date,offset])=>{
      const ctx=stopContext({runKey:String(stream),serviceSpellId:String(stream),serviceDate:String(date)});
      let checkpoint=emptyEpisodeCheckpoint();
      const finalized=[];
      for(const [seconds,position] of [[0,80],[10,140],[20,220]]) {
        const step=extractEpisodeStep(checkpoint,report(shift+Number(offset)+seconds,position,ctx),lookupOf([]),String(stream));
        checkpoint=step.checkpoint;finalized.push(...step.finalized);
      }
      const visit=finalized[0].episode;if(visit.kind!=='stop')throw new Error('invalid stop fixture');return visit;
    });
    const expected=visits.map((v,n)=>({...batch(false).expected[0],key:'boundary-'+n,serviceSpellId:v.serviceSpellId,
      serviceDate:v.serviceDate!,epoch:v.epoch,originalScheduledMs:fromMs+10_000+n*5000,eventId:v.eventId,observedService:true}));
    const input={scope,methodVersion:visits[0].epoch.methodVersion,compatibilityKey:visits[0].epoch.compatibilityKey!,
      query:{fromMs,toMs:fromMs+HOUR_MS},episodes:visits,expected,coverage:[],scheduleComplete:false,
      exposure:[{fromMs,toMs:fromMs+HOUR_MS,serviceSpellId:expected[0].serviceSpellId,epoch:expected[0].epoch}]};
    // This exercises arrivalPartition -> prepareHeadwayEvidence in the frozen
    // implementation, not a manually thrown replacement error.
    let refusal:unknown;
    try { arrivalPartition(input); } catch(error) { refusal=error; }
    expect(refusal).toBeInstanceOf(PassengerWaitInputError);
    expect((refusal as Error).message).toBe('evidence: evidence of different service spells overlaps in time');
    await runInDurableObject(stub(),(_i,ctx)=>{
      const a=new HistoryArchive(ctx.storage);a.ingest({...batch(false),visits,expected});
      const oldVisits=ctx.storage.sql.exec('SELECT body FROM history_visits ORDER BY event').toArray();
      const oldExpected=ctx.storage.sql.exec('SELECT body FROM history_expected ORDER BY id').toArray();
      expect(()=>a.finalizeHours(NOW,32)).not.toThrow();
      expect(ctx.storage.sql.exec('SELECT * FROM history_wait_jobs').toArray()).toEqual([]);
      const cells=a.readCells({fromMs,toMs:fromMs+HOUR_MS,windows:[{fromMs,toMs:fromMs+HOUR_MS}],resolution:'hour'}).cells;
      expect(cells).toHaveLength(1);const c=cells[0];if(c.kind!=='passenger-wait')throw new Error('wrong cell');
      expect(gatePassengerWaitSummary(c.summary).status).toBe('insufficient');
      expect(c.summary.whole).toMatchObject({meanLowerSec:0,meanUpperSec:null,unknownMs:HOUR_MS,freshJoinedMs:0});
      expect(c.summary.accounting).toMatchObject({qualifiedHeadways:0,relevantExpected:2,observed:0,supportedNonOperation:0});
      expect(ctx.storage.sql.exec('SELECT body FROM history_visits ORDER BY event').toArray()).toEqual(oldVisits);
      expect(ctx.storage.sql.exec('SELECT body FROM history_expected ORDER BY id').toArray()).toEqual(oldExpected);
      expect(a.finalizeHours(NOW,32)).toBe(0);
    });
  });
  it('records an ambiguous service-spell hour as unknown, preserves evidence, and drains the next job exactly once',async()=>{
    const h=stub();await h.ingest(batch());
    await runInDurableObject(h,(_i,ctx)=>{
      const archive=new HistoryArchive(ctx.storage);
      const before=ctx.storage.sql.exec('SELECT body FROM history_visits ORDER BY event').toArray();
      expect(()=>archive.finalizeHours(NOW,32)).not.toThrow();
      expect(ctx.storage.sql.exec('SELECT * FROM history_wait_jobs').toArray()).toEqual([]);
      const cells=archive.readCells({fromMs:START,toMs:START+2*HOUR_MS,windows:[{fromMs:START,toMs:START+2*HOUR_MS}],resolution:'hour'}).cells;
      expect(cells).toHaveLength(1);
      expect(cells[0].kind).toBe('passenger-wait');
      if(cells[0].kind!=='passenger-wait')throw new Error('wrong kind');
      expect(cells[0].summary.whole.meanUpperSec).toBeNull();
      expect(gatePassengerWaitSummary(cells[0].summary).status).toBe('insufficient');
      expect(cells[0].summary.whole.unknownMs).toBe(2*HOUR_MS);
      expect(cells[0].summary.whole.freshJoinedMs).toBe(0);
      expect(cells[0].summary.accounting?.observed).toBe(0);
      expect(cells[0].summary.accounting?.relevantExpected).toBe(2);
      expect(ctx.storage.sql.exec('SELECT body FROM history_visits ORDER BY event').toArray()).toEqual(before);
      expect(archive.finalizeHours(NOW,32)).toBe(0);
      const audit=ctx.storage.sql.exec<{value:string}>("SELECT value FROM history_meta WHERE key LIKE 'finalization-refusal:%'").toArray();
      expect(audit).toHaveLength(1);expect(JSON.parse(audit[0].value)).toMatchObject({reason:'waiting-estimate-refused',count:1,
        bySubtype:{'overlapping-service-spells':1,'unbounded-service-spell':0,'other-input-refusal':0},lastSubtype:'overlapping-service-spells'});
    });
  });
});

function admin(path:string, method='GET', auth=true, origin?:string) {
  const req=new Request('https://vidikovac.test'+path,{method,headers:{
    ...(auth?{'x-e2e-admin-bypass':String(E.E2E_ADMIN_BYPASS)}:{}),...(origin?{origin}:{}) }});
  return handleAdmin(req,E,createExecutionContext(),new URL(req.url));
}
describe('bounded operator history maintenance',()=>{
  it('gates before shard access, rejects arbitrary dates/months/methods and cross-origin POST',async()=>{
    for(const p of ['/api/admin/history/status?month=2026-11','/api/admin/history/export?day=2026-11-23'])
      expect((await admin(p,'GET',false))!.status).toBe(404);
    for(const p of ['/api/admin/history/status?month=2026-99','/api/admin/history/status?month=2026-11&sql=DELETE',
      '/api/admin/history/export?day=2026-02-30','/api/admin/history/export?day=../../../secret'])
      expect((await admin(p,p.includes('/export')?'POST':'GET'))!.status).toBe(400);
    expect((await admin('/api/admin/history/status?month=2026-11','POST'))!.status).toBe(405);
    expect((await admin('/api/admin/history/export?day=2026-11-23','GET'))!.status).toBe(405);
    expect((await admin('/api/admin/history/export?day=2026-11-23','POST',true,'https://elsewhere.test'))!.status).toBe(403);
  });
  it('reports empty months without inventing a complete empty export',async()=>{
    vi.spyOn(Date,'now').mockReturnValue(NOW);
    const r=(await admin('/api/admin/history/status?month=2026-10'))!;
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({version:1,month:'2026-10',state:'empty',days:[]});
    const absent=(await admin('/api/admin/history/export?day=2026-10-12','POST'))!;
    expect(absent.status).toBe(409);expect(await absent.json()).toMatchObject({error:'history-day-absent'});
  });
  it('exports via authenticated step, verifies digest/counts, and marks a missing completed R2 object as blocked',async()=>{
    vi.spyOn(Date,'now').mockReturnValue(NOW);
    const h=E.HISTORY_DO!.get(E.HISTORY_DO!.idFromName('history:2026-11')) as DurableObjectStub<HistoryDO>;
    // Seed storage without arming a real-time alarm in the synthetic past.
    await runInDurableObject(h,(_i,ctx)=>{ new HistoryArchive(ctx.storage).ingest(batch()); });
    const before=await runInDurableObject(h,async(_i,ctx)=>({alarm:await ctx.storage.getAlarm(),states:ctx.storage.sql.exec('SELECT * FROM history_exports').toArray()}));
    const status=(await admin('/api/admin/history/status?month=2026-11'))!;
    expect(status.status).toBe(200);expect(await status.json()).toMatchObject({version:1,month:'2026-11',state:'present'});
    const after=await runInDurableObject(h,async(_i,ctx)=>({alarm:await ctx.storage.getAlarm(),states:ctx.storage.sql.exec('SELECT * FROM history_exports').toArray()}));
    expect(after).toEqual(before);
    let body:any;
    for(let n=0;n<12;n++) {
      const r=(await admin('/api/admin/history/export?day='+DAY,'POST'))!;
      expect([200,202]).toContain(r.status); body=await r.json();if(body.state==='complete')break;
    }
    expect(body.state).toBe('complete');
    expect(body.receipt).toMatchObject({format:'history-jsonl-v1',day:DAY,key:`private/history/${DAY}.jsonl.gz`,
      fromMs:zagrebMidnight(DAY),toMs:zagrebMidnight('2026-11-24'),rows:{cell:2,visit:1,expected:2,coverage:0}});
    const obj=await E.RECORDINGS!.get(body.receipt.key);const bytes=new Uint8Array(await obj!.arrayBuffer());
    expect(obj!.httpMetadata?.contentType).toBe('application/gzip');
    expect(obj!.httpMetadata?.contentEncoding).toBeUndefined();
    expect(obj!.customMetadata).toMatchObject({format:'history-jsonl-v1',day:DAY,sha256:body.receipt.sha256});
    expect([...bytes.subarray(0,3)]).toEqual([31,139,8]);
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(body.receipt.sha256);
    expect(bytes.length).toBe(body.receipt.bytes);
    const plain=await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))).text();
    const rows=plain.trim().split('\n').map(x=>JSON.parse(x));expect(rows).toHaveLength(5);
    expect(rows.filter(x=>x.kind==='visit')[0].value).toEqual(batch().visits[0]);
    expect(rows.filter(x=>x.kind==='cell').every(x=>x.value.summary.whole.meanUpperSec===null)).toBe(true);
    const again=(await admin('/api/admin/history/export?day='+DAY,'POST'))!;expect(again.status).toBe(200);
    expect((await again.json() as any).receipt).toEqual(body.receipt);
    await E.RECORDINGS!.delete(body.receipt.key);
    const missing=(await admin('/api/admin/history/status?month=2026-11'))!;
    expect((await missing.json() as any).days.find((d:any)=>d.day===DAY).object.state).toBe('missing');
    const blocked=(await admin('/api/admin/history/export?day='+DAY,'POST'))!;expect(blocked.status).toBe(409);
    expect(await blocked.json()).toMatchObject({error:'history-complete-object-missing'});
  });
});


it('HEADs an orphan R2 day object even when the SQL export marker was lost',async()=>{
  const h=stub();const key=`private/history/${DAY}.jsonl.gz`;await E.RECORDINGS!.delete(key);
  await runInDurableObject(h,async(_i,ctx)=>{
    const archive=new HistoryArchive(ctx.storage);archive.ingest(batch(false));
    const exporter=new HistoryExporter(ctx.storage,archive,E.RECORDINGS);
    const done=await exporter.step(DAY,NOW);expect(done.state).toBe('complete');
    if(done.state!=='complete')throw new Error('fixture not exported');
    ctx.storage.sql.exec('DELETE FROM history_exports WHERE day=?',DAY);
    const status=await exporter.status('2026-11',NOW);
    const day=status.days.find(d=>d.day===DAY)!;
    expect(day.state).toBe('not-started');
    expect(day.object).toEqual({state:'present',bytes:done.receipt.bytes,sha256:done.receipt.sha256});
    expect(ctx.storage.sql.exec('SELECT * FROM history_exports').toArray()).toEqual([]);
  });
});

describe('archival bounds and immutable daily evidence',()=>{
  it('refuses unclosed/other-month/invalid days; civil windows cover DST23/25 hours',async()=>{
    const h=stub();await runInDurableObject(h,(_i,ctx)=>{new HistoryArchive(ctx.storage).ingest(batch(false));});
    await expect(Promise.resolve(h.exportDay('2026-11-26',NOW))).rejects.toThrow('not closed');
    await expect(Promise.resolve(h.exportDay('2026-10-23',NOW))).rejects.toThrow('wrong shard');
    await expect(Promise.resolve(h.exportDay('2026-11-31',NOW))).rejects.toThrow('history-invalid-day');
    for(const [day,hours] of [['2026-03-29',23],['2026-10-25',25]] as const) {
      const w=historyDayWindow(day);expect(w.toMs-w.fromMs).toBe(hours*HOUR_MS);
    }
  });
  it('does not swallow storage or unrelated evidence faults, and leaves the failed job retryable',async()=>{
    await runInDurableObject(stub(),(_i,ctx)=>{
      const a=new HistoryArchive(ctx.storage);a.ingest(batch(false));
      const n=ctx.storage.sql.exec<{n:number}>('SELECT count(*) AS n FROM history_wait_jobs').one().n;
      const fn=vi.spyOn(a,'finalizeWait').mockImplementation(()=>{throw new Error('storage unavailable');});
      expect(()=>a.finalizeHours(NOW,32)).toThrow('storage unavailable');
      expect(ctx.storage.sql.exec<{n:number}>('SELECT count(*) AS n FROM history_wait_jobs').one().n).toBe(n);
      expect(ctx.storage.sql.exec("SELECT value FROM history_meta WHERE key LIKE 'finalization-refusal:%'").toArray()).toEqual([]);
      fn.mockRestore();expect(a.finalizeHours(NOW,32)).toBe(n);
    });
  });
  it.each([['Error',Error],['TypeError',TypeError],['out-of-boundary typed error',PassengerWaitInputError]] as const)(
    'rolls back a partial cell write on %s and leaves the refused job retryable',async(_name,Failure)=>{
      await runInDurableObject(stub(),(_i,ctx)=>{
        const a=new HistoryArchive(ctx.storage);a.ingest(batch());
        const jobs=ctx.storage.sql.exec('SELECT * FROM history_wait_jobs ORDER BY bucket').toArray();
        const write=a.add.bind(a);const failure=new Failure('storage write unavailable');
        const fn=vi.spyOn(a,'add').mockImplementation(cell=>{write(cell);throw failure;});
        expect(()=>a.finalizeHours(NOW,32)).toThrow(failure);
        expect(ctx.storage.sql.exec('SELECT * FROM history_wait_jobs ORDER BY bucket').toArray()).toEqual(jobs);
        expect(ctx.storage.sql.exec('SELECT * FROM history_cells').toArray()).toEqual([]);
        expect(ctx.storage.sql.exec("SELECT * FROM history_meta WHERE key LIKE 'finalization-refusal:%'").toArray()).toEqual([]);
        fn.mockRestore();expect(a.finalizeHours(NOW,32)).toBe(jobs.length);
      });
    });
  it('never changes an expected row of a sealed day through a later visit association',async()=>{
    await runInDurableObject(stub(),(_i,ctx)=>{
      const a=new HistoryArchive(ctx.storage);a.ingest(batch(false));
      const before=ctx.storage.sql.exec<{body:string}>("SELECT body FROM history_expected WHERE id='expected-0'").one().body;
      ctx.storage.sql.exec("INSERT INTO history_exports VALUES (?,'sealed')",DAY);
      const c=stopContext();const late=extract([report(86400,80,c),report(86410,140,c),report(86420,220,c)],lookupOf([]))[0].episode;
      if(late.kind!=='stop')throw new Error('wrong fixture');
      const v={...late,expectedKey:'expected-0'};
      a.ingest({...batch(false),sequence:2,expected:[],visits:[v]});
      expect(ctx.storage.sql.exec<{body:string}>("SELECT body FROM history_expected WHERE id='expected-0'").one().body).toBe(before);
      expect(ctx.storage.sql.exec<{n:number}>('SELECT count(*) AS n FROM history_visits').one().n).toBe(1);
    });
  });
  it('pauses scheduled and manual exports without blocking ordinary finalization',async()=>{
    // Workerd clamps alarms in the past to its actual clock.
    const now=Date.now()+60_000;
    vi.spyOn(Date,'now').mockReturnValue(now);
    const { HistoryDO } = await import('../../worker/do/history-do');
    const key=`private/history/${DAY}.jsonl.gz`;
    await E.RECORDINGS!.delete(key);
    await runInDurableObject(stub(),async(_i,ctx)=>{
      const paused=new HistoryDO(ctx,{...E,OLD_HISTORY_EXPORTS_PAUSED:'true'} as Env);
      await paused.ingest(batch());
      expect(await paused.maintenanceExport(DAY)).toEqual({ok:false,error:'history-export-paused'});
      expect(await paused.exportDay(DAY,NOW)).toBe(false);
      await paused.alarm();
      expect(await ctx.storage.getAlarm()).toBe(now+HOUR_MS);
      await ctx.storage.deleteAlarm();
      expect(ctx.storage.sql.exec('SELECT * FROM history_wait_jobs').toArray()).toEqual([]);
      expect(ctx.storage.sql.exec('SELECT * FROM history_exports').toArray()).toEqual([]);
      expect(ctx.storage.sql.exec('SELECT * FROM history_export_chunks').toArray()).toEqual([]);
    });
    expect(await E.RECORDINGS!.head(key)).toBeNull();
  });
  it('runs the real alarm-to-export chain past an ambiguous job',async()=>{
    const h=stub();vi.spyOn(Date,'now').mockReturnValue(NOW);
    await E.RECORDINGS!.delete(`private/history/${DAY}.jsonl.gz`);
    await runInDurableObject(h,async(i,ctx)=>{
      new HistoryArchive(ctx.storage).ingest(batch());
      await i.alarm();await ctx.storage.deleteAlarm();
      expect(ctx.storage.sql.exec('SELECT * FROM history_wait_jobs').toArray()).toEqual([]);
      expect(ctx.storage.sql.exec<{state:string}>('SELECT state FROM history_exports WHERE day=?',DAY).one().state).toBe('complete');
    });
    expect(await E.RECORDINGS!.head(`private/history/${DAY}.jsonl.gz`)).not.toBeNull();
  });
  it('resumes a multi-scope export across rollup/compression turns with exact gzip rows and no live SQL cursor',async()=>{
    const h=stub();const day='2026-11-24';const start=zagrebMidnight(day);await E.RECORDINGS!.delete(`private/history/${day}.jsonl.gz`);
    await runInDurableObject(h,(_i,ctx)=>{
      const a=new HistoryArchive(ctx.storage);a.ingest({...batch(false),expected:[]});
      const d=durationCell(batch().visits[0],versions)!;
      ctx.storage.transactionSync(()=>{
        for(let n=0;n<65;n++) for(let hour=0;hour<24;hour++) a.add({...d,entityId:'many-'+n,
          bucketStartMs:start+hour*HOUR_MS,bucketEndMs:start+(hour+1)*HOUR_MS,persistedThroughMs:start+(hour+1)*HOUR_MS});
      });
    });
    let receipt:any,turns=0;
    for(;turns<30;turns++) {
      const r=await runInDurableObject(h,(_i,ctx)=>new HistoryExporter(ctx.storage,new HistoryArchive(ctx.storage),E.RECORDINGS).step(day,NOW));
      if(r.state==='complete'){receipt=r.receipt;break;}
    }
    expect(turns).toBeGreaterThan(2);expect(receipt.rows.cell).toBe(65*24);
    const o=await E.RECORDINGS!.get(receipt.key);const bytes=await o!.arrayBuffer();
    const text=await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))).text();
    expect(text.trim().split('\n')).toHaveLength(65*24);
    expect(createHash('sha256').update(new Uint8Array(bytes)).digest('hex')).toBe(receipt.sha256);
    await runInDurableObject(h,(_i,ctx)=>{
      expect(ctx.storage.sql.exec<{n:number}>('SELECT count(*) AS n FROM history_export_chunks WHERE day=?',day).one().n).toBe(0);
      expect(ctx.storage.sql.exec('SELECT * FROM history_meta WHERE key=?','rollup:'+day).toArray()).toHaveLength(1);
    });
  });
});

it('keeps a different valid immutable object untouched while the alarm exports the next eligible date',async()=>{
  const h=stub(),day2='2026-11-24';vi.spyOn(Date,'now').mockReturnValue(NOW);
  const key1=`private/history/${DAY}.jsonl.gz`,key2=`private/history/${day2}.jsonl.gz`;
  await E.RECORDINGS!.delete([key1,key2]);
  const foreign=gzipSync('{"version":1,"kind":"cell","value":{"foreign":true}}\n');
  await E.RECORDINGS!.put(key1,foreign,{customMetadata:{format:'history-jsonl-v1',day:DAY,sha256:createHash('sha256').update(foreign).digest('hex')}});
  await runInDurableObject(h,async(i,ctx)=>{
    const a=new HistoryArchive(ctx.storage);a.ingest(batch());
    const d=durationCell(batch().visits[0],versions)!;const start=zagrebMidnight(day2);
    a.add({...d,bucketStartMs:start,bucketEndMs:start+HOUR_MS,persistedThroughMs:start+HOUR_MS});
    await expect(i.alarm()).rejects.toThrow('conflicting immutable export');await ctx.storage.deleteAlarm();
    expect(ctx.storage.sql.exec<{state:string}>('SELECT state FROM history_exports WHERE day=?',day2).one().state).toBe('complete');
    expect(ctx.storage.sql.exec<{state:string}>('SELECT state FROM history_exports WHERE day=?',DAY).one().state).toBe('sealed');
  });
  const original=await E.RECORDINGS!.get(key1);expect(new Uint8Array(await original!.arrayBuffer())).toEqual(new Uint8Array(foreign));
  expect(await E.RECORDINGS!.head(key2)).not.toBeNull();
});


it('a maintenance step drains no more than32 waiting jobs before returning pending',async()=>{
  const h=stub();await E.RECORDINGS!.delete(`private/history/${DAY}.jsonl.gz`);
  await runInDurableObject(h,async(_i,ctx)=>{
    const a=new HistoryArchive(ctx.storage),base=batch(false).expected[0];
    a.ingest({...batch(false),expected:Array.from({length:100},(_,n)=>({...base,key:'bounded-'+n,
      scope:{...scope,platformId:'bounded-platform-'+n}}))});
    const x=new HistoryExporter(ctx.storage,a,E.RECORDINGS);
    const r=await x.step(DAY,NOW);expect(r).toMatchObject({state:'pending',phase:'finalizing',processed:32});
    expect(ctx.storage.sql.exec<{n:number}>('SELECT count(*) AS n FROM history_wait_jobs').one().n).toBe(68);
    expect(ctx.storage.sql.exec('SELECT * FROM history_exports').toArray()).toEqual([]);
    expect(await E.RECORDINGS!.head(`private/history/${DAY}.jsonl.gz`)).toBeNull();
  });
});
