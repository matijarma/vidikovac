/** Deferred DO code updates may lag the front Worker by up to five minutes. */
export const DEPLOYMENT_SETTLE_SECONDS = 360;
export interface ReadinessPart { state: 'ready' | 'updating' | 'fault'; deploymentId: string | null; reason?: string }
export interface DeploymentReadiness {
  state: 'ready' | 'updating' | 'fault'; expectedDeploymentId: string | null; settleWithinSeconds: number;
  twin: ReadinessPart; metrics: ReadinessPart; catalogue?: ReadinessPart;
}
type Identity = { deploymentId: string | null; apiVersion?: number; version?: number; statsPaging?: boolean };

function part(result: PromiseSettledResult<Identity>, expected: string | null, requiresPaging: boolean): ReadinessPart {
  if (!expected) return { state: 'fault', deploymentId: null, reason: 'version-metadata-unavailable' };
  if (result.status === 'rejected') {
    const message = result.reason instanceof Error ? result.reason.message : String(result.reason);
    return /does not implement|not implemented|no such method|method.*not.*found/i.test(message)
      ? { state: 'updating', deploymentId: null, reason: 'runtime-api-updating' }
      : { state: 'fault', deploymentId: null, reason: 'runtime-unavailable' };
  }
  const value = result.value;
  if (typeof value !== 'object' || value === null) return { state: 'fault', deploymentId: null, reason: 'runtime-identity-invalid' };
  if (typeof value.deploymentId !== 'string') return { state: 'fault', deploymentId: null, reason: 'runtime-version-unavailable' };
  if (value.deploymentId !== expected) return { state: 'updating', deploymentId: value.deploymentId, reason: 'runtime-version-updating' };
  if ((value.apiVersion ?? value.version) !== 1 || (requiresPaging && value.statsPaging !== true)) {
    return { state: 'fault', deploymentId: value.deploymentId, reason: 'runtime-capability-mismatch' };
  }
  return { state: 'ready', deploymentId: value.deploymentId };
}

export function deploymentReadiness(expected: string | null, twin: PromiseSettledResult<Identity>, metrics: PromiseSettledResult<Identity>, requiresPaging: boolean, catalogue?: PromiseSettledResult<Identity>): DeploymentReadiness {
  const a = part(twin, expected, false), b = part(metrics, expected, requiresPaging);
  const c = catalogue ? part(catalogue, expected, false) : undefined;
  const all = [a, b, ...(c ? [c] : [])];
  const state = all.some(p => p.state === 'fault') ? 'fault' : all.some(p => p.state === 'updating') ? 'updating' : 'ready';
  return { state, expectedDeploymentId: expected, settleWithinSeconds: DEPLOYMENT_SETTLE_SECONDS, twin: a, metrics: b, ...(c ? { catalogue: c } : {}) };
}
