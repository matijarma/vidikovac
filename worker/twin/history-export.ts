// Recovery-owned daily export maintenance. Never invoked by a GET or by TwinDO.
import { createHash } from 'node:crypto';
import { DAY_MS, HOUR_MS } from '../../shared/motion/transit-history';
import { zagrebDate } from '../../shared/motion/episode-learning';
import { zagrebMidnight } from './history-batch';
import type { HistoryArchive } from './history-archive';
import { gzipHistoryPage, historyCrc32 } from './history-gzip';

const KINDS = ['cell', 'visit', 'expected', 'coverage'] as const;
type Kind = typeof KINDS[number];
type Counts = Record<Kind, number>;
interface Cursor { at: number; id: string }
interface Progress { version: 1; kind: number; cursor: Cursor; part: number; bytes: number; rows: Counts; crc32: number; inputBytes: number; trailerWritten: boolean; }
export interface HistoryExportReceipt {
  format: 'history-jsonl-v1'; day: string; fromMs: number; toMs: number; key: string; bytes: number; sha256: string; rows: Counts;
}
export type HistoryExportStep = { version: 1; day: string; month: string; state: 'pending'; phase: 'finalizing' | 'rollup' | 'compressing' | 'busy'; processed: number }
  | { version: 1; day: string; month: string; state: 'complete'; created: boolean; receipt: HistoryExportReceipt };
const EMPTY = (): Counts => ({ cell: 0, visit: 0, expected: 0, coverage: 0 });
const CURSOR = (): Cursor => ({ at: -1, id: '' });
const PREFIX = 'private/history/';
const ROWS_PER_STEP = 256, PAGE_BYTES = 256 * 1024, ROW_BYTES_MAX = 2 * 1024 * 1024;
const COMPRESSED_MAX = 128 * 1024 * 1024, DECOMPRESSED_MAX = 1024 * 1024 * 1024;
export class HistoryMaintenanceError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}
const refuse = (code: string, message = code): never => { throw new HistoryMaintenanceError(code, message); };
export function validHistoryMonth(month: string): boolean { return /^20\d{2}-(0[1-9]|1[0-2])$/.test(month); }
export function historyDayWindow(day: string) {
  if (!/^20\d{2}-(0[1-9]|1[0-2])-\d{2}$/.test(day) || !Number.isFinite(Date.parse(day+'T12:00:00Z'))
    || new Date(day+'T12:00:00Z').toISOString().slice(0,10) !== day) return refuse('history-invalid-day');
  const next = new Date(Date.parse(day+'T12:00:00Z')+DAY_MS).toISOString().slice(0,10);
  return { fromMs: zagrebMidnight(day), toMs: zagrebMidnight(next) };
}

