import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import * as fs from 'node:fs/promises';
import http from 'node:http';
import { createServer as createNetServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';

import { createDevBoxesService } from '../docker/setup/devboxes/service.mjs';
import { createDevBoxClient } from '../docker/setup/devboxes/client.mjs';
import { createMcpDispatcher } from '../docker/setup/devboxes/mcp-server.mjs';
import { runCli } from '../docker/setup/devboxes/cli.mjs';
import { generateInstaller } from '../docker/setup/devboxes/installers.mjs';
import { devBoxSkillFolders, DEVBOX_MCP_NAME } from '../docker/setup/devboxes/agent-sync.mjs';
import { readProviderMcp } from '../docker/setup/mcp/adapters.mjs';

// Minimal valid 1x1 PNG buffer for screenshot verification.
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7Z0sQAAAAASUVORK5CYII=',
  'base64',
);

async function startMockDevBoxServer({ token, failFirstRequests = 0 } = {}) {
  const remoteFiles = new Map([['C:\\work\\hello.txt', Buffer.from('hello from windows\n')]]);
  const events = [];
  let remainingFailures = failFirstRequests;

  const server = http.createServer(async (req, res) => {
    if (remainingFailures > 0) {
      remainingFailures -= 1;
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'Starting up' }));
      return;
    }
    if (req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'Unauthorized' }));
      return;
    }

    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const rawBody = Buffer.concat(chunks).toString('utf8');
    const body = rawBody ? JSON.parse(rawBody) : {};
    const url = new URL(req.url, 'http://127.0.0.1');
    events.push({ method: req.method, path: url.pathname, body });

    const json = (status, payload) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(payload));
    };

    if (req.method === 'GET' && url.pathname === '/health') {
      return json(200, {
        ok: true,
        version: '1.0.0',
        os: 'windows',
        arch: 'AMD64',
        hostname: 'WIN11-DEV-VM',
        user: 'dev',
        interactiveDesktop: true,
        screen: { width: 1920, height: 1080, x: 0, y: 0 },
        capabilities: ['shell', 'files', 'desktop'],
        uptimeSec: 42,
      });
    }
    if (req.method === 'GET' && url.pathname === '/screenshot') {
      res.writeHead(200, {
        'Content-Type': 'image/png',
        'X-Screen-Width': '1920',
        'X-Screen-Height': '1080',
        'X-Image-Width': '1440',
        'X-Image-Height': '810',
      });
      res.end(TINY_PNG);
      return;
    }
    if (req.method === 'GET' && url.pathname === '/windows') {
      return json(200, {
        ok: true,
        windows: [{ hwnd: 1001, title: 'MyWinApp - Main', processName: 'MyWinApp', pid: 4321, bounds: { x: 100, y: 100, width: 800, height: 600 }, focused: true }],
      });
    }
    if (req.method === 'POST' && url.pathname === '/window/focus') {
      return json(200, { ok: true, action: body.action || 'focus', window: { hwnd: 1001, title: body.title || 'MyWinApp - Main', pid: 4321 } });
    }
    if (req.method === 'POST' && url.pathname === '/app/launch') {
      return json(200, { ok: true, pid: 9999, target: body.target });
    }
    if (req.method === 'POST' && url.pathname === '/input/mouse') {
      return json(200, { ok: true, action: body.action, x: body.x, y: body.y });
    }
    if (req.method === 'POST' && url.pathname === '/input/keyboard') {
      return json(200, { ok: true, action: body.action });
    }
    if (req.method === 'POST' && url.pathname === '/exec') {
      return json(200, {
        ok: true,
        exitCode: 0,
        stdout: `ran(${body.shell || 'powershell'}): ${body.command}\n`,
        stderr: '',
        timedOut: false,
        durationMs: 12,
      });
    }
    if (req.method === 'POST' && url.pathname === '/files/upload') {
      const buf = Buffer.from(body.contentBase64, 'base64');
      remoteFiles.set(body.path, buf);
      return json(200, { ok: true, path: body.path, bytes: buf.length });
    }
    if (req.method === 'POST' && url.pathname === '/files/download') {
      const buf = remoteFiles.get(body.path);
      if (!buf) return json(404, { ok: false, error: 'File not found' });
      return json(200, { ok: true, path: body.path, size: buf.length, contentBase64: buf.toString('base64') });
    }
    if (req.method === 'POST' && url.pathname === '/files/list') {
      return json(200, {
        ok: true,
        path: body.path,
        entries: [...remoteFiles.keys()].map(p => ({ name: p.split('\\').pop(), type: 'file', size: remoteFiles.get(p).length })),
      });
    }
    if (req.method === 'POST' && url.pathname === '/files/delete') {
      remoteFiles.delete(body.path);
      return json(200, { ok: true, path: body.path, deleted: true });
    }
    json(404, { ok: false, error: 'Not found' });
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    port,
    events,
    remoteFiles,
    close: () => new Promise(resolve => server.close(resolve)),
  };
}

