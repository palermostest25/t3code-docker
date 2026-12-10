#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const DEFAULT_UPSTREAM_REPO = 'dizys/t3code-docker';
export const DEFAULT_UPSTREAM_BRANCH = 'main';
export const KEEP_OURS_ON_CONFLICT = new Set(['README.md', 'scripts/smoke-test.sh']);
export const ALERT_MARKER = '<!-- upstream-sync-alert -->';
export const ALERT_TITLE = 'Upstream sync requires manual attention';

const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)$/;

export const PINNED_IMAGE_SPECS = [
  {
    file: 'denby/install.sh',
    patterns: [
      {
        label: 'stable_image',
        re: /^(stable_image=ghcr\.io\/dizys\/t3code-docker:)(\d+\.\d+\.\d+)(-browser)$/m,
      },
      {
        label: 'update-image example',
        re: /(Pass an upstream Docker release such as )(\d+\.\d+\.\d+)(\.)/m,
      },
    ],
  },
  {
    file: 'access/install.sh',
    patterns: [
      {
        label: 'T3_IMAGE_VERSION default',
        re: /^(version=\$\{T3_IMAGE_VERSION:-)(\d+\.\d+\.\d+)(\})$/m,
      },
    ],
  },
  {
    file: 'access/compose.yaml',
    patterns: [
      {
        label: 't3 service image default',
        re: /^(\s*image:\s*ghcr\.io\/dizys\/t3code-docker:\$\{T3_IMAGE_VERSION:-)(\d+\.\d+\.\d+)(\}-browser)$/m,
      },
    ],
  },
  {
    file: 'access/permissions.sh',
    patterns: [
      {
        label: 'T3_BASE_IMAGE default',
        re: /^(\s*T3_BASE_IMAGE:\s*"\$\{T3_IMAGE:-ghcr\.io\/dizys\/t3code-docker:\$\{T3_IMAGE_VERSION:-)(\d+\.\d+\.\d+)(\}-browser\}")$/m,
      },
    ],
  },
  {
    file: '.github/workflows/denby-access.yml',
    patterns: [
      {
        label: 'workflow_dispatch default image',
        re: /^(\s*default:\s*ghcr\.io\/dizys\/t3code-docker:)(\d+\.\d+\.\d+)(-browser)$/m,
      },
      {
        label: 'CANDIDATE_IMAGE fallback',
        re: /^(\s*CANDIDATE_IMAGE:\s*\$\{\{\s*inputs\.image \|\| 'ghcr\.io\/dizys\/t3code-docker:)(\d+\.\d+\.\d+)(-browser'\s*\}\})$/m,
      },
    ],
  },
];

export function parseSemver(value) {
  if (typeof value !== 'string') return null;
  const cleaned = value.trim().replace(/^v/, '');
  const match = SEMVER_RE.exec(cleaned);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) throw new Error(`Invalid semver comparison: '${a}' vs '${b}'`);
  for (let i = 0; i < 3; i += 1) {
    if (pa[i] !== pb[i]) return pa[i] - pb[i];
  }
  return 0;
}

export function readPinnedVersions(cwd, specs = PINNED_IMAGE_SPECS) {
  const found = [];
  for (const spec of specs) {
    const abs = path.join(cwd, spec.file);
    const content = fs.readFileSync(abs, 'utf8');
    for (const rule of spec.patterns) {
      const match = rule.re.exec(content);
      if (!match) {
        throw new Error(`Could not locate pinned version (${rule.label}) in ${spec.file}`);
      }
      found.push({ file: spec.file, label: rule.label, version: match[2] });
    }
  }
  return found;
}

