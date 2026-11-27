import type { Env } from '../env';
import { catalogueStub } from '../do/catalogue-do';
import { twinStub } from '../do/twin-do';
import { metricsStub } from '../metrics';
import { MetricsDO } from '../metrics-do';
import { deploymentReadiness, type DeploymentReadiness } from '../twin/readiness';

/**
 * The deployment gate for captures and destructive maintenance: every
 * Durable Object answers with this Worker's deployment id (deferred object
 * code updates lag the front Worker by up to five minutes). The same verdict
 * as GET /api/admin/transit/health; the catalogue joins on request.
 */
export async function maintenanceReadiness(env: Env, includeCatalogue = false): Promise<DeploymentReadiness> {
  const [twin, metrics, catalogue] = await Promise.allSettled([
    Promise.resolve().then(() => twinStub(env).health()),
    Promise.resolve().then(() => metricsStub(env).runtimeIdentity()),
    ...(includeCatalogue ? [Promise.resolve().then(() => {
      const stub = catalogueStub(env);
      if (!stub) throw new Error('catalogue-binding-unavailable');
      return stub.runtimeIdentity();
    })] : []),
  ]);
  const requiredPaging = typeof (MetricsDO.prototype as unknown as { page?: unknown }).page === 'function';
  return deploymentReadiness(env.CF_VERSION_METADATA?.id ?? null, twin, metrics, requiredPaging, includeCatalogue ? catalogue : undefined);
}
