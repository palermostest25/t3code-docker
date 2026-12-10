import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  ALERT_MARKER,
  PINNED_IMAGE_SPECS,
  compareSemver,
  fetchLatestUpstreamRelease,
  findWorkflowChanges,
  mergeUpstreamBranch,
  parseSemver,
  readPinnedVersions,
  reportSyncAlert,
  resolveSyncAlert,
  runCmd,
  selectReleaseTag,
  updatePinnedVersions,
  verifyUpstreamImagePublished,
} from '../scripts/upstream-sync.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function initGitRepo(dir) {
  runCmd('git', ['init', '-b', 'main'], { cwd: dir });
  runCmd('git', ['config', 'user.name', 'Test User'], { cwd: dir });
  runCmd('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
}

function commitFile(dir, relPath, content, message) {
  const abs = path.join(dir, relPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, 'utf8');
  runCmd('git', ['add', '--', relPath], { cwd: dir });
  runCmd('git', ['commit', '-m', message], { cwd: dir });
}

test('parseSemver and compareSemver handle release versions', () => {
  assert.deepEqual(parseSemver('0.28.16'), [0, 28, 16]);
  assert.deepEqual(parseSemver('v1.2.3'), [1, 2, 3]);
  assert.equal(parseSemver('0.28.16-rc.1'), null);
  assert.equal(parseSemver('not-a-version'), null);

  assert.equal(compareSemver('0.28.16', '0.28.15') > 0, true);
  assert.equal(compareSemver('0.28.16', '0.28.16'), 0);
  assert.equal(compareSemver('0.28.15', '0.28.16') < 0, true);
  assert.equal(compareSemver('0.29.0', '0.28.99') > 0, true);
});

test('selectReleaseTag chooses plain semver first, then monotonic +sync.N tags', () => {
  assert.equal(selectReleaseTag('0.28.16', []), 'v0.28.16');
  assert.equal(selectReleaseTag('0.28.16', ['v0.28.15']), 'v0.28.16');
  assert.equal(selectReleaseTag('0.28.16', ['v0.28.16']), 'v0.28.16+sync.1');
  assert.equal(
    selectReleaseTag('0.28.16', ['v0.28.16', 'v0.28.16+sync.1', 'v0.28.16+sync.2']),
    'v0.28.16+sync.3',
  );
  assert.equal(
    selectReleaseTag('0.28.17', ['v0.28.16', 'v0.28.16+sync.1']),
    'v0.28.17',
  );
});

test('readPinnedVersions matches every tracked fork file in the real repository', () => {
  const entries = readPinnedVersions(REPO_ROOT);
  assert.equal(entries.length, 7);
  for (const entry of entries) {
    assert.ok(parseSemver(entry.version), `Expected semver in ${entry.file}: ${entry.version}`);
  }
});

