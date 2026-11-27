// The arrival qualification registry: the only place a forecast cohort earns a
// public countdown on /api/city/arrivals (shared/city/arrival-evidence.ts).
//
// EMPTY until promotion (Wave 6, mid-December 2026). Until then every operator
// and model ETA is computed and logged as `shadow` and the public row shows the
// timetable time. The coordinator promotes a cohort by appending one entry per
// passing source/horizon cohort of the frozen holdout evaluation, in a reviewed
// commit that deploys through git (docs/statistika-v2-api.md, "Next departures:
// promotion"). Revoking is a commit that sets `qualificationStatus: 'revoked'`
// (or removes the entry); `validUntilMs` expires an entry on its own.
//
// An entry applies only while ALL of these equal the running deployment's:
// source, scope (mode, platform, route, direction, passage), horizon,
// methodVersion (ARRIVAL_METHOD_VERSIONS), catalogueVersion (the
// /api/statistika/v2/catalogue version) and compatibilityKey
// (arrivalCompatibilityKey of the deployed release's graphHash). A new
// catalogue or an incompatible geometry therefore drops back to the timetable
// without anyone touching this file.
import {
  ARRIVAL_QUALIFICATION_HORIZONS,
  type ArrivalQualification,
} from '../../shared/statistika-v2';
import { ARRIVAL_METHOD_VERSIONS } from '../../shared/city/arrival-evidence';

export const ARRIVAL_QUALIFICATIONS: readonly ArrivalQualification[] = Object.freeze([
  // Promotion appends entries here, for example:
  // {
  //   qualificationRegistryId: '<sha256 of the evaluator cohort record>',
  //   source: 'model',
  //   scope: { mode: 'tram', platformId: '106_1', routeId: '17', direction: 0, proxy: 'arrival' },
  //   methodVersion: 'arrival-twin-next-stop-v1',
  //   catalogueVersion: '<catalogueVersion>',
  //   compatibilityKey: 'graph:<release graphHash>',
  //   qualificationStatus: 'qualified',
  //   validatedAtMs: <holdout decision, epoch ms>,
  //   validUntilMs: <re-qualification deadline, epoch ms>,
  //   qualificationHorizon: '0-2m',
  //   reasons: [],
  // },
]);

const HEX64 = /^[0-9a-f]{64}$/;
const STATUSES = new Set(['shadow', 'qualified', 'revoked', 'expired']);

/** What is wrong with a registry, entry by entry; empty for a usable one. */
export function arrivalQualificationProblems(list: readonly ArrivalQualification[]): string[] {
  const out: string[] = [];
  const ids = new Set<string>();
  list.forEach((e, i) => {
    const at = `qualifications[${i}]`;
    if (!HEX64.test(e.qualificationRegistryId)) out.push(`${at}: qualificationRegistryId must be a sha256 hex fingerprint`);
    if (ids.has(e.qualificationRegistryId)) out.push(`${at}: duplicate qualificationRegistryId`);
    ids.add(e.qualificationRegistryId);
    if (e.source !== 'operator' && e.source !== 'model') out.push(`${at}: unknown source`);
    else if (e.methodVersion !== ARRIVAL_METHOD_VERSIONS[e.source]) out.push(`${at}: methodVersion is not the Worker's ${e.source} method`);
    if (!Object.prototype.hasOwnProperty.call(ARRIVAL_QUALIFICATION_HORIZONS, e.qualificationHorizon)) out.push(`${at}: unknown horizon`);
    if (!STATUSES.has(e.qualificationStatus)) out.push(`${at}: unknown status`);
    const s = e.scope;
    if (!s || (s.mode !== 'tram' && s.mode !== 'bus') || typeof s.platformId !== 'string' || !s.platformId || typeof s.routeId !== 'string' || !s.routeId
      || (s.direction !== 0 && s.direction !== 1) || (s.proxy !== 'arrival' && s.proxy !== 'terminal-departure')) out.push(`${at}: malformed scope`);
    if (typeof e.catalogueVersion !== 'string' || !e.catalogueVersion) out.push(`${at}: catalogueVersion missing`);
    if (typeof e.compatibilityKey !== 'string' || !e.compatibilityKey.startsWith('graph:')) out.push(`${at}: compatibilityKey must be graph:<graphHash>`);
    if (!Number.isSafeInteger(e.validatedAtMs) || !Number.isSafeInteger(e.validUntilMs) || e.validUntilMs <= e.validatedAtMs) out.push(`${at}: validity window malformed`);
    if (!Array.isArray(e.reasons)) out.push(`${at}: reasons must be an array`);
  });
  return out;
}

/** The registry the route consults: a malformed one qualifies nothing (fail closed). */
export function arrivalRegistry(list: readonly ArrivalQualification[] = ARRIVAL_QUALIFICATIONS): { entries: readonly ArrivalQualification[]; problems: string[] } {
  const problems = arrivalQualificationProblems(list);
  return { entries: problems.length === 0 ? list : [], problems };
}
