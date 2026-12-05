import type { CatalogueChunk, CatalogueEntry, CatalogueManifest } from '../../shared/city/types';
import { emptyCatalogue } from '../../shared/city/types';
import type { Env } from '../env';
import { SITE } from '../../shared/site';
import { contentHash, normalizeReference, splitCatalogue } from './normalize';
import { heritageCatalogue } from './heritage';
import { REFERENCE_SOURCES, type ReferenceSource } from './sources';
import { buildSchedule } from './schedules';
import { loadTransitRelease, overlayTransitRelease, type TransitReleaseState } from './transit-release';
import { TRANSIT_RELEASE_SOURCE_ID } from '../../shared/transit-release';
export const CITY_PREFIX = 'city/v1/';
export const MANIFEST_KEY = CITY_PREFIX + 'manifest.json';
export const catalogueFetch: typeof fetch = (input, init) => fetch(input, { ...init,
  headers: { 'User-Agent': SITE.userAgent, ...init?.headers },
  signal: AbortSignal.timeout(60_000) });
export function emptyManifest(now = Date.now()): CatalogueManifest {
  return { schema: 1, version: 'empty', generatedAt: new Date(now).toISOString(),
    sources: REFERENCE_SOURCES.map(s => ({ id: s.id, name: s.name, url: s.catalogue, licence: s.licence, kind: s.kind, status: 'down', count: 0, chunks: [] })) };
}
/** A refreshed source reads stale three days after its last fetch. Not ZET's
 *  timetable: CatalogueDO no longer refreshes it (transit-release.ts
 *  refreshableSources), so its fetch age says nothing and its departure window
 *  says everything (departuresFrom is down past validUntil). Aging it would
 *  also be written back by CatalogueDO's next refresh of any other source and
 *  change release 0, the entry a revert of the first release must find again. */
export function ageManifest(data:CatalogueManifest,now=Date.now()):CatalogueManifest {
  return {...data,sources:data.sources.map(source=>{
    if(source.id===TRANSIT_RELEASE_SOURCE_ID)return source;
    const age=now-Date.parse(source.fetchedAt??data.generatedAt);
    return source.status==='live'&&(!Number.isFinite(age)||age>3*86_400_000)?{...source,status:'stale' as const}:source;
  })};
}
/** The catalogue as CatalogueDO keeps it (R2, else the bundled bootstrap): what
 *  the importer reads and writes back. Never carries the transit release overlay. */
export async function readStoredManifest(env: Env): Promise<CatalogueManifest> {
  const r = await env.MAPS?.get(MANIFEST_KEY);
  if (r) return ageManifest(await r.json<CatalogueManifest>());
  // Build-time verified bootstrap: local development and the first production
  // boot work before the background importer has promoted its first version.
  const fallback = await env.ASSETS.fetch(new Request('https://catalogue.internal/data/city/manifest.json')).catch(() => null);
  if (fallback?.ok) {
    const data = await fallback.json() as CatalogueManifest;
    if (data.schema === 1 && Array.isArray(data.sources)) return ageManifest(data);
  }
  return emptyManifest();
}
/** The catalogue the public routes serve: the stored one with the deployed
 *  transit release laid over its ZET entry (worker/city/transit-release.ts),
 *  under a composite version. With no release deployed (legacy mode, release 0)
 *  this is readStoredManifest exactly as before. */
