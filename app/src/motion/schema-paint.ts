// ZET artwork, in its own y-down coordinate system. Only the placer maps
// an integrator arc to this plane; reported GPS coordinates never enter a
// painter. Canvas mounting, gestures and the clock live in schema-map.ts.
import type { XY } from '../../../shared/motion/geo';
import { vetExternal } from '../../../shared/kiosk/external-text-boundary';
import { pointAt, type Schema, type SchemaPlacement, type SchemaStop, type createSchemaPlacer } from '../../../shared/motion/schema';
import { contrastRatio } from '../ui/contrast';
import type { Drawn } from './integrator';
import {
  MIN_VEHICLE_ALPHA, ROUTE_TYPE_TRAM,
  type SchematicContext, type VehicleLayout, type VehicleMark, type VehicleTones,
} from './schematic';

/** A 7.92-artwork-unit stop label reaches 11 CSS px at 1.4 px/unit.
 *  Below that the phone gets the clean network, not illegible tiny text. */
export const LABEL_MIN_PX_PER_UNIT = 1.4;
export const STOP_LABEL_UNITS = 7.92;
/** The source's larger terminal labels retain their hierarchy. */
const TERMINAL_LABEL_UNITS = 9.4;
/** A public screen is read across a room, not at phone distance (R-P1). */
export const PREVIEW_LABEL_MIN_PX = 24;
export const PREVIEW_LABEL_SCALE = PREVIEW_LABEL_MIN_PX / STOP_LABEL_UNITS;
/** The artwork groups successive label baselines about one em apart. */
const LABEL_ROW_ADVANCE = 1.1;

// Compact symbols stay in screen pixels: zoom reveals the parallel rails
// instead of enlarging a badge over them. Public screens use symbolScale.
export const SCHEMA_MARK_LENGTH_PX = 16;
export const SCHEMA_MARK_WIDTH_PX = 8;
export const SCHEMA_DIAMOND_PX = 10;
const MARK_OUTLINE_PX = 1;
const MARK_HALO_PX = 1.25;
const MARK_SELECT_GAP_PX = 2;
const MARK_SELECT_RING_PX = 1.5;
/** Includes the selected outline at any rotation, including a canvas edge. */
export const SCHEMA_MARK_MARGIN_PX = Math.hypot(SCHEMA_MARK_LENGTH_PX / 2 + MARK_SELECT_GAP_PX,
  SCHEMA_MARK_WIDTH_PX / 2 + MARK_SELECT_GAP_PX) + MARK_SELECT_RING_PX / 2;

export interface SchemaVehicleMark extends VehicleMark {
  shape: 'arrow' | 'capsule' | 'diamond';
  /** Route identity only; vehicle bodies use the contrasting theme ink. */
  colour: string;
}

// --- The names and the terminals (F4). Every constant carries its reason. ---

/** A name is a word to read, not texture: under 11 CSS px it is neither, so
 *  the size floors here once names start (LABEL_MIN_PX_PER_UNIT). */
export const LABEL_MIN_PX = 11;
/** And it stops growing here. Past 16 px a zoom that keeps enlarging the
 *  letters ends with three words laid over the network they name; beyond
 *  this the camera shows more map instead of bigger type. */
export const LABEL_MAX_PX = 16;
/** A terminal keeps the source's larger hierarchy two px above that cap. */
const TERMINAL_LABEL_EXTRA_PX = 2;
/** The names lie across the coloured lines now (the owner's decision), so
 *  each is stroked in the canvas tone first: three CSS px is about one
 *  letter-stroke of paper on either side at the sizes above. */
export const LABEL_HALO_PX = 3;
/** Translucent, so the line under a name is dimmed rather than cut in two. */
export const LABEL_HALO_ALPHA = 0.75;
/** Two names are apart when their boxes clear each other by this much: at
 *  one hairline the eye still reads them as one collided smudge. */
export const LABEL_GAP_PX = 2;
/** A terminal's disc against the ordinary platform ring: half again as
 *  large reads as emphasis, twice as large reads as a different symbol. */
export const TERMINAL_DISC_SCALE = 1.6;
/** Never smaller than this, so the end of a line is still a disc at the
 *  scale where names begin (r is about 2 units, LABEL_MIN_PX_PER_UNIT 1.4). */
const TERMINAL_MIN_RING_PX = 4;
/** The paper gap ring inside the disc, at this share of its radius: the
 *  printed network's own terminus mark, a filled disc with a ring cut out. */
