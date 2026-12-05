// Page-level helpers for the Playwright tier: the local servers' origin, the synthetic visitor network of a local
// run and the values of .dev.vars a spec may need (the admin bypass, the engagement secret).
import { test, type Browser, type BrowserContext, type BrowserContextOptions } from '@playwright/test';
import { existsSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { parseDevVars } from './lib';
import { localNetworkHeaders } from '../scripts/local-network.mjs';
import { e2ePorts, localOrigin } from '../scripts/e2e-ports.mjs';

/** The local servers' ports, from E2E_PORT exactly as playwright.config.ts starts them. */
const PORTS = e2ePorts();
export const APP_URL = process.env.E2E_APP_URL ?? localOrigin(PORTS.app);
const RUN_ID = randomUUID();

/** A local test is one visitor network, not the combined traffic of every
 *  previous run. Hosted tests never send a synthetic Cloudflare address. */
export function localHeaders(base = APP_URL): Record<string, string> {
  return localNetworkHeaders(base, `${RUN_ID}:${test.info().testId}`);
}
export function localContext(browser: Browser, options: BrowserContextOptions = {}, base = APP_URL): Promise<BrowserContext> {
  return browser.newContext({ ...options, extraHTTPHeaders: { ...options.extraHTTPHeaders, ...localHeaders(base) } });
}
export async function isolateLocalNetwork(context: BrowserContext, base = APP_URL): Promise<void> {
  const headers = localHeaders(base);
  if (Object.keys(headers).length) await context.setExtraHTTPHeaders(headers);
}

/** A value from the environment, else from .dev.vars (gitignored; .dev.vars.example names every key). */
export function devVar(name: string): string | undefined {
  if (process.env[name]) return process.env[name];
  if (existsSync('.dev.vars')) return parseDevVars(readFileSync('.dev.vars', 'utf8'))[name];
  return undefined;
}

/** E2E_ADMIN_BYPASS from the environment, else from .dev.vars. */
export function adminBypassToken(): string | undefined {
  return devVar('E2E_ADMIN_BYPASS');
}