export class HistoryExporter {
  private busy = false;
  constructor(private readonly storage: DurableObjectStorage, private readonly archive: HistoryArchive, private readonly bucket: R2Bucket | undefined) {}
  private meta<T>(key: string): T | null {
    const value = this.storage.sql.exec<{value:string}>('SELECT value FROM history_meta WHERE key=?',key).toArray()[0]?.value;
    return value === undefined ? null : JSON.parse(value) as T;
  }
  private set(key:string,value:unknown) { this.storage.sql.exec('INSERT OR REPLACE INTO history_meta VALUES (?,?)',key,JSON.stringify(value)); }
  private month() { return this.storage.sql.exec<{value:string}>("SELECT value FROM history_meta WHERE key='month'").toArray()[0]?.value ?? null; }
  private hasData(day:string): boolean {
    const {fromMs,toMs}=historyDayWindow(day);
    return !!this.storage.sql.exec<{present:number}>(`SELECT
      EXISTS(SELECT 1 FROM history_cells WHERE service_date=? LIMIT 1)
      OR EXISTS(SELECT 1 FROM history_visits WHERE at>=? AND at<? LIMIT 1)
      OR EXISTS(SELECT 1 FROM history_expected WHERE at>=? AND at<? LIMIT 1)
      OR EXISTS(SELECT 1 FROM history_coverage WHERE start>=? AND start<? LIMIT 1) AS present`,
      day,fromMs,toMs,fromMs,toMs,fromMs,toMs).one().present;
  }
  private counts(day:string): Counts {
    const {fromMs,toMs}=historyDayWindow(day),sql=this.storage.sql;
    const count=(q:string,...p:(string|number)[])=>sql.exec<{n:number}>(q,...p).one().n;
    return {cell:count('SELECT count(*) AS n FROM history_cells WHERE service_date=?',day),
      visit:count('SELECT count(*) AS n FROM history_visits WHERE at>=? AND at<?',fromMs,toMs),
      expected:count('SELECT count(*) AS n FROM history_expected WHERE at>=? AND at<?',fromMs,toMs),
      coverage:count('SELECT count(*) AS n FROM history_coverage WHERE start>=? AND start<?',fromMs,toMs)};
  }
  async status(month:string,nowMs:number) {
    if(!validHistoryMonth(month))return refuse('history-invalid-month');
    const bound=this.month();if(bound!==null&&bound!==month)return refuse('history-wrong-shard');
    const sql=this.storage.sql;
    const waiting=sql.exec<{count:number;oldestBucketMs:number|null}>('SELECT count(*) AS count,min(bucket) AS oldestBucketMs FROM history_wait_jobs').one();
    const due=sql.exec<{n:number}>('SELECT count(*) AS n FROM history_wait_jobs WHERE bucket<?',nowMs-2*HOUR_MS).one().n;
    const seals=new Map(sql.exec<{day:string;state:string}>('SELECT day,state FROM history_exports ORDER BY day LIMIT 32').toArray().map(x=>[x.day,x.state]));
    const totals=sql.exec<{cells:number;visits:number;expected:number;coverage:number}>(`SELECT
      (SELECT count(*) FROM history_cells) AS cells,(SELECT count(*) FROM history_visits) AS visits,
      (SELECT count(*) FROM history_expected) AS expected,(SELECT count(*) FROM history_coverage) AS coverage`).one();
    const days=[];
    // At most31 days of indexed counts and at most31 HEADs; no raw rows/R2 LIST/write/alarm mutation.
    for(let n=1;n<=31;n++) {
      const day=month+'-'+String(n).padStart(2,'0');
      if(new Date(day+'T12:00:00Z').toISOString().slice(0,10)!==day)break;
      const counts=this.counts(day), state=seals.get(day) ?? 'not-started';
      if(!Object.values(counts).some(Boolean)&&state==='not-started')continue;
      // A restored SQL marker may be absent while the immutable R2 day still
      // exists. Observe every populated/sealed day; never infer R2 absence.
      let object:{state:string;bytes?:number;sha256?:string};
      try {
        const head=await this.bucket?.head(PREFIX+day+'.jsonl.gz');
        object=!this.bucket?{state:'unavailable'}:head?{state:'present',bytes:head.size,sha256:head.customMetadata?.sha256}:{state:'missing'};
      } catch { object={state:'unavailable'}; }
      const w=historyDayWindow(day);
      days.push({day,fromMs:w.fromMs,toMs:w.toMs,closed:day<zagrebDate(nowMs-6*HOUR_MS),rows:counts,state,object,
        pendingWaitJobs:sql.exec<{n:number}>('SELECT count(*) AS n FROM history_wait_jobs WHERE bucket>=? AND bucket<?',w.fromMs,w.toMs).one().n,
        staged:sql.exec<{parts:number;bytes:number}>('SELECT count(*) AS parts,coalesce(sum(length(body)),0) AS bytes FROM history_export_chunks WHERE day=?',day).one(),
        rollupComplete:sql.exec('SELECT key FROM history_meta WHERE key=?','rollup:'+day).toArray().length>0,
        refusal:this.meta('finalization-refusal:'+day),progress:this.meta('export-progress:'+day)});
    }
    return {version:1,month,boundMonth:bound,state:Object.values(totals).some(Boolean)||seals.size?'present':'empty',
      sampledAtMs:nowMs,alarmAtMs:await this.storage.getAlarm(),totals,waiting:{...waiting,due},days};
  }
  private pending(day:string,phase:'finalizing'|'rollup'|'compressing'|'busy',processed=0):HistoryExportStep {
    return {version:1,day,month:day.slice(0,7),state:'pending',phase,processed};
  }
  async step(day:string,nowMs:number,finalize=true):Promise<HistoryExportStep> {
    const window=historyDayWindow(day);
    if(day>=zagrebDate(nowMs-6*HOUR_MS))return refuse('history-day-not-closed','history: day not closed');
    if(!this.bucket)return refuse('history-recordings-unavailable','history: recordings unavailable');
    const month=this.month();if(month===null)return refuse('history-day-absent');
    if(month!==day.slice(0,7))return refuse('history-wrong-shard','history: wrong shard');
    if(this.busy)return this.pending(day,'busy');
    this.busy=true;
    try { return await this.stepOnce(day,nowMs,window,finalize); }
    finally { this.busy=false; }
  }
  private async stepOnce(day:string,nowMs:number,window:{fromMs:number;toMs:number},finalize:boolean):Promise<HistoryExportStep> {
    const sql=this.storage.sql, state=sql.exec<{state:string}>('SELECT state FROM history_exports WHERE day=?',day).toArray()[0]?.state;
    if(state==='complete') {
      const receipt=await this.verifyObject(day,true);
      return {version:1,day,month:day.slice(0,7),state:'complete',created:false,receipt};
    }
    if(!this.hasData(day))return refuse('history-day-absent');
    const processed=finalize?this.archive.finalizeHours(nowMs,32,window.toMs):0;
    if(sql.exec('SELECT scope FROM history_wait_jobs WHERE bucket>=? AND bucket<? LIMIT 1',window.fromMs,window.toMs).toArray().length) {
      if(!finalize)return refuse('history-waiting-hours-pending','history: waiting hours pending');
      return this.pending(day,'finalizing',processed);
    }
    // Close ingestion before any await/cursor staging. The six-hour fence is not a coverage claim.
    sql.exec("INSERT OR IGNORE INTO history_exports VALUES (?,'sealed')",day);
    if(!this.archive.rollupDay(day,32))return this.pending(day,'rollup',32);
    const key=PREFIX+day+'.jsonl.gz';
    const progressKey='export-progress:'+day;
    let progress=this.meta<Progress>(progressKey);
    if(!progress) {
      sql.exec('DELETE FROM history_export_chunks WHERE day=?',day);
      progress={version:1,kind:0,cursor:CURSOR(),part:0,bytes:0,rows:EMPTY(),crc32:0,inputBytes:0,trailerWritten:false};this.set(progressKey,progress);
    }
    const natural=(n:unknown):n is number=>Number.isSafeInteger(n)&&Number(n)>=0;
    if(progress.version!==1||!natural(progress.kind)||progress.kind>4||!natural(progress.part)
      ||!natural(progress.bytes)||progress.bytes>COMPRESSED_MAX||!natural(progress.inputBytes)||progress.inputBytes>DECOMPRESSED_MAX
      ||!natural(progress.crc32)||progress.crc32>0xffffffff||typeof progress.trailerWritten!=='boolean'
      ||!progress.cursor||!Number.isSafeInteger(progress.cursor.at)||progress.cursor.at< -1||typeof progress.cursor.id!=='string'
      ||!progress.rows||!KINDS.every(k=>natural(progress!.rows[k])))throw new Error('history: invalid export progress');
    const before=JSON.stringify(progress);let text='',textBytes=0,rows=0;
    while(progress.kind<KINDS.length&&rows<ROWS_PER_STEP) {
      const kind=KINDS[progress.kind],row=this.nextRow(day,kind,progress.cursor,window);
      if(!row){progress.kind++;progress.cursor=CURSOR();continue;}
      const line=`{"version":1,"kind":"${kind}","value":${row.body}}\n`;
      const bytes=new TextEncoder().encode(line).byteLength;
      if(bytes>ROW_BYTES_MAX)return refuse('history-export-row-too-large');
      if(rows&&textBytes+bytes>PAGE_BYTES)break;
      text+=line;textBytes+=bytes;rows++;progress.rows[kind]++;progress.cursor={at:row.at,id:row.id};
    }
    if(text || (progress.kind===KINDS.length && !progress.trailerWritten)) {
      const plain=new TextEncoder().encode(text);
      progress.crc32=historyCrc32(progress.crc32,plain);progress.inputBytes+=plain.byteLength;
      if(progress.inputBytes>DECOMPRESSED_MAX)return refuse('history-export-too-large');
      const last=progress.kind===KINDS.length;
      const compressed=gzipHistoryPage(plain,progress.part===0,last,progress.crc32,progress.inputBytes);
      if(progress.bytes+compressed.byteLength>COMPRESSED_MAX)return refuse('history-export-too-large');
      progress.trailerWritten=last;
      this.storage.transactionSync(()=>{
        if(JSON.stringify(this.meta(progressKey))!==before)throw new Error('history: export progress changed');
        // Keep each staging row far below SQLite's native row-size ceiling.
        for(let at=0;at<compressed.byteLength;at+=65536)
          sql.exec('INSERT INTO history_export_chunks VALUES (?,?,?)',day,progress!.part++,compressed.slice(at,at+65536));
        progress!.bytes+=compressed.byteLength;this.set(progressKey,progress);
      });
    } else this.set(progressKey,progress);
    if(progress.kind<KINDS.length)return this.pending(day,'compressing',rows);
    const sum=sql.exec<{bytes:number;parts:number}>('SELECT coalesce(sum(length(body)),0) AS bytes,count(*) AS parts FROM history_export_chunks WHERE day=?',day).one();
    if(sum.bytes!==progress.bytes||sum.parts!==progress.part)throw new Error('history: export staging mismatch');
    const hash=createHash('sha256');
    for(const r of sql.exec<{body:ArrayBuffer}>('SELECT body FROM history_export_chunks WHERE day=? ORDER BY part',day))hash.update(new Uint8Array(r.body));
    const sha256=hash.digest('hex');
    let created=false;
    if(!await this.bucket!.head(key)) {
      const fixed=new FixedLengthStream(progress.bytes),writer=fixed.writable.getWriter();
      const pumping=(async()=>{
        // Materialize ONE compressed chunk before awaiting I/O. No live SQL cursor crosses an await.
        for(let part=0;part<progress!.part;part++) {
          const row=sql.exec<{body:ArrayBuffer}>('SELECT body FROM history_export_chunks WHERE day=? AND part=?',day,part).one();
          await writer.write(new Uint8Array(row.body));
        }
        await writer.close();
      })();
      try {
        const [put]=await Promise.all([this.bucket!.put(key,fixed.readable,{onlyIf:{etagDoesNotMatch:'*'},
          customMetadata:{sha256,day,format:'history-jsonl-v1'},httpMetadata:{contentType:'application/gzip'}}),pumping]);
        created=put!==null;
      } catch(error) { void writer.abort().catch(()=>{});throw error; }
    }
    const receipt=await this.verifyObject(day,false);
    if(receipt.bytes!==progress.bytes||receipt.sha256!==sha256||JSON.stringify(receipt.rows)!==JSON.stringify(progress.rows))
      throw new Error('history: conflicting immutable export');
    this.finish(day,receipt);
    return {version:1,day,month:day.slice(0,7),state:'complete',created,receipt};
  }
  private nextRow(day:string,kind:Kind,cursor:Cursor,w:{fromMs:number;toMs:number}):{at:number;id:string;body:string}|null {
    const sql=this.storage.sql;
    if(kind==='cell')return sql.exec<{at:number;id:string;body:string}>(
      'SELECT bucket AS at,cell AS id,body FROM history_cells WHERE service_date=? AND (bucket>? OR(bucket=? AND cell>?)) ORDER BY bucket,cell LIMIT 1',day,cursor.at,cursor.at,cursor.id).toArray()[0]??null;
    if(kind==='coverage')return sql.exec<{at:number;id:string;body:string}>(
      `SELECT start AS at,route AS id,json_object('routeId',route,'fromMs',start,'toMs',end,'fresh',fresh,'joined',joined,'sourceThroughMs',source) AS body FROM history_coverage
      WHERE start>=? AND start<? AND (route>? OR(route=? AND start>?)) ORDER BY route,start LIMIT 1`,w.fromMs,w.toMs,cursor.id,cursor.id,cursor.at).toArray()[0]??null;
    const table=kind==='visit'?'history_visits':'history_expected',id=kind==='visit'?'event':'id';
    return sql.exec<{at:number;id:string;body:string}>(`SELECT at,${id} AS id,body FROM ${table} WHERE at>=? AND at<? AND (at>? OR(at=? AND ${id}>?)) ORDER BY at,${id} LIMIT 1`,
      w.fromMs,w.toMs,cursor.at,cursor.at,cursor.id).toArray()[0]??null;
  }
  private finish(day:string,receipt:HistoryExportReceipt) {
    this.storage.transactionSync(()=>{
      this.set('export-receipt:'+day,receipt);
      this.storage.sql.exec("UPDATE history_exports SET state='complete' WHERE day=?",day);
      this.storage.sql.exec('DELETE FROM history_export_chunks WHERE day=?',day);
      this.storage.sql.exec('DELETE FROM history_meta WHERE key=?','export-progress:'+day);
    });
  }
  private async verifyObject(day:string,completed:boolean):Promise<HistoryExportReceipt> {
    const key=PREFIX+day+'.jsonl.gz',object=await this.bucket!.get(key);
    if(!object)return refuse(completed?'history-complete-object-missing':'history-export-object-missing');
    if(object.size<=0||object.size>COMPRESSED_MAX||object.customMetadata?.format!=='history-jsonl-v1'||object.customMetadata?.day!==day
      || !/^[a-f0-9]{64}$/.test(object.customMetadata?.sha256??''))return refuse('history-export-object-invalid','history: conflicting immutable export');
    const rows=EMPTY(),digest=createHash('sha256');let bytes=0,plainBytes=0,buffer='';
    const counter=new TransformStream<Uint8Array,Uint8Array>({transform(chunk,c){bytes+=chunk.byteLength;if(bytes>COMPRESSED_MAX)throw new Error('history: oversized export');digest.update(chunk);c.enqueue(chunk);}});
    const reader=object.body.pipeThrough(counter).pipeThrough(new DecompressionStream('gzip')).pipeThrough(new TextDecoderStream('utf-8',{fatal:true})).getReader();
    try {
      for(;;) {
        const result=await reader.read();if(result.done)break;
        plainBytes+=new TextEncoder().encode(result.value).byteLength;if(plainBytes>DECOMPRESSED_MAX)throw new Error('history: oversized uncompressed export');
        buffer+=result.value;let newline;
        while((newline=buffer.indexOf('\n'))>=0) {
          const line=buffer.slice(0,newline);buffer=buffer.slice(newline+1);
          if(line.length>ROW_BYTES_MAX)throw new Error('history: oversized export row');
          const row=JSON.parse(line) as {version:number;kind:Kind;value:unknown};
          if(row.version!==1||!KINDS.includes(row.kind)||!row.value||typeof row.value!=='object')throw new Error('history: invalid export row');
          rows[row.kind]++;
        }
        if(buffer.length>ROW_BYTES_MAX)throw new Error('history: oversized export row');
      }
    } catch(error){await reader.cancel().catch(()=>{});throw error;}
    const sha256=digest.digest('hex');
    if(buffer||bytes!==object.size||sha256!==object.customMetadata.sha256)return refuse('history-export-object-invalid');
    const receipt={format:'history-jsonl-v1' as const,day,...historyDayWindow(day),key,bytes,sha256,rows};
    const stored=this.meta<HistoryExportReceipt>('export-receipt:'+day);
    if(stored&&JSON.stringify(stored)!==JSON.stringify(receipt))return refuse('history-export-object-conflict');
    return receipt;
  }
}
