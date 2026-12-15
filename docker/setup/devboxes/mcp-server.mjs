#!/usr/bin/env node
// Spec-compliant stdio MCP server exposing Remote Dev Box shell, file transfer,
// and interactive GUI computer-use tools to every coding agent.
// Reads devboxes.json on demand so machines added or updated in Setup become
// available immediately without restarting agent sessions.
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { readDevBoxesStore, redactDevBox } from './store.mjs';
import { createDevBoxClient } from './client.mjs';

const PROTOCOL_VERSION = '2024-11-05';
const SERVER_INFO = { name: 't3-devbox', version: '1.0.0' };

export const MCP_TOOLS = [
  {
    name: 'devbox_list',
    description: 'List all registered Remote Dev Boxes (Windows, Linux, macOS) with their OS, host, notes, and enabled state.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'devbox_health',
    description: 'Check live connectivity, interactive desktop availability, screen resolution, and capabilities of a Remote Dev Box.',
    inputSchema: {
      type: 'object',
      properties: {
        machine: { type: 'string', description: 'Machine ID (optional if only one enabled dev box exists).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'devbox_exec',
    description: 'Run a PowerShell, cmd, bash, or zsh command on a Remote Dev Box (compiling, running tests, installing software, etc.).',
    inputSchema: {
      type: 'object',
      properties: {
        machine: { type: 'string', description: 'Machine ID (optional if only one enabled dev box exists).' },
        command: { type: 'string', description: 'Command or script to execute.' },
        shell: { type: 'string', enum: ['powershell', 'cmd', 'bash', 'zsh', 'sh'], description: 'Shell to use (defaults to powershell on Windows, bash/zsh on Linux/macOS).' },
        cwd: { type: 'string', description: 'Working directory on the remote machine.' },
        timeoutMs: { type: 'integer', minimum: 1000, maximum: 600000, description: 'Timeout in milliseconds (default 120000).' },
      },
      required: ['command'],
      additionalProperties: false,
    },
  },
  {
    name: 'devbox_screenshot',
    description: 'Capture a live PNG screenshot of the remote interactive desktop (full screen or cropped region) and return it as an image.',
    inputSchema: {
      type: 'object',
      properties: {
        machine: { type: 'string', description: 'Machine ID (optional if only one enabled dev box exists).' },
        scale: { type: 'number', minimum: 0.1, maximum: 1.0, description: 'Scale factor (0.1-1.0, default 0.75 for crisp vision + compact size).' },
        x: { type: 'integer', description: 'Optional crop origin X in screen pixels.' },
        y: { type: 'integer', description: 'Optional crop origin Y in screen pixels.' },
        width: { type: 'integer', description: 'Optional crop width in screen pixels.' },
        height: { type: 'integer', description: 'Optional crop height in screen pixels.' },
        savePath: { type: 'string', description: 'Optional local path inside this container to also save the PNG file.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'devbox_windows',
    description: 'List visible top-level GUI windows on the remote desktop with title, process name, PID, bounds, and focus state.',
    inputSchema: {
      type: 'object',
      properties: {
        machine: { type: 'string', description: 'Machine ID (optional if only one enabled dev box exists).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'devbox_focus_window',
    description: 'Focus, maximize, minimize, restore, or close a GUI window on the remote desktop by title substring, PID, or HWND.',
    inputSchema: {
      type: 'object',
      properties: {
        machine: { type: 'string', description: 'Machine ID (optional if only one enabled dev box exists).' },
        title: { type: 'string', description: 'Case-insensitive window title substring.' },
        pid: { type: 'integer', description: 'Process ID of the window.' },
        hwnd: { type: 'integer', description: 'Native window handle (Windows).' },
        action: { type: 'string', enum: ['focus', 'maximize', 'minimize', 'restore', 'close'], description: 'Window action (default focus).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'devbox_launch_app',
    description: 'Launch a graphical application or open a file/URL on the remote interactive desktop.',
    inputSchema: {
      type: 'object',
      properties: {
        machine: { type: 'string', description: 'Machine ID (optional if only one enabled dev box exists).' },
        target: { type: 'string', description: 'Executable path, app name (e.g. notepad.exe), or URL.' },
        args: { type: 'array', items: { type: 'string' }, description: 'Optional command-line arguments.' },
        cwd: { type: 'string', description: 'Optional working directory.' },
      },
      required: ['target'],
      additionalProperties: false,
    },
  },
  {
    name: 'devbox_mouse',
    description: 'Move the cursor, click, double-click, right-click, drag, or scroll on the remote interactive desktop.',
    inputSchema: {
      type: 'object',
      properties: {
        machine: { type: 'string', description: 'Machine ID (optional if only one enabled dev box exists).' },
        action: { type: 'string', enum: ['move', 'click', 'double_click', 'right_click', 'middle_click', 'down', 'up', 'drag', 'scroll'] },
        x: { type: 'integer', description: 'Screen X coordinate (in real screen pixels).' },
        y: { type: 'integer', description: 'Screen Y coordinate (in real screen pixels).' },
        toX: { type: 'integer', description: 'Target X coordinate for drag.' },
        toY: { type: 'integer', description: 'Target Y coordinate for drag.' },
        deltaX: { type: 'integer', description: 'Horizontal scroll clicks.' },
        deltaY: { type: 'integer', description: 'Vertical scroll clicks (positive = up, negative = down).' },
      },
      required: ['action'],
      additionalProperties: false,
    },
  },
  {
    name: 'devbox_keyboard',
    description: 'Type Unicode text or press keys/hotkeys (e.g. enter, tab, ctrl+s, alt+f4, win+r) on the remote desktop.',
    inputSchema: {
      type: 'object',
      properties: {
        machine: { type: 'string', description: 'Machine ID (optional if only one enabled dev box exists).' },
        action: { type: 'string', enum: ['type', 'key', 'hotkey'] },
        text: { type: 'string', description: 'Text to type (for action=type).' },
        key: { type: 'string', description: 'Key name or combo like "enter" or "ctrl+s".' },
        keys: { type: 'array', items: { type: 'string' }, description: 'Key sequence for action=hotkey, e.g. ["ctrl", "shift", "p"].' },
        delayMs: { type: 'integer', minimum: 0, maximum: 200, description: 'Delay between characters when typing.' },
      },
      required: ['action'],
      additionalProperties: false,
    },
  },
  {
    name: 'devbox_upload_file',
    description: 'Transfer a local file from this container (or inline text/base64 content) to the Remote Dev Box.',
    inputSchema: {
      type: 'object',
      properties: {
        machine: { type: 'string', description: 'Machine ID (optional if only one enabled dev box exists).' },
        localPath: { type: 'string', description: 'Absolute or workspace-relative path of the local file to upload.' },
        content: { type: 'string', description: 'Inline UTF-8 text content (used if localPath is omitted).' },
        remotePath: { type: 'string', description: 'Destination file path on the remote machine.' },
        mkdir: { type: 'boolean', description: 'Create parent directories on the remote machine (default true).' },
      },
      required: ['remotePath'],
      additionalProperties: false,
    },
  },
  {
    name: 'devbox_download_file',
    description: 'Download a file from the Remote Dev Box into this container (or return its text content if small).',
    inputSchema: {
      type: 'object',
      properties: {
        machine: { type: 'string', description: 'Machine ID (optional if only one enabled dev box exists).' },
        remotePath: { type: 'string', description: 'File path on the remote machine.' },
        localPath: { type: 'string', description: 'Optional local destination path inside this container.' },
      },
      required: ['remotePath'],
      additionalProperties: false,
    },
  },
  {
    name: 'devbox_list_files',
    description: 'List files and subdirectories in a folder on the Remote Dev Box.',
    inputSchema: {
      type: 'object',
      properties: {
        machine: { type: 'string', description: 'Machine ID (optional if only one enabled dev box exists).' },
        remotePath: { type: 'string', description: 'Directory path on the remote machine.' },
      },
      required: ['remotePath'],
      additionalProperties: false,
    },
  },
  {
    name: 'devbox_delete_file',
    description: 'Delete a file or directory on the Remote Dev Box.',
    inputSchema: {
      type: 'object',
      properties: {
        machine: { type: 'string', description: 'Machine ID (optional if only one enabled dev box exists).' },
        remotePath: { type: 'string', description: 'Path to delete on the remote machine.' },
        recursive: { type: 'boolean', description: 'Recursively remove directories (default false).' },
      },
      required: ['remotePath'],
      additionalProperties: false,
    },
  },
];

export function createMcpDispatcher({ baseDir, io = fs, fetchImpl = fetch } = {}) {
  const resolveMachine = async id => {
    const store = await readDevBoxesStore(io, baseDir);
    if (store.error) throw new Error(`Could not read dev boxes store: ${store.error}`);
    const enabled = store.machines.filter(m => m.enabled !== false);
    if (!id) {
      if (enabled.length === 1) return enabled[0];
      if (enabled.length === 0) throw new Error('No enabled Remote Dev Boxes are configured. Add one in Setup -> Dev boxes.');
      throw new Error(`Multiple dev boxes are configured (${enabled.map(m => m.id).join(', ')}). Specify the "machine" parameter.`);
    }
    const found = store.machines.find(m => m.id === id);
    if (!found) {
      throw new Error(`Unknown dev box '${id}'. Available: ${enabled.map(m => m.id).join(', ') || 'none'}`);
    }
    if (found.enabled === false) throw new Error(`Dev box '${id}' is disabled in Setup -> Dev boxes.`);
    return found;
  };

  const callTool = async (name, args = {}) => {
    if (name === 'devbox_list') {
      const store = await readDevBoxesStore(io, baseDir);
      if (store.error) throw new Error(store.error);
      const list = store.machines.map(m => redactDevBox(m));
      return { content: [{ type: 'text', text: JSON.stringify({ machines: list }, null, 2) }] };
    }

    const machine = await resolveMachine(args.machine);
    const client = createDevBoxClient(machine, { fetchImpl });

    switch (name) {
      case 'devbox_health': {
        const res = await client.health();
        return { content: [{ type: 'text', text: JSON.stringify({ id: machine.id, ...res }, null, 2) }] };
      }
      case 'devbox_exec': {
        const res = await client.exec({
          command: args.command,
          shell: args.shell,
          cwd: args.cwd,
          timeoutMs: args.timeoutMs,
        });
        return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }], isError: res.ok === false };
      }
      case 'devbox_screenshot': {
        const shot = await client.screenshot({
          scale: args.scale ?? 0.75,
          x: args.x,
          y: args.y,
          width: args.width,
          height: args.height,
        });
        let savedTo = null;
        if (args.savePath) {
          const target = path.resolve(args.savePath);
          await io.mkdir(path.dirname(target), { recursive: true });
          await io.writeFile(target, shot.buffer);
          savedTo = target;
        }
        const meta = {
          machine: machine.id,
          screenWidth: shot.screenWidth,
          screenHeight: shot.screenHeight,
          imageWidth: shot.imageWidth,
          imageHeight: shot.imageHeight,
          bytes: shot.bytes,
          ...(savedTo ? { savedTo } : {}),
        };
        return {
          content: [
            { type: 'image', data: shot.base64, mimeType: shot.mimeType },
            { type: 'text', text: JSON.stringify(meta) },
          ],
        };
      }
      case 'devbox_windows': {
        const res = await client.windows();
        return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }] };
      }
      case 'devbox_focus_window': {
        const res = await client.focusWindow({
          title: args.title,
          pid: args.pid,
          hwnd: args.hwnd,
          action: args.action,
        });
        return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }] };
      }
      case 'devbox_launch_app': {
        const res = await client.launchApp({ target: args.target, args: args.args, cwd: args.cwd });
        return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }] };
      }
      case 'devbox_mouse': {
        const res = await client.mouse(args);
        return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }] };
      }
      case 'devbox_keyboard': {
        const res = await client.keyboard(args);
        return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }] };
      }
      case 'devbox_upload_file': {
        let buffer;
        if (args.localPath) {
          buffer = await io.readFile(path.resolve(args.localPath));
        } else if (typeof args.content === 'string') {
          buffer = Buffer.from(args.content, 'utf8');
        } else {
          throw new Error('Provide either localPath or content.');
        }
        const res = await client.uploadFile({ remotePath: args.remotePath, buffer, mkdir: args.mkdir !== false });
        return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }] };
      }
      case 'devbox_download_file': {
        const res = await client.downloadFile({ remotePath: args.remotePath });
        if (args.localPath) {
          const target = path.resolve(args.localPath);
          await io.mkdir(path.dirname(target), { recursive: true });
          await io.writeFile(target, res.buffer);
          return {
            content: [{ type: 'text', text: JSON.stringify({ ok: true, remotePath: res.path, localPath: target, bytes: res.size }) }],
          };
        }
        const preview = res.buffer.length <= 256 * 1024 ? res.buffer.toString('utf8') : null;
        return {
          content: [{
            type: 'text',
            text: JSON.stringify({
              ok: true,
              remotePath: res.path,
              bytes: res.size,
              ...(preview !== null ? { content: preview } : { note: 'File > 256 KiB; pass localPath to save to disk.' }),
            }, null, 2),
          }],
        };
      }
      case 'devbox_list_files': {
        const res = await client.listFiles({ remotePath: args.remotePath });
        return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }] };
      }
      case 'devbox_delete_file': {
        const res = await client.deleteFile({ remotePath: args.remotePath, recursive: Boolean(args.recursive) });
        return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }] };
      }
      default:
        throw new Error(`Unknown tool: ${name}`);
    }
  };

  const handleMessage = async message => {
    if (!message || typeof message !== 'object') return null;
    const { id, method, params } = message;
    // Notifications have no id and expect no reply.
    if (id === undefined || id === null) return null;

    try {
      if (method === 'initialize') {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: params?.protocolVersion || PROTOCOL_VERSION,
            capabilities: { tools: { listChanged: false } },
            serverInfo: SERVER_INFO,
          },
        };
      }
      if (method === 'ping') {
        return { jsonrpc: '2.0', id, result: {} };
      }
      if (method === 'tools/list') {
        return { jsonrpc: '2.0', id, result: { tools: MCP_TOOLS } };
      }
      if (method === 'tools/call') {
        try {
          const result = await callTool(params?.name, params?.arguments || {});
          return { jsonrpc: '2.0', id, result };
        } catch (error) {
          return {
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: String(error?.message ?? error) }],
              isError: true,
            },
          };
        }
      }
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      };
    } catch (error) {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32603, message: String(error?.message ?? error) },
      };
    }
  };

  return { handleMessage, callTool };
}

