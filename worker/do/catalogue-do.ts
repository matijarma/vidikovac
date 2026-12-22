import { DurableObject } from 'cloudflare:workers';
import type { Env } from '../env';
import { producersEnabled } from '../launch-state';
import { CITY_PREFIX, importReference, MANIFEST_KEY, readStoredManifest } from '../city/catalogue';
import { contentHash } from '../city/normalize';
import type {ReferenceSource} from '../city/sources';
import { loadRetainedReleases, loadTransitRelease, protectedReleaseHashes, refreshableSources, transitIdentityOf, type TransitIdentity, type TransitReleaseState } from '../city/transit-release';
import type {CatalogueEntry} from '../../shared/city/types';
import { staticWatchDeps, watchStaticFeed, type StaticWatchDeps } from '../feed/static-watch';
import { askForBuild, decide, EMPTY_STATE, MIN_TRIPS, type KeeperState, type KeeperView } from '../city/release-keeper';
import { decideAlerts, GREETING, mailError, markSent, NO_ALERTS, type AlertState, type SourceState } from '../city/alerts';
import { cleanReleases, departuresStored, readBuilds } from '../city/release-store';
import { dayKey } from '../../shared/city/events';
import { CONFIRMED_KEY, REJECTED_KEY } from '../../shared/transit-builds';
import type { CollectorHealth } from '../../shared/collector-health';
import { zagrebHour } from '../open/time';
import type { StorageSight } from '../city/storage-guard';
import { guardStorage } from '../city/storage-sweep';
import { isStorageLimit } from '../storage-limit';
import { nowFacts, nowIsDue, putNow, renewals } from '../stats/publish-now';
import { feedStub } from './feed-do';
import { twinStub } from './twin-do';
import { logError, logInfo } from '../log';

const KEEPER_KEY = 'release-keeper', ALERTS_KEY = 'alerts';
/** What was said to whom, in R2: it must be known on the very day the databases are refused. */
export const ALERTS_OBJECT = 'private/alerts/state.json';
const ALERTS_FROM = { email: 'kajima@924732.xyz', name: 'Kaj ima?' };
const HOUR_MS = 3_600_000, DAY_MS = 24 * HOUR_MS;
/** Test seam for the timetable keeper: what stands in for the outside. Under APP_ENV=test it runs only with one. */
export interface KeeperSeam { now(): number; trips(): Promise<{ total: number; unknown: number } | null>; ask(): Promise<string | null> }
let keeperSeam: KeeperSeam | null = null;
export function setKeeperSeamForTest(seam: KeeperSeam | null): void { keeperSeam = seam; }

/** Test seam for the alerts, likewise. */
export interface AlertSeam { now(): number; to: string; live(): Promise<{ ageSeconds: number | null; trips: number } | null>; sources(): Promise<SourceState[]>; send(mail: { subject: string; text: string }): Promise<void>; storage?(): Promise<StorageSight> }
let alertSeam: AlertSeam | null = null;
export function setAlertSeamForTest(seam: AlertSeam | null): void { alertSeam = seam; }