async function makeFixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 't3-devbox-test-'));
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

test('onboarding installers generate valid Windows, Linux, and macOS scripts with embedded auto-start agents', async () => {
  const win = generateInstaller({ id: 'win-vm', name: 'Windows 11 VM', os: 'windows', host: '192.168.1.50', port: 3847, token: 'a'.repeat(64) });
  assert.equal(win.filename, 'install-t3-devbox-win-vm.ps1');
  assert.ok(win.script.includes('Register-ScheduledTask'));
  assert.ok(win.script.includes('-LogonType Interactive'));
  assert.ok(win.script.includes('RestartCount 999'));
  assert.ok(win.script.includes('New-NetFirewallRule'));
  assert.ok(win.script.includes('a'.repeat(64)));
  const winB64 = win.oneLiner.match(/FromBase64String\('([^']+)'\)/)[1];
  assert.equal(gunzipSync(Buffer.from(winB64, 'base64')).toString('utf8'), win.script);

  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 't3-inst-check-'));
  try {
    for (const osName of ['linux', 'macos']) {
      const inst = generateInstaller({ id: `${osName}-box`, name: `${osName} Box`, os: osName, host: '10.0.0.5', port: 3847, token: 'b'.repeat(64) });
      const b64 = inst.oneLiner.match(/printf '%s' '([^']+)'/)[1];
      assert.equal(gunzipSync(Buffer.from(b64, 'base64')).toString('utf8'), inst.script);

      // Verify bash syntax of generated installer script.
      const shFile = path.join(tmp, `${osName}.sh`);
      await fs.writeFile(shFile, inst.script, 'utf8');
      execFileSync('bash', ['-n', shFile]);

      // Extract embedded Python agent and compile-check it.
      const pyB64 = inst.script.match(/printf '%s' '([A-Za-z0-9+/=]+)' \| base64 -d/)[1];
      const pyFile = path.join(tmp, `${osName}_agent.py`);
      await fs.writeFile(pyFile, Buffer.from(pyB64, 'base64'), 'utf8');
      execFileSync('python3', ['-m', 'py_compile', pyFile]);
    }
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('a dedicated Windows machine signs itself in, skips UAC prompts and runs the agent elevated; a personal one undoes that', async () => {
  const { validateDevBoxInput } = await import('../docker/setup/devboxes/store.mjs');
  const normalizeDevBox = (input, existing = null) => validateDevBoxInput(input, { existing });
  const base = { id: 'win-vm', name: 'Windows VM', os: 'windows', host: '192.168.1.50', port: 3847, token: 'a'.repeat(64) };
  assert.equal(normalizeDevBox(base).kind, 'personal', 'existing machines stay personal');
  assert.equal(normalizeDevBox({ ...base, kind: 'Dedicated' }).kind, 'dedicated');
  assert.throws(() => normalizeDevBox({ ...base, kind: 'server' }), /machine type/);
  assert.equal(normalizeDevBox({ name: 'x' }, { ...normalizeDevBox(base), kind: 'dedicated' }).kind, 'dedicated', 'an edit keeps the type');

  const personal = generateInstaller(normalizeDevBox(base)).script;
  const dedicated = generateInstaller(normalizeDevBox({ ...base, kind: 'dedicated' })).script;
  assert.match(personal, /-RunLevel Limited/);
  assert.doesNotMatch(personal, /Read-Host|AutoAdminLogon -Value '1'|ConsentPromptBehaviorAdmin -Value 0/);
  assert.match(personal, /Test-Path -LiteralPath \$T3UnattendedMarker/, 'personal re-install undoes a dedicated one');

  assert.match(dedicated, /-RunLevel Highest/);
  // Every check runs before the first file is written.
  const firstWrite = dedicated.indexOf('New-Item -ItemType Directory -Path $InstallDir');
  for (const check of ['throw \'This is a dedicated agent machine', "PrincipalSource)\" -ne 'Local'", 'Read-Host -AsSecureString', '[T3DevBoxLogon]::Check(']) {
    const at = dedicated.indexOf(check);
    assert.ok(at > 0 && at < firstWrite, `${check} comes before anything is written`);
  }
  // The password goes to the LSA store, never into the registry as text.
  assert.match(dedicated, /\[T3DevBoxLogon\]::Store\('DefaultPassword', \$T3Password\)/);
  assert.doesNotMatch(dedicated, /-Name DefaultPassword -Value/);
  assert.match(dedicated, /Remove-ItemProperty -LiteralPath \$T3Winlogon -Name \$T3Name/);
  assert.match(dedicated, /AutoAdminLogon -Value '1'/);
  assert.match(dedicated, /ConsentPromptBehaviorAdmin -Value 0 -Type DWord/);
  assert.match(dedicated, /powercfg \/hibernate off/);
  assert.match(dedicated, /CONSOLELOCK 0/);
  // The script embedded in the one-liner is the one shown.
  const inst = generateInstaller(normalizeDevBox({ ...base, kind: 'dedicated' }));
  const b64 = inst.oneLiner.match(/FromBase64String\('([^']+)'\)/)[1];
  assert.equal(gunzipSync(Buffer.from(b64, 'base64')).toString('utf8'), inst.script);
  // The one-liner is passed to powershell -Command inside double quotes.
  assert.ok(!b64.includes('"'));

  const { renderDevBoxSkill } = await import('../docker/setup/devboxes/agent-sync.mjs');
  const skill = renderDevBoxSkill([normalizeDevBox({ ...base, kind: 'dedicated' }), normalizeDevBox({ ...base, id: 'desk', name: 'Desk' })]);
  assert.match(skill, /win-vm.*dedicated: nobody else uses it, you run as administrator/);
  assert.match(skill, /desk.*personal: a person uses it too/);
});

