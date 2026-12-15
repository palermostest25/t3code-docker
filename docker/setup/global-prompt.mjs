// Persistent Global System Prompt applied across all supported agent providers.
// Stores editable user preferences on the state volume and maintains a single
// delimited block inside the shared global AGENTS.md (and any separate provider
// instruction files, deduplicated by realpath) so instructions never duplicate
// and repository-specific rules stay intact.
import path from 'node:path';
import * as fsPromises from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import * as Context from './context.mjs';
import { AGENT_NAMES } from './agent-resources.mjs';
import { writeFileAtomic } from './atomic-write.mjs';

export const GLOBAL_PROMPT_START = '<!-- t3-global-prompt:start -->';
export const GLOBAL_PROMPT_END = '<!-- t3-global-prompt:end -->';
export const MAX_GLOBAL_PROMPT_BYTES = 48 * 1024;

export const DEFAULT_GLOBAL_PROMPT = [
  '- Never add Docker healthchecks unless explicitly requested.',
  '- Always use main for authorised changes to my repositories.',
  '- Commit and push completed changes directly to main, respecting branch protection.',
  '- Create versioned GitHub releases for completed software changes.',
  '- Publish Docker images to GHCR where applicable.',
  '- Include installers and compiled artifacts in releases where appropriate.',
  '- Ensure services automatically start after reboot and recover from crashes.',
  '- Implement automatic updates and rollback where practical.',
  '- Preserve persistent data, existing ports and domains.',
  '- Ensure Docker deployments are compatible with Arcane.',
  '- Make installation and setup as simple as possible.',
  '- Avoid unnecessary manual intervention.',
  '- Prefer modern, polished, responsive interfaces.',
  '- Use native interfaces for platform-specific applications where appropriate.',
  '- Test actual functionality before declaring something complete.',
  '- Fix genuine CI failures rather than hiding them.',
  '- Complete implementations end-to-end without leaving placeholders.',
  '- Prefer existing libraries and integrations over reinventing functionality.',
  '- Never expose credentials or perform destructive infrastructure changes without authorisation.',
].join('\n');

export function globalPromptPathFor(baseDir) {
  return path.join(baseDir, 'setup', 'global-prompt.json');
}

const revisionFor = state =>
  createHash('sha256')
    .update(JSON.stringify({ enabled: Boolean(state.enabled), content: String(state.content ?? '') }))
    .digest('hex');

const normalizeText = text => String(text ?? '').replace(/\r\n?/g, '\n').trim();

export function renderManagedBlock(content) {
  const body = normalizeText(content);
  if (!body) return '';
  return `${GLOBAL_PROMPT_START}\n## Global System Prompt\n\n${body}\n${GLOBAL_PROMPT_END}`;
}

const BLOCK_RE = new RegExp(
  `${GLOBAL_PROMPT_START.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[\\s\\S]*?${GLOBAL_PROMPT_END.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`,
  'g',
);

