import { describe, expect, it } from 'vitest';
import { deploymentReadiness } from '../../worker/twin/readiness';

const ok = (deploymentId: string, extra = {}) => ({ status: 'fulfilled' as const, value: { deploymentId, apiVersion: 1, ...extra } });
describe('deferred Durable Object deployment readiness', () => {
  it('requires matching Worker/Twin/Metrics/Catalogue versions and required capabilities', () => {
    expect(deploymentReadiness('new', ok('new'), ok('new', { statsPaging: true }), true, ok('new')).state).toBe('ready');
    expect(deploymentReadiness('new', ok('old'), ok('new', { statsPaging: true }), true, ok('new'))).toMatchObject({ state: 'updating', twin: { deploymentId: 'old' }, settleWithinSeconds: 360 });
    expect(deploymentReadiness('new', ok('new'), ok('new'), true).state).toBe('fault');
    expect(deploymentReadiness('new', ok('new'), ok('new'), false, ok('old')).state).toBe('updating');
  });
  it('reports missing new methods as updating, and real failures/missing metadata as faults', () => {
    const missing = { status: 'rejected' as const, reason: new Error('The RPC receiver does not implement health') };
    expect(deploymentReadiness('new', missing, ok('new'), false)).toMatchObject({ state: 'updating', twin: { reason: 'runtime-api-updating' } });
    expect(deploymentReadiness('new', { status: 'rejected', reason: new Error('storage failure') }, ok('new'), false).state).toBe('fault');
    expect(deploymentReadiness(null, ok('new'), ok('new'), false).state).toBe('fault');
  });
});