const TERMINAL_GAP_RATIO = 0.7;
const TERMINAL_GAP_PX = 1;
/** A terminal's disc is never allowed to sit on its own name, so the
 *  capitals hang below it, clear of the disc's rim by half an em -- the
 *  space a printed network leaves between a terminus dot and its name. */
const TERMINAL_NAME_GAP_EM = 0.5;
/** The chips under a terminal's name. Barely rounded, like the kiosk's tram
 *  plate (pills.ts PLATE_RADIUS_PX): a number on a coloured tab. */
export const CHIP_RADIUS_PX = 3;
/** A chip's box against the name above it. */
const CHIP_HEIGHT_EM = 1.25;
/** The number inside it keeps the vehicle pill's own proportion -- 12 px of
 *  text in an 18 px pill -- so both badges on the map read at one
 *  weight, and it obeys the same size floor as a name: a line number no one
 *  can read is not a line number. */
const CHIP_TEXT_RATIO = 2 / 3;
/** Padding on each side of the number, and the space between two chips. */
const CHIP_PAD_EM = 0.6;
const CHIP_GAP_PX = 2;

// --- Line focus (F5). ---

/** The other nineteen lines while one is in focus. Dimmed, never hidden: the
 *  diagram is a picture of a network, and a single line floating in white
 *  paper says nothing about where it goes. A fifth is the weakest ink that
 *  still reads as a line at the phone's fit while leaving the focused one
 *  unmistakably in front. */
export const SCHEMA_FOCUS_DIM_ALPHA = 0.2;

/** Structurally a subset of CanvasRenderingContext2D, like the existing
 *  SchematicContext, so tests can record actual paint calls without a GPU. */
export interface SchemaContext extends SchematicContext {
  arc(x: number, y: number, radius: number, start: number, end: number, counterclockwise?: boolean): void;
  closePath(): void;
  fill(): void;
  fillText(text: string, x: number, y: number): void;
  /** The halo under a name (F4), and the width the collision pass measures. */
  strokeText(text: string, x: number, y: number): void;
  measureText(text: string): { width: number };
  font: string;
  textAlign: CanvasTextAlign;
  textBaseline: CanvasTextBaseline;
}

/** Pan/zoom uses CSS px, while both painters use backing-store pixels. */
export interface SchemaViewport {
  x: number;
  y: number;
  scale: number;
  width: number;
  height: number;
}

export interface SchemaMarkViewport extends SchemaViewport {
  density: number;
  symbolScale?: number;
}

export interface SchemaLayout extends VehicleLayout {
  schema: Schema;
  viewport: SchemaViewport;
  labels: boolean;
  trams: boolean;
  /** The reader's "only this line" switch (core/line-focus-store.ts, F5). */
  lineFocus?: boolean;
  /** The line in focus while that switch is on: the selected route, or the
   *  route of the selected vehicle. Null focuses nothing. */
  focusedRoute?: string | null;
  selectedRoute?: string | null;
  selectedStop?: string | null;
  screenStop?: string | null;
  /** Kiosk floor, independent of an unusually small host's viewport: a name on
   *  a screen read across a room is never smaller than this, whatever the
   *  crop's own scale says. Its presence is also what says this is a public
   *  screen -- it lifts the cap as well as the floor. It does not lift the
   *  collision pass: a screen that shows every name shows them over each
   *  other (F6b, schema-kiosk capture). */
  labelMinPx?: number;
  /** The one name the collision pass may never drop: the stop the surface is
   *  about -- on a public screen its own stop, whose 24 px name is the anchor
   *  the whole crop is chosen around. It sorts above the terminals, so the
   *  names that collide with it are the ones that give way. */
  priorityStop?: string | null;
  /** A route's display number for a terminal's chips. The artwork carries
   *  GTFS route ids; only the network knows what ZET calls them. */
  routeShort: (routeId: string) => string;
}

export interface SchemaTones extends VehicleTones {
  water: string;
}

type SchemaPlacer = ReturnType<typeof createSchemaPlacer>;

export function schemaPoint(p: XY, viewport: SchemaViewport, density = 1): XY {
  return { x: (viewport.x + p.x * viewport.scale) * density, y: (viewport.y + p.y * viewport.scale) * density };
}