export function updatePinnedVersions(cwd, targetVersion, specs = PINNED_IMAGE_SPECS) {
  if (!parseSemver(targetVersion)) {
    throw new Error(`Invalid target version '${targetVersion}'`);
  }
  const current = readPinnedVersions(cwd, specs);
  const maxCurrent = current.reduce(
    (best, item) => (compareSemver(item.version, best) > 0 ? item.version : best),
    current[0].version,
  );
  if (compareSemver(targetVersion, maxCurrent) < 0) {
    return { changed: false, from: maxCurrent, to: targetVersion, files: [], skippedDowngrade: true };
  }

  const changedFiles = [];
  for (const spec of specs) {
    const abs = path.join(cwd, spec.file);
    const original = fs.readFileSync(abs, 'utf8');
    let next = original;
    for (const rule of spec.patterns) {
      let matched = false;
      next = next.replace(rule.re, (_full, prefix, _ver, suffix) => {
        matched = true;
        return `${prefix}${targetVersion}${suffix}`;
      });
      if (!matched) {
        throw new Error(`Failed to update pinned version (${rule.label}) in ${spec.file}`);
      }
    }
    if (next !== original) {
      fs.writeFileSync(abs, next, 'utf8');
      changedFiles.push(spec.file);
    }
  }
  return {
    changed: changedFiles.length > 0,
    from: maxCurrent,
    to: targetVersion,
    files: changedFiles,
    skippedDowngrade: false,
  };
}

export function selectReleaseTag(baseVersion, existingTags) {
  if (!parseSemver(baseVersion)) {
    throw new Error(`Invalid base version for release tag: '${baseVersion}'`);
  }
  const normalized = baseVersion.replace(/^v/, '');
  const tagSet = new Set(existingTags);
  const plain = `v${normalized}`;
  if (!tagSet.has(plain)) return plain;

  const prefix = `${plain}+sync.`;
  let maxSeq = 0;
  for (const tag of tagSet) {
    if (!tag.startsWith(prefix)) continue;
    const seq = Number(tag.slice(prefix.length));
    if (Number.isInteger(seq) && seq > maxSeq) maxSeq = seq;
  }
  return `${prefix}${maxSeq + 1}`;
}

export function runCmd(cmd, args, { cwd, env, allowFailure = false } = {}) {
  try {
    const stdout = execFileSync(cmd, args, {
      cwd,
      env: env ? { ...process.env, ...env } : process.env,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 16 * 1024 * 1024,
    });
    return { status: 0, stdout, stderr: '' };
  } catch (err) {
    if (!allowFailure) {
      const detail = [err.stdout, err.stderr].filter(Boolean).join('\n').trim();
      throw new Error(`Command failed: ${cmd} ${args.join(' ')}${detail ? `\n${detail}` : ''}`);
    }
    return {
      status: typeof err.status === 'number' ? err.status : 1,
      stdout: typeof err.stdout === 'string' ? err.stdout : '',
      stderr: typeof err.stderr === 'string' ? err.stderr : '',
    };
  }
}

