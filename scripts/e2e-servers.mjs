#!/usr/bin/env node
// The public app's local Playwright server. The retired short-session server
// is not needed. `start` waits for both the Worker and current built root;
// `status` checks them; `stop` stops only the process groups this helper owns.
// Local bindings alone do not prevent upstream HTTP, so the twin also gets
// Playwright's closed-loopback ZET URL (or an explicitly configured replay).
// Ports derive from E2E_PORT. Nothing here reads a hosted E2E_APP_URL.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { e2ePorts, localOrigin } from './e2e-ports.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
/** Where `start` records the process groups for `stop` (.wrangler/ is gitignored). */
export const STATE_FILE = '.wrangler/e2e-servers.json';
/** Ready means both the Worker and the current app's built root answer 200. */
export const READY_PATHS = Object.freeze(['/api/health', '/']);
/** A cold start is one `npm run build` plus workerd: about 30 s here, far more on a loaded host. */
export const READY_TIMEOUT_MS = 300_000;
export const POLL_MS = 1_000;

/**
 * @typedef {{ name: 'app', port: number, args: string[] }} ServerCommand
 * @typedef {{ name: string, port: number, pid: number, log?: string }} StartedServer
 */

/**
 * The same local-only app command as playwright.config.ts.
 * @param {import('./e2e-ports.mjs').E2EPorts} ports
 * @param {string} [zetUrl] A local replay; the default never reaches live ZET.
 * @returns {ServerCommand[]}
 */
export function serverCommands(ports, zetUrl = process.env.E2E_ZET_RT_URL ?? 'http://127.0.0.1:9/gtfs-rt-protobuf') {
  return [{ name: 'app', port: ports.app, args: ['wrangler', 'dev', '--local', '--port', String(ports.app), '--inspector-port', String(ports.appInspector), '--var', 'APP_ENV:test', '--var', 'DEPLOYMENT_MODE:live', '--var', 'HISTORY_CANONICAL_FROM:1970-01-01', '--var', `ZET_RT_URL:${zetUrl}`] }];
}

/**
 * Wait until every READY_PATHS answers 200 at `origin`. A healthy Worker alone
 * is not ready while the root assets are missing. Legacy redirects are not readiness probes.
 * @param {string} origin
 * @param {{ fetchImpl?: (url: string) => Promise<{ status: number }>, sleep?: (ms: number) => Promise<void>, now?: () => number, timeoutMs?: number }} [deps]
 * @returns {Promise<void>}
 */
export async function waitReady(origin, deps = {}) {
  const fetchImpl = deps.fetchImpl ?? ((url) => fetch(url, { redirect: 'manual' }));
  const sleep = deps.sleep ?? ((ms) => new Promise((done) => setTimeout(done, ms)));
  const now = deps.now ?? Date.now;
  const timeoutMs = deps.timeoutMs ?? READY_TIMEOUT_MS;
  const end = now() + timeoutMs;
  /** @type {Record<string, number | string>} */
  let last = {};
  for (;;) {
    last = {};
    for (const path of READY_PATHS) {
      try { last[path] = (await fetchImpl(`${origin}${path}`)).status; } catch (error) { last[path] = String(error instanceof Error ? error.message : error); }
    }
    if (READY_PATHS.every((path) => last[path] === 200)) return;
    if (now() >= end) throw new Error(`${origin} not ready after ${Math.round(timeoutMs / 1000)} s: ${READY_PATHS.map((path) => `${path} ${last[path]}`).join(', ')}`);
    await sleep(POLL_MS);
  }
}

/**
 * Start the app and wait for its built root. Refuse when its port already
 * answers: another run owns it. Returned process groups belong to this invocation.
 * @param {{ ports: import('./e2e-ports.mjs').E2EPorts, spawnServer: (server: ServerCommand) => StartedServer,
 *   fetchImpl?: (url: string) => Promise<{ status: number }>, sleep?: (ms: number) => Promise<void>, now?: () => number,
 *   timeoutMs?: number, log?: (line: string) => void }} deps
 * @returns {Promise<StartedServer[]>}
 */
export async function startServers(deps) {
  const log = deps.log ?? (() => {});
  const fetchImpl = deps.fetchImpl ?? ((url) => fetch(url, { redirect: 'manual' }));
  const servers = serverCommands(deps.ports);
  for (const server of servers) {
    const answered = await fetchImpl(`${localOrigin(server.port)}/api/health`).then(() => true, () => false);
    if (answered) throw new Error(`port ${server.port} already answers: another run owns it (stop it first, or set E2E_PORT)`);
  }
  /** @type {StartedServer[]} */
  const started = [];
  for (const server of servers) {
    started.push(deps.spawnServer(server));
    log(`${server.name} server starting on ${server.port} (pid ${started.at(-1)?.pid})`);
    await waitReady(localOrigin(server.port), { ...deps, fetchImpl });
    log(`${server.name} server ready: ${READY_PATHS.join(' and ')} answer 200`);
  }
  return started;
}

/** @param {ServerCommand} server @returns {StartedServer} */
function spawnDetached(server) {
  mkdirSync(resolve(ROOT, '.wrangler'), { recursive: true });
  const log = resolve(ROOT, `.wrangler/e2e-server-${server.name}.log`);
  const out = openSync(log, 'w');
  const child = spawn('npx', server.args, { cwd: ROOT, detached: true, stdio: ['ignore', out, out] });
  child.unref();
  if (child.pid === undefined) throw new Error(`could not start the ${server.name} server`);
  return { name: server.name, port: server.port, pid: child.pid, log };
}

/** @returns {StartedServer[]} */
function readState() {
  const file = resolve(ROOT, STATE_FILE);
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : [];
}

/** @param {StartedServer[]} servers */
function stop(servers) {
  for (const server of servers) {
    // Each server was spawned detached, so its pid is its process group: npx, wrangler and workerd go together.
    try { process.kill(-server.pid, 'SIGTERM'); console.log(`stopped ${server.name} (group ${server.pid})`); } catch { console.log(`${server.name} (group ${server.pid}) was not running`); }
  }
  rmSync(resolve(ROOT, STATE_FILE), { force: true });
}

async function main() {
  const command = process.argv[2];
  const ports = e2ePorts();
  if (command === 'start') {
    /** @type {StartedServer[]} */
    let started = [];
    try {
      started = await startServers({ ports, spawnServer: (server) => { const s = spawnDetached(server); started.push(s); return s; }, log: (line) => console.log(line) });
    } catch (error) {
      console.error(String(error instanceof Error ? error.message : error));
      if (started.length) stop(started);
      process.exit(1);
    }
    writeFileSync(resolve(ROOT, STATE_FILE), `${JSON.stringify(started, null, 2)}\n`);
    console.log(`app server ready; pids in ${STATE_FILE}; logs ${started.map((s) => s.log).join(', ')}`);
    return;
  }
  if (command === 'stop') return stop(readState());
  if (command === 'status') {
    for (const server of readState()) {
      const statuses = await Promise.all(READY_PATHS.map(async path => {
        const status = await fetch(`${localOrigin(server.port)}${path}`, { redirect: 'manual' }).then(r => r.status, () => 'down');
        return `${path} ${status}`;
      }));
      console.log(`${server.name} :${server.port} group ${server.pid} ${statuses.join(', ')}`);
    }
    return;
  }
  console.error('usage: node scripts/e2e-servers.mjs start|status|stop');
  process.exit(2);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
