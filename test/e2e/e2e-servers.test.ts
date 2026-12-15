// Exercise the local harness lifecycle without starting a real server.
import { describe, expect, it, vi } from 'vitest';
import { serverCommands, startServers, waitReady } from '../../scripts/e2e-servers.mjs';
import { e2ePorts, localOrigin } from '../../scripts/e2e-ports.mjs';

const ports = e2ePorts({});
const APP = localOrigin(ports.app);

function fakeHost() {
  const events: string[] = [];
  const up = new Set<string>();
  let clock = 0;
  const state = { rootReadyAt: 0, rootStatus: 200 };
  const fetchImpl = async (url: string) => {
    const { origin, pathname } = new URL(url);
    events.push(`GET ${origin}${pathname}`);
    if (!up.has(origin)) throw new Error('ECONNREFUSED');
    if (pathname === '/kiosk/') return { status: 301 };
    if (pathname === '/') return { status: clock < state.rootReadyAt ? 404 : state.rootStatus };
    return { status: 200 };
  };
  return { events, up, state, fetchImpl, now: () => clock, sleep: async (ms: number) => { clock += ms; } };
}

describe('scripts/e2e-servers.mjs', () => {
  it('starts only the public app, with local bindings and a disabled live ZET upstream', () => {
    const commands = serverCommands(ports);
    expect(commands).toHaveLength(1);
    expect(commands[0]).toMatchObject({ name: 'app', port: ports.app });
    expect(commands[0].args).toEqual(['wrangler', 'dev', '--local', '--port', String(ports.app), '--inspector-port', String(ports.appInspector), '--var', 'APP_ENV:test', '--var', 'DEPLOYMENT_MODE:live', '--var', 'HISTORY_CANONICAL_FROM:1970-01-01', '--var', 'ZET_RT_URL:http://127.0.0.1:9/gtfs-rt-protobuf']);
    expect(serverCommands(e2ePorts({ E2E_PORT: '8797' })).map(s => s.port)).toEqual([8797]);
  });

  it('uses an explicitly supplied local replay upstream', () => {
    expect(serverCommands(ports, 'http://127.0.0.1:18726/gtfs-rt-protobuf')[0].args)
      .toContain('ZET_RT_URL:http://127.0.0.1:18726/gtfs-rt-protobuf');
  });

  it('waits for the current root assets despite a healthy Worker, ignoring the intentional kiosk redirect', async () => {
    const host = fakeHost();
    host.up.add(APP);
    host.state.rootReadyAt = 5_000;
    await waitReady(APP, host);
    expect(host.now()).toBeGreaterThanOrEqual(5_000);
    expect(host.events).toContain(`GET ${APP}/`);
    expect(host.events).not.toContain(`GET ${APP}/kiosk/`);
  });

  it.each([404, 301])('refuses a healthy Worker with root asset status %s', async (status) => {
    const host = fakeHost();
    host.up.add(APP);
    host.state.rootStatus = status;
    await expect(waitReady(APP, { ...host, timeoutMs: 3_000 })).rejects.toThrow(`/api/health 200, / ${status}`);
  });

  it('spawns one server and returns only after its current root is ready', async () => {
    const host = fakeHost();
    host.state.rootReadyAt = 4_000;
    const spawned: string[] = [];
    const started = await startServers({
      ports, fetchImpl: host.fetchImpl, sleep: host.sleep, now: host.now,
      spawnServer: server => {
        spawned.push(server.name);
        host.up.add(localOrigin(server.port));
        return { name: server.name, port: server.port, pid: 100 };
      },
    });
    expect(spawned).toEqual(['app']);
    expect(started).toEqual([{ name: 'app', port: ports.app, pid: 100 }]);
    expect(host.now()).toBeGreaterThanOrEqual(4_000);
  });

  it('does not spawn beside an occupied app port', async () => {
    const host = fakeHost();
    host.up.add(APP);
    const spawnServer = vi.fn(() => { throw new Error('must not spawn'); });
    await expect(startServers({ ports, ...host, spawnServer })).rejects.toThrow(`port ${ports.app} already answers`);
    expect(spawnServer).not.toHaveBeenCalled();
  });
});
