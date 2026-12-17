// Keeps every installed agent aware of registered Remote Dev Boxes:
// 1. Dynamically writes the `t3-devbox` SKILL.md into all three native skill
//    roots (Claude, shared ~/.agents, Antigravity/Gemini) with the live
//    inventory of enabled machines (never including secrets/tokens).
// 2. Auto-registers the local `t3-devbox` MCP server (`t3-devbox-mcp`) into
//    all supported providers using the existing MCP config adapters so agents
//    can call `devbox_*` tools (including live PNG screenshots) automatically.
import path from 'node:path';
import { writeFileAtomic } from '../atomic-write.mjs';
import { SUPPORTED_MCP_PROVIDERS, createMcpServer, readMcpStore, saveMcpServer } from '../mcp/store.mjs';
import {
  toAdditionalEntry,
  toClaudeEntry,
  toCodexEntry,
  toCursorEntry,
  toOpenCodeEntry,
  writeProviderMcpEntry,
} from '../mcp/adapters.mjs';

export const DEVBOX_MCP_NAME = 't3-devbox';
export const DEVBOX_MCP_SERVER = Object.freeze({
  name: DEVBOX_MCP_NAME,
  type: 'local',
  command: ['t3-devbox-mcp'],
  env: {},
  enabled: true,
});

export function devBoxSkillFolders({ home, env = {} }) {
  const claude = path.resolve(home, String(env.CLAUDE_CONFIG_DIR || '').trim() || '.claude');
  return [
    path.join(claude, 'skills', 't3-devbox'),
    path.join(home, '.agents', 'skills', 't3-devbox'),
    path.join(home, '.gemini', 'config', 'skills', 't3-devbox'),
  ];
}

export function renderDevBoxSkill(machines = [], runtimeMap = new Map()) {
  const enabled = machines.filter(m => m.enabled !== false);
  const rows = enabled.map(m => {
    const rt = runtimeMap.get(m.id);
    const caps = rt?.capabilities?.length ? rt.capabilities.join(', ') : m.os === 'windows' ? 'desktop, shell, files' : 'shell, files';
    const screen = rt?.screen?.width && rt?.screen?.height ? ` · ${rt.screen.width}x${rt.screen.height}` : '';
    const notes = m.notes ? ` — ${m.notes}` : '';
    const kind = m.kind === 'dedicated'
      ? (m.os === 'windows'
        ? ', dedicated: nobody else uses it, you run as administrator and UAC approves elevation without a prompt'
        : ', dedicated: nobody else uses it')
      : ', personal: a person uses it too, so leave their windows and files alone';
    return `- \`${m.id}\` (**${m.name}**, ${m.os}${screen}${kind}, capabilities: ${caps})${notes}`;
  });

  const inventorySection = rows.length
    ? ['## Registered machines', '', ...rows].join('\n')
    : [
        '## Registered machines',
        '',
        'No remote dev boxes are currently enabled. Ask the user to register one in **Setup → Dev boxes**.',
      ].join('\n');

  return `---
name: t3-devbox
description: Persistent remote development machines (Windows desktop VMs, Linux, and macOS hosts) with interactive GUI computer use, screenshots, mouse/keyboard input, app launching, PowerShell/shell execution, software installation, and file transfer. Use automatically whenever a task involves building, running, or testing Windows, macOS, or remote Linux/GUI applications.
---

# Remote Dev Boxes & Computer Use

Use the registered remote dev boxes automatically whenever a task needs Windows compilation/testing, GUI testing, desktop interaction, or another OS environment. Credentials and connections are managed automatically by T3 Code—never ask the user for connection details or tokens.

${inventorySection}

## MCP tools (preferred when available)

Use the \`t3-devbox\` MCP server tools directly:

- \`devbox_list\` — inspect registered machines and live status
- \`devbox_health\` — verify connectivity, screen resolution, and capabilities
- \`devbox_exec\` — run PowerShell (\`shell: "powershell"\`), \`cmd\`, or \`bash\`/\`zsh\` commands (compile, run tests, install software with \`winget\`/\`choco\`/\`apt\`/\`brew\`)
- \`devbox_screenshot\` — capture the live desktop as a PNG image (supports \`scale\` and crop \`x,y,width,height\`)
- \`devbox_windows\` / \`devbox_focus_window\` — list and focus/maximize/minimize/close GUI windows
- \`devbox_launch_app\` — open graphical applications on the interactive desktop
- \`devbox_mouse\` — move, click, double_click, right_click, drag, and scroll at screen coordinates
- \`devbox_keyboard\` — type Unicode text or press keys/hotkeys (\`ctrl+s\`, \`alt+f4\`, \`enter\`, \`win+r\`, etc.)
- \`devbox_upload_file\` / \`devbox_download_file\` / \`devbox_list_files\` / \`devbox_delete_file\` — transfer and manage files between this container and the remote machine

## CLI fallback (works in any shell or agent)

\`\`\`sh
t3-devbox list
t3-devbox status <id>
t3-devbox exec <id> -- "dotnet --info"
t3-devbox screenshot <id> --out /tmp/desktop.png
t3-devbox windows <id>
t3-devbox focus <id> --title "Notepad"
t3-devbox launch <id> notepad.exe
t3-devbox mouse <id> click 640 400
t3-devbox keyboard <id> type "Hello world"
t3-devbox keyboard <id> hotkey "ctrl+s"
t3-devbox upload <id> ./app.exe "C:\\temp\\app.exe"
t3-devbox download <id> "C:\\temp\\result.log" ./result.log
\`\`\`

## Typical Windows GUI testing loop

1. Transfer source/binaries with \`devbox_upload_file\` (or clone/build with \`devbox_exec\`).
2. Compile and run unit tests with \`devbox_exec\` (\`shell: "powershell"\`).
3. Launch the desktop app with \`devbox_launch_app\`, then take a screenshot with \`devbox_screenshot\`.
4. Inspect coordinates/windows (\`devbox_windows\`), interact with \`devbox_mouse\` and \`devbox_keyboard\`, and verify visually with another \`devbox_screenshot\`.
`;
}