test('devboxes service persists machines, redacts secrets, syncs skill & MCP, and recovers from transient failures', async () => {
  const f = await makeFixture();
  let mock = null;
  try {
    const svc = createDevBoxesService({ baseDir: f.baseDir, home: f.home, env: f.env, io: fs });
    const created = await svc.create({
      name: 'Windows 11 Dev VM',
      os: 'windows',
      host: '127.0.0.1',
      port: 3847,
      notes: 'Visual Studio 2022, .NET 9, WinUI GUI testing',
    });
    assert.equal(created.ok, true);
    assert.equal(created.machine.id, 'windows-11-dev-vm');
    assert.equal('token' in created.machine, false, 'redacted machine must never expose raw token');
    assert.ok(created.machine.tokenFingerprint);
    assert.ok(created.installer.oneLiner.includes('powershell'));

    // Extract generated token from persisted store (0o600) and start mock server with simulated initial 503 failure.
    const storeFile = path.join(f.baseDir, 'setup', 'devboxes.json');
    assert.equal((await fs.stat(storeFile)).mode & 0o777, 0o600);
    const saved = JSON.parse(await fs.readFile(storeFile, 'utf8'));
    const token = saved.machines[0].token;
    mock = await startMockDevBoxServer({ token, failFirstRequests: 1 });

    // Point machine to mock's ephemeral port.
    await svc.update('windows-11-dev-vm', { port: mock.port });

    // Test connection succeeds despite first 503 (automatic reconnect/retry!).
    const tested = await svc.testMachine('windows-11-dev-vm');
    assert.equal(tested.ok, true);
    assert.equal(tested.runtime.state, 'online');
    assert.deepEqual(tested.runtime.screen, { width: 1920, height: 1080, x: 0, y: 0 });
    assert.deepEqual(tested.runtime.capabilities, ['shell', 'files', 'desktop']);

    // Screenshot endpoint returns real PNG base64.
    const shot = await svc.screenshot('windows-11-dev-vm');
    assert.equal(shot.ok, true);
    assert.equal(shot.mimeType, 'image/png');
    assert.deepEqual(Buffer.from(shot.base64, 'base64'), TINY_PNG);

    // Skill auto-installed to all 3 agent skill roots with machine inventory and NO token.
    for (const folder of devBoxSkillFolders({ home: f.home, env: f.env })) {
      const skillText = await fs.readFile(path.join(folder, 'SKILL.md'), 'utf8');
      assert.ok(skillText.includes('windows-11-dev-vm'));
      assert.ok(skillText.includes('Visual Studio 2022'));
      assert.equal(skillText.includes(token), false, 'SKILL.md must never contain credentials');
    }

    // MCP server auto-registered across providers.
    for (const provider of ['claude', 'codex', 'opencode', 'cursor', 'antigravity']) {
      const read = await readProviderMcp(fs, provider, { home: f.home, env: f.env });
      const entry = read.servers.find(s => s.name === DEVBOX_MCP_NAME);
      assert.ok(entry?.canonical, `${provider} should have ${DEVBOX_MCP_NAME} MCP registered`);
      assert.deepEqual(entry.canonical.command, ['t3-devbox-mcp']);
    }

    // Full MCP JSON-RPC dispatcher test (auto-selects single enabled machine!).
    const mcp = createMcpDispatcher({ baseDir: f.baseDir, io: fs });
    const initResp = await mcp.handleMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    assert.equal(initResp.result.serverInfo.name, 't3-devbox');

    const toolsResp = await mcp.handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    assert.ok(toolsResp.result.tools.some(t => t.name === 'devbox_screenshot'));
    assert.ok(toolsResp.result.tools.some(t => t.name === 'devbox_mouse'));
    assert.ok(toolsResp.result.tools.some(t => t.name === 'devbox_keyboard'));

    const execResp = await mcp.handleMessage({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'devbox_exec', arguments: { command: 'dotnet build' } },
    });
    assert.ok(execResp.result.content[0].text.includes('ran(powershell): dotnet build'));

    const shotOut = path.join(f.root, 'captured.png');
    const shotResp = await mcp.handleMessage({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'devbox_screenshot', arguments: { savePath: shotOut } },
    });
    assert.equal(shotResp.result.content[0].type, 'image');
    assert.equal(shotResp.result.content[0].mimeType, 'image/png');
    assert.deepEqual(await fs.readFile(shotOut), TINY_PNG);

    await mcp.handleMessage({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'devbox_launch_app', arguments: { target: 'notepad.exe' } } });
    await mcp.handleMessage({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'devbox_mouse', arguments: { action: 'click', x: 500, y: 300 } } });
    await mcp.handleMessage({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'devbox_keyboard', arguments: { action: 'type', text: 'Hello GUI' } } });
    await mcp.handleMessage({
      jsonrpc: '2.0',
      id: 8,
      method: 'tools/call',
      params: { name: 'devbox_upload_file', arguments: { remotePath: 'C:\\work\\new.txt', content: 'uploaded!' } },
    });
    assert.equal(mock.remoteFiles.get('C:\\work\\new.txt').toString('utf8'), 'uploaded!');

    const dlResp = await mcp.handleMessage({
      jsonrpc: '2.0',
      id: 9,
      method: 'tools/call',
      params: { name: 'devbox_download_file', arguments: { remotePath: 'C:\\work\\new.txt' } },
    });
    assert.ok(dlResp.result.content[0].text.includes('uploaded!'));

    // CLI round-trip test.
    let cliOut = '';
    const cliCode = await runCli(['exec', 'windows-11-dev-vm', '--', 'whoami'], {
      baseDir: f.baseDir,
      io: fs,
      stdout: { write: s => { cliOut += s; } },
      stderr: { write: () => {} },
    });
    assert.equal(cliCode, 0);
    assert.ok(cliOut.includes('ran(powershell): whoami'));

    // Token rotation invalidates old client credentials immediately.
    await svc.rotateToken('windows-11-dev-vm');
    const badClient = createDevBoxClient({ id: 'windows-11-dev-vm', host: '127.0.0.1', port: mock.port, protocol: 'http', token: 'wrong-token' });
    await assert.rejects(() => badClient.health(), /401|Unauthorized/);

    // Removing the last dev box cleans up the skill and MCP links.
    await svc.remove('windows-11-dev-vm');
    for (const folder of devBoxSkillFolders({ home: f.home, env: f.env })) {
      await assert.rejects(() => fs.stat(path.join(folder, 'SKILL.md')), { code: 'ENOENT' });
    }
  } finally {
    if (mock) await mock.close();
    await f.cleanup();
  }
});