export function mergeUpstreamBranch({
  cwd,
  upstreamRef,
  upstreamLabel,
  keepOurs = KEEP_OURS_ON_CONFLICT,
  exec = runCmd,
}) {
  const aheadRaw = exec('git', ['rev-list', '--count', `HEAD..${upstreamRef}`], { cwd }).stdout.trim();
  const aheadCount = Number(aheadRaw);
  if (!Number.isInteger(aheadCount)) {
    throw new Error(`Unexpected rev-list count: '${aheadRaw}'`);
  }
  if (aheadCount === 0) {
    return { merged: false, aheadCount: 0, resolvedWithOurs: [], conflictedFiles: [] };
  }

  const upstreamSha = exec('git', ['rev-parse', '--short', upstreamRef], { cwd }).stdout.trim();
  const mergeRes = exec(
    'git',
    ['merge', '--no-ff', '--no-edit', '-m', `Sync upstream ${upstreamLabel} (${upstreamSha})`, upstreamRef],
    { cwd, allowFailure: true },
  );

  if (mergeRes.status === 0) {
    return { merged: true, aheadCount, resolvedWithOurs: [], conflictedFiles: [], upstreamSha };
  }

  const conflicted = exec('git', ['diff', '--name-only', '--diff-filter=U'], { cwd })
    .stdout.split('\n')
    .map(line => line.trim())
    .filter(Boolean);

  if (conflicted.length === 0) {
    exec('git', ['merge', '--abort'], { cwd, allowFailure: true });
    throw new Error(`git merge failed without conflicted file list:\n${mergeRes.stderr || mergeRes.stdout}`);
  }

  const unexpected = conflicted.filter(file => !keepOurs.has(file));
  if (unexpected.length > 0) {
    exec('git', ['merge', '--abort'], { cwd, allowFailure: true });
    return {
      merged: false,
      aheadCount,
      resolvedWithOurs: [],
      conflictedFiles: conflicted,
      unexpectedConflicts: unexpected,
      upstreamSha,
    };
  }

  for (const file of conflicted) {
    exec('git', ['checkout', '--ours', '--', file], { cwd });
    exec('git', ['add', '--', file], { cwd });
  }

  const remaining = exec('git', ['diff', '--name-only', '--diff-filter=U'], { cwd })
    .stdout.split('\n')
    .map(line => line.trim())
    .filter(Boolean);
  if (remaining.length > 0) {
    exec('git', ['merge', '--abort'], { cwd, allowFailure: true });
    return {
      merged: false,
      aheadCount,
      resolvedWithOurs: [],
      conflictedFiles: remaining,
      unexpectedConflicts: remaining,
      upstreamSha,
    };
  }

  const message = [
    `Sync upstream ${upstreamLabel} (${upstreamSha})`,
    '',
    `Kept fork version on merge conflict: ${conflicted.join(', ')}.`,
  ].join('\n');
  exec('git', ['commit', '-m', message], { cwd });

  return {
    merged: true,
    aheadCount,
    resolvedWithOurs: conflicted,
    conflictedFiles: [],
    upstreamSha,
  };
}

export async function fetchLatestUpstreamRelease(upstreamRepo, token, fetchImpl = fetch) {
  const headers = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 't3code-docker-upstream-sync',
  };
  if (token) headers.Authorization = `Bearer ${token}`;

  const res = await fetchImpl(`https://api.github.com/repos/${upstreamRepo}/releases/latest`, { headers });
  if (res.status === 404) return null;
  if (!res.ok) {
    throw new Error(`Failed to fetch latest release from ${upstreamRepo}: HTTP ${res.status}`);
  }
  const data = await res.json();
  const tagName = typeof data?.tag_name === 'string' ? data.tag_name.trim() : '';
  if (!/^v\d+\.\d+\.\d+$/.test(tagName)) {
    return null;
  }
  return {
    tagName,
    version: tagName.slice(1),
    url: data.html_url || `https://github.com/${upstreamRepo}/releases/tag/${tagName}`,
  };
}

export async function verifyUpstreamImagePublished(upstreamRepo, version, fetchImpl = fetch) {
  const slug = upstreamRepo.toLowerCase();
  const tokenRes = await fetchImpl(`https://ghcr.io/token?scope=repository:${slug}:pull`);
  if (!tokenRes.ok) {
    throw new Error(`GHCR token request failed for ${slug}: HTTP ${tokenRes.status}`);
  }
  const tokenJson = await tokenRes.json();
  const token = tokenJson?.token;
  if (!token) {
    throw new Error(`GHCR token response missing token for ${slug}`);
  }
  const tag = `${version}-browser`;
  const manifestRes = await fetchImpl(`https://ghcr.io/v2/${slug}/manifests/${tag}`, {
    method: 'HEAD',
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: [
        'application/vnd.oci.image.index.v1+json',
        'application/vnd.docker.distribution.manifest.list.v2+json',
        'application/vnd.oci.image.manifest.v1+json',
        'application/vnd.docker.distribution.manifest.v2+json',
      ].join(', '),
    },
  });
  return {
    exists: manifestRes.ok,
    status: manifestRes.status,
    digest: manifestRes.headers.get('docker-content-digest') || null,
    ref: `ghcr.io/${slug}:${tag}`,
  };
}

