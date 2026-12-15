#!/usr/bin/env node
// CLI interface (`t3-devbox`) for interacting with Remote Dev Boxes from any
// agent terminal or script without exposing credentials.
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { readDevBoxesStore, redactDevBox } from './store.mjs';
import { createDevBoxClient } from './client.mjs';

function usage() {
  return [
    'Usage: t3-devbox <command> [args]',
    '',
    'Commands:',
    '  list                                          List registered remote dev boxes',
    '  status <id>                                   Check live health & screen info',
    '  exec <id> [--shell SHELL] [--cwd DIR] -- CMD  Run a command on the machine',
    '  screenshot <id> [--out FILE] [--scale N]      Capture desktop screenshot (PNG)',
    '  windows <id>                                  List open desktop windows',
    '  focus <id> --title TEXT [--action ACTION]     Focus/maximize/minimize/close window',
    '  launch <id> <target> [args...]                Launch a GUI application',
    '  mouse <id> <action> [x] [y] [toX] [toY]       Move/click/double_click/right_click/drag/scroll',
    '  keyboard <id> <type|key|hotkey> <value>       Type text or press keys/hotkeys',
    '  upload <id> <local-file> <remote-path>        Upload a file to the remote machine',
    '  download <id> <remote-path> <local-file>      Download a file from the remote machine',
    '  ls <id> <remote-dir>                          List files in a remote directory',
  ].join('\n');
}

