import {describe,expect,it} from 'vitest';
import {NO_ALERTS,decideAlerts,mailError,markSent,sourceStates,type AlertSight,type AlertState} from '../../worker/city/alerts';
const HOUR=3_600_000,DAY=24*HOUR,NOW=Date.parse('2026-12-22T12:00:00.000Z');
const calm=(now=NOW,over:Partial<AlertSight>={}):AlertSight=>({now,hour:13,validUntil:now+10*DAY,unmatchedSince:false,liveAgeSeconds:10,sources:[{id:'dhmz-now',name:'DHMZ',live:true}],dayLimit:false,storage:null,...over});
/** Looks every ten minutes; every mail goes out. */
function watch(hours:number,see:(now:number)=>AlertSight,from:AlertState=NO_ALERTS){
  let state=from;const mails:{at:number;over:boolean;problem:string;subject:string}[]=[];
  for(let now=NOW;now<NOW+hours*HOUR;now+=HOUR/6){const out=decideAlerts(state,see(now));state=out.state;for(const m of out.mails){state=markSent(state,m,now);mails.push({at:(now-NOW)/HOUR,over:m.over,problem:m.problem,subject:m.subject});}}
  return {state,mails};
}
describe('alert emails',()=>{
  it('say nothing while nothing needs a person',()=>{
    expect(watch(72,calm).mails).toEqual([]);
  });
  it('write once a day while a problem lasts, and once when it is over',()=>{
    const {mails,state}=watch(60,now=>calm(now,{validUntil:now<NOW+50*HOUR?NOW+80*HOUR:now+14*DAY}));
    expect(mails.map(m=>[Math.round(m.at),m.over])).toEqual([[0,false],[24,false],[48,false],[50,true]]);
    expect(mails[0].subject).toBe('Vozni red ističe za 3 dana');
    expect(state).toEqual({...NO_ALERTS,lastSentAt:NOW+50*HOUR});
  });
  it('wait two hours for trips, an hour for live data, a day for a source',()=>{
    expect(watch(5,now=>calm(now,{unmatchedSince:NOW})).mails.map(m=>[m.problem,m.at])).toEqual([['unmatched',2]]);
    expect(watch(3,now=>calm(now,{liveAgeSeconds:(now-NOW)/1000})).mails.map(m=>[m.problem,m.at])).toEqual([['live-data',1]]);
    expect(watch(26,now=>calm(now,{sources:[{id:'dhmz-now',name:'DHMZ',live:false}]})).mails.map(m=>[m.problem,m.at,m.subject])).toEqual([['source:dhmz-now',24,'Izvor ne radi: DHMZ']]);
    // A source that comes and goes never adds up to a day.
    expect(watch(72,now=>calm(now,{sources:[{id:'dhmz-now',name:'DHMZ',live:Math.floor((now-NOW)/HOUR)%20===0}]})).mails).toEqual([]);
  });
  it('do not call the quiet of the night a fault, nor end one on what was not seen',()=>{
    expect(watch(4,now=>calm(now,{hour:2,liveAgeSeconds:9000})).mails).toEqual([]);
    const told:AlertState={...NO_ALERTS,since:{'live-data':NOW-5*HOUR,'source:dhmz-now':NOW-2*DAY},sent:{'live-data':NOW-HOUR,'source:dhmz-now':NOW-HOUR}};
    const unseen=watch(3,now=>calm(now,{validUntil:null,unmatchedSince:null,liveAgeSeconds:null,sources:null,dayLimit:null}),told);
    expect(unseen.mails).toEqual([]);expect(unseen.state).toEqual(told);
    expect(watch(1,calm,told).mails.map(m=>m.subject)).toEqual(['Riješeno: Položaji vozila opet stižu','Riješeno: Izvor „DHMZ” opet radi']);
  });
  it('say once that the free day is spent, when it comes back, and that it is over',()=>{
    const {mails}=watch(6,now=>calm(now,{dayLimit:now<NOW+4*HOUR}));
    expect(mails.map(m=>[m.problem,m.at,m.subject])).toEqual([['day-limit',0,'Potrošen je dnevni besplatni limit baze'],['day-limit',4,'Riješeno: Dnevni limit baze je obnovljen']]);
    expect(decideAlerts(NO_ALERTS,calm(NOW,{dayLimit:true})).mails[0].text).toContain('Limit se sam obnavlja u 01:00.');
  });
  it('say what the storage guard removed, and ask for a person only when it could not help',()=>{
    expect(decideAlerts(NO_ALERTS,calm(NOW,{storage:{bytes:7.9e9,removed:0}})).mails).toEqual([]);
    const [cleaned]=decideAlerts(NO_ALERTS,calm(NOW,{storage:{bytes:7.5e9,removed:26}})).mails;
    expect(cleaned.text).toContain('(26). Sada je zauzeto 7,5 GB. Ne trebaš ništa učiniti.');
    const [full]=decideAlerts(NO_ALERTS,calm(NOW,{storage:{bytes:9.2e9,removed:3}})).mails;
    expect(full.text).toContain('9,2 GB, a iznad 10 GB se naplaćuje');
  });
  it('never repeat an address when they say why one failed',()=>{
    expect(mailError(Object.assign(new Error('destination a+b@example.test is not verified'),{code:'E_RECIPIENT_NOT_ALLOWED'}))).toBe('E_RECIPIENT_NOT_ALLOWED: destination (adresa) is not verified');
  });
  it('are tried again when they could not be sent',()=>{
    const see=calm(NOW,{validUntil:NOW+DAY});
    const first=decideAlerts(NO_ALERTS,see);expect(first.mails).toHaveLength(1);
    expect(decideAlerts(first.state,{...see,now:NOW+HOUR/6}).mails).toHaveLength(1);
    expect(decideAlerts(markSent(first.state,first.mails[0],NOW),{...see,now:NOW+HOUR/6}).mails).toHaveLength(0);
  });
  it('tell a part that fails from a whole source that does, and a slow one from both',()=>{
    const at=(hours:number)=>new Date(NOW-hours*HOUR).toISOString(),live={status:'live'},down={status:'down'};
    expect(sourceStates('emsc',{status:'live',fetchedAt:at(0)},NOW)).toEqual([{id:'emsc',name:'potresi (EMSC)',live:true,at:expect.any(String)}]);
    expect(sourceStates('dogadanja',{status:'stale',fetchedAt:at(0),sources:{zet:live,skupstina:down}},NOW).map(s=>[s.id,s.live])).toEqual([['dogadanja',true],['dogadanja/zet',true],['dogadanja/skupstina',false]]);
    expect(sourceStates('dogadanja',{status:'stale',fetchedAt:at(5),sources:{zet:{status:'stale'},skupstina:down}},NOW).map(s=>[s.id,s.live])).toEqual([['dogadanja',false]]);
    expect(sourceStates('emsc',{status:'stale',stale:true,fetchedAt:at(1)},NOW)).toEqual([]);
    expect(sourceStates('emsc',{status:'stale',stale:true,fetchedAt:at(4)},NOW).map(s=>s.live)).toEqual([false]);
  });
});
