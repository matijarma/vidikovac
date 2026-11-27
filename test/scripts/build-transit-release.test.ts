import {describe,expect,it,vi} from 'vitest';
import {MAX_CALENDAR_DAYS,MIN_FUTURE_SERVICE_DAYS,assembleRelease,calendarCoverage,checkCoverage,departureCoverage,feedVersionOfZip,parseArgs,releaseIdOf,sha256Hex} from '../../scripts/build-transit-release.mjs';
import * as shared from '../../shared/transit-release';
/** A stored (uncompressed) ZIP: the builders read it exactly as they read ZET's archive. */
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
/** Weekdays 23 Nov to 4 Dec 2026, Saturday 28 Nov removed by an exception, Sunday 6 Dec added by one. */
const archive=zip({
  'feed_info.txt':'feed_publisher_name,feed_version\nZET,000400\n',
  'calendar.txt':'service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date\nwk,1,1,1,1,1,0,0,20261123,20261204\nsat,0,0,0,0,0,1,0,20261123,20261204\n',
  'calendar_dates.txt':'service_id,date,exception_type\nsat,20261128,2\nsun,20261206,1\n',
});
const NOW='2026-11-26T09:00:00.000Z';
describe('build-transit-release arguments',()=>{
  it('needs the archive and both stamps, and states them canonically',()=>{
    expect(parseArgs(['--zip','feed.zip','--built-at','2026-11-20T08:00:00Z','--now','2026-11-26T10:00:00+01:00']))
      .toEqual({zip:'feed.zip',builtAt:'2026-11-20T08:00:00.000Z',now:NOW});
    expect(()=>parseArgs(['--zip','feed.zip','--built-at','2026-11-20T08:00:00Z'])).toThrow('all required');
    expect(()=>parseArgs(['--zip','feed.zip','--now',NOW])).toThrow('all required');
    expect(()=>parseArgs(['--zip','feed.zip','--built-at','yesterday','--now',NOW])).toThrow('is not a time');
    expect(()=>parseArgs(['--zip','feed.zip','--built-at',NOW,'--now',NOW,'--skip-schema','yes'])).toThrow('Unknown argument');
    expect(()=>parseArgs(['--zip','--built-at',NOW,'--now',NOW])).toThrow('--zip needs a value');
    expect(()=>parseArgs(['--zip','feed.zip','--built-at','2026-11-27T00:00:00Z','--now',NOW])).toThrow('before --built-at');
  });
});
describe('build-transit-release source calendar',()=>{
  it('reads the service days from calendar.txt and calendar_dates.txt together',()=>{
    const coverage=calendarCoverage(archive);
    expect(coverage).toMatchObject({start:'2026-11-23',end:'2026-12-06'});
    expect(coverage.serviceDays).not.toContain('2026-11-28');
    expect(coverage.serviceDays).not.toContain('2026-11-29');
    expect(coverage.serviceDays).toContain('2026-12-06');
    expect(coverage.serviceDays).toHaveLength(11);
  });
  it('accepts a release on a service day with enough service ahead, and says why it refuses one',()=>{
    const coverage=calendarCoverage(archive);
    expect(checkCoverage(coverage,NOW)).toEqual({today:'2026-11-26',futureServiceDays:7});
    // Sunday 29 Nov has no service at all.
    expect(()=>checkCoverage(coverage,'2026-11-29T09:00:00.000Z')).toThrow('no service on 2026-11-29');
    // Friday 27 Nov runs, but only six service days follow it.
    expect(()=>checkCoverage(coverage,'2026-11-27T09:00:00.000Z')).toThrow(`6 service day(s) after 2026-11-27, at least ${MIN_FUTURE_SERVICE_DAYS} needed`);
    // 23:30 UTC on the 25th is already the 26th in Zagreb.
    expect(checkCoverage(coverage,'2026-11-25T23:30:00.000Z').today).toBe('2026-11-26');
  });
  it('accepts the current multi-year ZET calendar (000398: 2026-11-26 to 2030-12-31) whole, and refuses one over ten years',()=>{
    const calendar=(start:string,end:string)=>zip({
      'feed_info.txt':'feed_publisher_name,feed_version\nZET,000398\n',
      'calendar.txt':`service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date\nall,1,1,1,1,1,1,1,${start},${end}\n`,
    });
    const coverage=calendarCoverage(calendar('20261126','20301231'));
    expect(coverage).toMatchObject({start:'2026-11-26',end:'2030-12-31'});
    expect(coverage.serviceDays).toHaveLength(1497);
    expect(checkCoverage(coverage,NOW)).toEqual({today:'2026-11-26',futureServiceDays:1496});
    expect(calendarCoverage(calendar('20261101','20361107')).serviceDays).toHaveLength(MAX_CALENDAR_DAYS);
    expect(()=>calendarCoverage(calendar('20261101','20361108'))).toThrow(`3661 days, over ${MAX_CALENDAR_DAYS}`);
  });
  it('refuses an archive without a feed version or without any calendar',()=>{
    expect(feedVersionOfZip(archive)).toBe('000400');
    expect(()=>feedVersionOfZip(zip({'routes.txt':'route_id\n1\n'}))).toThrow('feed_info.txt not in archive');
    expect(()=>calendarCoverage(zip({'feed_info.txt':'feed_version\n000400\n'}))).toThrow('no dated calendar');
  });
});
describe('build-transit-release metadata',()=>{
  const motion={networkSha256:sha256Hex('network'),tripsSha256:sha256Hex('trips'),expectSha256:sha256Hex('expect')};
  const input={feedVersion:'000400',sourceZipSha256:sha256Hex(archive),builtAt:'2026-11-20T08:00:00.000Z',generatedAt:NOW,
    calendar:{start:'2026-11-23',end:'2026-12-06'},graphHash:'0123456789abcdef',builderSha256:'e'.repeat(64),motion};
  const departures={from:'2026-11-25',through:'2026-12-09',validUntil:'2026-12-06T23:00:00.000Z'};
  const zet={id:'zet-schedule',name:'ZET GTFS',url:'https://www.zet.hr/odredbe/datoteke-u-gtfs-formatu/669',licence:'OD',kind:'schedules' as const,status:'live' as const,count:3,
    fetchedAt:NOW,chunks:Array.from({length:32},(_,i)=>({hash:sha256Hex(`shard ${i}`),bytes:10,part:String(i).padStart(2,'0')}))};
  it('names the same release for the same archive, stamps and motion bytes, and a new one when any of them moves',()=>{
    const id=releaseIdOf(shared,input);
    expect(releaseIdOf(shared,{...input})).toBe(id);
    expect(id).toMatch(/^000400-[a-f0-9]{16}$/);
    expect(releaseIdOf(shared,{...input,generatedAt:'2026-11-27T09:00:00.000Z'})).not.toBe(id);
    expect(releaseIdOf(shared,{...input,sourceZipSha256:sha256Hex(zip({'feed_info.txt':'feed_version\n000400\n'}))})).not.toBe(id);
    expect(releaseIdOf(shared,{...input,builderSha256:'f'.repeat(64)})).not.toBe(id);
    expect(releaseIdOf(shared,{...input,motion:{...motion,tripsSha256:sha256Hex('other trips')}})).not.toBe(id);
  });
  it('assembles a manifest the Worker decodes, byte for byte the same on a second run',()=>{
    const releaseId=releaseIdOf(shared,input);
    const first=shared.encodeTransitRelease(assembleRelease(shared,{...input,releaseId,departures,zet}));
    const second=shared.encodeTransitRelease(assembleRelease(shared,{...input,releaseId,departures:{...departures},zet:structuredClone(zet)}));
    expect(second).toBe(first);
    expect(shared.decodeTransitRelease(JSON.parse(first))).toMatchObject({releaseId,feedVersion:'000400',calendar:input.calendar,motion,departures,zet:{count:3}});
    expect(()=>assembleRelease(shared,{...input,releaseId,departures,zet:{...zet,chunks:zet.chunks.slice(1)}})).toThrow('transit-release-zet-shards');
    expect(()=>assembleRelease(shared,{...input,releaseId,departures,builtAt:'2026-11-27T09:00:00.000Z',zet})).toThrow('transit-release-zet-fetched-before-built');
    expect(()=>assembleRelease(shared,{...input,releaseId,departures:{...departures,validUntil:'2026-12-20T00:00:00.000Z'},zet})).toThrow('transit-release-departures-valid-until');
  });
  it('reads the departure window off all 32 shards, and refuses shards that disagree on it',()=>{
    const days=Array.from({length:15},(_,i)=>new Date(Date.parse('2026-11-25T12:00:00Z')+i*86_400_000).toISOString().slice(0,10));
    const shard=(i:number,over:Record<string,unknown>={})=>({part:String(i).padStart(2,'0'),body:JSON.stringify({schema:1,operator:'zet',generatedAt:NOW,days,validUntil:'2026-12-10T00:30:00.000Z',stops:{},...over})});
    const all=[...Array.from({length:32},(_,i)=>shard(i)),{body:'{"schema":1}'}];
    expect(departureCoverage(all)).toEqual({from:'2026-11-25',through:'2026-12-09',validUntil:'2026-12-10T00:30:00.000Z'});
    expect(()=>departureCoverage(all.slice(1))).toThrow('31 departure shards, 32 needed');
    const late=[...all];late[7]=shard(7,{validUntil:'2026-12-11T00:30:00.000Z'});
    expect(()=>departureCoverage(late)).toThrow('Shard 07');
    const shifted=[...all];shifted[20]=shard(20,{days:days.slice(1)});
    expect(()=>departureCoverage(shifted)).toThrow('not one release');
  });
});
describe('build-transit-release determinism',()=>{
  // The whole build is proven byte for byte on a real archive by scripts/check-transit-release-determinism.mjs
  // (two clones at two paths); here, the part every artefact flows through: the shard cut reads no wall clock.
  it('cuts the same shards and entry for the same archive and stamps whatever the wall clock says',async()=>{
    const {importSchedule}=await import('../../worker/city/catalogue');
    const {REFERENCE_SOURCES}=await import('../../worker/city/sources');
    const zet=REFERENCE_SOURCES.find(s=>s.id==='zet-schedule')!;
    const feed=zip({
      'calendar_dates.txt':'service_id,date,exception_type\ns,20261126,1\n',
      'routes.txt':'route_id,route_short_name,route_long_name\n6,6,Črnomerec - Sopot\n',
      'trips.txt':'route_id,service_id,trip_id,trip_headsign\n6,s,t1,Sopot\n',
      'stops.txt':'stop_id,stop_name,stop_lat,stop_lon\na,Trg,45.81,15.97\nb,Sopot,45.79,15.99\n',
      'stop_times.txt':'trip_id,departure_time,stop_id,stop_sequence\nt1,10:00:00,a,3\nt1,10:20:00,b,4\n',
    });
    const cut=async(wall:string)=>{
      vi.useFakeTimers({toFake:['Date']});vi.setSystemTime(new Date(wall));
      try{return await importSchedule(zet,feed,Date.parse(NOW),{releaseId:'000400-0123456789abcdef',updatedAt:'Fri, 20 Nov 2026 08:00:00 GMT'});}
      finally{vi.useRealTimers();}
    };
    const first=await cut('2026-11-26T09:00:00Z'),second=await cut('2031-01-01T00:00:00Z');
    expect(second).toEqual(first);
    expect(first.chunks.filter(c=>c.part)).toHaveLength(32);
  });
});
