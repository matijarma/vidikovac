// Operator-only, fixed month/day operations; reached after the existing Access gate.
import type { Env } from '../env';
import { json } from '../http';
import { logError } from '../log';
import { historyStub } from '../do/history-do';
import { historyDayWindow, validHistoryMonth } from '../twin/history-export';
const STATUS = '/api/admin/history/status', EXPORT = '/api/admin/history/export';
const HEADERS = { 'cache-control': 'private, no-store', 'x-robots-tag': 'noindex', 'x-content-type-options': 'nosniff' };
export async function handleAuthorizedHistoryMaintenance(request: Request, env: Env, url: URL): Promise<Response | null> {
  if (url.pathname !== STATUS && url.pathname !== EXPORT) return null;
  const read = url.pathname === STATUS, method = read ? 'GET' : 'POST';
  if (request.method !== method) return json({error:'method-not-allowed'},405,{...HEADERS,allow:method});
  if (!read && request.headers.has('origin') && request.headers.get('origin') !== url.origin)
    return json({error:'cross-origin-maintenance'},403,HEADERS);
  const key = read ? 'month' : 'day', entries = [...url.searchParams];
  if (entries.length !== 1 || entries[0][0] !== key) return json({error:'history-invalid-query'},400,HEADERS);
  const value = entries[0][1];
  try { if (read ? !validHistoryMonth(value) : !historyDayWindow(value)) throw new Error('invalid'); }
  catch { return json({error:read?'history-invalid-month':'history-invalid-day'},400,HEADERS); }
  if (!env.HISTORY_DO) return json({error:'history-binding-unavailable'},503,{...HEADERS,'retry-after':'30'});
  try {
    if (read) {
      const result = await historyStub(env,value).maintenanceStatus(value);
      return result.ok ? json(result.value,200,HEADERS) : json({error:result.error},409,HEADERS);
    }
    const result = await historyStub(env,value.slice(0,7)).maintenanceExport(value);
    if (!result.ok) return json({error:result.error},result.error==='history-recordings-unavailable'?503:409,HEADERS);
    return json(result.value,result.value.state==='complete'?200:202,{...HEADERS,...(result.value.state==='pending'?{'retry-after':'1'}:{})});
  } catch (error) {
    logError('history-maintenance-failed',error);
    return json({error:'history-maintenance-unavailable'},503,{...HEADERS,'retry-after':'30'});
  }
}