export async function runCli(argv, { baseDir, io = fs, fetchImpl = fetch, stdout = process.stdout, stderr = process.stderr } = {}) {
  const args = [...argv];
  const cmd = args.shift();
  if (!cmd || cmd === '-h' || cmd === '--help' || cmd === 'help') {
    stdout.write(`${usage()}\n`);
    return 0;
  }

  const store = await readDevBoxesStore(io, baseDir);
  if (store.error) {
    stderr.write(`t3-devbox: ${store.error}\n`);
    return 1;
  }

  if (cmd === 'list') {
    const machines = store.machines.map(m => redactDevBox(m));
    if (args.includes('--json')) {
      stdout.write(JSON.stringify(machines, null, 2) + '\n');
      return 0;
    }
    if (!machines.length) {
      stdout.write('No remote dev boxes registered. Add one in Setup -> Dev boxes.\n');
      return 0;
    }
    for (const m of machines) {
      const state = m.enabled === false ? 'disabled' : 'enabled';
      stdout.write(`${m.id}\t${m.os}\t${m.name}\t${m.baseUrl}\t[${state}]${m.notes ? `\t${m.notes}` : ''}\n`);
    }
    return 0;
  }

  const id = args.shift();
  const machine = store.machines.find(m => m.id === id);
  if (!machine) {
    stderr.write(`t3-devbox: unknown dev box '${id || ''}'. Run 't3-devbox list' to see registered machines.\n`);
    return 1;
  }
  if (machine.enabled === false) {
    stderr.write(`t3-devbox: dev box '${id}' is disabled.\n`);
    return 1;
  }
  const client = createDevBoxClient(machine, { fetchImpl });

  try {
    if (cmd === 'status' || cmd === 'health') {
      const info = await client.health();
      stdout.write(JSON.stringify(info, null, 2) + '\n');
      return 0;
    }
    if (cmd === 'exec') {
      let shell;
      let cwd;
      let timeoutMs;
      const sepIdx = args.indexOf('--');
      const flagArgs = sepIdx >= 0 ? args.slice(0, sepIdx) : [];
      const cmdArgs = sepIdx >= 0 ? args.slice(sepIdx + 1) : args;
      for (let i = 0; i < flagArgs.length; i += 1) {
        if (flagArgs[i] === '--shell') shell = flagArgs[++i];
        else if (flagArgs[i] === '--cwd') cwd = flagArgs[++i];
        else if (flagArgs[i] === '--timeout') timeoutMs = Number(flagArgs[++i]);
      }
      const command = cmdArgs.join(' ').trim();
      if (!command) throw new Error('exec requires a command after --');
      const res = await client.exec({ command, shell, cwd, timeoutMs });
      if (res.stdout) stdout.write(res.stdout);
      if (res.stderr) stderr.write(res.stderr);
      return res.ok ? 0 : res.exitCode || 1;
    }
    if (cmd === 'screenshot') {
      let out = path.resolve(`devbox-${id}-${Date.now()}.png`);
      let scale = 1.0;
      for (let i = 0; i < args.length; i += 1) {
        if (args[i] === '--out' || args[i] === '-o') out = path.resolve(args[++i]);
        else if (args[i] === '--scale') scale = Number(args[++i]);
      }
      const shot = await client.screenshot({ scale });
      await io.mkdir(path.dirname(out), { recursive: true });
      await io.writeFile(out, shot.buffer);
      stdout.write(JSON.stringify({ ok: true, path: out, bytes: shot.bytes, screenWidth: shot.screenWidth, screenHeight: shot.screenHeight }) + '\n');
      return 0;
    }
    if (cmd === 'windows') {
      const res = await client.windows();
      stdout.write(JSON.stringify(res, null, 2) + '\n');
      return 0;
    }
    if (cmd === 'focus') {
      let title;
      let pid;
      let action = 'focus';
      for (let i = 0; i < args.length; i += 1) {
        if (args[i] === '--title') title = args[++i];
        else if (args[i] === '--pid') pid = Number(args[++i]);
        else if (args[i] === '--action') action = args[++i];
      }
      const res = await client.focusWindow({ title, pid, action });
      stdout.write(JSON.stringify(res, null, 2) + '\n');
      return 0;
    }
    if (cmd === 'launch') {
      const [target, ...rest] = args;
      const res = await client.launchApp({ target, args: rest });
      stdout.write(JSON.stringify(res, null, 2) + '\n');
      return 0;
    }
    if (cmd === 'mouse') {
      const [action, a, b, c, d] = args;
      const payload =
        action === 'scroll'
          ? { action, deltaY: Number(a || 0), deltaX: Number(b || 0) }
          : action === 'drag'
            ? { action, x: Number(a), y: Number(b), toX: Number(c), toY: Number(d) }
            : { action, ...(a !== undefined ? { x: Number(a) } : {}), ...(b !== undefined ? { y: Number(b) } : {}) };
      const res = await client.mouse(payload);
      stdout.write(JSON.stringify(res, null, 2) + '\n');
      return 0;
    }
    if (cmd === 'keyboard') {
      const [action, ...rest] = args;
      const value = rest.join(' ');
      const payload = action === 'type' ? { action, text: value } : { action, key: value };
      const res = await client.keyboard(payload);
      stdout.write(JSON.stringify(res, null, 2) + '\n');
      return 0;
    }
    if (cmd === 'upload') {
      const [localPath, remotePath] = args;
      if (!localPath || !remotePath) throw new Error('upload requires <local-file> <remote-path>');
      const buffer = await io.readFile(path.resolve(localPath));
      const res = await client.uploadFile({ remotePath, buffer });
      stdout.write(JSON.stringify(res, null, 2) + '\n');
      return 0;
    }
    if (cmd === 'download') {
      const [remotePath, localPath] = args;
      if (!remotePath || !localPath) throw new Error('download requires <remote-path> <local-file>');
      const res = await client.downloadFile({ remotePath });
      const target = path.resolve(localPath);
      await io.mkdir(path.dirname(target), { recursive: true });
      await io.writeFile(target, res.buffer);
      stdout.write(JSON.stringify({ ok: true, remotePath: res.path, localPath: target, bytes: res.size }) + '\n');
      return 0;
    }
    if (cmd === 'ls') {
      const [remotePath] = args;
      if (!remotePath) throw new Error('ls requires <remote-dir>');
      const res = await client.listFiles({ remotePath });
      stdout.write(JSON.stringify(res, null, 2) + '\n');
      return 0;
    }
    stderr.write(`t3-devbox: unknown command '${cmd}'.\n${usage()}\n`);
    return 2;
  } catch (error) {
    stderr.write(`t3-devbox: ${error?.message ?? error}\n`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const home = process.env.HOME || '/home/t3';
  const baseDir = process.env.T3CODE_HOME || path.join(home, '.t3');
  process.exitCode = await runCli(process.argv.slice(2), { baseDir });
}
