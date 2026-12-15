// A second projection of the existing integrator, not a second engine.
// The schema renderer is dynamically imported only when its slot is requested.
import type { XY } from '../../../shared/motion/geo';
import { loadNetwork, type GraphNetwork, type Network } from '../../../shared/motion/network';
import '../../../shared/kiosk/external-text';
import { vetExternal } from '../../../shared/kiosk/external-text-boundary';
import { createSchemaPlacer, decodeSchema, pointAt, type Schema, type SchemaPlacement, type SchemaStop } from '../../../shared/motion/schema';
import { createDefaultI18n } from '../i18n/create-default-i18n';
import {
  pointsToFixes, projectVehicleInfo,
  type CityMapHandle, type CityMapOptions, type FitPadding, type MapSelection, type MapStatus,
} from '../map/city-map';
import { DENSITY, tone } from '../ui/canvas';
import { MAP_PRESENTATIONS } from '../map/presentation';
import { escapeHtml } from '../ui/dom/escape';
import { createPanZoom, MAX_ZOOM_FROM_FIT, type PanZoom, type PanZoomViewport } from '../ui/pan-zoom';
import { createIntegrator, type Drawn, type Fix, type Model } from './integrator';
import { createReloadBudget } from './network-reload';
import { createLoop } from './loop';
import { createSchemaChooser, type SchemaChoice } from './schema-chooser';
import { describeVehicle } from './vehicle-card';
import { mountSceneAccessibility, sceneMarkup, type Scene, type SceneAccessibility } from './schematic-view';
import {
  PREVIEW_LABEL_SCALE, PREVIEW_LABEL_MIN_PX, LABEL_MIN_PX_PER_UNIT, paintSchemaVehicles, paintSchema,
  schemaHitCandidates, schemaInFrame, schemaVehicleMarks,
  type SchemaVehicleMark, type SchemaLayout, type SchemaMarkViewport, type SchemaTones,
} from './schema-paint';
import './schematic.css';
import './schema.css';

export interface SchemaFrame {
  drawn: readonly Drawn[];
  marks: readonly SchemaVehicleMark[];
  viewport: PanZoomViewport;
  labels: boolean;
}
export interface SchemaMapDeps {
  now?: () => number;
  raf?: (callback: (t: number) => void) => number;
  cancel?: (handle: number) => void;
  loadSchema?: (signal: AbortSignal) => Promise<unknown>;
  onFrame?: (frame: SchemaFrame) => void;
  documentRef?: Document;
}

// Match the city map's 40px breathing room, in addition to the host's
// measured sheet/rail coverage. The controller clamps excessive padding.
const FIT_MARGIN = 40;
const STOP_HIT_PX = 14;
/** A crowded tap takes the same doubling step as a double tap. */
const CROWDED_ZOOM_STEP = 2;
let cachedArtwork: unknown;
async function loadArtwork(signal: AbortSignal): Promise<unknown> {
  if (cachedArtwork) return cachedArtwork;
  // Artwork can change without a new GTFS feed version. Ask past the worker's
  // stale-while-revalidate cache on first load; its offline fallback still applies.
  const response = await fetch('/data/zet-schema.json', { signal, cache: 'reload' });
  if (!response.ok) throw new Error(`Schema HTTP ${response.status}`);
  const raw: unknown = await response.json();
  decodeSchema(raw); // never memoise a malformed or obsolete payload
  cachedArtwork = raw;
  return raw;
}