/** Canvas clipping and accessible membership share the symbol's full extent. */
export function schemaInFrame(p: XY, viewport: SchemaViewport & { symbolScale?: number }): boolean {
  const screen = schemaPoint(p, viewport);
  const m = SCHEMA_MARK_MARGIN_PX * (viewport.symbolScale ?? 1);
  return screen.x >= -m && screen.x <= viewport.width + m && screen.y >= -m && screen.y <= viewport.height + m;
}

/** The direction of travel on the artwork: the placer's forward tangent
 *  turned by the leg's sign and normalised, so the dot product of two marks'
 *  directions is the cosine between their headings. A chord has no tangent
 *  and gets none; nor does a tram whose facing the integrator has not
 *  decided (decision 5: `heading` is null under its confidence threshold) --
 *  the rails say which line it is on, not which way it goes, so the sign is
 *  applied only to a known heading, as SchemaPlacement.track's own rule
 *  says, and the same gate the city map's clusterToFeature keeps. */
function travelDirection(p: SchemaPlacement, v: Drawn): XY | undefined {
  if (!p.track || v.heading === null) return undefined;
  const len = Math.hypot(p.track.x, p.track.y);
  return len > 0 ? { x: (p.track.x * p.sign) / len, y: (p.track.y * p.sign) / len } : undefined;
}

/** One mark per placeable tram, on its own coloured rail. No collision pass
 * moves, merges or drops a vehicle. Unknown heading never borrows GPS facing. */
export function schemaVehicleMarks(placer: SchemaPlacer, drawn: readonly Drawn[], viewport: SchemaMarkViewport): SchemaVehicleMark[] {
  const marks: SchemaVehicleMark[] = [];
  const size = viewport.density * (viewport.symbolScale ?? 1);
  for (const v of drawn) {
    if (v.type !== ROUTE_TYPE_TRAM || v.onShape === null) continue;
    const p = placer.place(v.path, v.s);
    if (!p || (v.routeId !== undefined && p.line !== v.routeId) || !schemaInFrame(p, viewport)) continue;
    const dir = travelDirection(p, v);
    const track = p.track && Math.hypot(p.track.x, p.track.y) > 0 ? p.track : undefined;
    const shape = dir ? 'arrow' : track ? 'capsule' : 'diamond';
    const axis = dir ?? track;
    marks.push({
      id: v.id, kind: 'tram', ...schemaPoint(p, viewport, viewport.density),
      w: (shape === 'diamond' ? SCHEMA_DIAMOND_PX : SCHEMA_MARK_LENGTH_PX) * size,
      h: (shape === 'diamond' ? SCHEMA_DIAMOND_PX : SCHEMA_MARK_WIDTH_PX) * size,
      angle: axis ? Math.atan2(axis.y, axis.x) : 0, shape, colour: p.colour,
      alpha: MIN_VEHICLE_ALPHA + (1 - MIN_VEHICLE_ALPHA) * Math.min(1, Math.max(0, v.confidence)),
      ...(dir ? { dir } : {}),
    });
  }
  // Stable stacking as reports arrive in different orders; selection paints last.
  return marks.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

function markSize(m: SchemaVehicleMark): number {
  return m.w / (m.shape === 'diamond' ? SCHEMA_DIAMOND_PX : SCHEMA_MARK_LENGTH_PX);
}

/** Convex outlines, shared with pointer geometry. Coordinates are local to
 * the mark, whose origin remains the placer's position. */
function vertices(shape: 'arrow' | 'diamond', w: number, h: number): XY[] {
  return shape === 'diamond'
    ? [{ x: -w / 2, y: 0 }, { x: 0, y: -h / 2 }, { x: w / 2, y: 0 }, { x: 0, y: h / 2 }]
    : [{ x: -w / 2, y: -h / 2 }, { x: w / 2 - h / 2, y: -h / 2 },
      { x: w / 2, y: 0 }, { x: w / 2 - h / 2, y: h / 2 }, { x: -w / 2, y: h / 2 }];
}

function markerPath(ctx: SchemaContext, shape: SchemaVehicleMark['shape'], w: number, h: number): void {
  if (shape === 'capsule') { roundRectPath(ctx, -w / 2, -h / 2, w, h, h / 2); return; }
  ctx.beginPath();
  vertices(shape, w, h).forEach((p, i) => i === 0 ? ctx.moveTo(p.x, p.y) : ctx.lineTo(p.x, p.y));
  ctx.closePath();
}

export function paintSchemaVehicles(
  ctx: SchemaContext, layout: VehicleLayout, marks: readonly SchemaVehicleMark[],
  tones: VehicleTones, selectedId: string | null = null,
): void {
  ctx.clearRect(0, 0, layout.w, layout.h);
  const ordered = [...marks.filter(m => m.id !== selectedId), ...marks.filter(m => m.id === selectedId)];
  // Keep a paper edge around each silhouette, including over a neighbour.
  // Painting every halo first would join overlapping dark bodies into bands.
  for (const m of ordered) for (const halo of [true, false]) {
    const size = markSize(m);
    ctx.save();
    ctx.translate(m.x, m.y);
    ctx.rotate(m.angle);
    ctx.lineJoin = 'round';
    markerPath(ctx, m.shape, m.w, m.h);
    ctx.globalAlpha = halo ? 1 : m.alpha;
    ctx.strokeStyle = halo ? tones.halo : tones.ink;
    ctx.lineWidth = (halo ? MARK_OUTLINE_PX + 2 * MARK_HALO_PX : MARK_OUTLINE_PX) * size;
    // Opaque paper under the body keeps a faded vehicle independent of the
    // rail colour beneath it. The silhouette stays legible in either theme.
    ctx.fillStyle = halo ? tones.halo : tones.ink;
    ctx.fill();
    ctx.globalAlpha = 1;
    ctx.stroke();
    if (!halo && m.id === selectedId) {
      ctx.globalAlpha = 1;
      markerPath(ctx, m.shape, m.w + 2 * MARK_SELECT_GAP_PX * size, m.h + 2 * MARK_SELECT_GAP_PX * size);
      ctx.lineWidth = MARK_SELECT_RING_PX * size;
      ctx.strokeStyle = tones.ink;
      ctx.stroke();
    }
    ctx.restore();
  }
}

function distanceToBody(m: SchemaVehicleMark, p: XY): number {
  const dx = p.x - m.x, dy = p.y - m.y, cos = Math.cos(m.angle), sin = Math.sin(m.angle);
  const q = { x: dx * cos + dy * sin, y: -dx * sin + dy * cos };
  if (m.shape === 'capsule') return Math.max(0, Math.hypot(
    Math.max(0, Math.abs(q.x) - (m.w - m.h) / 2), q.y) - m.h / 2);
  const pts = vertices(m.shape, m.w, m.h);
  let inside = true, distance = Infinity;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i], b = pts[(i + 1) % pts.length], x = b.x - a.x, y = b.y - a.y;
    if (x * (q.y - a.y) - y * (q.x - a.x) < 0) inside = false;
    const t = Math.max(0, Math.min(1, ((q.x - a.x) * x + (q.y - a.y) * y) / (x * x + y * y)));
    distance = Math.min(distance, Math.hypot(q.x - a.x - t * x, q.y - a.y - t * y));
  }
  return inside ? 0 : distance;
}