export async function readManifest(env: Env, release?: TransitReleaseState, nowMs = Date.now()): Promise<CatalogueManifest> {
  const [stored, state] = await Promise.all([readStoredManifest(env), release ?? loadTransitRelease(env)]);
  return overlayTransitRelease(stored, state, nowMs);
}
type ImportedChunk = { body: string; hash: string; part?: string };
async function finishImport(source: ReferenceSource, chunk: CatalogueChunk, chunks: ImportedChunk[], etag?: string, lastModified?: string): Promise<{ chunks: ImportedChunk[]; entry: CatalogueEntry }> {
  for (const piece of splitCatalogue(chunk)) {
    const body = JSON.stringify(piece);
    chunks.push({ body, hash: await contentHash(body) });
  }
  return { chunks, entry: { ...chunk.source, kind: source.kind,etag,lastModified,
    chunks: chunks.map(c => ({ hash: c.hash, bytes: new TextEncoder().encode(c.body).length, ...(c.part ? { part: c.part } : {}) })) } };
}
/** One GTFS archive to content-addressed departure shards and their catalogue
 *  entry: what importReference does for a downloaded timetable, and what
 *  scripts/build-transit-release.mjs does (through esbuild) for a release, which
 *  stamps every shard with its `releaseId`. */
export async function importSchedule(source: ReferenceSource, bytes: Uint8Array, now: number, options: { updatedAt?: string; releaseId?: string; etag?: string; lastModified?: string } = {}): Promise<{ chunks: ImportedChunk[]; entry: CatalogueEntry }> {
  const schedule = await buildSchedule(bytes, source.id === 'zet-schedule' ? 'zet' : 'hz', now);
  const chunks: ImportedChunk[] = [];
  const stopCount=schedule.parts.reduce((n,p)=>n+Object.keys(p.stops).length,0);
  for (let i = 0; i < schedule.parts.length; i++) {
    const part = options.releaseId ? { ...schedule.parts[i], releaseId: options.releaseId } : schedule.parts[i];
    const body = JSON.stringify(part);
    chunks.push({ body, hash: await contentHash(body), part: String(i).padStart(2, '0') });
    // A serialized shard no longer needs its object graph. Do not retain
    // both the entire decoded timetable and every output string.
    schedule.parts[i].stops={};
  }
  const chunk: CatalogueChunk = { schema: 1, data: { ...emptyCatalogue(), places: schedule.places },
    source: { id: source.id, name: source.name, url: source.catalogue, licence: source.licence, count: stopCount,
      status: 'live', fetchedAt: new Date(now).toISOString(), updatedAt: options.updatedAt } };
  return finishImport(source, chunk, chunks, options.etag, options.lastModified);
}
export async function importReference(source: ReferenceSource, now: number, fetcher = catalogueFetch, previous?:CatalogueEntry): Promise<{ chunks: ImportedChunk[]; entry: CatalogueEntry }> {
  const time = new Date(now).toISOString();
  let chunk: CatalogueChunk;
  let etag:string|undefined,lastModified:string|undefined;
  const conditional = async () => {
    const headers:Record<string,string>={};
    // Timetables are rebuilt as the rolling horizon advances even when the
    // upstream archive is unchanged. Reference inventories can reuse 304s.
    if(source.format!=='gtfs'){
      if(previous?.etag)headers['If-None-Match']=previous.etag;
      else if(previous?.lastModified)headers['If-Modified-Since']=previous.lastModified;
    }
    const r=await fetcher(source.url,{headers});
    etag=r.headers.get('etag')??previous?.etag;
    lastModified=r.headers.get('last-modified')??previous?.lastModified;
    return r;
  };
  if (source.format === 'gtfs') {
    const response = await conditional();
    if (!response.ok) throw new Error('gtfs-http-' + response.status);
    const bytes = new Uint8Array(await response.arrayBuffer());
    return importSchedule(source, bytes, now, { updatedAt: response.headers.get('last-modified') ?? undefined, etag, lastModified });
  } else if (source.format === 'heritage') chunk = await heritageCatalogue(source, fetcher, time);
  else {
    const response = await conditional();
    if(response.status===304&&previous)return {chunks:[],entry:{...previous,status:previous.limited&&previous.status==='stale'?'stale':'live',fetchedAt:time}};
    if (!response.ok) throw new Error('catalogue-http-' + response.status);
    chunk = normalizeReference(source, await response.text(), time, response.headers.get('last-modified') ?? undefined);
  }
  return finishImport(source, chunk, [], etag, lastModified);
}
