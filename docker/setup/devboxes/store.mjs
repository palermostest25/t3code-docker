// Persistent store for Remote Dev Boxes (Windows, Linux, macOS).
// Credentials (Bearer tokens) are stored with 0o600 permissions on the state
// volume and redacted from list/status views unless explicitly requested for
// generating an authenticated onboarding script.
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { writeFileAtomic } from '../atomic-write.mjs';

export const DEVBOX_OS = Object.freeze(['windows', 'linux', 'macos']);
// personal: someone uses this machine too, so it keeps asking before admin
// changes. dedicated: an always-on machine (usually a VM) that only agents use;
// on Windows its installer signs in by itself, approves UAC without a prompt,
// never sleeps or locks, and runs the agent as administrator.
export const DEVBOX_KINDS = Object.freeze(['personal', 'dedicated']);
export const DEVBOX_PROTOCOLS = Object.freeze(['http', 'https']);
export const DEFAULT_DEVBOX_PORT = 3847;

const ID_RE = /^[a-z0-9][a-z0-9-]{0,47}$/;
const HOST_RE = /^[a-zA-Z0-9._:\-[\]]{1,253}$/;

const problem = (code, message) => Object.assign(new Error(message), { code });

export function devBoxesStorePathFor(baseDir) {
  return path.join(baseDir, 'setup', 'devboxes.json');
}

export function generateDevBoxToken() {
  return randomBytes(32).toString('hex');
}

export function tokenFingerprint(token) {
  if (!token) return null;
  return createHash('sha256').update(String(token)).digest('hex').slice(0, 12);
}

export function slugifyDevBoxId(name) {
  return String(name ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
}

export function validateDevBoxInput(input, { existing = null } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw problem('invalid', 'Expected a dev box configuration object.');
  }
  const name = String(input.name ?? existing?.name ?? '').trim();
  if (!name || name.length > 80) {
    throw problem('invalid', 'Machine name must be between 1 and 80 characters.');
  }
  const id = existing
    ? existing.id
    : String(input.id ?? slugifyDevBoxId(name)).trim().toLowerCase();
  if (!ID_RE.test(id)) {
    throw problem('invalid', 'Machine ID must use lowercase letters, digits, and hyphens (max 48 chars).');
  }
  const os = String(input.os ?? existing?.os ?? 'windows').trim().toLowerCase();
  if (!DEVBOX_OS.includes(os)) {
    throw problem('invalid', `Unsupported OS '${os}'. Choose windows, linux, or macos.`);
  }
  const kind = String(input.kind ?? existing?.kind ?? 'personal').trim().toLowerCase();
  if (!DEVBOX_KINDS.includes(kind)) {
    throw problem('invalid', `Unsupported machine type '${kind}'. Choose personal or dedicated.`);
  }
  const rawHost = String(input.host ?? existing?.host ?? '').trim();
  if (!rawHost || !HOST_RE.test(rawHost) || rawHost.includes('://') || rawHost.includes('/') || rawHost.includes('@')) {
    throw problem('invalid', 'Enter a valid hostname or IP address without http:// or paths.');
  }
  const portValue = input.port ?? existing?.port ?? DEFAULT_DEVBOX_PORT;
  const port = Number(portValue);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw problem('invalid', 'Port must be an integer between 1 and 65535.');
  }
  const protocol = String(input.protocol ?? existing?.protocol ?? 'http').trim().toLowerCase();
  if (!DEVBOX_PROTOCOLS.includes(protocol)) {
    throw problem('invalid', 'Protocol must be http or https.');
  }
  const notes = String(input.notes ?? existing?.notes ?? '').trim().slice(0, 500);
  const enabled = input.enabled !== undefined ? Boolean(input.enabled) : existing ? existing.enabled !== false : true;
  const token =
    typeof input.token === 'string' && input.token.trim().length >= 16
      ? input.token.trim()
      : existing?.token || generateDevBoxToken();

  const now = Date.now();
  return {
    id,
    name,
    os,
    kind,
    host: rawHost,
    port,
    protocol,
    token,
    notes,
    enabled,
    createdAt: existing?.createdAt || now,
    updatedAt: now,
  };
}