test('setup server HTTP API serves authenticated /global-prompt and /devboxes endpoints end-to-end', { timeout: 20000 }, async t => {
  const f = await makeFixture();
  const reservation = createNetServer().listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const port = reservation.address().port;
  await new Promise(resolve => reservation.close(resolve));

  const serverScript = fileURLToPath(new URL('../docker/setup/server.mjs', import.meta.url));
  const child = spawn(process.execPath, [serverScript], {
    env: {
      ...process.env,
      HOME: f.home,
      T3CODE_HOME: f.baseDir,
      T3_WORKSPACE: path.join(f.root, 'workspace'),
      CODEX_HOME: path.join(f.home, '.codex'),
      CLAUDE_CONFIG_DIR: path.join(f.home, '.claude'),
      XDG_CONFIG_HOME: path.join(f.home, '.config'),
      OPENCODE_CONFIG_DIR: path.join(f.home, '.config', 'opencode'),
      MISE_DATA_DIR: path.join(f.home, '.local/share/mise'),
      MISE_STATE_DIR: path.join(f.home, '.local/state/mise'),
      MISE_CONFIG_DIR: path.join(f.home, '.config/mise'),
      T3_SETUP_PORT: String(port),
      T3_SETUP_KEY: 'fixture-key',
      T3_SETUP_KEY_SOURCE: 'env',
      T3_INFRA_LAUNCHER: '/bin/false',
      T3CODE_PORT: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const closed = once(child, 'close');
  let logs = '';
  child.stdout.on('data', chunk => { logs += chunk; });
  child.stderr.on('data', chunk => { logs += chunk; });

  let mock = null;
  t.after(async () => {
    if (mock) await mock.close();
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
    await f.cleanup();
  });

  const base = `http://127.0.0.1:${port}`;
  let ready = false;
  for (let i = 0; i < 150; i += 1) {
    if (child.exitCode !== null) throw new Error(logs);
    try { if ((await fetch(`${base}/hello`)).ok) { ready = true; break; } } catch {}
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.ok(ready, logs);

  const authHeaders = { 'x-t3-setup-key': 'fixture-key', 'content-type': 'application/json' };
  const api = (route, body) =>
    fetch(`${base}${route}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: authHeaders,
      body: body === undefined ? undefined : JSON.stringify(body),
    });

  // Unauthenticated requests are rejected.
  assert.equal((await fetch(`${base}/global-prompt`)).status, 401);
  assert.equal((await fetch(`${base}/devboxes`)).status, 401);

  // Global System Prompt GET -> POST edit -> POST disable -> POST enable.
  const gpInitial = await (await api('/global-prompt')).json();
  assert.equal(gpInitial.ok, true);
  assert.ok(gpInitial.content.includes('Never add Docker healthchecks'));

  const gpSaved = await (await api('/global-prompt', { content: '- Custom HTTP prompt', enabled: true, revision: gpInitial.revision })).json();
  assert.equal(gpSaved.ok, true);
  assert.equal(gpSaved.appliedCount, 8);

  const gpDisabled = await (await api('/global-prompt', { enabled: false, revision: gpSaved.revision })).json();
  assert.equal(gpDisabled.enabled, false);
  assert.equal(gpDisabled.appliedCount, 0);

  // Dev Boxes create -> installer -> live test -> live screenshot -> remove.
  const created = await (await api('/devboxes/create', {
    name: 'Win Desktop VM',
    os: 'windows',
    host: '127.0.0.1',
    port: 3847,
    notes: 'Windows GUI test box',
  })).json();
  assert.equal(created.ok, true);
  assert.equal(created.machine.id, 'win-desktop-vm');
  assert.ok(created.installer.oneLiner.includes('powershell'));

  const storeRaw = JSON.parse(await fs.readFile(path.join(f.baseDir, 'setup', 'devboxes.json'), 'utf8'));
  mock = await startMockDevBoxServer({ token: storeRaw.machines[0].token });
  await api('/devboxes/update', { id: 'win-desktop-vm', port: mock.port });

  const tested = await (await api('/devboxes/test', { id: 'win-desktop-vm' })).json();
  assert.equal(tested.ok, true);
  assert.equal(tested.runtime.state, 'online');

  const shot = await (await api('/devboxes/screenshot', { id: 'win-desktop-vm', scale: 0.5 })).json();
  assert.equal(shot.ok, true);
  assert.deepEqual(Buffer.from(shot.base64, 'base64'), TINY_PNG);

  const inst = await (await api('/devboxes/installer?id=win-desktop-vm')).json();
  assert.equal(inst.ok, true);
  assert.equal(inst.installer.os, 'windows');

  const removed = await (await api('/devboxes/remove', { id: 'win-desktop-vm' })).json();
  assert.equal(removed.ok, true);
  assert.equal(removed.removed, 'win-desktop-vm');
});
