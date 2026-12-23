// What every part of the page is made of: the files it was given, the words of both files, and the small pieces of text.
import type { CrossingsFacts } from '../../../shared/stats/crossing-facts';
import type { AppFacts } from '../../../shared/stats/app-facts';
import type { ModelFacts } from '../../../shared/stats/model-facts';
import type { NowFacts } from '../../../shared/stats/now-facts';
import type { PageFacts } from '../../../shared/stats/page-facts';
import { h } from './dom';
import type { Live } from './live';
import type { More } from './more-words';
import type { Column } from './plots';
import type { Centre } from './centre';
import type { Ride } from './ride-model';
import type { Format, Lang, Words } from './words';

export interface Crossing { id: string; name: string; at: [number, number]; approaches?: { compass: string; street: string | null }[] }
export interface Stop { id: string; name: string; routes: string[] }
/** What the build counted in the repository (scripts/build-code-facts.mjs). */
export interface CodeFacts { files: number; lines: Record<string, number>; history: { commits: number; since: string; weeks: [string, number][] } | null }
/** Everything but `page` may be missing: the parts that need it are then left out. */
export interface Loaded { page: PageFacts; app: AppFacts | null; model: ModelFacts | null; now: NowFacts | null; code: CodeFacts | null; ride: Ride | null; centre: Centre | null; details: CrossingsFacts | null; crossings: Map<string, Crossing>; stops: Map<string, Stop> }

export interface PageOptions { lightweight: boolean; reducedMotion: boolean; lang: Lang; onLang(lang: Lang): void; /** Inside the app: the document, its title, language and address are the app's. */ inApp?: boolean }
export interface Tools { w: Words; m: More; f: Format; o: PageOptions; live: Live }
export interface Part { id: string; nav(tools: Tools): string; draw(d: Loaded, tools: Tools): Node[] | null }

export const toneOf = (seconds: number): Column['tone'] => (seconds < -60 ? 'early' : seconds >= 300 ? 'late' : 'even');
export const dayTone = (seconds: number): Column['tone'] => (seconds < 0 ? 'early' : 'late');
export const paragraph = (text: string): HTMLElement => h('p', { class: 'gs-text' }, text);
export const note = (text: string): HTMLElement => h('p', { class: 'gs-note' }, text);
export const heading = (id: string, text: string): HTMLElement => h('h3', { id: `${id}-h` }, text);
export const facts = (entries: [value: string, name: string][]): HTMLElement => h('dl', { class: 'gs-facts' }, ...entries.map(([value, name]) => h('div', null, h('dt', null, name), h('dd', null, value))));
/** First, middle and last of a row of days. */
export const dayTicks = (days: readonly string[], f: Format): Map<number, string> => new Map([0, Math.floor((days.length - 1) / 2), days.length - 1].map((i) => [i, f.shortDay(days[i])]));
/** Hours from 4 in the morning: the night after belongs to the evening before it. */
export const HOURS = Array.from({ length: 24 }, (_, i) => (i + 4) % 24);