test('updatePinnedVersions upgrades all tracked files and blocks downgrades', () => {
  const tmp = makeTempDir('t3-pin-test-');
  try {
    for (const spec of PINNED_IMAGE_SPECS) {
      const dst = path.join(tmp, spec.file);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(path.join(REPO_ROOT, spec.file), dst);
    }

    const bumped = updatePinnedVersions(tmp, '9.9.9');
    assert.equal(bumped.changed, true);
    assert.equal(bumped.skippedDowngrade, false);
    assert.equal(bumped.files.length, PINNED_IMAGE_SPECS.length);
    for (const entry of readPinnedVersions(tmp)) {
      assert.equal(entry.version, '9.9.9');
    }

    const idempotent = updatePinnedVersions(tmp, '9.9.9');
    assert.equal(idempotent.changed, false);
    assert.deepEqual(idempotent.files, []);

    const downgrade = updatePinnedVersions(tmp, '0.1.0');
    assert.equal(downgrade.changed, false);
    assert.equal(downgrade.skippedDowngrade, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('mergeUpstreamBranch keeps fork README.md and scripts/smoke-test.sh on conflict', () => {
  const tmp = makeTempDir('t3-merge-ours-');
  try {
    initGitRepo(tmp);
    commitFile(tmp, 'README.md', '# Base README\nline2\n', 'base readme');
    commitFile(tmp, 'scripts/smoke-test.sh', '#!/usr/bin/env bash\necho base\n', 'base smoke');
    commitFile(tmp, 'Dockerfile', 'FROM node:24\n', 'base dockerfile');

    runCmd('git', ['checkout', '-b', 'upstream-main'], { cwd: tmp });
    commitFile(tmp, 'README.md', '# Upstream README\nline2\n', 'upstream readme');
    commitFile(tmp, 'scripts/smoke-test.sh', '#!/usr/bin/env bash\necho upstream\n', 'upstream smoke');
    commitFile(tmp, 'Dockerfile', 'FROM node:24\nRUN echo upstream\n', 'upstream dockerfile');

    runCmd('git', ['checkout', 'main'], { cwd: tmp });
    commitFile(tmp, 'README.md', '# Fork README\nline2\n', 'fork readme');
    commitFile(tmp, 'scripts/smoke-test.sh', '#!/usr/bin/env bash\necho fork\n', 'fork smoke');

    const result = mergeUpstreamBranch({
      cwd: tmp,
      upstreamRef: 'upstream-main',
      upstreamLabel: 'dizys/t3code-docker@main',
    });

    assert.equal(result.merged, true);
    assert.equal(result.aheadCount, 3);
    assert.deepEqual(result.resolvedWithOurs.sort(), ['README.md', 'scripts/smoke-test.sh']);
    assert.equal(fs.readFileSync(path.join(tmp, 'README.md'), 'utf8'), '# Fork README\nline2\n');
    assert.equal(
      fs.readFileSync(path.join(tmp, 'scripts/smoke-test.sh'), 'utf8'),
      '#!/usr/bin/env bash\necho fork\n',
    );
    assert.equal(
      fs.readFileSync(path.join(tmp, 'Dockerfile'), 'utf8'),
      'FROM node:24\nRUN echo upstream\n',
    );
    assert.equal(runCmd('git', ['status', '--porcelain'], { cwd: tmp }).stdout.trim(), '');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('mergeUpstreamBranch aborts cleanly on unexpected file conflict', () => {
  const tmp = makeTempDir('t3-merge-conflict-');
  try {
    initGitRepo(tmp);
    commitFile(tmp, 'Dockerfile', 'FROM node:24\n', 'base dockerfile');

    runCmd('git', ['checkout', '-b', 'upstream-main'], { cwd: tmp });
    commitFile(tmp, 'Dockerfile', 'FROM node:24-slim\n', 'upstream dockerfile');

    runCmd('git', ['checkout', 'main'], { cwd: tmp });
    commitFile(tmp, 'Dockerfile', 'FROM node:24-bookworm\n', 'fork dockerfile');

    const result = mergeUpstreamBranch({
      cwd: tmp,
      upstreamRef: 'upstream-main',
      upstreamLabel: 'dizys/t3code-docker@main',
    });

    assert.equal(result.merged, false);
    assert.deepEqual(result.unexpectedConflicts, ['Dockerfile']);
    assert.equal(runCmd('git', ['status', '--porcelain'], { cwd: tmp }).stdout.trim(), '');
    assert.equal(fs.readFileSync(path.join(tmp, 'Dockerfile'), 'utf8'), 'FROM node:24-bookworm\n');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('findWorkflowChanges reports modified workflow paths', () => {
  const tmp = makeTempDir('t3-wf-diff-');
  try {
    initGitRepo(tmp);
    commitFile(tmp, '.github/workflows/build.yml', 'name: build\n', 'base wf');
    const baseSha = runCmd('git', ['rev-parse', 'HEAD'], { cwd: tmp }).stdout.trim();
    commitFile(tmp, '.github/workflows/build.yml', 'name: build-v2\n', 'update wf');
    const headSha = runCmd('git', ['rev-parse', 'HEAD'], { cwd: tmp }).stdout.trim();

    assert.deepEqual(findWorkflowChanges(tmp, baseSha, headSha), ['.github/workflows/build.yml']);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('fetchLatestUpstreamRelease and verifyUpstreamImagePublished parse responses', async () => {
  const release = await fetchLatestUpstreamRelease('dizys/t3code-docker', 'tok', async url => {
    assert.equal(url, 'https://api.github.com/repos/dizys/t3code-docker/releases/latest');
    return Response.json({ tag_name: 'v0.28.16', html_url: 'https://example.test/v0.28.16' });
  });
  assert.deepEqual(release, {
    tagName: 'v0.28.16',
    version: '0.28.16',
    url: 'https://example.test/v0.28.16',
  });

  const prerelease = await fetchLatestUpstreamRelease('dizys/t3code-docker', '', async () =>
    Response.json({ tag_name: 'v0.29.0-rc.1' }),
  );
  assert.equal(prerelease, null);

  const calls = [];
  const check = await verifyUpstreamImagePublished('dizys/t3code-docker', '0.28.16', async (url, init) => {
    calls.push({ url, method: init?.method || 'GET' });
    if (url.startsWith('https://ghcr.io/token')) {
      return Response.json({ token: 'anonymous-token' });
    }
    return new Response(null, {
      status: 200,
      headers: { 'docker-content-digest': 'sha256:abc123' },
    });
  });
  assert.equal(check.exists, true);
  assert.equal(check.digest, 'sha256:abc123');
  assert.equal(calls.length, 2);
  assert.equal(calls[1].method, 'HEAD');
});

test('reportSyncAlert creates once, updates on repeat, and resolveSyncAlert closes it', async () => {
  const issues = [];
  const comments = [];
  const mockFetch = async (url, init = {}) => {
    const method = init.method || 'GET';
    const body = init.body ? JSON.parse(init.body) : null;
    if (method === 'GET' && url.includes('/issues?state=open')) {
      return Response.json(issues.filter(i => i.state === 'open'));
    }
    if (method === 'POST' && url.endsWith('/issues')) {
      const created = {
        number: issues.length + 1,
        state: 'open',
        title: body.title,
        body: body.body,
        html_url: `https://github.com/o/r/issues/${issues.length + 1}`,
      };
      issues.push(created);
      return Response.json(created, { status: 201 });
    }
    const patchMatch = url.match(/\/issues\/(\d+)$/);
    if (method === 'PATCH' && patchMatch) {
      const issue = issues.find(i => i.number === Number(patchMatch[1]));
      Object.assign(issue, body);
      return Response.json(issue);
    }
    const commentMatch = url.match(/\/issues\/(\d+)\/comments$/);
    if (method === 'POST' && commentMatch) {
      comments.push({ number: Number(commentMatch[1]), body: body.body });
      return Response.json({ id: comments.length }, { status: 201 });
    }
    throw new Error(`Unexpected request: ${method} ${url}`);
  };

  const firstUrl = await reportSyncAlert({ repo: 'o/r', token: 't', body: 'first error', fetchImpl: mockFetch });
  assert.equal(firstUrl, 'https://github.com/o/r/issues/1');
  assert.equal(issues.length, 1);
  assert.ok(issues[0].body.includes(ALERT_MARKER));

  const secondUrl = await reportSyncAlert({ repo: 'o/r', token: 't', body: 'second error', fetchImpl: mockFetch });
  assert.equal(secondUrl, 'https://github.com/o/r/issues/1');
  assert.equal(issues.length, 1);
  assert.equal(comments.length, 1);

  const closed = await resolveSyncAlert({ repo: 'o/r', token: 't', comment: 'fixed', fetchImpl: mockFetch });
  assert.equal(closed, true);
  assert.equal(issues[0].state, 'closed');
  assert.equal(comments.length, 2);
});