function startStdioServer() {
  const home = process.env.HOME || '/home/t3';
  const baseDir = process.env.T3CODE_HOME || path.join(home, '.t3');
  const dispatcher = createMcpDispatcher({ baseDir });

  let buffer = Buffer.alloc(0);
  let useContentLength = false;

  const send = obj => {
    if (!obj) return;
    const payload = JSON.stringify(obj);
    if (useContentLength) {
      const bytes = Buffer.byteLength(payload, 'utf8');
      process.stdout.write(`Content-Length: ${bytes}\r\n\r\n${payload}`);
    } else {
      process.stdout.write(`${payload}\n`);
    }
  };

  const processBuffer = async () => {
    while (buffer.length > 0) {
      const head = buffer.toString('utf8', 0, Math.min(buffer.length, 32));
      if (/^Content-Length:/i.test(head)) {
        useContentLength = true;
        const sep = buffer.indexOf('\r\n\r\n');
        if (sep < 0) return;
        const headers = buffer.toString('utf8', 0, sep);
        const match = /Content-Length:\s*(\d+)/i.exec(headers);
        if (!match) {
          buffer = buffer.subarray(sep + 4);
          continue;
        }
        const len = Number(match[1]);
        const bodyStart = sep + 4;
        if (buffer.length < bodyStart + len) return;
        const body = buffer.toString('utf8', bodyStart, bodyStart + len);
        buffer = buffer.subarray(bodyStart + len);
        let msg;
        try { msg = JSON.parse(body); } catch { continue; }
        send(await dispatcher.handleMessage(msg));
      } else {
        const nl = buffer.indexOf('\n');
        if (nl < 0) return;
        const line = buffer.toString('utf8', 0, nl).trim();
        buffer = buffer.subarray(nl + 1);
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        send(await dispatcher.handleMessage(msg));
      }
    }
  };

  let chain = Promise.resolve();
  process.stdin.on('data', chunk => {
    buffer = Buffer.concat([buffer, chunk]);
    chain = chain.then(() => processBuffer()).catch(() => {});
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  startStdioServer();
}
