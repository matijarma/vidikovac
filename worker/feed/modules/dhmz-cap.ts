import { XMLValidator } from 'fast-xml-parser';
import type { FetchContext, Severity } from '../schema';
import type { FeedPayload, ItemInput } from '../payload';
import { compactData } from '../payload';
import { parseXml, xmlArray, xmlText } from '../xml';
import { isCalendarDate, isoOrUndefined } from '../time';

// DHMZ publishes one CAP 1.2 document for the whole country, with one <info>
// block per region and per language. Zagreb is EMMA_ID HR002; the areaDesc is a
// second, human-readable way of saying the same thing, so either identifies it.

export const CAP_URL = 'https://meteo.hr/upozorenja/cap_hr_today.xml';
export const ZAGREB_EMMA_ID = 'HR002';
export const ZAGREB_AREA_DESC = 'Zagrebačka regija';

export const CAP_SEVERITY: Record<string, Severity> = {
  Minor: 'minor',
  Moderate: 'moderate',
  Severe: 'severe',
  Extreme: 'extreme',
};

interface CapGeocode {
  valueName?: unknown;
  value?: unknown;
}
interface CapArea {
  areaDesc?: unknown;
  geocode?: CapGeocode | CapGeocode[];
}
interface CapInfo {
  language?: unknown;
  event?: unknown;
  certainty?: unknown;
  urgency?: unknown;
  severity?: unknown;
  onset?: unknown;
  expires?: unknown;
  description?: unknown;
  instruction?: unknown;
  area?: CapArea | CapArea[];
}
interface CapAlert {
  '@_xmlns'?: unknown;
  identifier?: unknown;
  sender?: unknown;
  sent?: unknown;
  status?: unknown;
  scope?: unknown;
  msgType?: unknown;
  info?: CapInfo | CapInfo[];
}

const ARRAY_PATHS = ['alert.info', 'alert.info.area', 'alert.info.area.geocode'];
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '';
const DATE_TIME = /^(\d{4})-(\d{2})-(\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

function capTime(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const parts = DATE_TIME.exec(value);
  if (!parts || !isCalendarDate({ year: Number(parts[1]), month: Number(parts[2]), day: Number(parts[3]) })) return undefined;
  return isoOrUndefined(value);
}

/** Validate the DHMZ public warning profile and fields we interpret, before finding Zagreb. */
function validAlert(value: unknown): value is CapAlert {
  if (!record(value) || value['@_xmlns'] !== 'urn:oasis:names:tc:emergency:cap:1.2' || value['#text'] !== undefined
    || !text(value.identifier) || !text(value.sender) || !capTime(value.sent)
    || value.status !== 'Actual' || value.scope !== 'Public' || (value.msgType !== 'Alert' && value.msgType !== 'Update')) return false;
  const infos = xmlArray(value.info);
  return infos.length > 0 && infos.every(info => {
    if (!record(info) || info['#text'] !== undefined || !text(info.event) || !text(info.severity)
      || (info.severity !== 'Unknown' && !Object.prototype.hasOwnProperty.call(CAP_SEVERITY, info.severity))) return false;
    for (const field of ['onset', 'expires']) if (info[field] !== undefined && !capTime(info[field])) return false;
    for (const field of ['language', 'certainty', 'urgency', 'description', 'instruction']) {
      if (info[field] !== undefined && typeof info[field] !== 'string') return false;
    }
    const areas = xmlArray(info.area);
    return areas.length > 0 && areas.every(area => {
      if (!record(area) || area['#text'] !== undefined || !text(area.areaDesc)) return false;
      return xmlArray(area.geocode).every(code => record(code) && code['#text'] === undefined && text(code.valueName) && text(code.value));
    });
  });
}

export function parseDhmzCap(xml: string): FeedPayload {
  if (XMLValidator.validate(xml) !== true) throw new Error('dhmz-cap-invalid-xml');
  const document = parseXml<{ alert?: unknown }>(xml, { arrayPaths: ARRAY_PATHS });
  const alert = document.alert;
  if (Object.keys(document).some(key => key !== 'alert' && !key.startsWith('?')) || !validAlert(alert)) {
    throw new Error('dhmz-cap-invalid-document');
  }
  const identifier = xmlText(alert.identifier);
  const idSeen = new Map<string, number>();

  const zagrebInfos = xmlArray(alert.info).filter((info) => zagrebArea(info) !== null);
  // DHMZ carries the same warning once per language (hr, en, ...) as sibling
  // <info> blocks; without this, every Zagreb warning rendered twice. Keep
  // only the Croatian block(s); fall back to the first block when none of the
  // Zagreb-matching blocks is Croatian (R-60).
  const hrInfos = zagrebInfos.filter((info) => xmlText(info.language).toLowerCase().startsWith('hr'));
  const selected = hrInfos.length > 0 ? hrInfos : zagrebInfos.slice(0, 1);

  const items: ItemInput[] = selected.map((info): ItemInput => {
    const language = xmlText(info.language) || 'hr';
    const summary = [xmlText(info.description), xmlText(info.instruction)]
      .filter(Boolean)
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim();
    return {
      id: uniqueItemId(idSeen, identifier, language, xmlText(info.event), xmlText(info.onset)),
      kind: 'warning',
      title: xmlText(info.event),
      ...(summary ? { summary } : {}),
      severity: CAP_SEVERITY[xmlText(info.severity)] ?? 'info',
      ...(isoOrUndefined(xmlText(info.onset)) ? { at: isoOrUndefined(xmlText(info.onset)) } : {}),
      ...(isoOrUndefined(xmlText(info.expires)) ? { until: isoOrUndefined(xmlText(info.expires)) } : {}),
      data: compactData({
        event: xmlText(info.event) || undefined,
        certainty: xmlText(info.certainty) || undefined,
        urgency: xmlText(info.urgency) || undefined,
      }),
    };
  });

  return { items, sourceUpdatedAt: capTime(alert.sent) };
}

// The document-level <identifier> is one per whole national file, and
// <language> is only 'hr'/'en' — neither varies per hazard. DHMZ can and does
// bundle several concurrently active warning types (thunderstorm, rain, wind)
// as separate <info> blocks in one document, and more than one can name
// Zagreb at once, so `identifier:language` alone can collide between two
// genuinely distinct, simultaneously active warnings. <event> and <onset>
// are what actually distinguishes one hazard window from another; the
// counter is a last-resort tie-breaker so the id is unique even if a future
// document ever repeats both (schema.ts documents id as unique per module).
function uniqueItemId(seen: Map<string, number>, identifier: string, language: string, event: string, onset: string): string {
  const base = `${identifier}:${language}:${event}${onset ? `@${onset}` : ''}`;
  const count = (seen.get(base) ?? 0) + 1;
  seen.set(base, count);
  return count === 1 ? base : `${base}#${count}`;
}

function zagrebArea(info: CapInfo): { areaDesc: string; emmaId?: string } | null {
  for (const area of xmlArray(info.area)) {
    const areaDesc = xmlText(area.areaDesc);
    const emmaId = xmlArray(area.geocode)
      .filter((code) => xmlText(code.valueName) === 'EMMA_ID')
      .map((code) => xmlText(code.value))
      .find(Boolean);
    if (emmaId === ZAGREB_EMMA_ID || areaDesc.includes(ZAGREB_AREA_DESC)) {
      return emmaId ? { areaDesc, emmaId } : { areaDesc };
    }
  }
  return null;
}

export async function fetchDhmzCap(ctx: FetchContext): Promise<FeedPayload> {
  const response = await ctx.fetch(CAP_URL);
  return parseDhmzCap(await response.text());
}