export function findWorkflowChanges(cwd, baseRef, headRef, exec = runCmd) {
  const out = exec('git', ['diff', '--name-only', `${baseRef}..${headRef}`, '--', '.github/workflows'], { cwd }).stdout;
  return out
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean);
}

export function validateForkChecks(cwd, exec = runCmd) {
  const shellFiles = [
    'install.sh',
    'denby/install.sh',
    'access/install.sh',
    'access/docker.sh',
    'access/permissions.sh',
    'access/update-webui.sh',
    'scripts/smoke-test.sh',
  ];
  for (const file of shellFiles) {
    exec('bash', ['-n', file], { cwd });
  }
  const cleanTestEnv = { T3_ALLOW_SUDO: '0', T3_IMAGE_VERSION: '' };
  exec('python3', ['denby/test-installer.py'], { cwd, env: cleanTestEnv });
  if (!fs.existsSync('/home/t3dev/.t3')) {
    exec('python3', ['access/test-installer.py'], { cwd, env: cleanTestEnv });
  }
  exec('node', ['--input-type=module', '-e', 'await (await import("./denby/test.mjs")).run()'], { cwd });
  exec('node', ['--test', 'tests/upstream-sync.test.mjs'], { cwd });

  const hasDocker = exec('bash', ['-c', 'command -v docker >/dev/null 2>&1'], { cwd, allowFailure: true }).status === 0;
  if (hasDocker) {
    exec('docker', ['compose', '-f', 'access/compose.yaml', 'config', '--quiet'], {
      cwd,
      env: {
        T3_DOMAIN: 'tools.example.com',
        T3_SETUP_KEY: '0'.repeat(64),
        ACCESS_TEAM: 'fixture',
        ACCESS_AUD: 'a'.repeat(64),
        ACCESS_EMAILS: 'fixture@example.com',
      },
    });
  }
}

async function githubApi(method, apiPath, token, body, fetchImpl = fetch) {
  const res = await fetchImpl(`https://api.github.com${apiPath}`, {
    method,
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'User-Agent': 't3code-docker-upstream-sync',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`GitHub API ${method} ${apiPath} failed (HTTP ${res.status}): ${text}`);
  }
  return res.json();
}

export async function findOpenAlertIssue(repo, token, fetchImpl = fetch) {
  const issues = await githubApi('GET', `/repos/${repo}/issues?state=open&per_page=100`, token, null, fetchImpl);
  return issues.find(
    issue => !issue.pull_request && typeof issue.body === 'string' && issue.body.includes(ALERT_MARKER),
  ) || null;
}

export async function reportSyncAlert({ repo, token, body, fetchImpl = fetch }) {
  if (!repo || !token) return null;
  const fullBody = `${ALERT_MARKER}\n${body}`;
  const existing = await findOpenAlertIssue(repo, token, fetchImpl);
  if (existing) {
    await githubApi('PATCH', `/repos/${repo}/issues/${existing.number}`, token, { body: fullBody }, fetchImpl);
    await githubApi('POST', `/repos/${repo}/issues/${existing.number}/comments`, token, { body }, fetchImpl);
    return existing.html_url;
  }
  const created = await githubApi(
    'POST',
    `/repos/${repo}/issues`,
    token,
    { title: ALERT_TITLE, body: fullBody },
    fetchImpl,
  );
  return created.html_url;
}

export async function resolveSyncAlert({ repo, token, comment, fetchImpl = fetch }) {
  if (!repo || !token) return false;
  const existing = await findOpenAlertIssue(repo, token, fetchImpl);
  if (!existing) return false;
  await githubApi('POST', `/repos/${repo}/issues/${existing.number}/comments`, token, { body: comment }, fetchImpl);
  await githubApi('PATCH', `/repos/${repo}/issues/${existing.number}`, token, { state: 'closed' }, fetchImpl);
  return true;
}

function appendSummary(lines) {
  const text = `${lines.join('\n')}\n`;
  process.stdout.write(text);
  if (process.env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, text, 'utf8');
  }
}

function boolEnv(name, fallback = false) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  return raw === 'true' || raw === '1';
}