export function redactDevBox(machine, runtime = null) {
  if (!machine) return null;
  const { token, ...rest } = machine;
  return {
    ...rest,
    hasToken: Boolean(token),
    tokenFingerprint: tokenFingerprint(token),
    baseUrl: baseUrlFor(machine),
    ...(runtime ? { runtime } : {}),
  };
}

export function baseUrlFor(machine) {
  const host = machine.host.includes(':') && !machine.host.startsWith('[') ? `[${machine.host}]` : machine.host;
  return `${machine.protocol || 'http'}://${host}:${machine.port || DEFAULT_DEVBOX_PORT}`;
}

const queues = new Map();
async function serialized(key, work) {
  const prev = queues.get(key) ?? Promise.resolve();
  const next = prev.catch(() => {}).then(work);
  queues.set(key, next);
  try {
    return await next;
  } finally {
    if (queues.get(key) === next) queues.delete(key);
  }
}

export async function readDevBoxesStore(io, baseDir) {
  const file = devBoxesStorePathFor(baseDir);
  try {
    const raw = await io.readFile(file, 'utf8');
    const parsed = JSON.parse(raw);
    const machines = Array.isArray(parsed?.machines) ? parsed.machines : [];
    const revision = createHash('sha256').update(raw).digest('hex');
    return { path: file, present: true, machines, revision, error: null };
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return { path: file, present: false, machines: [], revision: null, error: null };
    }
    return {
      path: file,
      present: true,
      machines: [],
      revision: null,
      error: String(error?.message ?? error),
    };
  }
}

async function writeDevBoxesStore(io, baseDir, machines) {
  const file = devBoxesStorePathFor(baseDir);
  const content = JSON.stringify({ version: 1, machines }, null, 2) + '\n';
  await writeFileAtomic(io, file, content, 0o600);
  const revision = createHash('sha256').update(content).digest('hex');
  return { path: file, machines, revision };
}

export function createDevBoxesStore({ io, baseDir }) {
  const file = devBoxesStorePathFor(baseDir);
  const read = () => readDevBoxesStore(io, baseDir);

  const create = input =>
    serialized(file, async () => {
      const store = await read();
      if (store.error) throw problem('unavailable', store.error);
      const machine = validateDevBoxInput(input);
      if (store.machines.some(item => item.id === machine.id)) {
        throw problem('conflict', `A dev box with ID '${machine.id}' already exists.`);
      }
      const next = [...store.machines, machine];
      const saved = await writeDevBoxesStore(io, baseDir, next);
      return { machine, revision: saved.revision };
    });

  const update = (id, patch) =>
    serialized(file, async () => {
      const store = await read();
      if (store.error) throw problem('unavailable', store.error);
      const index = store.machines.findIndex(item => item.id === id);
      if (index < 0) throw problem('missing', `Dev box '${id}' not found.`);
      const updated = validateDevBoxInput(patch, { existing: store.machines[index] });
      const next = [...store.machines];
      next[index] = updated;
      const saved = await writeDevBoxesStore(io, baseDir, next);
      return { machine: updated, revision: saved.revision };
    });

  const rotateToken = id =>
    serialized(file, async () => {
      const store = await read();
      if (store.error) throw problem('unavailable', store.error);
      const index = store.machines.findIndex(item => item.id === id);
      if (index < 0) throw problem('missing', `Dev box '${id}' not found.`);
      const updated = {
        ...store.machines[index],
        token: generateDevBoxToken(),
        updatedAt: Date.now(),
      };
      const next = [...store.machines];
      next[index] = updated;
      const saved = await writeDevBoxesStore(io, baseDir, next);
      return { machine: updated, revision: saved.revision };
    });

  const remove = id =>
    serialized(file, async () => {
      const store = await read();
      if (store.error) throw problem('unavailable', store.error);
      const index = store.machines.findIndex(item => item.id === id);
      if (index < 0) throw problem('missing', `Dev box '${id}' not found.`);
      const next = store.machines.filter(item => item.id !== id);
      const saved = await writeDevBoxesStore(io, baseDir, next);
      return { removed: id, revision: saved.revision };
    });

  return { path: file, read, create, update, rotateToken, remove };
}
