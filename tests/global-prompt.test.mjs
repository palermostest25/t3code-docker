import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import {
  DEFAULT_GLOBAL_PROMPT,
  GLOBAL_PROMPT_END,
  GLOBAL_PROMPT_START,
  createGlobalPromptService,
  globalPromptPathFor,
  mergeManagedBlock,
  stripManagedBlock,
} from '../docker/setup/global-prompt.mjs';
import { agentsMdPathFor, agentsMdTargets } from '../docker/setup/context.mjs';

async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 't3-gp-test-'));
  const home = path.join(root, 'home');
  const baseDir = path.join(home, '.t3');
  await fs.mkdir(baseDir, { recursive: true });
  return {
    root,
    home,
    baseDir,
    env: { HOME: home, T3CODE_HOME: baseDir },
    cleanup: () => fs.rm(root, { recursive: true, force: true }),
  };
}

test('default global prompt contains all required user preferences', () => {
  const expectedPhrases = [
    'Never add Docker healthchecks unless explicitly requested',
    'Always use main for authorised changes to my repositories',
    'Commit and push completed changes directly to main',
    'Create versioned GitHub releases',
    'Publish Docker images to GHCR',
    'Include installers and compiled artifacts',
    'automatically start after reboot and recover from crashes',
    'automatic updates and rollback',
    'Preserve persistent data, existing ports and domains',
    'compatible with Arcane',
    'installation and setup as simple as possible',
    'Avoid unnecessary manual intervention',
    'modern, polished, responsive interfaces',
    'native interfaces for platform-specific applications',
    'Test actual functionality before declaring something complete',
    'Fix genuine CI failures rather than hiding them',
    'without leaving placeholders',
    'existing libraries and integrations',
    'Never expose credentials or perform destructive infrastructure changes',
  ];
  for (const phrase of expectedPhrases) {
    assert.ok(DEFAULT_GLOBAL_PROMPT.includes(phrase), `Missing preference: ${phrase}`);
  }
});

test('mergeManagedBlock avoids duplication and preserves custom user content', () => {
  const custom = '# My Repo/Custom Rules\n\nKeep this untouched.\n';
  const once = mergeManagedBlock(custom, '- Prefer TypeScript', true);
  const twice = mergeManagedBlock(once, '- Prefer TypeScript', true);
  assert.equal(once, twice);
  assert.equal(once.split(GLOBAL_PROMPT_START).length - 1, 1);
  assert.equal(once.split(GLOBAL_PROMPT_END).length - 1, 1);
  assert.ok(once.includes('Keep this untouched.'));

  const disabled = mergeManagedBlock(once, '- Prefer TypeScript', false);
  assert.equal(disabled, custom);
  assert.equal(stripManagedBlock(disabled), custom);
});

test('initialize prepopulates defaults, persists across restarts, and links all 8 agents', async () => {
  const f = await fixture();
  try {
    const svc = createGlobalPromptService({ baseDir: f.baseDir, home: f.home, env: f.env, io: fs });
    const init = await svc.initialize();
    assert.equal(init.enabled, true);
    assert.equal(init.isDefault, true);
    assert.equal(init.appliedCount, 8);
    assert.equal(init.totalCount, 8);

    // Persisted store file has 0600 permissions.
    const stat = await fs.stat(globalPromptPathFor(f.baseDir));
    assert.equal(stat.mode & 0o777, 0o600);

    // Every single agent target resolves to the shared AGENTS.md with the prompt.
    const canonical = path.resolve(agentsMdPathFor(f.baseDir));
    for (const target of agentsMdTargets(f.env, f.home)) {
      const resolved = await fs.realpath(target.path);
      assert.equal(resolved, canonical, `${target.provider} should link to shared AGENTS.md`);
      const text = await fs.readFile(resolved, 'utf8');
      assert.ok(text.includes('Never add Docker healthchecks'));
      assert.equal(text.split(GLOBAL_PROMPT_START).length - 1, 1);
    }

    // Edit and save; verify persistence across a simulated container restart.
    const edited = await svc.save({ content: '- Always write concise tests.', revision: init.revision });
    assert.equal(edited.isDefault, false);
    assert.equal(edited.appliedCount, 8);

    // Optimistic locking catches stale revisions.
    await assert.rejects(
      () => svc.save({ content: '- Stale edit', revision: init.revision }),
      err => err.code === 'conflict',
    );

    // Simulate container restart with a fresh service instance.
    const restarted = createGlobalPromptService({ baseDir: f.baseDir, home: f.home, env: f.env, io: fs });
    const afterRestart = await restarted.initialize();
    assert.equal(afterRestart.content, '- Always write concise tests.');
    assert.equal(afterRestart.enabled, true);
    assert.equal(afterRestart.appliedCount, 8);
  } finally {
    await f.cleanup();
  }
});

test('disable removes managed block cleanly while keeping saved text and custom instructions', async () => {
  const f = await fixture();
  try {
    const svc = createGlobalPromptService({ baseDir: f.baseDir, home: f.home, env: f.env, io: fs });
    const init = await svc.initialize();

    // Give Claude a separate custom file alongside the global prompt.
    const claudeFile = agentsMdTargets(f.env, f.home).find(t => t.provider === 'claude').path;
    await fs.unlink(claudeFile);
    await fs.writeFile(claudeFile, '# Custom Claude Notes\n\nKeep these notes.\n', 'utf8');

    // Re-save to inject into Claude's separate file without clobbering custom notes.
    const saved = await svc.save({ content: '- Custom global preference', revision: init.revision });
    const claudeWithPrompt = await fs.readFile(claudeFile, 'utf8');
    assert.ok(claudeWithPrompt.includes('Keep these notes.'));
    assert.ok(claudeWithPrompt.includes('- Custom global preference'));
    assert.equal(claudeWithPrompt.split(GLOBAL_PROMPT_START).length - 1, 1);

    // Disable: shared AGENTS.md is removed (was empty outside block), Claude keeps its custom notes, saved text stays in store.
    const disabled = await svc.save({ enabled: false, revision: saved.revision });
    assert.equal(disabled.enabled, false);
    assert.equal(disabled.appliedCount, 0);
    assert.equal(disabled.content, '- Custom global preference');
    await assert.rejects(() => fs.lstat(agentsMdPathFor(f.baseDir)), { code: 'ENOENT' });

    const claudeAfterDisable = await fs.readFile(claudeFile, 'utf8');
    assert.equal(claudeAfterDisable, '# Custom Claude Notes\n\nKeep these notes.\n');

    // Re-enable restores everywhere cleanly.
    const reenabled = await svc.save({ enabled: true, revision: disabled.revision });
    assert.equal(reenabled.enabled, true);
    assert.equal(reenabled.appliedCount, 8);
    assert.ok((await fs.readFile(claudeFile, 'utf8')).includes('- Custom global preference'));

    // Reset restores defaults.
    const reset = await svc.save({ reset: true, revision: reenabled.revision });
    assert.equal(reset.isDefault, true);
    assert.ok((await fs.readFile(agentsMdPathFor(f.baseDir), 'utf8')).includes('Arcane'));
  } finally {
    await f.cleanup();
  }
});
