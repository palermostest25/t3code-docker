// Service controller for Remote Dev Boxes: manages persistent machine configs,
// automatic background health monitoring / reconnection tracking, onboarding
// script generation, and automatic agent MCP + Skill synchronization.
import path from 'node:path';
import { createDevBoxesStore, redactDevBox } from './store.mjs';
import { createDevBoxClient } from './client.mjs';
import { generateInstaller } from './installers.mjs';
import { syncDevBoxMcp, syncDevBoxSkill } from './agent-sync.mjs';

const problem = (code, message) => Object.assign(new Error(message), { code });

export function createDevBoxesService({
  baseDir,
  home = '/home/t3',
  env = process.env,
  io,
  fetchImpl = fetch,
  pollIntervalMs = 60_000,
} = {}) {
  if (!io) throw new Error('devboxes service needs an fs implementation');
  home = path.resolve(home || env.HOME || '/home/t3');
  baseDir = baseDir || env.T3CODE_HOME || path.join(home, '.t3');

  const store = createDevBoxesStore({ io, baseDir });
  const runtimeState = new Map();
  let monitorTimer = null;
  let lastAgentSync = null;

  const getRuntime = machine => {
    if (machine.enabled === false) {
      return { state: 'disabled', checkedAt: null, lastSeenAt: runtimeState.get(machine.id)?.lastSeenAt || null };
    }
    return (
      runtimeState.get(machine.id) || {
        state: 'unknown',
        checkedAt: null,
        lastSeenAt: null,
        latencyMs: null,
        capabilities: [],
        screen: null,
        hostname: null,
        error: null,
      }
    );
  };

  const probeMachine = async (machine, { timeoutMs = 6000, retries = 1 } = {}) => {
    if (machine.enabled === false) {
      const rt = { state: 'disabled', checkedAt: Date.now(), lastSeenAt: runtimeState.get(machine.id)?.lastSeenAt || null };
      runtimeState.set(machine.id, rt);
      return rt;
    }
    const prev = runtimeState.get(machine.id);
    try {
      const client = createDevBoxClient(machine, { fetchImpl, maxRetries: retries, baseDelayMs: 250 });
      const info = await client.health({ timeoutMs, retries });
      const rt = {
        state: 'online',
        checkedAt: Date.now(),
        lastSeenAt: Date.now(),
        latencyMs: info.latencyMs ?? null,
        capabilities: Array.isArray(info.capabilities) ? info.capabilities : ['shell', 'files'],
        screen: info.screen || null,
        hostname: info.hostname || null,
        user: info.user || null,
        arch: info.arch || null,
        version: info.version || null,
        interactiveDesktop: Boolean(info.interactiveDesktop),
        uptimeSec: typeof info.uptimeSec === 'number' ? info.uptimeSec : null,
        error: null,
      };
      runtimeState.set(machine.id, rt);
      return rt;
    } catch (error) {
      const rt = {
        state: 'offline',
        checkedAt: Date.now(),
        lastSeenAt: prev?.lastSeenAt || null,
        latencyMs: null,
        capabilities: prev?.capabilities || [],
        screen: prev?.screen || null,
        hostname: prev?.hostname || null,
        error: String(error?.message ?? error).slice(0, 240),
      };
      runtimeState.set(machine.id, rt);
      return rt;
    }
  };

  const syncAgents = async () => {
    const data = await store.read();
    if (data.error) return { ok: false, error: data.error };
    const [skill, mcp] = await Promise.all([
      syncDevBoxSkill({ io, home, env, machines: data.machines, runtimeMap: runtimeState }),
      syncDevBoxMcp({ io, baseDir, home, env, machines: data.machines }),
    ]);
    lastAgentSync = { at: Date.now(), skill, mcp };
    return { ok: true, skill, mcp };
  };

  const checkAll = async () => {
    const data = await store.read();
    if (data.error) return [];
    const results = await Promise.all(
      data.machines.filter(m => m.enabled !== false).map(m => probeMachine(m, { timeoutMs: 5000, retries: 1 })),
    );
    if (data.machines.some(m => m.enabled !== false)) {
      await syncDevBoxSkill({ io, home, env, machines: data.machines, runtimeMap: runtimeState }).catch(() => {});
    }
    return results;
  };

  const startMonitor = () => {
    if (monitorTimer) return;
    void checkAll().catch(() => {});
    monitorTimer = setInterval(() => {
      void checkAll().catch(() => {});
    }, pollIntervalMs);
    if (typeof monitorTimer.unref === 'function') monitorTimer.unref();
  };

  const stopMonitor = () => {
    if (monitorTimer) {
      clearInterval(monitorTimer);
      monitorTimer = null;
    }
  };

  const findMachine = async id => {
    const data = await store.read();
    if (data.error) throw problem('unavailable', data.error);
    const machine = data.machines.find(m => m.id === id);
    if (!machine) throw problem('missing', `Dev box '${id}' not found.`);
    return machine;
  };

  const initialize = async () => {
    const data = await store.read();
    if (!data.error && data.machines.length > 0) {
      await syncAgents();
    }
    return statusSummary();
  };

  const statusSummary = async () => {
    const data = await store.read();
    if (data.error) return { ok: false, count: 0, online: 0, error: data.error };
    const enabled = data.machines.filter(m => m.enabled !== false);
    const online = enabled.filter(m => runtimeState.get(m.id)?.state === 'online').length;
    return {
      ok: true,
      count: data.machines.length,
      enabledCount: enabled.length,
      online,
    };
  };

  const list = async ({ refresh = false } = {}) => {
    if (refresh) await checkAll();
    const data = await store.read();
    if (data.error) throw problem('unavailable', data.error);
    return {
      ok: true,
      path: data.path,
      revision: data.revision,
      machines: data.machines.map(m => redactDevBox(m, getRuntime(m))),
      agentSync: lastAgentSync,
    };
  };

  const create = async input => {
    const { machine, revision } = await store.create(input);
    const agentSync = await syncAgents();
    const installer = generateInstaller(machine);
    return {
      ok: true,
      machine: redactDevBox(machine, getRuntime(machine)),
      revision,
      installer,
      agentSync,
    };
  };

  const update = async (id, patch) => {
    const { machine, revision } = await store.update(id, patch);
    if (machine.enabled === false) {
      runtimeState.set(id, { state: 'disabled', checkedAt: Date.now(), lastSeenAt: runtimeState.get(id)?.lastSeenAt || null });
    }
    const agentSync = await syncAgents();
    return {
      ok: true,
      machine: redactDevBox(machine, getRuntime(machine)),
      revision,
      agentSync,
    };
  };

  const rotateToken = async id => {
    const { machine, revision } = await store.rotateToken(id);
    const installer = generateInstaller(machine);
    return {
      ok: true,
      machine: redactDevBox(machine, getRuntime(machine)),
      revision,
      installer,
    };
  };

  const remove = async id => {
    const { removed, revision } = await store.remove(id);
    runtimeState.delete(id);
    const agentSync = await syncAgents();
    return { ok: true, removed, revision, agentSync };
  };

  const testMachine = async id => {
    const machine = await findMachine(id);
    const rt = await probeMachine(machine, { timeoutMs: 8000, retries: 2 });
    await syncDevBoxSkill({
      io,
      home,
      env,
      machines: (await store.read()).machines,
      runtimeMap: runtimeState,
    }).catch(() => {});
    return {
      ok: rt.state === 'online',
      machine: redactDevBox(machine, rt),
      runtime: rt,
    };
  };

  const screenshot = async (id, opts = {}) => {
    const machine = await findMachine(id);
    if (machine.enabled === false) throw problem('disabled', `Dev box '${id}' is disabled.`);
    const client = createDevBoxClient(machine, { fetchImpl });
    const shot = await client.screenshot({ scale: opts.scale ?? 0.75, ...opts });
    return {
      ok: true,
      id: machine.id,
      mimeType: shot.mimeType,
      base64: shot.base64,
      bytes: shot.bytes,
      screenWidth: shot.screenWidth,
      screenHeight: shot.screenHeight,
      imageWidth: shot.imageWidth,
      imageHeight: shot.imageHeight,
      latencyMs: shot.latencyMs,
    };
  };

  const installerFor = async id => {
    const machine = await findMachine(id);
    return {
      ok: true,
      machine: redactDevBox(machine, getRuntime(machine)),
      installer: generateInstaller(machine),
    };
  };

  return {
    initialize,
    startMonitor,
    stopMonitor,
    statusSummary,
    list,
    create,
    update,
    rotateToken,
    remove,
    testMachine,
    screenshot,
    installerFor,
    syncAgents,
    checkAll,
  };
}