export function createSchemaMap(options: CityMapOptions, deps: SchemaMapDeps = {}): CityMapHandle {
  const container = options.container, doc = deps.documentRef ?? container.ownerDocument;
  const now = deps.now ?? Date.now, interactive = options.interactive !== false;

  const i18n = createDefaultI18n(options.locale ?? 'hr');
  const abort = new AbortController();
  const element = doc.createElement('div');
  element.className = 'schema-map';
  element.dataset.interactive = String(interactive);
  element.dataset.testid = 'schema-map';
  element.style.setProperty('--schema-bottom-pad', `${Math.max(0, options.fitPadding?.bottom ?? 0)}px`);
  // The position note is the phone's: a public display prints no caveat
  // (companion brief §12 "Never"), so its schema carries no note at all.
  element.innerHTML = `${sceneMarkup(i18n, { prefix: 'schema', interactive, externalSelection: true })}${!interactive ? '' : `
    <p class="schema-note" data-testid="schema-note">${escapeHtml(i18n.t('motion.note'))}</p>`}`;
  container.appendChild(element);
  container.setAttribute('aria-label', options.ariaLabel);
  container.dataset.renderer = 'schema';
  container.dataset.mapStatus = 'loading';
  const routesCanvas = element.querySelector<HTMLCanvasElement>('[data-testid=schema-routes]')!;
  const vehicleCanvas = element.querySelector<HTMLCanvasElement>('[data-testid=schema-vehicles]')!;
  const legend = element.querySelector<HTMLElement>('[data-testid=schema-legend]')!;
  const note = element.querySelector<HTMLElement>('[data-testid=schema-note]');
  const density = DENSITY;
  let destroyed = false, paused = false, down = false;
  let status: MapStatus = 'loading';
  let net: GraphNetwork | null = null, schema: Schema | null = null, model: Model | null = null;
  const stopNames = new Map<string, string>();
  const namedStops = new Map<string, SchemaStop>();
  let placer: ReturnType<typeof createSchemaPlacer> | null = null, pan: PanZoom | null = null;
  // The graph the motion names (city-map.ts acceptNetwork): while it is not the one drawn on, nothing is.
  let expectedNetwork: string | undefined, networkBlocked = false, networkRequest: Promise<void> | null = null;
  // update() runs on search input and slot repaints too: one reload attempt per poll interval (network-reload.ts).
  const reloadBudget = createReloadBudget();
  let a11y: SceneAccessibility | null = null;
  let points = options.points ?? [];
  // The canvas, pointer and accessible list keep the same vehicle identities.
  let lastDrawn: Drawn[] = [], lastMarks: SchemaVehicleMark[] = [], signature = '', frames = 0;
  let selection: MapSelection | null = options.selection ??
    (options.selectedRoute ? { kind: 'route', id: options.selectedRoute } : options.selectedStop ? { kind: 'stop', id: options.selectedStop } : null);
  let following = options.follow ?? null, stop = options.stop ?? null, padding = options.fitPadding ?? {};
  let modes = options.modes ?? null;
  let lineFocus = options.lineFocus ?? null;
  /** The focused route the static layer was last painted for: a selected
   *  vehicle's line becomes knowable only once the model places it, and the
   *  diagram follows that the way the city map does -- one repaint on the
   *  change, never one per frame. */
  let focusedPainted: string | null = null;
  let staticContext: CanvasRenderingContext2D | null = null, vehicleContext: CanvasRenderingContext2D | null = null;
  let origin: XY = { x: 0, y: 0 };
  const sceneListeners = new Set<() => void>();
  let listMembership = '';
  let lastViewport = '';
  let pendingFit: 'city' | 'selection' | 'stop' | null = null;
  let fitRevision = 0;
  const onSelectionKey = (event: KeyboardEvent): void => {
    if (!interactive || event.key !== 'Escape' || !selection || selection.kind === 'vehicle') return;
    event.preventDefault();
    event.stopPropagation();
    select(null);
    options.onSelect?.(null);
  };
  vehicleCanvas.addEventListener('keydown', onSelectionKey);
  const trams = (): boolean => !modes || modes.has(0);
  const active = (): boolean => !destroyed && !paused && !down && status === 'ready';
  const viewport = (): PanZoomViewport => {
    const v = pan!.snapshot();
    return { ...v, x: v.x - origin.x * v.scale, y: v.y - origin.y * v.scale };
  };
  const centreOn = (p: XY, scale?: number): void => pan?.centreOn({ x: p.x - origin.x, y: p.y - origin.y }, scale);
  const toScreen = (p: XY): XY => pan!.toScreen({ x: p.x - origin.x, y: p.y - origin.y });
  const paddingWithMargin = (): FitPadding => ({
    top: (padding.top ?? 0) + FIT_MARGIN, right: (padding.right ?? 0) + FIT_MARGIN,
    bottom: (padding.bottom ?? 0) + FIT_MARGIN, left: (padding.left ?? 0) + FIT_MARGIN,
  });
  const stopForId = (id: string | null | undefined): SchemaStop | null => {
    if (!id || !net || !schema) return null;
    const name = stopNames.get(id) ?? (stop?.id === id ? stop.name : id);
    return namedStops.get(name) ?? null;
  };
  const screenStop = (): SchemaStop | null => stopForId(stop?.id);
  /** The name the collision pass never drops when there is no stop to crop round (CityMapOptions.priorityStopId). */
  let priorityStopId: string | null = options.priorityStopId ?? null;
  // In the preview, name a stop-centred crop and leave the whole network clear.
  const labels = (): boolean => !interactive ? screenStop() !== null : (pan?.snapshot().scale ?? 0) >= LABEL_MIN_PX_PER_UNIT;
  const tones = (): SchemaTones => ({
    ink: tone(container, '--tone-text-primary', 'CanvasText'),
    halo: tone(container, '--tone-surface-canvas', 'Canvas'),
    water: tone(container, '--tone-tint-transit', 'Canvas'),
  });
  const selectedVehicle = (): string | null => selection?.kind === 'vehicle' ? selection.id : null;
  /** Keep the diagram's dimming, and only apply it to a line the artwork has. */
  function focusedRoute(): string | null {
    if (!lineFocus || !trams()) return null;
    const id = selectedVehicle() ?? (typeof following === 'string' ? following : null);
    const route = selection?.kind === 'route' ? selection.id : down ? null : lastDrawn.find(v => v.id === id)?.routeId;
    return route && schema?.lines.some((line) => line.route === route) ? route : null;
  }
  function syncFocus(): void {
    const route = focusedRoute();
    if (route !== focusedPainted) paintStatic(route);
  }
  function endFollow(): void {
    fitRevision++; // manual camera input wins over a pending fit
    following = null;
    syncFocus();
    options.onUserMove?.(null);
  }
  const chooser = interactive ? createSchemaChooser({ host: element, canvas: vehicleCanvas, i18n,
    onSelect: selectVehicle }) : null;
  function choices(ids?: ReadonlySet<string>): SchemaChoice[] {
    if (!net || !trams()) return [];
    return lastDrawn.filter(v => (!ids || ids.has(v.id)) && placeVehicle(v)).flatMap(v => {
      const card = describeVehicle(i18n, net!, v, new Map());
      const text = vetExternal('summary', [card.line, card.direction, card.nextStop].filter(Boolean).join(', '), 'row');
      return text ? [{ id: v.id, text }] : [];
    });
  }
  function selectVehicle(id: string): void {
    const next: MapSelection = { kind: 'vehicle', id };
    select(next); options.onSelect?.(next);
  }
  function setStatus(next: MapStatus): void {
    if (destroyed || status === next) return;
    status = next; container.dataset.mapStatus = next;
    refreshWords();
    options.onStatus?.(next);
  }
  function refreshWords(): void {
    const title = i18n.t('transport.mapModeSchema');
    const text = status === 'loading' ? i18n.t('status.loading') : status === 'unavailable'
      ? i18n.t('transport.mapUnavailable') : i18n.t('transport.schemaTramsOnly');
    legend.textContent = text;
    vehicleCanvas.setAttribute('aria-label', `${title}. ${text}`);
    if (note) note.textContent = i18n.t('motion.note');
    const hint = element.querySelector('.scene-canvas-hint');
    if (hint) hint.textContent = canvasHint();
  }
  function canvasHint(): string {
    return `${i18n.t('motion.canvasHint')} ${i18n.t('transport.schemaKeys')}`;
  }
  function layout(focus = focusedRoute()): SchemaLayout | null {
    if (!schema || !pan) return null;
    return { schema, viewport: viewport(), density, w: routesCanvas.width, h: routesCanvas.height, labels: labels(),
      trams: trams(), lineFocus: focus !== null, focusedRoute: focus,
      selectedRoute: selection?.kind === 'route' ? selection.id : null,
      selectedStop: selection?.kind === 'stop' ? stopForId(selection.id)?.name : null,
      screenStop: screenStop()?.name, labelMinPx: !interactive ? PREVIEW_LABEL_MIN_PX : undefined,
      // The same stop the highlight ring marks, handed in a second time for
      // a second job: the name the collision pass may never drop. A surface
      // with no stop of its own hands in nothing and ranks by terminal as
      // before.
      priorityStop: (screenStop() ?? stopForId(priorityStopId))?.name,
      // The artwork names its lines by GTFS route id; a terminal's chips
      // show what ZET calls them, which only the network knows.
      routeShort: (routeId: string) => net?.routes.get(routeId)?.short ?? routeId };
  }
  function markViewport(): SchemaMarkViewport {
    const profile=MAP_PRESENTATIONS[options.presentationProfile??'desktop'];
    return { ...viewport(), density, symbolScale: options.symbolScale??profile.symbolScale };
  }
  /** One compact mark per vehicle, including for keyboard navigation. */
  function marks(drawn: readonly Drawn[]): SchemaVehicleMark[] {
    return placer && pan && trams() ? schemaVehicleMarks(placer, drawn, markViewport()) : [];
  }
  /** A graph in: the model and the placer are built on it, so decision 34's
   *  undrawn loops are read off the graph that is drawn on, and the names refreshed. */
  function installNetwork(graph: GraphNetwork): void {
    net = graph; model = createIntegrator(graph); placer = createSchemaPlacer(schema!, graph);
    stopNames.clear();
    for (const s of graph.stops) stopNames.set(s.id, s.name);
    networkBlocked = false;
    delete container.dataset.networkStale;
  }
  /** Never evaluate a new arc on old rails, the city map's acceptNetwork on
   *  this surface (review of D3, finding 3): the first fix naming another
   *  graph than the one drawn on clears the marks and the list and reloads
   *  the artefact with cache: 'reload'; the graph is installed when its hash
   *  is the one named and its feed the artwork's. A failed or wrong-graph
   *  load stays empty and is asked again at the next poll interval, at most
   *  once per interval however often update() runs. */
  function acceptNetwork(fixes: readonly Fix[]): boolean {
    expectedNetwork = fixes.find(f => f.network)?.network ?? expectedNetwork;
    if (!expectedNetwork || (net?.graphHash === expectedNetwork && !networkBlocked)) return true;
    if (!networkBlocked) {
      networkBlocked = true;
      container.dataset.networkStale = 'true';
      net = null; model = null; placer = null; lastDrawn = [];
      syncFocus();
      paintMarks();
      a11y?.reconcile(lastDrawn);
      // At startup the load below reports the (null) network itself.
      if (pan) options.onNetwork?.(null);
    }
    if (!networkRequest && schema && reloadBudget.take(now())) {
      const requested = expectedNetwork;
      const reload = options.reloadNetwork ?? (() => loadNetwork((input, init) => fetch(input, { ...init, cache: 'reload' })));
      networkRequest = (async () => {
        const loaded = await reload();
        const graph = loaded && 'paths' in loaded ? loaded as GraphNetwork : null;
        if (destroyed || requested !== expectedNetwork || !graph || graph.graphHash !== expectedNetwork || graph.feedVersion !== schema!.feedVersion) return;
        reloadBudget.reset();
        installNetwork(graph);
        model!.update(pointsToFixes(points), now());
        lastDrawn = model!.step(now());
        syncFocus();
        a11y?.reconcile(lastDrawn);
        options.onNetwork?.(net);
        if (active()) loop.nudge();
      })().catch(() => {
        // Last-good geometry is not usable for this payload. Retry next poll interval.
      }).finally(() => {
        networkRequest = null;
        if (!destroyed && requested !== expectedNetwork) acceptNetwork(pointsToFixes(points));
      });
    }
    return false;
  }
  /** This poll's evidence into the model, once there is a graph to read it on (or one on its way). */
  function fold(): void {
    if (!model && !networkBlocked) return;
    const fixes = pointsToFixes(points);
    if (acceptNetwork(fixes)) model?.update(fixes, now());
  }
  function placeVehicle(v: Drawn): SchemaPlacement | null {
    if (v.type !== 0 || v.onShape === null) return null;
    const p = placer?.place(v.path, v.s);
    return p && (v.routeId === undefined || p.line === v.routeId) ? p : null;
  }
  function paintStatic(focus = focusedRoute()): void {
    const l = layout(focus);
    focusedPainted = focus;
    if (staticContext && l) {
      element.dataset.labels = String(l.labels);
      element.dataset.scale = String(l.viewport.scale);
      // Read-only, beside `data-labels` and `data-scale`: what this repaint
      // actually put on the static canvas, so a browser proof can read F4's
      // collision pass (names give way at a small scale and come back as the
      // reader zooms) and a terminal's chips without diffing pixels. The
      // painter counts them as it goes; nothing here costs a measurement.
      const census = paintSchema(staticContext, l, tones());
      element.dataset.names = String(census.names);
      element.dataset.chips = String(census.chips);
    }
  }
  function viewportChanged(): void {
    if (destroyed) return;
    // Hosts also report an unchanged camera during poll reconciliation.
    // Only a real camera/layout change dismisses a choice being read.
    if (pan) {
      const v = viewport(), rect = vehicleCanvas.getBoundingClientRect();
      const key = [v.x, v.y, v.scale, v.width, v.height, rect.left, rect.top].map(n => n.toFixed(6)).join(':');
      if (key !== lastViewport) chooser?.close();
      lastViewport = key;
    }
    paintStatic();
    for (const listener of sceneListeners) listener();
    if (active()) loop.nudge();
    else paintMarks();
  }
  const scene: Scene = {
    resize: () => resize(),
    marks,
    inFrame(v) {
      const p = placeVehicle(v);
      // The mark viewport, not the bare one: the list's membership rule has
      // to include the canvas's symbol scale and edge margin.
      return Boolean(p && pan && trams() && schemaInFrame(p, markViewport()));
    },
    paintStatic(ctx) { const l = layout(); if (l) paintSchema(ctx, l, tones()); },
    onChange(listener) { sceneListeners.add(listener); return () => { sceneListeners.delete(listener); }; },
    listCap: interactive ? 20 : 10,
  };
  function paintMarks(): boolean {
    if (!pan) return false;
    lastMarks = marks(lastDrawn);
    a11y?.frame(lastDrawn, lastMarks);
    if (chooser?.isOpen()) chooser.reconcile(choices(chooser.ids()));
    const membership = lastMarks.map(m => m.id).join('\0');
    if (membership !== listMembership) { listMembership = membership; a11y?.reconcile(lastDrawn); }
    if (vehicleContext) paintSchemaVehicles(vehicleContext, { w: vehicleCanvas.width, h: vehicleCanvas.height, density }, lastMarks, tones(), selectedVehicle());
    // Read-only browser census; every record is one actual vehicle symbol.
    element.dataset.markerStyle = 'compact';
    element.dataset.markers = String(lastMarks.length);
    // A compressed route can move less than .01 screen px for eight frames
    // while accelerating. Millimetres along the track keep that real motion
    // awake; stationary and offscreen vehicles still let the loop park.
    const progress = new Map(lastDrawn.map(v => [v.id, v.s]));
    const next = `${selectedVehicle() ?? ''}#${lastMarks.map(m => `${m.id}:${m.x.toFixed(2)},${m.y.toFixed(2)},${m.angle.toFixed(3)},${m.alpha.toFixed(2)},${m.shape},${m.colour},${m.w},${m.h},${progress.get(m.id)?.toFixed(3)}`).join('|')}`;
    const changed = signature !== next;
    signature = next;
    return changed;
  }
  function followNow(): void {
    if (!interactive || !following || !placer || !pan) return;
    const ids = typeof following === 'string' ? new Set([following]) : null;
    const targets = lastDrawn.filter(v => v.type === 0 && v.onShape !== null
      && (ids ? ids.has(v.id) : selection?.kind === 'route' && v.routeId === selection.id))
      .map(placeVehicle).filter((p): p is SchemaPlacement => p !== null);
    if (!targets.length) return;
    centreOn({ x: targets.reduce((sum, p) => sum + p.x, 0) / targets.length, y: targets.reduce((sum, p) => sum + p.y, 0) / targets.length });
  }
  const loop = createLoop((time, resync) => {
    if (resync) model?.resync(); // back after the page was away (motion/loop.ts RESYNC_GAP_MS)
    if (!active() || !model || !element.isConnected) return false;
    lastDrawn = model.step(time);
    syncFocus();
    followNow();
    const changed = paintMarks();
    frames++;
    vehicleCanvas.dataset.frames = container.dataset.frames = String(frames);
    if (pan) deps.onFrame?.({ drawn: lastDrawn, marks: lastMarks, viewport: viewport(), labels: labels() });
    return changed;
  }, { now, raf: deps.raf, cancel: deps.cancel, setTimer: options.setTimer, clearTimer: options.clearTimer, reducedMotion: options.reducedMotion });

  function fitPreview(): void {
    if (!pan || interactive) return;
    const at = screenStop();
    if (at) centreOn(at, PREVIEW_LABEL_SCALE);
    else pan.fit();
  }
  function applyFit(target: 'city' | 'selection' | 'stop', view: PanZoom, requested: MapSelection | null): void {
    const selected = target === 'stop' ? screenStop()
      : requested?.kind === 'stop' ? stopForId(requested.id)
      : requested?.kind === 'vehicle' ? (() => { const v = lastDrawn.find(v => v.id === requested.id); return v ? placeVehicle(v) : null; })()
      : null;
    if (selected) centreOn(selected, Math.max(view.snapshot().scale, LABEL_MIN_PX_PER_UNIT));
    else if (requested?.kind === 'route') {
      const line = schema?.lines.find(l => l.route === requested.id);
      if (line) {
        const xs = line.pts.map(p => p.x), ys = line.pts.map(p => p.y);
        view.fit();
        centreOn({ x: (Math.min(...xs) + Math.max(...xs)) / 2, y: (Math.min(...ys) + Math.max(...ys)) / 2 }, LABEL_MIN_PX_PER_UNIT);
      }
    } else view.fit();
  }

  function fit(target: 'city' | 'selection' | 'stop'): void {
    const revision = ++fitRevision;
    if (!pan) { pendingFit = target; return; }
    if (!interactive) { fitPreview(); return; }
    const requested = target === 'selection' ? selection : null;
    const before = pan.snapshot();
    applyFit(target, pan, requested);
    // The desktop host renders its detail after asking for the fit. Reuse
    // that explicit fit once against changed bounds after layout; subsequent
    // resizes still preserve the camera rather than repeating this fit.
    queueMicrotask(() => {
      if (destroyed || !pan || fitRevision !== revision) return;
      if (target === 'selection' && (selection?.kind !== requested?.kind || selection?.id !== requested?.id)) return;
      const { width, height } = vehicleCanvas.getBoundingClientRect();
      if (!width || !height || (width === before.width && height === before.height)) return;
      const viewport = pan.snapshot();
      if (width !== viewport.width || height !== viewport.height) resize();
      applyFit(target, pan, requested);
    });
  }
  function select(next: MapSelection | null, move = false): void {
    chooser?.close();
    if (lineFocus !== null) {
      if (typeof following === 'string' && (next?.kind !== 'vehicle' || next.id !== following)) following = null;
      if (following === true && next?.kind !== 'route') following = null;
    }
    selection = next;
    a11y?.select(next?.kind === 'vehicle' ? next.id : null);
    if (move) fit('selection');
    paintStatic();
    paintMarks();
    if (active()) loop.nudge();
  }
  function tapEmpty(p: XY): void {
    if (!pan || !schema) return;
    const cssPoint = { x: p.x / density, y: p.y / density };
    const candidates = schema.lines.flatMap(line => line.stops.map(entry => ({ name: entry.name, at: pointAt(line, entry.u) })));
    const target = candidates.map(s => ({ stop: s, p: toScreen(s.at) }))
      .map(s => ({ ...s, d: Math.hypot(s.p.x - cssPoint.x, s.p.y - cssPoint.y) })).filter(s => s.d <= STOP_HIT_PX).sort((a, b) => a.d - b.d)[0];
    const gtfs = target && net?.stops.find(s => s.name === target.stop.name);
    const next: MapSelection | null = gtfs ? { kind: 'stop', id: gtfs.id, ids: net!.stops.filter(s => s.name === gtfs.name).map(s => s.id) } : null;
    select(next); options.onSelect?.(next);
  }
  /** Direct ink selects; a crowded tap spends zoom, then offers the local
   * candidates. Marker positions and identities are never merged. */
  function tapAt(p: XY): void {
    if (!interactive || !pan) return;
    const point = { x: p.x * density, y: p.y * density };
    const touch = options.presentationProfile === 'handheld' || doc.defaultView?.matchMedia('(pointer: coarse)').matches;
    const tolerance = Math.max(touch ? 22 : 12, options.hitTolerancePx ?? 0);
    const candidates = schemaHitCandidates(lastMarks, point, density, tolerance);
    if (candidates.length === 0) { tapEmpty(point); return; }
    if (candidates.length === 1) { selectVehicle(candidates[0].id); return; }
    endFollow();
    const v = pan.snapshot(), max = v.fit * MAX_ZOOM_FROM_FIT;
    if (v.scale < max - 1e-6) {
      pan.centreOn(pan.toWorld(p), Math.min(max, v.scale * CROWDED_ZOOM_STEP));
    } else chooser?.open(choices(new Set(candidates.map(m => m.id))), padding);
  }
  function resize(): void {
    if (destroyed) return;
    const rect = container.getBoundingClientRect();
    const canvasRect = vehicleCanvas.getBoundingClientRect();
    const w = canvasRect.width || rect.width || container.clientWidth || 1;
    const h = canvasRect.height || rect.height || container.clientHeight || 1;
    for (const c of [routesCanvas, vehicleCanvas]) { c.width = Math.round(w * density); c.height = Math.round(h * density); }
    try { staticContext = routesCanvas.getContext('2d'); vehicleContext = vehicleCanvas.getContext('2d'); } catch { staticContext = vehicleContext = null; }
    pan?.resize(w, h);
    fitPreview();
    paintStatic();
    paintMarks();
  }
  const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(resize) : null;
  observer?.observe(container);
  const themeObserver = typeof MutationObserver === 'function' ? new MutationObserver(() => { paintStatic(); paintMarks(); }) : null;
  themeObserver?.observe(doc.documentElement, { attributes: true, attributeFilter: ['data-theme-resolved'] });
  doc.defaultView?.addEventListener('resize', resize);
  void doc.fonts?.ready.then(() => { if (!destroyed) paintStatic(); });
  refreshWords();

  // No callbacks after teardown, including when a network fetch or chunk import
  // loses a race with a rapid Karta/Shema swap.
  void Promise.all([
    (deps.loadSchema ?? loadArtwork)(abort.signal),
    (options.loadNetwork ?? (() => loadNetwork(fetch, false)))(),
  ]).then(([raw, loaded]) => {
    if (destroyed) return;
    if (!loaded || !('paths' in loaded)) throw new Error('Schema requires the graph network');
    const decoded = decodeSchema(raw);
    if (decoded.feedVersion !== loaded.feedVersion) { cachedArtwork = undefined; throw new Error('Schema/network feed versions differ'); }
    schema = decoded;
    const graph = loaded as GraphNetwork;
    for (const s of schema.stops) namedStops.set(s.name, s);
    installNetwork(graph);
    // The points that arrived during the load may already name a newer graph
    // than the cached artefact: reconciled before the first arc, as the map does.
    fold();
    lastDrawn = model ? model.step(now()) : [];
    // Fit retained artwork, not the empty space left by the removed header,
    // legend and footer. Page coordinates remain unchanged in the artifact.
    const retained = [...schema.lines.flatMap(l => l.pts), ...schema.water.flatMap(w => w.pts),
      ...schema.stops.flatMap(s => s.label ? [s, s.label] : [s])];
    const xs = retained.map(p => p.x), ys = retained.map(p => p.y);
    origin = { x: Math.min(...xs), y: Math.min(...ys) };
    const box: [number, number] = [Math.max(1, Math.max(...xs) - origin.x), Math.max(1, Math.max(...ys) - origin.y)];
    pan = createPanZoom(vehicleCanvas, {
      box, interactive, reducedMotion: options.reducedMotion, padding: paddingWithMargin(), document: doc, now,
      onChange: viewportChanged,
      onUserMove() { chooser?.close(); endFollow(); },
      onTap: tapAt,
    });
    a11y = mountSceneAccessibility({
      element, scene, i18n, net: graph, drawn: () => lastDrawn, delays: () => new Map(), density: () => density,
      nudge: () => { if (active()) loop.nudge(); }, interactive, bindPointer: false, externalSelection: true,
      onSelect(id) { const next: MapSelection | null = id ? { kind: 'vehicle', id } : null; select(next); options.onSelect?.(next); },
      onEmptyTap: tapEmpty,
    });
    a11y.locale({ canvas: canvasHint() });
    resize();
    if (pendingFit) { const target = pendingFit; pendingFit = null; fit(target); }
    followNow();
    a11y.reconcile(lastDrawn);
    a11y.select(selection?.kind === 'vehicle' ? selection.id : null);
    options.onNetwork?.(net);
    setStatus('ready');
    if (active()) loop.start();
  }).catch(() => {
    if (destroyed) return;
    options.onNetwork?.(null);
    setStatus('unavailable');
  });

  return {
    update(next) {
      if (destroyed) return;
      points = next;
      if (!down) fold();
      // Keep visual vehicle detail current when the scene isn't paused.
      if (model && !paused && !down) lastDrawn = model.step(now());
      syncFocus();
      a11y?.reconcile(lastDrawn);
      if (active()) loop.nudge();
    },
    pause() { if (destroyed) return; paused = true; chooser?.close(); loop.stop(); },
    resume() { if (destroyed) return; paused = false; if (active()) loop.start(); },
    destroy() {
      if (destroyed) return;
      destroyed = true; chooser?.destroy(); abort.abort(); loop.stop(); pan?.destroy(); a11y?.destroy(); observer?.disconnect(); themeObserver?.disconnect();
      vehicleCanvas.removeEventListener('keydown', onSelectionKey);
      doc.defaultView?.removeEventListener('resize', resize); sceneListeners.clear(); element.remove();
    },
    setTheme() { if (destroyed) return; paintStatic(); paintMarks(); },
    setLocale(locale) {
      if (destroyed) return;
      i18n.setLocale(locale); refreshWords(); chooser?.locale();
      if (chooser?.isOpen()) chooser.reconcile(choices(chooser.ids()));
      a11y?.locale({ canvas: canvasHint() });
    },
    select: (next, opts) => { if (!destroyed) select(next, opts?.fit === true); },
    selection: () => selection,
    follow(target) {
      if (destroyed) return;
      if (target && target !== following) fitRevision++;
      following = target;
      if (lineFocus !== null && typeof target === 'string') select({ kind: 'vehicle', id: target });
      else syncFocus();
      followNow();
      if (active()) loop.nudge();
    },
    following: () => following,
    resize,
    setModes(next) { if (destroyed) return; modes = next; paintStatic(); paintMarks(); a11y?.reconcile(lastDrawn); refreshWords(); if (active()) loop.nudge(); },
    setLineFocus(on) {
      if (destroyed || on === lineFocus) return;
      lineFocus = on; paintStatic(); paintMarks(); if (active()) loop.nudge();
    },
    setFeedState(state) {
      if (destroyed) return;
      const wasDown = down; down = state === 'down' || state === 'loading';
      if (down) { chooser?.close(); loop.stop(); syncFocus(); }
      else if (wasDown) { fold(); if (active()) loop.start(); }
      else if (active()) loop.nudge();
    },
    setStop(next) {
      if (destroyed || JSON.stringify(stop) === JSON.stringify(next)) return;
      stop = next; fitPreview(); paintStatic(); paintMarks();
    },
    setPriorityStop(id) {
      if (destroyed || id === priorityStopId) return;
      priorityStopId = id; paintStatic();
    },
    fit,
    setFitPadding(next) {
      if (destroyed) return;
      padding = next;
      element.style.setProperty('--schema-bottom-pad', `${Math.max(0, padding.bottom ?? 0)}px`);
      pan?.setPadding(paddingWithMargin()); fitPreview();
    },
    camera: () => null,
    status: () => status,
    network: (): Network | null => net,
    vehicles: () => lastDrawn.map(projectVehicleInfo),
    setView() {}, setOutline() {}, setEmphasis() {}, setClosuresVisible() {},
  };
}