export async function main() {
  const cwd = process.cwd();
  const upstreamRepo = (process.env.UPSTREAM_REPO || DEFAULT_UPSTREAM_REPO).trim();
  const upstreamBranch = (process.env.UPSTREAM_BRANCH || DEFAULT_UPSTREAM_BRANCH).trim();
  const repo = process.env.GITHUB_REPOSITORY || '';
  const syncToken = process.env.SYNC_TOKEN || process.env.GITHUB_TOKEN || '';
  const githubToken = process.env.GITHUB_TOKEN || '';
  const issueToken = githubToken || syncToken;
  const hasSyncPat = boolEnv('HAS_SYNC_PAT', false);
  const dryRun = boolEnv('DRY_RUN', false);
  const publishImage = boolEnv('PUBLISH_IMAGE', true);
  const forcePublishImage = boolEnv('FORCE_PUBLISH_IMAGE', false);
  const runUrl =
    process.env.GITHUB_SERVER_URL && repo && process.env.GITHUB_RUN_ID
      ? `${process.env.GITHUB_SERVER_URL}/${repo}/actions/runs/${process.env.GITHUB_RUN_ID}`
      : '';

  const failWithAlert = async (headline, details) => {
    const summaryLines = [
      '### Upstream sync failed',
      '',
      `**Reason:** ${headline}`,
      '',
      ...details,
    ];
    if (runUrl) summaryLines.push('', `Workflow run: ${runUrl}`);
    appendSummary(summaryLines);

    if (!dryRun && repo && issueToken) {
      const issueBody = [
        `Automated sync from \`${upstreamRepo}@${upstreamBranch}\` failed.`,
        '',
        `**Reason:** ${headline}`,
        '',
        ...details,
        ...(runUrl ? ['', `Workflow run: ${runUrl}`] : []),
      ].join('\n');
      try {
        const url = await reportSyncAlert({ repo, token: issueToken, body: issueBody });
        if (url) process.stderr.write(`Updated alert issue: ${url}\n`);
      } catch (issueErr) {
        process.stderr.write(`Warning: could not update alert issue: ${issueErr.message}\n`);
      }
    }
    process.exitCode = 1;
  };

  runCmd('git', ['config', 'user.name', 'github-actions[bot]'], { cwd });
  runCmd('git', ['config', 'user.email', '41898282+github-actions[bot]@users.noreply.github.com'], { cwd });

  const upstreamUrl = `https://github.com/${upstreamRepo}.git`;
  const hasUpstream = runCmd('git', ['remote', 'get-url', 'upstream'], { cwd, allowFailure: true }).status === 0;
  if (hasUpstream) {
    runCmd('git', ['remote', 'set-url', 'upstream', upstreamUrl], { cwd });
  } else {
    runCmd('git', ['remote', 'add', 'upstream', upstreamUrl], { cwd });
  }

  // Clear any repo-scoped auth header (e.g., fine-grained PAT from checkout)
  // when fetching the public upstream repository.
  runCmd('git', ['-c', 'http.https://github.com/.extraheader=', 'fetch', '--no-tags', 'upstream', upstreamBranch], {
    cwd,
  });
  runCmd('git', ['fetch', '--force', 'origin', '--tags', '--prune-tags'], { cwd });

  const initialHead = runCmd('git', ['rev-parse', 'HEAD'], { cwd }).stdout.trim();
  const upstreamRef = `upstream/${upstreamBranch}`;
  const upstreamHead = runCmd('git', ['rev-parse', '--short', upstreamRef], { cwd }).stdout.trim();

  const mergeResult = mergeUpstreamBranch({
    cwd,
    upstreamRef,
    upstreamLabel: `${upstreamRepo}@${upstreamBranch}`,
  });

  if (mergeResult.unexpectedConflicts?.length) {
    await failWithAlert(
      'Unexpected merge conflict outside README.md and scripts/smoke-test.sh.',
      [
        'Conflicting files:',
        ...mergeResult.conflictedFiles.map(file => `- \`${file}\``),
        '',
        'Resolve manually:',
        '```sh',
        `git remote add upstream ${upstreamUrl} 2>/dev/null || true`,
        `git fetch upstream ${upstreamBranch}`,
        `git merge --no-ff upstream/${upstreamBranch}`,
        '# resolve conflicts, run tests, then:',
        'git push origin main',
        '```',
      ],
    );
    return;
  }

  let latestRelease = null;
  let versionResult = { changed: false, from: null, to: null, files: [] };
  let imageCheck = null;

  try {
    latestRelease = await fetchLatestUpstreamRelease(upstreamRepo, githubToken);
  } catch (err) {
    await failWithAlert(`Could not query latest upstream release from \`${upstreamRepo}\`.`, [
      `Error: \`${err.message}\``,
    ]);
    return;
  }

  if (latestRelease) {
    const pinnedEntries = readPinnedVersions(cwd);
    const needsBump = pinnedEntries.some(entry => compareSemver(latestRelease.version, entry.version) > 0);
    if (needsBump) {
      imageCheck = await verifyUpstreamImagePublished(upstreamRepo, latestRelease.version);
      if (imageCheck.exists) {
        versionResult = updatePinnedVersions(cwd, latestRelease.version);
        if (versionResult.changed) {
          runCmd('git', ['add', '--', ...versionResult.files], { cwd });
          runCmd(
            'git',
            [
              'commit',
              '-m',
              `Bump pinned upstream Docker image to ${latestRelease.version}`,
            ],
            { cwd },
          );
        }
      }
    }
  }

  const finalHead = runCmd('git', ['rev-parse', 'HEAD'], { cwd }).stdout.trim();
  const hasNewCommits = finalHead !== initialHead;
  const shouldPublishTag = publishImage && (hasNewCommits || forcePublishImage);

  if (!hasNewCommits && !shouldPublishTag) {
    const pinnedVersion = readPinnedVersions(cwd)[0]?.version || 'unknown';
    const note =
      latestRelease && imageCheck && !imageCheck.exists
        ? `Upstream release \`${latestRelease.tagName}\` exists, but \`${imageCheck.ref}\` is not yet published on GHCR (HTTP ${imageCheck.status}); waiting for next run.`
        : `Already up to date with \`${upstreamRepo}@${upstreamBranch}\` (\`${upstreamHead}\`) and pinned image \`${pinnedVersion}\`.`;
    appendSummary(['### Upstream sync', '', note]);
    return;
  }

  const touchedWorkflows = hasNewCommits ? findWorkflowChanges(cwd, initialHead, finalHead) : [];
  const existingTags = runCmd('git', ['tag', '--list'], { cwd })
    .stdout.split('\n')
    .map(tag => tag.trim())
    .filter(Boolean);
  const tagBaseVersion = latestRelease?.version || readPinnedVersions(cwd)[0].version;
  const releaseTag = shouldPublishTag ? selectReleaseTag(tagBaseVersion, existingTags) : null;

  try {
    validateForkChecks(cwd);
  } catch (err) {
    await failWithAlert('Pre-push validation failed after merging upstream changes.', [
      '```',
      err.message,
      '```',
    ]);
    return;
  }

  if (dryRun) {
    appendSummary([
      '### Upstream sync (dry run)',
      '',
      `- Upstream \`${upstreamRepo}@${upstreamBranch}\`: \`${upstreamHead}\` (${mergeResult.aheadCount} new commit(s))`,
      ...(mergeResult.resolvedWithOurs.length
        ? [`- Auto-kept fork version on conflict: ${mergeResult.resolvedWithOurs.map(f => `\`${f}\``).join(', ')}`]
        : []),
      ...(versionResult.changed
        ? [`- Would bump pinned image: \`${versionResult.from}\` -> \`${versionResult.to}\` (${versionResult.files.join(', ')})`]
        : ['- Pinned image version: no change']),
      ...(touchedWorkflows.length
        ? [`- Touched workflow files: ${touchedWorkflows.map(f => `\`${f}\``).join(', ')}`]
        : []),
      ...(releaseTag ? [`- Would push release tag: \`${releaseTag}\` (triggers \`build.yml\` GHCR publish)`] : []),
      `- PAT (\`UPSTREAM_SYNC_TOKEN\`) configured: ${hasSyncPat ? 'yes' : '**NO** (required to push workflow edits and trigger image builds)'}`,
      '- Local validation checks: passed',
    ]);
    return;
  }

  const missingPatReasons = [];
  if (touchedWorkflows.length > 0 && !hasSyncPat) {
    missingPatReasons.push(
      `This update modifies workflow file(s) (${touchedWorkflows.map(f => `\`${f}\``).join(', ')}), which GitHub blocks \`GITHUB_TOKEN\` from pushing.`,
    );
  }
  if (releaseTag && !hasSyncPat) {
    missingPatReasons.push(
      `Pushing tag \`${releaseTag}\` with \`GITHUB_TOKEN\` will NOT trigger \`build.yml\` to publish Docker images to GHCR.`,
    );
  }
  if (missingPatReasons.length > 0) {
    await failWithAlert('`UPSTREAM_SYNC_TOKEN` repository secret is required to complete this sync.', [
      ...missingPatReasons.map(reason => `- ${reason}`),
      '',
      'Add a Personal Access Token as a repository secret named `UPSTREAM_SYNC_TOKEN` (**Settings → Secrets and variables → Actions → New repository secret**):',
      '- **Classic PAT:** scopes `repo` and `workflow`',
      '- **Fine-grained PAT** (scoped to this repository): **Contents (Read and write)** and **Workflows (Read and write)**',
      '',
      'Once added, re-run **Actions → Upstream sync → Run workflow**.',
    ]);
    return;
  }

  if (hasNewCommits) {
    try {
      runCmd('git', ['push', 'origin', 'HEAD:refs/heads/main'], { cwd });
    } catch (err) {
      await failWithAlert('Failed to push synced commits to `main`.', ['```', err.message, '```']);
      return;
    }
  }

  if (releaseTag) {
    try {
      runCmd('git', ['tag', '-a', releaseTag, '-m', `Upstream sync ${releaseTag}`], { cwd });
      runCmd('git', ['push', 'origin', `refs/tags/${releaseTag}`], { cwd });
    } catch (err) {
      await failWithAlert(`Pushed \`main\`, but failed to push release tag \`${releaseTag}\`.`, [
        '```',
        err.message,
        '```',
      ]);
      return;
    }
  }

  if (repo && issueToken) {
    try {
      await resolveSyncAlert({
        repo,
        token: issueToken,
        comment: [
          `Upstream sync succeeded on \`main\` (\`${finalHead.slice(0, 7)}\`).`,
          ...(releaseTag ? [`Pushed tag \`${releaseTag}\` to build and publish Docker images.`] : []),
          ...(runUrl ? [`Workflow run: ${runUrl}`] : []),
        ].join('\n'),
      });
    } catch (err) {
      process.stderr.write(`Warning: could not close previous alert issue: ${err.message}\n`);
    }
  }

  appendSummary([
    '### Upstream sync complete',
    '',
    `- Upstream \`${upstreamRepo}@${upstreamBranch}\`: \`${upstreamHead}\` (${mergeResult.aheadCount} commit(s) merged)`,
    ...(mergeResult.resolvedWithOurs.length
      ? [`- Kept fork version on conflict: ${mergeResult.resolvedWithOurs.map(f => `\`${f}\``).join(', ')}`]
      : []),
    ...(versionResult.changed
      ? [`- Bumped pinned upstream image: \`${versionResult.from}\` -> \`${versionResult.to}\``]
      : []),
    ...(releaseTag
      ? [`- Pushed release tag \`${releaseTag}\` to trigger \`build.yml\` and publish multi-arch Docker images to \`ghcr.io/${repo.toLowerCase()}\``]
      : []),
  ]);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  await main();
}
