import {describe,expect,it} from 'vitest';
import {MIN_FUTURE_SERVICE_DAYS,assembleRelease,calendarCoverage,checkCoverage,feedVersionOfZip,parseArgs,releaseIdOf,sha256Hex} from '../../scripts/build-transit-release.mjs';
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
  it('refuses an archive without a feed version or without any calendar',()=>{
    expect(feedVersionOfZip(archive)).toBe('000400');
    expect(()=>feedVersionOfZip(zip({'routes.txt':'route_id\n1\n'}))).toThrow('feed_info.txt not in archive');
    expect(()=>calendarCoverage(zip({'feed_info.txt':'feed_version\n000400\n'}))).toThrow('no dated calendar');
  });
});
describe('build-transit-release metadata',()=>{
  const input={feedVersion:'000400',sourceZipSha256:sha256Hex(archive),builtAt:'2026-11-20T08:00:00.000Z',generatedAt:NOW,
    calendar:{start:'2026-11-23',end:'2026-12-06'},graphHash:'0123456789abcdef',builderSha256:'e'.repeat(64)};
  const zet={id:'zet-schedule',name:'ZET GTFS',url:'https://www.zet.hr/odredbe/datoteke-u-gtfs-formatu/669',licence:'OD',kind:'schedules' as const,status:'live' as const,count:3,
    fetchedAt:NOW,chunks:Array.from({length:32},(_,i)=>({hash:sha256Hex(`shard ${i}`),bytes:10,part:String(i).padStart(2,'0')}))};
  it('names the same release for the same archive and stamps, and a new one when any of them moves',()=>{
    const id=releaseIdOf(shared,input);
    expect(releaseIdOf(shared,{...input})).toBe(id);
    expect(id).toMatch(/^000400-[a-f0-9]{16}$/);
    expect(releaseIdOf(shared,{...input,generatedAt:'2026-11-27T09:00:00.000Z'})).not.toBe(id);
    expect(releaseIdOf(shared,{...input,sourceZipSha256:sha256Hex(zip({'feed_info.txt':'feed_version\n000400\n'}))})).not.toBe(id);
    expect(releaseIdOf(shared,{...input,builderSha256:'f'.repeat(64)})).not.toBe(id);
  });
  it('assembles a manifest the Worker decodes, byte for byte the same on a second run',()=>{
    const releaseId=releaseIdOf(shared,input);
    const first=shared.encodeTransitRelease(assembleRelease(shared,{...input,releaseId,zet}));
    const second=shared.encodeTransitRelease(assembleRelease(shared,{...input,releaseId,zet:structuredClone(zet)}));
    expect(second).toBe(first);
    expect(shared.decodeTransitRelease(JSON.parse(first))).toMatchObject({releaseId,feedVersion:'000400',calendar:input.calendar,zet:{count:3}});
    expect(()=>assembleRelease(shared,{...input,releaseId,zet:{...zet,chunks:zet.chunks.slice(1)}})).toThrow('transit-release-zet-shards');
    expect(()=>assembleRelease(shared,{...input,releaseId,builtAt:'2026-11-27T09:00:00.000Z',zet})).toThrow('transit-release-zet-fetched-before-built');
  });
});
