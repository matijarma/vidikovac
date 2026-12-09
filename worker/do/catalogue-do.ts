import { DurableObject } from 'cloudflare:workers';
import type { Env } from '../env';
import { producersEnabled } from '../launch-state';
import { CITY_PREFIX, importReference, MANIFEST_KEY, readStoredManifest } from '../city/catalogue';
import { contentHash } from '../city/normalize';
import type {ReferenceSource} from '../city/sources';
import { loadRetainedReleases, loadTransitRelease, protectedReleaseHashes, refreshableSources, transitIdentityOf, type TransitIdentity, type TransitReleaseState } from '../city/transit-release';
import type {CatalogueEntry} from '../../shared/city/types';
import { staticWatchDeps, watchStaticFeed, type StaticWatchDeps } from '../feed/static-watch';
import { logError } from '../log';

/** Test seam for the static-feed watch: a stand-in for its HEAD. Under APP_ENV=test the watch runs only with one. */
let staticWatchHead: StaticWatchDeps['head'] | null = null;
export function setStaticWatchHeadForTest(head: StaticWatchDeps['head'] | null): void {
  staticWatchHead = head;
}
export class CatalogueDO extends DurableObject<Env> {
  private running = false;
  runtimeIdentity(): { apiVersion: 1; deploymentId: string | null } {
    return { apiVersion: 1, deploymentId: this.env.CF_VERSION_METADATA?.id ?? null };
  }
  /** The transit release this object's own deployment serves (its ASSETS), for
   *  the readiness contract: during a deferred update it names the old one. */
  async transitIdentity(): Promise<TransitIdentity> {
    return transitIdentityOf(this.env.CF_VERSION_METADATA?.id ?? null, await this.transitRelease());
  }
  private importSource(source:ReferenceSource,now:number,previous?:CatalogueEntry){
    return importReference(source,now,undefined,previous);
  }
  /** The deployed transit release (a seam, as importSource is, for the tests). */
  private transitRelease():Promise<TransitReleaseState>{
    return loadTransitRelease(this.env);
  }
  async ensureRunning(): Promise<void> {
    if (!producersEnabled(this.env)) return;
    if (await this.ctx.storage.getAlarm() === null) await this.ctx.storage.setAlarm(Date.now() + 1000);
    await this.watchStatic().catch((error) => logError('static_watch_failed', error));
  }
  /** Once an hour (its clock in a meta row): has ZET published a static GTFS newer than our artefacts? */
  async watchStatic(): Promise<void> {
    if (!producersEnabled(this.env)) return;
    if (this.env.APP_ENV === 'test' && !staticWatchHead) return;
    const deps = staticWatchDeps(this.env, this.ctx.storage, this.ctx);
    await watchStaticFeed(staticWatchHead ? { ...deps, head: staticWatchHead } : deps);
  }
  async alarm(): Promise<void> {
    // Before try/finally: a bootstrap alarm must not re-arm itself.
    if (!producersEnabled(this.env) || this.running) return;
    this.running = true;
    let nextAlarm=Date.now()+60_000;
    try {
      if (!this.env.MAPS) return;
      const now = Date.now();
      const attempts = await this.ctx.storage.get<Record<string, number>>('attempts') ?? {};
      // ZET's timetable is never refreshed here: it is the deployed transit
      // release's, cut with the network and trips from one archive, or with no
      // release deployed the stored entry (release 0), left as it is.
      const release = await this.transitRelease();
      const sources = refreshableSources();
      const source = sources.find(s => now - (attempts[s.id] ?? 0) >= 86_400_000);
      if (!source) {
        nextAlarm=Math.max(now+60_000,Math.min(...sources.map(s=>(attempts[s.id]??now)+86_400_000)));
        return;
      }
      const manifest = await readStoredManifest(this.env);
      attempts[source.id] = now;
      await this.ctx.storage.put('attempts', attempts);
      const index = manifest.sources.findIndex(s => s.id === source.id);
      try {
        const imported = await this.importSource(source, now,index>=0?manifest.sources[index]:undefined);
        for (const chunk of imported.chunks) await this.env.MAPS.put(`${CITY_PREFIX}chunks/${chunk.hash}.json`, chunk.body,
          { httpMetadata: { contentType: 'application/json', cacheControl: 'public, max-age=31536000, immutable' } });
        if (index < 0) manifest.sources.push(imported.entry);
        else {
          const old=manifest.sources[index];
          // Do not replace a good located heritage snapshot by a partially
          // failed geographic fetch. Keep the last complete snapshot visible.
          if(imported.entry.status==='stale'&&old.status==='live'&&old.chunks.length)manifest.sources[index]={...old,status:'stale'};
          else manifest.sources[index] = imported.entry;
          const retired=await this.ctx.storage.get<{at:number;hash:string}[]>('retired')??[];
          const nextHashes=new Set(manifest.sources[index].chunks.map(c=>c.hash));
          retired.push(...old.chunks.filter(c=>!nextHashes.has(c.hash)).map(c=>({at:now,hash:c.hash})));
          await this.ctx.storage.put('retired',retired);
        }
      } catch {
        if (index >= 0) manifest.sources[index] = { ...manifest.sources[index],
          status: manifest.sources[index].chunks.length ? 'stale' : 'down' };
        // Failed sources retry hourly; a failure never blocks every other source.
        attempts[source.id] = now - 23 * 3_600_000;
        await this.ctx.storage.put('attempts', attempts);
      }
      manifest.generatedAt = new Date(now).toISOString();
      manifest.version = await contentHash(JSON.stringify(manifest.sources));
      await this.env.MAPS.put(MANIFEST_KEY, JSON.stringify(manifest), { httpMetadata: { contentType: 'application/json' } });
      // Never collect a chunk of the deployed release or of a release the
      // publisher retains (transit/releases/retained.json). A release that
      // cannot be read, an unreadable registry, or no registry under a release
      // cannot say which chunks are kept: delete nothing until they can.
      // Ingestion above is unaffected.
      const kept=protectedReleaseHashes(release,await loadRetainedReleases(this.env));
      if (!kept) return;
      const retired=await this.ctx.storage.get<{at:number;hash:string}[]>('retired')??[];
      const active=new Set([...manifest.sources.flatMap(s=>s.chunks.map(c=>c.hash)),...kept]);
      const expired=retired.filter(r=>now-r.at>7*86_400_000&&!active.has(r.hash)).slice(0,100);
      for(const r of expired)await this.env.MAPS.delete(`${CITY_PREFIX}chunks/${r.hash}.json`);
      const removed=new Set(expired.map(r=>r.hash));
      await this.ctx.storage.put('retired',retired.filter(r=>!removed.has(r.hash)));
    } finally {
      this.running = false;
      await this.ctx.storage.setAlarm(Math.max(Date.now()+1000,nextAlarm));
    }
  }
}
export function catalogueStub(env: Env): DurableObjectStub<CatalogueDO> | null {
  const ns = env.CATALOGUE_DO as DurableObjectNamespace<CatalogueDO> | undefined;
  return ns ? ns.get(ns.idFromName('city-catalogue-v1')) : null;
}
