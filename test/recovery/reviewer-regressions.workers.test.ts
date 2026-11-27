import { env, SELF, runInDurableObject } from 'cloudflare:test';
import { expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import type { Env } from '../../worker/env';
import { TwinDO, twinStub } from '../../worker/do/twin-do';
import { recoveryName } from '../../worker/recovery/access';
const e = env as unknown as Env, base = '/api/admin/recovery/snapshots';
async function call(path: string, method = 'GET', id?: string, body?: unknown) {
 return SELF.fetch('https://vidikovac.test' + path, { method, headers: { 'x-e2e-admin-bypass': String(e.E2E_ADMIN_BYPASS), 'content-type': 'application/json', ...(id ? { 'idempotency-key': id } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
}
async function exported(id: string): Promise<any> {
 expect((await call(base, 'POST', id)).status).toBe(202);
 for (let i=0;i<300;i++) { const r=await call(base+'/'+id+'/step','POST'); const b=await r.json() as any; expect(r.status,JSON.stringify(b)).toBe(200); if(b.exported)return b; }
 throw new Error('export timeout');
}
async function verify(id: string, receipt: any): Promise<any> {
 for(let i=0;i<300;i++){ const r=await call(base+'/'+id+'/verify','POST',undefined,{receipt});const b=await r.json() as any;expect(r.status,JSON.stringify(b)).toBe(200);if(b.verified)return b;}
 throw new Error('verify timeout');
}
it('recovery cold construction during a fragmented state import must not inject bootstrap rows',async()=>{
 await runInDurableObject(twinStub(e),(_instance: TwinDO,state)=>{
  state.storage.sql.exec('INSERT INTO state VALUES (700,699,NULL,?)',JSON.stringify({payload:'"'.repeat(650000)}));
  state.storage.sql.exec("UPDATE meta SET value='2' WHERE key='index_schema_version'");
  state.storage.sql.exec("INSERT INTO patterns VALUES (0,'11',0,'shape','Dubec','[]','[]','[]')");
 });
 const id=crypto.randomUUID(); const snapshot=await exported(id);
 const first=await call(base+'/'+id+'/verify','POST',undefined,{receipt:snapshot.receipt});expect(first.status).toBe(200);
 const ns=e.TWIN_DO as DurableObjectNamespace<TwinDO>;const target=ns.get(ns.idFromName(recoveryName('twin',id)));
 await runInDurableObject(target,(_instance: TwinDO,state)=>{
  expect(state.storage.sql.exec<{n:number}>("SELECT count(*) AS n FROM meta WHERE key='index_schema_version'").one().n).toBe(0);
  new TwinDO(state,e); // Execute the real cold-constructor path on the persisted imported state.
 });
 const result=await verify(id,snapshot.receipt);expect(result.verified).toBe(true);
 await runInDurableObject(target,(_instance: TwinDO,state)=>expect(state.storage.sql.exec<{idx:number}>('SELECT idx FROM patterns WHERE idx=0').one().idx).toBe(0));
},120000);
it('GET must not certify a source receipt different from the imported manifest root',async()=>{
 const id=crypto.randomUUID();const snapshot=await exported(id);const key='private/recovery/snapshots/'+id+'/twin/manifest.json';
 const original=await e.RECORDINGS!.get(key);const changed=(await original!.text())+' ';await e.RECORDINGS!.put(key,changed);
 const externalReceipt=structuredClone(snapshot.receipt);externalReceipt.roots.twin=createHash('sha256').update(changed).digest('hex');
 const checked=await verify(id,externalReceipt);expect(checked.verified).toBe(true);
 const status=await (await call(base+'/'+id)).json() as any;
 expect(status.receipt.roots.twin).toBe(snapshot.receipt.roots.twin);
 expect(status.imports.twin.value.manifestHash).toBe(externalReceipt.roots.twin);
 expect(status.verified).toBe(false);
},120000);