export function stripManagedBlock(existing) {
  const src = String(existing ?? '').replace(/\r\n?/g, '\n');
  const stripped = src
    .replace(BLOCK_RE, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return stripped ? `${stripped}\n` : '';
}

export function mergeManagedBlock(existing, content, enabled) {
  const withoutBlock = stripManagedBlock(existing);
  if (!enabled) return withoutBlock;
  const block = renderManagedBlock(content);
  if (!block) return withoutBlock;
  if (!withoutBlock) return `${block}\n`;
  return `${block}\n\n${withoutBlock}`;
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

async function existsLstat(io, file) {
  try {
    return await io.lstat(file);
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

export function createGlobalPromptService({ baseDir, home = '/home/t3', env = process.env, io } = {}) {
  if (!io) throw new Error('global prompt service needs an fs implementation');
  home = path.resolve(home || env.HOME || '/home/t3');
  baseDir = baseDir || env.T3CODE_HOME || path.join(home, '.t3');
  const storePath = globalPromptPathFor(baseDir);

  const readStore = async () => {
    try {
      const raw = await io.readFile(storePath, 'utf8');
      const parsed = JSON.parse(raw);
      const enabled = parsed?.enabled !== false;
      const content = typeof parsed?.content === 'string' ? parsed.content : DEFAULT_GLOBAL_PROMPT;
      const updatedAt = typeof parsed?.updatedAt === 'number' ? parsed.updatedAt : null;
      return { exists: true, enabled, content, updatedAt };
    } catch (error) {
      if (error?.code === 'ENOENT') {
        return { exists: false, enabled: true, content: DEFAULT_GLOBAL_PROMPT, updatedAt: null };
      }
      throw error;
    }
  };

  const writeStore = async ({ enabled, content }) => {
    const payload = {
      version: 1,
      enabled: Boolean(enabled),
      content: String(content ?? ''),
      updatedAt: Date.now(),
    };
    await writeFileAtomic(io, storePath, JSON.stringify(payload, null, 2) + '\n', 0o600);
    return payload;
  };

  const syncToAgents = async ({ enabled, content }) => {
    const canonical = Context.agentsMdPathFor(baseDir);
    const canonicalResolved = path.resolve(canonical);
    const active = Boolean(enabled) && Boolean(normalizeText(content));
    const syncedPaths = new Set();
    const appliedAgents = [];
    const skippedAgents = [];

    // 1. Update or clean the shared global AGENTS.md file on the state volume.
    const sharedStat = await existsLstat(io, canonical);
    if (sharedStat && sharedStat.isSymbolicLink()) {
      // Never rewrite through an operator-planted symlink.
      skippedAgents.push({ provider: 'shared', reason: 'Global AGENTS.md is a symlink' });
    } else {
      const currentShared = sharedStat ? await io.readFile(canonical, 'utf8').catch(() => '') : '';
      const nextShared = mergeManagedBlock(currentShared, content, active);
      if (nextShared) {
        if (nextShared !== currentShared || !sharedStat) {
          await writeFileAtomic(io, canonical, nextShared, 0o600);
        }
        syncedPaths.add(await io.realpath(canonical).catch(() => canonicalResolved));
      } else if (sharedStat) {
        // Removing the managed block left AGENTS.md empty: remove file and dangling symlinks.
        await io.rm(canonical, { force: true });
        for (const target of Context.agentsMdTargets(env, home)) {
          const st = await existsLstat(io, target.path);
          if (!st?.isSymbolicLink()) continue;
          const dest = path.resolve(path.dirname(target.path), await io.readlink(target.path));
          if (dest === canonicalResolved) {
            await io.rm(target.path, { force: true });
          }
        }
      }
    }

    // 2. Reconcile all 8 native agent global instruction paths without duplication.
    const targets = Context.agentsMdTargets(env, home);
    for (const target of targets) {
      const name = AGENT_NAMES[target.provider] || target.provider;
      try {
        // Respect provider precedence files (e.g. AGENTS.override.md for Codex/Pi).
        const candidates =
          target.provider === 'pi'
            ? ['AGENTS.override.md', 'AGENTS.md', 'AGENTS.MD', 'CLAUDE.md', 'CLAUDE.MD']
            : target.provider === 'codex'
              ? ['AGENTS.override.md', 'AGENTS.md']
              : null;
        const candidatePaths = candidates
          ? candidates.map(file => path.join(path.dirname(target.path), file))
          : [target.path];

        let activeFile = null;
        let activeStat = null;
        let hasBackup = false;
        for (const file of candidatePaths) {
          const st = await existsLstat(io, file);
          if (st && !activeFile) {
            activeFile = file;
            activeStat = st;
          }
          if (await existsLstat(io, file + '.t3-context-backup')) {
            hasBackup = true;
          }
        }

        if (!activeFile) {
          if (!active) {
            skippedAgents.push({ provider: target.provider, name, reason: 'Disabled' });
            continue;
          }
          // If the user explicitly disconnected this provider (left a backup), keep it disconnected.
          if (hasBackup) {
            skippedAgents.push({ provider: target.provider, name, reason: 'Disconnected by user' });
            continue;
          }
          await io.mkdir(path.dirname(target.path), { recursive: true });
          await io.symlink(canonicalResolved, target.path);
          appliedAgents.push({ provider: target.provider, name, path: target.path, mode: 'shared' });
          continue;
        }

        const resolved = await io.realpath(activeFile).catch(() => path.resolve(activeFile));
        if (resolved === canonicalResolved || syncedPaths.has(resolved)) {
          if (active) {
            appliedAgents.push({ provider: target.provider, name, path: activeFile, mode: 'shared' });
          } else {
            skippedAgents.push({ provider: target.provider, name, reason: 'Disabled' });
          }
          continue;
        }

        // Separate regular file: sync the managed block once while preserving user content.
        if (activeStat.isFile() || activeStat.isSymbolicLink()) {
          const current = await io.readFile(resolved, 'utf8');
          const next = mergeManagedBlock(current, content, active);
          if (next !== current) {
            if (next) {
              await writeFileAtomic(io, resolved, next, activeStat.mode & 0o777 || 0o600);
            } else {
              await io.rm(resolved, { force: true });
            }
          }
          syncedPaths.add(resolved);
          if (active) {
            appliedAgents.push({ provider: target.provider, name, path: activeFile, mode: 'separate' });
          } else {
            skippedAgents.push({ provider: target.provider, name, reason: 'Disabled' });
          }
        }
      } catch (error) {
        skippedAgents.push({
          provider: target.provider,
          name,
          reason: String(error?.message ?? error).slice(0, 160),
        });
      }
    }

    return { appliedAgents, skippedAgents };
  };

  const inspectAgents = async ({ enabled, content }) => {
    const canonicalResolved = path.resolve(Context.agentsMdPathFor(baseDir));
    const active = Boolean(enabled) && Boolean(normalizeText(content));
    const rows = [];
    for (const target of Context.agentsMdTargets(env, home)) {
      const name = AGENT_NAMES[target.provider] || target.provider;
      const candidates =
        target.provider === 'pi'
          ? ['AGENTS.override.md', 'AGENTS.md', 'AGENTS.MD', 'CLAUDE.md', 'CLAUDE.MD']
          : target.provider === 'codex'
            ? ['AGENTS.override.md', 'AGENTS.md']
            : null;
      const candidatePaths = candidates
        ? candidates.map(file => path.join(path.dirname(target.path), file))
        : [target.path];
      let activeFile = null;
      for (const file of candidatePaths) {
        if (await existsLstat(io, file)) {
          activeFile = file;
          break;
        }
      }
      if (!activeFile) {
        rows.push({ provider: target.provider, name, applied: false, mode: null });
        continue;
      }
      const resolved = await io.realpath(activeFile).catch(() => path.resolve(activeFile));
      const mode = resolved === canonicalResolved ? 'shared' : 'separate';
      let applied = false;
      if (active) {
        try {
          const text = await io.readFile(resolved, 'utf8');
          applied = text.includes(GLOBAL_PROMPT_START) && text.includes(GLOBAL_PROMPT_END);
        } catch {
          applied = false;
        }
      }
      rows.push({ provider: target.provider, name, applied, mode });
    }
    return rows;
  };

  const formatState = async state => {
    const agents = await inspectAgents(state);
    const bytes = Buffer.byteLength(state.content, 'utf8');
    return {
      ok: true,
      enabled: Boolean(state.enabled),
      content: state.content,
      defaultContent: DEFAULT_GLOBAL_PROMPT,
      isDefault: normalizeText(state.content) === normalizeText(DEFAULT_GLOBAL_PROMPT),
      bytes,
      maxBytes: MAX_GLOBAL_PROMPT_BYTES,
      revision: revisionFor(state),
      updatedAt: state.updatedAt,
      path: storePath,
      agents,
      appliedCount: agents.filter(agent => agent.applied).length,
      totalCount: agents.length,
    };
  };

  const initialize = () =>
    serialized(storePath, async () => {
      let state = await readStore();
      if (!state.exists) {
        state = await writeStore({ enabled: true, content: DEFAULT_GLOBAL_PROMPT });
      }
      await syncToAgents(state);
      return formatState(state);
    });

  const status = async () => {
    const state = await readStore();
    const agents = await inspectAgents(state);
    return {
      ok: true,
      enabled: Boolean(state.enabled),
      bytes: Buffer.byteLength(state.content, 'utf8'),
      revision: revisionFor(state),
      updatedAt: state.updatedAt,
      appliedCount: agents.filter(agent => agent.applied).length,
      totalCount: agents.length,
    };
  };

  const get = async () => {
    const state = await readStore();
    return formatState(state);
  };

  const save = ({ enabled, content, reset = false, revision } = {}) =>
    serialized(storePath, async () => {
      const current = await readStore();
      if (revision !== undefined && revision !== null && revision !== revisionFor(current)) {
        const err = new Error('Global System Prompt changed in another tab. Refresh before saving.');
        err.code = 'conflict';
        throw err;
      }
      const nextContent = reset
        ? DEFAULT_GLOBAL_PROMPT
        : content !== undefined
          ? String(content)
          : current.content;
      const nextEnabled = enabled !== undefined ? Boolean(enabled) : current.enabled;
      const bytes = Buffer.byteLength(nextContent, 'utf8');
      if (bytes > MAX_GLOBAL_PROMPT_BYTES) {
        const err = new Error(`Global System Prompt exceeds ${Math.floor(MAX_GLOBAL_PROMPT_BYTES / 1024)} KiB.`);
        err.code = 'too_large';
        throw err;
      }
      const saved = await writeStore({ enabled: nextEnabled, content: nextContent });
      const sync = await syncToAgents(saved);
      return { ...(await formatState(saved)), sync };
    });

  const reconcileExisting = () =>
    serialized(storePath, async () => {
      const state = await readStore();
      if (!state.exists) return null;
      await syncToAgents(state);
      return formatState(state);
    });

  return { initialize, reconcileExisting, status, get, save, syncToAgents };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href && process.argv.includes('--init')) {
  const home = process.env.HOME || '/home/t3';
  const baseDir = process.env.T3CODE_HOME || path.join(home, '.t3');
  const svc = createGlobalPromptService({ baseDir, home, env: process.env, io: fsPromises });
  await svc.initialize();
}