export async function syncDevBoxSkill({ io, home, env = {}, machines = [], runtimeMap = new Map() }) {
  const enabled = machines.filter(m => m.enabled !== false);
  const folders = devBoxSkillFolders({ home, env });
  const written = [];
  if (enabled.length === 0) {
    for (const folder of folders) {
      await io.rm(folder, { recursive: true, force: true }).catch(() => {});
    }
    return { installed: false, folders: [] };
  }
  const content = renderDevBoxSkill(machines, runtimeMap);
  for (const folder of folders) {
    const file = path.join(folder, 'SKILL.md');
    try {
      await writeFileAtomic(io, file, content, 0o644);
      written.push(file);
    } catch {
      // One unwritable skill root should not block the others.
    }
  }
  return { installed: true, folders: written };
}

function mcpEntryForProvider(provider) {
  if (provider === 'claude') return toClaudeEntry(DEVBOX_MCP_SERVER);
  if (provider === 'codex') return toCodexEntry(DEVBOX_MCP_SERVER, true);
  if (provider === 'opencode') return toOpenCodeEntry(DEVBOX_MCP_SERVER, false, true);
  if (provider === 'cursor') return toCursorEntry(DEVBOX_MCP_SERVER);
  return toAdditionalEntry(provider, DEVBOX_MCP_SERVER, true);
}

export async function syncDevBoxMcp({ io, baseDir, home, env = {}, machines = [], providers = SUPPORTED_MCP_PROVIDERS }) {
  const hasEnabled = machines.some(m => m.enabled !== false);
  const linked = [];
  const skipped = [];

  if (hasEnabled) {
    const store = await readMcpStore(io, baseDir);
    if (!store.error) {
      const existing = store.servers.find(s => s.name === DEVBOX_MCP_NAME);
      if (!existing) {
        await createMcpServer(io, baseDir, DEVBOX_MCP_SERVER).catch(() => {});
      } else if (existing.command?.[0] !== DEVBOX_MCP_SERVER.command[0]) {
        await saveMcpServer(io, baseDir, DEVBOX_MCP_NAME, store.revision, DEVBOX_MCP_SERVER).catch(() => {});
      }
    }
  }

  for (const provider of providers) {
    try {
      const entry = hasEnabled ? mcpEntryForProvider(provider) : null;
      await writeProviderMcpEntry(io, provider, { home, env }, DEVBOX_MCP_NAME, entry);
      if (hasEnabled) linked.push(provider);
    } catch (error) {
      skipped.push({ provider, reason: String(error?.message ?? error).slice(0, 140) });
    }
  }

  return { enabled: hasEnabled, linked, skipped };
}