/** Test seam for the static-feed watch: a stand-in for its HEAD. Under APP_ENV=test the watch runs only with one. */
let staticWatchHead: StaticWatchDeps['head'] | null = null;
export function setStaticWatchHeadForTest(head: StaticWatchDeps['head'] | null): void {
  staticWatchHead = head;
}
export class CatalogueDO extends DurableObject<Env> {
  private running = false;
  private probed = false;
  /** What the alerts' hourly look at the sources found; the statistics page's state is made of the same look. */
  private sourcesRead: { at: number; sources: SourceState[] } | null = null;
  private health: { at: number; read: Promise<CollectorHealth> } | null = null;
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
    let refused = false;
    const step = async (failed: string, work: () => Promise<void>) => {
      try { await work(); } catch (error) {
        refused ||= isStorageLimit(error);
        logError(failed, error);
      }
    };
    await step('storage_probe_failed', async () => this.probeStorage());
    await step('catalogue_alarm_failed', async () => { if (await this.ctx.storage.getAlarm() === null) await this.ctx.storage.setAlarm(Date.now() + 1000); });
    await step('static_watch_failed', () => this.watchStatic());
    await step('release_keeper_failed', () => this.keepRelease());
    await step('alerts_failed', () => this.sendAlerts(refused));
    await step('stats_now_failed', () => this.publishNow(refused));
  }
  /** One row through SQL, which no cache answers: this object's own values come from memory for hours, so nothing else
   *  here would notice that Cloudflare refuses the databases (seen in the logs of 22 December 2026). */
  private probeStorage(): void {
    const { sql } = this.ctx.storage;
    if (!this.probed) sql.exec('CREATE TABLE IF NOT EXISTS probe (id INTEGER PRIMARY KEY)').toArray();
    if (!sql.exec('SELECT id FROM probe').toArray().length) sql.exec('INSERT INTO probe (id) VALUES (1)').toArray();
    this.probed = true;
  }
  private async keeperState(): Promise<KeeperState> {
    return { ...EMPTY_STATE, ...await this.ctx.storage.get<KeeperState>(KEEPER_KEY) };
  }
  /** Every ten minutes: is the live timetable the right one, and does it work? (worker/city/release-keeper.ts) */
  async keepRelease(): Promise<void> {
    const bucket = this.env.MAPS;
    if (!producersEnabled(this.env) || !bucket || (this.env.APP_ENV === 'test' && !keeperSeam)) return;
    const now = keeperSeam?.now() ?? Date.now(), before = await this.keeperState();
    const release = await this.transitRelease();
    // An asset fetch that failed says nothing; the next look will.
    if (release.mode === 'invalid' && release.transient) return;
    const live = release.mode === 'release' ? release.release : null;
    const [builds, trips] = await Promise.all([
      readBuilds(bucket),
      keeperSeam ? keeperSeam.trips() : this.liveTrips(),
    ]);
    // A new release is looked at every time, one that is known to work once an hour.
    const lookAtFiles = live !== null && (builds.confirmed?.releaseId !== live.releaseId || now - before.filesAt >= HOUR_MS);
    const stored = lookAtFiles ? await departuresStored(bucket, live) : null;
    const { state, build, confirm, reject } = decide(before, { now, today: dayKey(now), live, ...builds, trips, departuresStored: stored });
    if (stored !== null) state.filesAt = now;
    state.checkedAt = now;
    // Remembered before anything is asked for, so a look cut short never asks twice.
    await this.ctx.storage.put(KEEPER_KEY, state);
    const json = { httpMetadata: { contentType: 'application/json' } };
    if (confirm) {
      await bucket.put(CONFIRMED_KEY, JSON.stringify(confirm, null, 1) + '\n', json);
      logInfo('release_confirmed', { releaseId: confirm.releaseId });
    }
    if (reject) {
      await bucket.put(REJECTED_KEY, JSON.stringify({ schema: 1, sources: [...builds.rejected, reject].slice(-20) }, null, 1) + '\n', json);
      logInfo('release_rejected', { releaseId: reject.releaseId, reason: reject.reason });
    }
    if (build) {
      const problem = await (keeperSeam ? keeperSeam.ask() : askForBuild(this.env.RELEASE_DEPLOY_HOOK));
      logInfo('release_build_asked', { reason: build, problem: problem ?? undefined });
      state.hookError = problem;
      if (problem !== null) state.pending = null;
      await this.ctx.storage.put(KEEPER_KEY, state);
    }
    if (live !== null && state.pending === null && now - state.cleanedAt >= DAY_MS) {
      const manifest = await readStoredManifest(this.env);
      const gone = await cleanReleases(bucket, now, [live.releaseId, (confirm ?? builds.confirmed)?.releaseId, builds.build?.release?.releaseId],
        new Set(manifest.sources.flatMap((s) => s.chunks.map((c) => c.hash))));
      if (gone.length) logInfo('releases_cleaned', { releases: gone.join(' ') });
      await this.ctx.storage.put(KEEPER_KEY, { ...state, cleanedAt: now });
    }
  }
  /** One request to the twin serves the keeper and the alerts of the same look. */
  private twinHealth(): Promise<CollectorHealth> {
    if (!this.health || Date.now() - this.health.at > 60_000) this.health = { at: Date.now(), read: twinStub(this.env).health() };
    return this.health.read;
  }
  /** The trips on the road and how many of them the live timetable lacks; null while the live data is not current. */
  private async liveTrips(): Promise<{ total: number; unknown: number } | null> {
    try {
      const health = await this.twinHealth();
      return health.acceptedDataAgeSeconds !== null && health.acceptedDataAgeSeconds < 180 ? { total: health.tripCount, unknown: health.unknownTripCount } : null;
    } catch { return null; }
  }
  private async alertState(): Promise<AlertState> {
    const kept = await this.env.RECORDINGS!.get(ALERTS_OBJECT);
    if (!kept) return { ...NO_ALERTS, ...await this.ctx.storage.get<AlertState>(ALERTS_KEY) }; // where it was until 22 December 2026
    return { ...NO_ALERTS, ...await kept.json<AlertState>().catch(() => null) };
  }
  private async keepAlertState(state: AlertState): Promise<void> {
    await this.env.RECORDINGS!.put(ALERTS_OBJECT, JSON.stringify(state), { httpMetadata: { contentType: 'application/json' } });
  }
  /** Writes to the person who runs the app when something needs them (worker/city/alerts.ts). */
  async sendAlerts(dayLimit = false): Promise<void> {
    const seam = alertSeam, { EMAIL: email, ALERT_EMAIL_TO: to, MAPS: maps, RECORDINGS: recordings } = this.env;
    if (!producersEnabled(this.env) || !maps || !recordings || (this.env.APP_ENV === 'test' && !seam) || (!seam && (!email || !to))) return;
    const send = seam?.send ?? (async (mail: { subject: string; text: string }) => { await email!.send({ to: to!, from: ALERTS_FROM, subject: mail.subject, text: mail.text }); });
    const now = seam?.now() ?? Date.now();
    let state = await this.alertState();
    const before = JSON.stringify(state);
    const address = await contentHash(seam?.to ?? to!);
    if (state.greeted !== address) {
      try { await send(GREETING); } catch (error) {
        await this.keepAlertState({ ...state, failure: { at: now, error: mailError(error) } });
        throw new Error(mailError(error));
      }
      state = { ...state, greeted: address, lastSentAt: now, failure: null };
      await this.keepAlertState(state);
      logInfo('alerts_on');
    }
    const keeper = await this.keeperState().catch(() => null), release = await this.transitRelease();
    const live = await (seam ? seam.live() : this.twinHealth().then((h) => ({ ageSeconds: h.acceptedDataAgeSeconds, trips: h.tripCount }))).catch(() => null);
    // The sources once an hour: each is read from its own server when its copy has aged.
    const askSources = now - state.sourcesAt >= HOUR_MS - 60_000;
    const sources = askSources ? await (seam ? seam.sources() : feedStub(this.env).sourceStates()).catch(() => null) : null;
    if (sources) this.sourcesRead = { at: now, sources };
    const askStorage = now - state.storageAt >= DAY_MS;
    const storage = askStorage ? await (seam?.storage ? seam.storage() : guardStorage(maps, recordings)).catch((error) => { logError('storage_guard_failed', error); return null; }) : null;
    if (storage) logInfo('storage_measured', { bytes: storage.bytes, removed: storage.removed });
    const decided = decideAlerts(state, { now, hour: zagrebHour(new Date(now)),
      validUntil: release.mode === 'release' ? Date.parse(release.release.departures.validUntil) : release.mode === 'invalid' && !release.transient ? now : null,
      unmatchedSince: keeper === null ? null : keeper.unmatchedSince ?? (live && live.ageSeconds !== null && live.ageSeconds < 180 && live.trips >= MIN_TRIPS ? false : null),
      liveAgeSeconds: live?.ageSeconds ?? null, sources, dayLimit, storage });
    state = { ...decided.state, ...(askSources ? { sourcesAt: now } : {}), ...(storage ? { storageAt: now, storedBytes: storage.bytes } : {}) };
    for (const mail of decided.mails) {
      try {
        await send(mail);
        state = markSent(state, mail, now);
        logInfo('alert_sent', { problem: mail.problem, over: mail.over });
      } catch (error) {
        state = { ...state, failure: { at: now, error: mailError(error) } };
        logError('alert_not_sent', mailError(error));
      }
    }
    if (JSON.stringify(state) !== before) await this.keepAlertState(state);
  }
  /** Once an hour, the state the statistics page shows. Its age is the file's own, so it also goes out when the databases are refused. */
  async publishNow(dayLimit = false): Promise<void> {
    const bucket = this.env.MAPS, seam = alertSeam, now = seam?.now() ?? Date.now();
    if (!producersEnabled(this.env) || !bucket || (this.env.APP_ENV === 'test' && !seam) || !await nowIsDue(bucket, now)) return;
    const read = this.sourcesRead && now - this.sourcesRead.at < 2 * HOUR_MS ? this.sourcesRead.sources
      : await (seam ? seam.sources() : feedStub(this.env).sourceStates());
    const alerts = this.env.RECORDINGS ? await this.alertState().catch(() => null) : null, trips = await (seam ? null : this.liveTrips());
    const health = await (seam ? seam.live().then((l) => l?.ageSeconds ?? null) : this.twinHealth().then((h) => h.acceptedDataAgeSeconds)).catch(() => null);
    await putNow(bucket, nowFacts(now, await this.transitRelease(), read ?? [], { renewals: await renewals(bucket).catch(() => []), checks: {
      liveAge: health, trips, stored: alerts?.storedBytes ?? null, dayLimit,
      problems: Object.entries(alerts?.since ?? {}).map(([id, since]) => ({ id, since: new Date(since).toISOString() })), wroteAt: alerts?.lastSentAt ? new Date(alerts.lastSentAt).toISOString() : null } }));
  }
  /** What the keeper knows, for the readiness contract and the alerts. */
  async keeperView(): Promise<KeeperView> {
    const state = await this.keeperState(), release = await this.transitRelease(), alerts = this.env.RECORDINGS ? await this.alertState().catch(() => null) : null;
    const live = release.mode === 'release' ? release.release : null;
    const builds = this.env.MAPS ? await readBuilds(this.env.MAPS) : { build: null, confirmed: null, rejected: [] };
    return { checkedAtMs: state.checkedAt, live: live && { releaseId: live.releaseId, feedVersion: live.feedVersion, validUntil: live.departures.validUntil },
      confirmedReleaseId: builds.confirmed?.releaseId ?? null, build: builds.build, pending: state.pending,
      buildsToday: state.asked.filter((at) => Date.now() - at < DAY_MS).length, hookError: state.hookError,
      alerts: { on: Boolean(this.env.EMAIL && this.env.ALERT_EMAIL_TO), lastSentAt: alerts?.lastSentAt ?? null, failure: alerts?.failure ?? null } };
  }
  /** Once an hour (its clock in a meta row): has ZET published a static GTFS newer than our artefacts? */
  async watchStatic(): Promise<void> {
    if (!producersEnabled(this.env)) return;
    if (this.env.APP_ENV === 'test' && !staticWatchHead) return;
    const deps: StaticWatchDeps = { ...staticWatchDeps(this.env, this.ctx.storage, this.ctx),
      seen: async (archiveModified) => { await this.ctx.storage.put(KEEPER_KEY, { ...await this.keeperState(), archiveModified }); } };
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