/** Direct ink hits win over overlapping generous tap areas. Ambiguity stays
 * local to this tap: there is no transitive grouping across a corridor. */
export function schemaHitCandidates(
  marks: readonly SchemaVehicleMark[], point: XY, density: number, tolerancePx: number,
): SchemaVehicleMark[] {
  const direct = marks.filter(m => distanceToBody(m, point) <= (MARK_OUTLINE_PX / 2 + MARK_HALO_PX) * markSize(m));
  return direct.length ? direct : marks.filter(m => Math.hypot(m.x - point.x, m.y - point.y) <= tolerancePx * density);
}

// Static artwork labels and terminals.
interface LabelBox {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

interface TerminalChip {
  text: string;
  colour: string;
  /** Measured in planNames, where the chip font is the one in the context. */
  w: number;
  /** Optional screen-space centre, offset from the own endpoint in planNames. */
  at?: XY;
}

/** One name that will be painted, already measured and placed. */
interface NamePlan {
  rows: string[];
  terminal: boolean;
  px: number;
  /** The stop's own point horizontally; vertically the centre of the FIRST
   *  row -- an ordinary name straddles the stop, a terminal's hangs below
   *  its disc. */
  x: number;
  y: number;
  advance: number;
  chips: TerminalChip[];
  chipPx: number;
  chipHeight: number;
  chipsWidth: number;
  chipY: number;
}

const nameFont = (terminal: boolean, px: number): string => `${terminal ? 700 : 600} ${px}px Manrope, sans-serif`;
const chipFont = (px: number): string => `700 ${px}px Manrope, sans-serif`;

/** A name's size: the artwork's units at the current scale, floored so it
 *  stays a word and capped so it never grows into the network. A public
 *  screen states its own floor and takes no cap -- its crop is chosen for
 *  the names in it, and it is read across a room (R-P1). */
function labelPx(units: number, scale: number, density: number, capPx: number, labelFloorPx?: number): number {
  const raw = units * scale;
  if (labelFloorPx !== undefined) return Math.max(raw, labelFloorPx * density);
  return Math.min(Math.max(raw, LABEL_MIN_PX * density), capPx * density);
}

/** The lines that begin or end at this stop, one chip each, deduped by
 *  route: two directions of one line are one number on the tab. */
function terminalChips(layout: SchemaLayout, name: string, point: (p: XY) => XY): TerminalChip[] {
  const chips: TerminalChip[] = [];
  const seen = new Set<string>();
  for (const line of layout.schema.lines) {
    const first = line.stops[0], last = line.stops[line.stops.length - 1];
    if (seen.has(line.route) || (first?.name !== name && last?.name !== name)) continue;
    seen.add(line.route);
    chips.push({ text: layout.routeShort(line.route), colour: line.colour, w: 0,
      ...(first?.name === name && line.startChip === 'right' ? { at: point(pointAt(line, first.u)) } : {}),
    });
  }
  // Paint stacking is independent of the terminal's familiar number order.
  return chips.sort((a, b) => a.text.localeCompare(b.text, 'hr', { numeric: true }));
}

function overlaps(a: LabelBox, b: LabelBox, gap: number): boolean {
  return a.x0 - gap < b.x1 && b.x0 - gap < a.x1 && a.y0 - gap < b.y1 && b.y0 - gap < a.y1;
}

/**
 * Measures every name and decides which of them this scale has room for.
 *
 * The order is the rank: the surface's own stop first where it has one
 * (`priorityStop`), then the terminals (they are what a stranger reads a
 * network by), then the stops the most lines call at, then the name itself
 * so one scale always drops the same name rather than flickering between
 * two. A candidate is placed when its box -- the widest row by the rows'
 * height, plus the halo, plus a terminal's chips -- clears everything
 * already placed; otherwise it waits for the next zoom step. Every surface
 * runs this, the public screen included: its crop is chosen for its own
 * stop, not for every name that falls inside it.
 */
function planNames(ctx: SchemaContext, layout: SchemaLayout, point: (p: XY) => XY, scale: number): NamePlan[] {
  const { schema, density } = layout;
  const labelFloorPx = layout.labelMinPx;
  const minPx = (labelFloorPx ?? LABEL_MIN_PX) * density;
  const halo = LABEL_HALO_PX * density;
  const gap = LABEL_GAP_PX * density;
  const calling = new Map<string, number>();
  for (const line of schema.lines) for (const name of new Set(line.stops.map(s => s.name))) {
    calling.set(name, (calling.get(name) ?? 0) + 1);
  }
  const priority = layout.priorityStop ?? null;
  const ranked = schema.stops.filter((s): s is SchemaStop & { label: NonNullable<SchemaStop['label']> } => s.label !== null)
    .sort((a, b) => Number(b.name === priority) - Number(a.name === priority)
      || Number(b.terminal) - Number(a.terminal)
      || (calling.get(b.name) ?? 0) - (calling.get(a.name) ?? 0)
      || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const placed: LabelBox[] = [];
  const plans: NamePlan[] = [];
  for (const stop of ranked) {
    const terminal = stop.terminal;
    const px = labelPx(terminal ? TERMINAL_LABEL_UNITS : STOP_LABEL_UNITS, scale, density,
      terminal ? LABEL_MAX_PX + TERMINAL_LABEL_EXTRA_PX : LABEL_MAX_PX, labelFloorPx);
    // A terminal shouts in the source too; Croatian diacritics survive it.
    const rawRows = stop.label.text.split(/\r?\n/);
    if (rawRows.some(row => vetExternal('name', row, 'row') === null)
      || vetExternal('name', rawRows.join(' '), 'row') === null) continue;
    const rows = rawRows.map(row => terminal ? row.toLocaleUpperCase('hr') : row);
    ctx.font = nameFont(terminal, px);
    let width = 0;
    for (const row of rows) width = Math.max(width, ctx.measureText(row).width);
    const advance = px * LABEL_ROW_ADVANCE;
    const at = point(stop);
    const chips = terminal ? terminalChips(layout, stop.name, point) : [];
    const chipPx = Math.max(px * CHIP_HEIGHT_EM * CHIP_TEXT_RATIO, minPx);
    const chipHeight = chipPx / CHIP_TEXT_RATIO;
    let chipsWidth = 0, grouped = 0;
    if (chips.length > 0) {
      ctx.font = chipFont(chipPx);
      for (const chip of chips) {
        chip.w = ctx.measureText(chip.text).width + CHIP_PAD_EM * chipPx;
        if (chip.at) {
          chip.at.x += terminalDiscRadius(stop, scale, density) + CHIP_GAP_PX * density + chip.w / 2;
        } else {
          chipsWidth += chip.w;
          grouped++;
        }
      }
      chipsWidth += Math.max(0, grouped - 1) * CHIP_GAP_PX * density;
    }
    // An ordinary name straddles its stop and lets the ring show through
    // the halo; a terminal's disc is too large for that, so its capitals
    // hang below the disc's rim and the disc is never sat on.
    const disc = terminal ? terminalDiscRadius(stop, scale, density) : 0;
    const firstRow = terminal
      ? at.y + disc + TERMINAL_NAME_GAP_EM * px + px / 2
      : at.y - (rows.length - 1) * advance / 2;
    const top = firstRow - px / 2 - halo / 2;
    const nameBottom = firstRow + (rows.length - 1) * advance + px / 2 + halo / 2;
    const chipY = nameBottom + CHIP_GAP_PX * density + chipHeight / 2;
    const reach = Math.max(width + halo, chipsWidth, 2 * disc) / 2;
    const box: LabelBox = {
      x0: at.x - reach, x1: at.x + reach,
      // A terminal's box covers its disc, its name and its chips.
      y0: Math.min(top, at.y - disc), y1: grouped > 0 ? chipY + chipHeight / 2 : nameBottom,
    };
    // Endpoint-side chips take part in the same collision pass rather than
    // silently painting over another stop name outside the grouped row.
    const boxes = [box, ...chips.flatMap(chip => chip.at ? [{
      x0: chip.at.x - chip.w / 2, x1: chip.at.x + chip.w / 2,
      y0: chip.at.y - chipHeight / 2, y1: chip.at.y + chipHeight / 2,
    }] : [])];
    // Every surface chooses (F4, and F6b for the public screen): a name laid
    // over another name is not more information, it is two unreadable names.
    if (boxes.some(candidate => placed.some(other => overlaps(other, candidate, gap)))) continue;
    placed.push(...boxes);
    plans.push({ rows, terminal, px, x: at.x, y: firstRow, advance, chips, chipPx, chipHeight, chipsWidth, chipY });
  }
  return plans;
}

/** Halo first, then ink, row by row: a name laid over a coloured line reads
 *  because the paper tone is stroked under it, not because the line breaks. */
function paintNames(ctx: SchemaContext, plans: readonly NamePlan[], tones: SchemaTones, density: number): void {
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.lineJoin = 'round';
  ctx.strokeStyle = tones.halo;
  ctx.lineWidth = LABEL_HALO_PX * density;
  ctx.fillStyle = tones.ink;
  for (const plan of plans) {
    if (vetExternal('name', plan.rows.join(' '), 'row') === null) continue;
    ctx.font = nameFont(plan.terminal, plan.px);
    plan.rows.forEach((row, i) => {
      const y = plan.y + i * plan.advance;
      ctx.globalAlpha = LABEL_HALO_ALPHA;
      ctx.strokeText(row, plan.x, y);
      ctx.globalAlpha = 1;
      ctx.fillText(row, plan.x, y);
    });
  }
}

/** The number on a chip, in whichever tone the line's colour carries better.
 *  The tones come from computed style, so they arrive in whatever form the
 *  engine resolved them to -- `oklch()` for every current browser, since
 *  tokens.css redefines the palette there; contrast.ts reads those. A colour
 *  nobody can measure falls back to the paper tone, which is what a ZET line
 *  colour carries in nearly every case and what the vehicle pills already
 *  print (pills.ts PILL_INKS: near-white on the tram blue). */
function chipTextTone(colour: string, tones: SchemaTones): string {
  try {
    return contrastRatio(colour, tones.halo) > contrastRatio(colour, tones.ink) ? tones.halo : tones.ink;
  } catch {
    return tones.halo;
  }
}

/** The end of a line is half again the size of an ordinary platform ring,
 *  and never under the floor, so it is still a disc where names begin. */
function terminalDiscRadius(stop: SchemaStop, scale: number, density: number): number {
  return Math.max(stop.r * scale, TERMINAL_MIN_RING_PX * density) * TERMINAL_DISC_SCALE;
}

/** Built by hand because the narrow context deliberately has no roundRect
 *  (and neither do the older browsers a kiosk can be left running on). */
function roundRectPath(ctx: SchemaContext, x: number, y: number, w: number, h: number, radius: number): void {
  const r = Math.min(radius, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + w - r, y);
  ctx.arc(x + w - r, y + r, r, -Math.PI / 2, 0);
  ctx.lineTo(x + w, y + h - r);
  ctx.arc(x + w - r, y + h - r, r, 0, Math.PI / 2);
  ctx.lineTo(x + r, y + h);
  ctx.arc(x + r, y + h - r, r, Math.PI / 2, Math.PI);
  ctx.lineTo(x, y + r);
  ctx.arc(x + r, y + r, r, Math.PI, -Math.PI / 2);
  ctx.closePath();
}

/** A row of numbered tabs under a terminal's name, one per line that ends
 *  there, each in that line's own ZET colour. */
function paintChips(ctx: SchemaContext, plans: readonly NamePlan[], tones: SchemaTones, density: number): void {
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.globalAlpha = 1;
  for (const plan of plans) {
    if (plan.chips.length === 0) continue;
    ctx.font = chipFont(plan.chipPx);
    let x = plan.x - plan.chipsWidth / 2;
    for (const chip of plan.chips) {
      if (vetExternal('headsign', chip.text, 'row') === null) continue;
      const centre = chip.at ?? { x: x + chip.w / 2, y: plan.chipY };
      roundRectPath(ctx, centre.x - chip.w / 2, centre.y - plan.chipHeight / 2, chip.w, plan.chipHeight, CHIP_RADIUS_PX * density);
      ctx.fillStyle = chip.colour;
      ctx.fill();
      ctx.fillStyle = chipTextTone(chip.colour, tones);
      ctx.fillText(chip.text, centre.x, centre.y);
      if (!chip.at) x += chip.w + CHIP_GAP_PX * density;
    }
  }
}

/** What one static repaint actually put on the canvas, counted rather than
 *  guessed: `schema-map.ts` writes it to `data-names` and `data-chips` so a
 *  browser proof can read the collision pass's outcome (F4) without diffing
 *  pixels. Nothing in the painting depends on it. */
export interface SchemaPaintCensus {
  /** Names the collision pass placed and inked at this scale. */
  names: number;
  /** Terminal chips painted, one per line ending at a placed terminal. */
  chips: number;
}

/** Only static work: repaint on size, viewport, selection or theme changes,
 *  never on an ordinary vehicle frame. ZET line colours are invariant;
 *  water, paper, circles and label ink come from the app's role tokens. */
export function paintSchema(ctx: SchemaContext, layout: SchemaLayout, tones: SchemaTones): SchemaPaintCensus {
  const { schema, viewport, density, w, h } = layout;
  const scale = viewport.scale * density;
  const point = (p: XY): XY => schemaPoint(p, viewport, density);
  const path = (pts: readonly XY[]): void => {
    ctx.beginPath();
    pts.forEach((p, i) => {
      const q = point(p);
      if (i === 0) ctx.moveTo(q.x, q.y);
      else ctx.lineTo(q.x, q.y);
    });
  };
  const census: SchemaPaintCensus = { names: 0, chips: 0 };
  ctx.clearRect(0, 0, w, h);
  ctx.save();
  ctx.globalAlpha = 1;
  ctx.fillStyle = tones.halo;
  ctx.fillRect(0, 0, w, h);
  ctx.beginPath();
  ctx.rect(0, 0, w, h);
  ctx.clip();
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  for (const water of schema.water) {
    path(water.pts);
    if (water.width === 0) {
      ctx.closePath();
      ctx.fillStyle = tones.water;
      ctx.fill();
    } else {
      ctx.strokeStyle = tones.water;
      ctx.lineWidth = water.width * scale;
      ctx.stroke();
    }
  }
  if (layout.trams) {
    // Line focus: the others first and faint, the one in focus last, so
    // nothing crossing it is painted over its ink.
    const focused = layout.lineFocus === true && layout.focusedRoute ? layout.focusedRoute : null;
    const ordered = focused === null
      ? schema.lines
      : [...schema.lines.filter((l) => l.route !== focused), ...schema.lines.filter((l) => l.route === focused)];
    for (const line of ordered) {
      ctx.globalAlpha = focused !== null && line.route !== focused ? SCHEMA_FOCUS_DIM_ALPHA : 1;
      path(line.pts);
      if (line.route === layout.selectedRoute || line.route === focused) {
        ctx.strokeStyle = tones.ink;
        ctx.lineWidth = line.width * scale + 2 * density;
        ctx.stroke();
      }
      ctx.strokeStyle = line.colour;
      ctx.lineWidth = line.width * scale;
      ctx.stroke();
    }
    // Nothing below a line -- a stop ring, a name, a terminal -- is dimmed.
    ctx.globalAlpha = 1;
    // The source has one ring per line/platform within a corridor. A
    // canonical named stop is its label/selection anchor, not another ring
    // invented halfway between the parallel lines.
    const stopsByName = new Map(schema.stops.map(s => [s.name, s]));
    const circles = new Map<string, { stop: Schema['stops'][number]; at: XY }>();
    for (const line of schema.lines) for (const entry of line.stops) {
      const stop = stopsByName.get(entry.name);
      if (!stop || !entry.ownCircle) continue;
      const at = pointAt(line, entry.u);
      const key = `${entry.name}:${at.x.toFixed(1)},${at.y.toFixed(1)}`;
      circles.set(key, { stop, at });
    }
    for (const { stop, at } of circles.values()) {
      const p = point(at);
      const radius = stop.r * scale;
      ctx.beginPath();
      ctx.arc(p.x, p.y, radius, stop.half ? -Math.PI / 2 : 0, stop.half ? Math.PI / 2 : Math.PI * 2);
      if (stop.half) ctx.closePath();
      ctx.fillStyle = stop.terminal ? tones.ink : tones.halo;
      ctx.fill();
      ctx.strokeStyle = tones.ink;
      // The source's 0.36-unit outlines remain visible at phone fit.
      ctx.lineWidth = Math.max(0.75 * density, 0.36 * scale);
      ctx.stroke();
    }
    // The names go on over the ordinary rings, which show through the
    // translucent halo, so a ring never covers a letter and a letter never
    // covers a ring; the pills on the canvas above drive over both.
    const plans = layout.labels ? planNames(ctx, layout, point, scale) : [];
    census.names = plans.length;
    census.chips = plans.reduce((n, plan) => n + plan.chips.length, 0);
    paintNames(ctx, plans, tones, density);
    // The end of a line is a mark of its own: a disc half again the size of
    // an ordinary platform ring, with a gap ring of paper cut into it.
    for (const stop of schema.stops) {
      if (!stop.terminal) continue;
      const p = point(stop);
      const radius = terminalDiscRadius(stop, scale, density);
      ctx.beginPath();
      ctx.arc(p.x, p.y, radius, 0, Math.PI * 2);
      ctx.fillStyle = tones.ink;
      ctx.fill();
      ctx.beginPath();
      ctx.arc(p.x, p.y, radius * TERMINAL_GAP_RATIO, 0, Math.PI * 2);
      ctx.strokeStyle = tones.halo;
      ctx.lineWidth = TERMINAL_GAP_PX * density;
      ctx.stroke();
    }
    // The chips belong to the name they sit under, and are drawn only where
    // that name was actually placed.
    paintChips(ctx, plans, tones, density);
    // One highlight per named stop, not a stack of overlapping large rings
    // for every line's tiny platform circle in that corridor. Last of all:
    // "this one" outranks every mark and every name under it.
    for (const name of new Set([layout.screenStop, layout.selectedStop].filter(Boolean))) {
      const stop = stopsByName.get(name!);
      if (!stop) continue;
      const p = point(stop);
      // Clear of whatever mark it rings: a terminal's disc is larger than
      // the platform ring, and a highlight inside it would be invisible.
      const marked = stop.terminal ? terminalDiscRadius(stop, scale, density) : stop.r * scale;
      ctx.beginPath();
      ctx.arc(p.x, p.y, Math.max(marked + 4 * density, 8 * density), 0, Math.PI * 2);
      ctx.strokeStyle = tones.ink;
      ctx.lineWidth = 2 * density;
      ctx.stroke();
    }
  }
  ctx.restore();
  return census;
}
