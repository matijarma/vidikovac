import {describe,expect,it,vi} from 'vitest';
// The shard cut runs worker code (worker/city/catalogue.ts), so this file belongs to the unit-worker program.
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
const NOW='2026-11-26T09:00:00.000Z';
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
