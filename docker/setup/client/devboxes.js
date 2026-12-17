// Remote Dev Boxes settings page (#devboxes).
// Register, test, preview desktop screenshots, and generate single-command
// onboarding scripts for Windows, Linux, and macOS development machines.
const T3DevBoxesUI = (() => {
  'use strict';
  const { html, raw, icon } = Kit;
  const M = T3Model;

  const OS_LABELS = { windows: 'Windows', linux: 'Linux', macos: 'macOS' };
    const kindHint = (kind, os) => kind === 'dedicated'
    ? (os === 'windows'
      ? 'Always on and used only by agents, like a VM. The installer signs this account in by itself after every restart (it asks for its password once), approves UAC without a prompt, turns off sleep and the lock screen, and runs the agent as administrator. Needs a local Windows account that is an administrator.'
      : 'Always on and used only by agents, like a VM. Agents are told nobody else uses it.')
    : 'A computer someone also uses. Nothing about sign-in, sleep or UAC changes, and agents are told to leave your windows and files alone.';

  const slugify = value =>
    String(value || '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48);

  const downloadText = (filename, text) => {
    const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const create = ({ api, onChange }) => {
    let data = null;
    let loading = false;
    let error = null;
    let loaded = false;
    const busy = new Set();

    const paint = () => {
      const mount = document.getElementById('devboxes-panel');
      if (mount) Kit.patch(mount, renderInner());
    };

    const load = async (refresh = false) => {
      if (loading && !refresh) return;
      loading = true;
      error = null;
      paint();
      try {
        const res = await api('/devboxes' + (refresh ? '?refresh=1' : ''));
        if (!res.ok) {
          error = res.error || 'Could not load remote dev boxes.';
          return;
        }
        data = res.data;
        loaded = true;
      } finally {
        loading = false;
        paint();
      }
    };

    const openInstallerSheet = (machine, installer) => {
      let current = installer;
      let rotating = false;
      const layer = Kit.open({
        kind: 'center',
        panel: { class: 'tc-sheet tc-db-sheet', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'db-inst-title' },
        focus: '[data-db-close]',
        render: () => html`
          <div class="tc-sheet-head">
            <span class="tc-tile tc-tile--icon" aria-hidden="true">${icon('terminal')}</span>
            <div class="tc-sheet-head-text">
              <h2 class="tc-sheet-title" id="db-inst-title">Set up ${machine.name}</h2>
              <span class="tc-small tc-muted">Run once in ${current.shell}. Installs auto-start, crash recovery, shell, files, and interactive desktop access.</span>
            </div>
            <span class="tc-spacer"></span>
            <button class="tc-btn tc-btn--ghost tc-btn--icon tc-btn--sm" type="button" data-db-close aria-label="Close">${icon('x')}</button>
          </div>
          <div class="tc-sheet-body tc-db-sheet-body">
            <div class="tc-db-block">
              <div class="tc-db-block-head">
                <strong>One-command install</strong>
                <div class="tc-db-block-actions">
                  <button class="tc-btn tc-btn--primary tc-btn--sm" type="button" data-db-copy-one>${icon('copy')}Copy command</button>
                  <button class="tc-btn tc-btn--ghost tc-btn--sm" type="button" data-db-download>${icon('download')}Download ${current.filename}</button>
                </div>
              </div>
              <pre class="tc-db-code"><code>${current.oneLiner}</code></pre>
            </div>
            ${machine.os === 'windows' ? html`<p class="tc-hint">Open <strong>PowerShell as Administrator</strong> on ${machine.name}, signed in as the account agents should use, and paste the command above. It sets up Windows Firewall, URLACL, and a task that starts the agent on your desktop, so screenshots, mouse, and keyboard work and survive reboots.</p>` : ''}
            ${machine.os === 'windows' && machine.kind === 'dedicated' ? html`<p class="tc-hint"><strong>Dedicated agent machine:</strong> the installer asks for this account's Windows password once, checks it, and stores it encrypted by Windows (the LSA store, as Microsoft's Autologon does) so the machine signs itself in after every restart. It also makes UAC approve elevation without a prompt, turns off sleep, hibernation, the screen saver and the lock screen, and runs the agent as administrator. Don't connect with Remote Desktop afterwards: disconnecting locks the session and agents lose the screen until the next restart. Use your hypervisor's console instead.</p>` : ''}
            <details class="tc-db-details">
              <summary class="tc-hint">View full installation script (${current.filename})</summary>
              <pre class="tc-db-code tc-db-code--tall"><code>${current.script}</code></pre>
            </details>
          </div>
          <div class="tc-sheet-foot">
            <button class="tc-btn tc-btn--ghost tc-btn--sm" type="button" data-db-rotate${rotating ? raw(' disabled') : ''}>${rotating ? html`<span class="tc-spinner"></span>` : icon('refresh-cw')}Rotate token</button>
            <span class="tc-spacer"></span>
            <button class="tc-btn tc-btn--ghost" type="button" data-db-test-now>${icon('activity')}Test connection</button>
            <button class="tc-btn tc-btn--primary" type="button" data-db-close>Done</button>
          </div>`,
      });
      layer.panel.addEventListener('click', async event => {
        if (event.target.closest('[data-db-close]')) { layer.close('close'); return; }
        if (event.target.closest('[data-db-copy-one]')) {
          await Kit.copy(current.oneLiner, 'Install command copied');
          return;
        }
        if (event.target.closest('[data-db-download]')) {
          downloadText(current.filename, current.script);
          Kit.toast('Downloaded ' + current.filename);
          return;
        }
        if (event.target.closest('[data-db-rotate]') && !rotating) {
          const yes = await Kit.confirm({
            title: 'Rotate token for ' + machine.name + '?',
            body: 'The previous token stops working immediately. Re-run the new installer script on the machine afterwards.',
            confirm: 'Rotate token',
            tone: 'danger',
          });
          if (!yes) return;
          rotating = true;
          layer.render();
          const res = await api('/devboxes/rotate-token', { body: { id: machine.id } });
          rotating = false;
          if (!res.ok) {
            Kit.toast('Could not rotate token', { tone: 'danger', detail: res.error });
            layer.render();
            return;
          }
          current = res.data.installer;
          Kit.toast('Token rotated', { tone: 'ok', detail: 'Run the updated installer on ' + machine.name });
          layer.render();
          void load();
          return;
        }
        if (event.target.closest('[data-db-test-now]')) {
          await testMachine(machine.id);
        }
      });
    };

    const openEditorSheet = (existing = null) => {
      const mode = existing ? 'edit' : 'add';
      const draft = {
        name: existing?.name || '',
        id: existing?.id || '',
        idTouched: Boolean(existing),
        os: existing?.os || 'windows',
        kind: existing?.kind || 'personal',
        host: existing?.host || '',
        port: String(existing?.port || 3847),
        protocol: existing?.protocol || 'http',
        notes: existing?.notes || '',
      };
      let saving = false;
      let formError = null;
      const layer = Kit.open({
        kind: 'center',
        panel: { class: 'tc-sheet tc-db-sheet', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'db-edit-title' },
        focus: '#db-name',
        render: () => html`
          <div class="tc-sheet-head">
            <span class="tc-tile tc-tile--icon" aria-hidden="true">${icon('monitor')}</span>
            <div class="tc-sheet-head-text">
              <h2 class="tc-sheet-title" id="db-edit-title">${mode === 'edit' ? 'Edit ' + existing.name : 'Add Remote Dev Box'}</h2>
              <span class="tc-small tc-muted">Register a Windows, Linux, or macOS machine for persistent agent access and GUI testing.</span>
            </div>
            <span class="tc-spacer"></span>
            <button class="tc-btn tc-btn--ghost tc-btn--icon tc-btn--sm" type="button" data-db-close aria-label="Close"${saving ? raw(' disabled') : ''}>${icon('x')}</button>
          </div>
          <form class="tc-sheet-body tc-form" id="db-form">
            ${formError ? html`<div class="tc-notice tc-notice--danger" role="alert">${icon('circle-alert')}<div class="tc-notice-body"><strong>Check machine details</strong><span class="tc-notice-desc">${formError}</span></div></div>` : ''}
            <div class="tc-db-form-row">
              <label class="tc-form-field">
                <span class="tc-label">Name</span>
                <input class="tc-input" id="db-name" name="name" type="text" required placeholder="Windows 11 Dev VM" value="${draft.name}"${saving ? raw(' disabled') : ''}>
              </label>
              <label class="tc-form-field">
                <span class="tc-label">Machine ID</span>
                <input class="tc-input tc-mono" id="db-id" name="id" type="text" required placeholder="windows-11-dev-vm" value="${draft.id}"${mode === 'edit' || saving ? raw(' disabled') : ''}>
              </label>
            </div>
            <label class="tc-form-field">
              <span class="tc-label">Type of machine</span>
              <select class="tc-input" name="kind" id="db-kind"${saving ? raw(' disabled') : ''}>
                <option value="personal"${draft.kind === 'personal' ? raw(' selected') : ''}>My own PC</option>
                <option value="dedicated"${draft.kind === 'dedicated' ? raw(' selected') : ''}>Dedicated agent VM (always on)</option>
              </select>
              <span class="tc-hint" id="db-kind-hint">${kindHint(draft.kind, draft.os)}</span>
            </label>
            <div class="tc-db-form-row tc-db-form-row--3">
              <label class="tc-form-field">
                <span class="tc-label">Operating system</span>
                <select class="tc-input" name="os"${saving ? raw(' disabled') : ''}>
                  <option value="windows"${draft.os === 'windows' ? raw(' selected') : ''}>Windows (Desktop + PowerShell)</option>
                  <option value="linux"${draft.os === 'linux' ? raw(' selected') : ''}>Linux (Shell + X11/Wayland)</option>
                  <option value="macos"${draft.os === 'macos' ? raw(' selected') : ''}>macOS (Shell + Aqua GUI)</option>
                </select>
              </label>
              <label class="tc-form-field">
                <span class="tc-label">Protocol</span>
                <select class="tc-input" name="protocol"${saving ? raw(' disabled') : ''}>
                  <option value="http"${draft.protocol === 'http' ? raw(' selected') : ''}>http (LAN / Tailscale)</option>
                  <option value="https"${draft.protocol === 'https' ? raw(' selected') : ''}>https (TLS / reverse proxy)</option>
                </select>
              </label>
              <label class="tc-form-field">
                <span class="tc-label">Port</span>
                <input class="tc-input tc-mono" name="port" type="number" min="1" max="65535" required value="${draft.port}"${saving ? raw(' disabled') : ''}>
              </label>
            </div>
            <label class="tc-form-field">
              <span class="tc-label">Host or IP address</span>
              <input class="tc-input tc-mono" name="host" type="text" required placeholder="192.168.1.50 or win-vm.tailnet.ts.net" value="${draft.host}"${saving ? raw(' disabled') : ''}>
              <span class="tc-hint">LAN IP, hostname, or Tailscale MagicDNS address reachable from this container.</span>
            </label>
            <label class="tc-form-field">
              <span class="tc-label">Installed tools &amp; purpose (shown to agents)</span>
              <input class="tc-input" name="notes" type="text" placeholder="Visual Studio 2022, .NET 9, MSVC, WinUI 3 GUI testing" value="${draft.notes}"${saving ? raw(' disabled') : ''}>
            </label>
          </form>
          <div class="tc-sheet-foot">
            <span class="tc-spacer"></span>
            <button class="tc-btn tc-btn--ghost" type="button" data-db-close${saving ? raw(' disabled') : ''}>Cancel</button>
            <button class="tc-btn tc-btn--primary" type="submit" form="db-form"${saving ? raw(' disabled') : ''}>${saving ? html`<span class="tc-spinner"></span>` : icon('check')}${mode === 'edit' ? 'Save changes' : 'Add & generate installer'}</button>
          </div>`,
      });

      layer.panel.addEventListener('input', event => {
        const el = event.target;
        if (!el?.name) return;
        draft[el.name] = el.value;
        if (el.name === 'id') draft.idTouched = true;
        if (el.name === 'kind' || el.name === 'os') {
          const hint = layer.panel.querySelector('#db-kind-hint');
          if (hint) hint.textContent = kindHint(draft.kind, draft.os);
        }
        if (el.name === 'name' && mode === 'add' && !draft.idTouched) {
          draft.id = slugify(el.value);
          const idInput = layer.panel.querySelector('#db-id');
          if (idInput) idInput.value = draft.id;
        }
      });
      layer.panel.addEventListener('click', event => {
        if (event.target.closest('[data-db-close]') && !saving) layer.close('close');
      });
      layer.panel.addEventListener('submit', async event => {
        event.preventDefault();
        if (saving) return;
        saving = true;
        formError = null;
        layer.render();
        const endpoint = mode === 'edit' ? '/devboxes/update' : '/devboxes/create';
        const payload = {
          id: draft.id.trim(),
          name: draft.name.trim(),
          os: draft.os,
          kind: draft.kind,
          host: draft.host.trim(),
          port: Number(draft.port),
          protocol: draft.protocol,
          notes: draft.notes.trim(),
        };
        const res = await api(endpoint, { body: payload });
        saving = false;
        if (!res.ok) {
          formError = res.error || 'Could not save dev box.';
          layer.render();
          return;
        }
        layer.close('saved');
        await load();
        if (typeof onChange === 'function') void onChange();
        Kit.toast(mode === 'edit' ? 'Updated ' + res.data.machine.name : 'Added ' + res.data.machine.name, {
          tone: 'ok',
          detail: 'Synced to all installed agents (t3-devbox MCP + CLI + skill).',
        });
        // A new machine, or one whose type or OS changed, needs the installer
        // run (again) on it.
        const rerun = mode === 'add' || existing.kind !== draft.kind || existing.os !== draft.os;
        if (rerun && res.data.installer) {
          openInstallerSheet(res.data.machine, res.data.installer);
        }
      });
    };

    const openScreenshotSheet = async machine => {
      let shot = null;
      let shotError = null;
      let fetching = true;
      const layer = Kit.open({
        kind: 'center',
        panel: { class: 'tc-sheet tc-db-sheet tc-db-sheet--wide', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'db-shot-title' },
        focus: '[data-db-close]',
        render: () => html`
          <div class="tc-sheet-head">
            <span class="tc-tile tc-tile--icon" aria-hidden="true">${icon('monitor')}</span>
            <div class="tc-sheet-head-text">
              <h2 class="tc-sheet-title" id="db-shot-title">${machine.name} — Live Desktop</h2>
              <span class="tc-small tc-muted">${shot ? `${shot.screenWidth || '?'}×${shot.screenHeight || '?'} · ${M.formatBytes(shot.bytes)} · ${shot.latencyMs}ms` : 'Capturing live interactive desktop…'}</span>
            </div>
            <span class="tc-spacer"></span>
            <button class="tc-btn tc-btn--ghost tc-btn--sm" type="button" data-db-shot-refresh${fetching ? raw(' disabled') : ''}>${icon('refresh-cw')}Refresh</button>
            <button class="tc-btn tc-btn--ghost tc-btn--icon tc-btn--sm" type="button" data-db-close aria-label="Close">${icon('x')}</button>
          </div>
          <div class="tc-sheet-body tc-db-shot-body">
            ${fetching ? html`<div class="tc-empty"><span class="tc-spinner"></span><span class="tc-empty-desc">Capturing desktop screenshot…</span></div>`
              : shotError ? html`<div class="tc-notice tc-notice--danger" role="alert">${icon('circle-alert')}<div class="tc-notice-body"><strong>Screenshot failed</strong><span class="tc-notice-desc">${shotError}</span></div></div>`
              : html`<img class="tc-db-shot-img" src="data:${shot.mimeType};base64,${shot.base64}" alt="Live desktop screenshot of ${machine.name}">`}
          </div>`,
      });
      const capture = async () => {
        fetching = true;
        shotError = null;
        layer.render();
        const res = await api('/devboxes/screenshot', { body: { id: machine.id, scale: 0.75 } });
        fetching = false;
        if (!res.ok) shotError = res.error || 'Could not capture desktop screenshot.';
        else shot = res.data;
        layer.render();
      };
      layer.panel.addEventListener('click', event => {
        if (event.target.closest('[data-db-close]')) layer.close('close');
        if (event.target.closest('[data-db-shot-refresh]') && !fetching) void capture();
      });
      await capture();
    };

    const testMachine = async id => {
      busy.add(id);
      paint();
      try {
        const res = await api('/devboxes/test', { body: { id } });
        if (res.ok && res.data?.ok) {
          const rt = res.data.runtime || {};
          const screen = rt.screen?.width ? ` · ${rt.screen.width}×${rt.screen.height}` : '';
          Kit.toast('Connected to ' + res.data.machine.name, {
            tone: 'ok',
            detail: `${(rt.capabilities || []).join(', ')}${screen} (${rt.latencyMs ?? '?'}ms)`,
          });
        } else {
          Kit.toast('Could not reach dev box', {
            tone: 'danger',
            detail: res.data?.runtime?.error || res.error || 'Connection failed',
          });
        }
        await load();
        if (typeof onChange === 'function') void onChange();
      } finally {
        busy.delete(id);
        paint();
      }
    };

    const renderMachine = m => {
      const rt = m.runtime || {};
      const st = m.enabled === false ? 'disabled' : rt.state || 'unknown';
      const tone = st === 'online' ? 'ok' : st === 'offline' ? 'danger' : 'outline';
      const statusText = st === 'online'
        ? `Online${rt.latencyMs != null ? ' · ' + rt.latencyMs + 'ms' : ''}`
        : st === 'offline' ? 'Offline' : st === 'disabled' ? 'Disabled' : 'Not checked yet';
      const isBusy = busy.has(m.id);
      const caps = rt.capabilities?.length ? rt.capabilities : [];
      const screen = rt.screen?.width && rt.screen?.height ? `${rt.screen.width}×${rt.screen.height}` : null;
      return html`
        <div class="tc-group tc-db-card" data-state="${st}">
          <div class="tc-db-card-head">
            <span class="tc-tile tc-tile--icon" aria-hidden="true">${icon(m.os === 'macos' ? 'laptop' : m.os === 'linux' ? 'server' : 'monitor')}</span>
            <div class="tc-row-main">
              <div class="tc-db-title-row">
                <strong>${m.name}</strong>
                <span class="tc-badge tc-badge--outline tc-badge--sm">${OS_LABELS[m.os] || m.os}</span>
                ${m.kind === 'dedicated' ? html`<span class="tc-badge tc-badge--outline tc-badge--sm">Dedicated</span>` : ''}
                <span class="tc-badge tc-badge--${tone} tc-badge--sm">${statusText}</span>
              </div>
              <span class="tc-hint tc-mono">${m.id} · ${m.baseUrl}${screen ? ' · ' + screen : ''}${caps.length ? ' · ' + caps.join(', ') : ''}</span>
              ${m.notes ? html`<span class="tc-hint">${m.notes}</span>` : ''}
              ${st === 'offline' && rt.error ? html`<span class="tc-hint tc-danger">${rt.error}</span>` : ''}
            </div>
          </div>
          <div class="tc-db-card-actions">
            <button class="tc-btn tc-btn--sm" type="button" data-cmd="devboxes.test" data-id="${m.id}"${isBusy || m.enabled === false ? raw(' disabled') : ''}>${isBusy ? html`<span class="tc-spinner"></span>` : icon('activity')}Test</button>
            <button class="tc-btn tc-btn--sm" type="button" data-cmd="devboxes.screenshot" data-id="${m.id}"${isBusy || m.enabled === false ? raw(' disabled') : ''}>${icon('monitor')}Desktop</button>
            <button class="tc-btn tc-btn--sm" type="button" data-cmd="devboxes.installer" data-id="${m.id}">${icon('terminal')}Setup script</button>
            <button class="tc-btn tc-btn--ghost tc-btn--sm" type="button" data-cmd="devboxes.edit" data-id="${m.id}">Edit</button>
            <button class="tc-btn tc-btn--ghost tc-btn--sm" type="button" data-cmd="devboxes.toggle" data-id="${m.id}">${m.enabled === false ? 'Enable' : 'Disable'}</button>
            <button class="tc-btn tc-btn--ghost tc-btn--sm tc-btn--danger" type="button" data-cmd="devboxes.remove" data-id="${m.id}">${icon('trash-2')}Remove</button>
          </div>
        </div>`;
    };

    const renderInner = () => {
      if (!loaded && loading) {
        return html`<div class="tc-group"><div class="tc-empty"><span class="tc-spinner"></span><span class="tc-empty-desc">Loading remote dev boxes…</span></div></div>`;
      }
      if (!data && error) {
        return html`<div class="tc-notice tc-notice--danger" role="alert">${icon('circle-alert')}<div class="tc-notice-body"><strong>Could not load remote dev boxes</strong><span class="tc-notice-desc">${error}</span></div><button class="tc-btn tc-btn--sm" type="button" data-cmd="devboxes.refresh">${icon('refresh-cw')}Retry</button></div>`;
      }
      const machines = data?.machines || [];
      return html`
        <div class="tc-db-toolbar">
          <div class="tc-db-toolbar-info">
            <span class="tc-hint">Agents automatically discover enabled machines through the <code>t3-devbox</code> MCP server, <code>t3-devbox</code> CLI, and skill—no per-project setup required.</span>
          </div>
          <div class="tc-db-toolbar-btns">
            <button class="tc-btn tc-btn--ghost tc-btn--sm" type="button" data-cmd="devboxes.sync">${icon('link')}Re-sync agents</button>
            <button class="tc-btn tc-btn--ghost tc-btn--sm" type="button" data-cmd="devboxes.refresh"${loading ? raw(' disabled') : ''}>${icon('refresh-cw')}Check all</button>
            <button class="tc-btn tc-btn--primary tc-btn--sm" type="button" data-cmd="devboxes.add">${icon('plus')}Add machine</button>
          </div>
        </div>
        ${machines.length === 0
          ? html`<div class="tc-group"><div class="tc-empty">${icon('monitor')}<span class="tc-empty-title">No remote dev boxes yet</span><span class="tc-empty-desc">Register a Windows desktop VM, Linux box, or Mac to give every agent persistent shell, file transfer, and live GUI computer-use access.</span><button class="tc-btn tc-btn--primary tc-btn--sm" type="button" data-cmd="devboxes.add">${icon('plus')}Add your first machine</button></div></div>`
          : html`<div class="tc-db-list">${machines.map(renderMachine)}</div>`}`;
    };

    const find = id => (data?.machines || []).find(m => m.id === id);

    const command = async (name, args) => {
      if (name === 'add') { openEditorSheet(null); return; }
      if (name === 'refresh') { await load(true); return; }
      if (name === 'sync') {
        const res = await api('/devboxes/sync', { body: {} });
        if (!res.ok) { Kit.toast('Could not sync agents', { tone: 'danger', detail: res.error }); return; }
        Kit.toast('Synced remote dev boxes to all agents', { tone: 'ok' });
        await load();
        return;
      }
      const machine = find(args?.id);
      if (!machine) return;
      if (name === 'edit') { openEditorSheet(machine); return; }
      if (name === 'test') { await testMachine(machine.id); return; }
      if (name === 'screenshot') { await openScreenshotSheet(machine); return; }
      if (name === 'installer') {
        const res = await api('/devboxes/installer?id=' + encodeURIComponent(machine.id));
        if (!res.ok) { Kit.toast('Could not generate installer', { tone: 'danger', detail: res.error }); return; }
        openInstallerSheet(res.data.machine, res.data.installer);
        return;
      }
      if (name === 'toggle') {
        const res = await api('/devboxes/update', { body: { id: machine.id, enabled: machine.enabled === false } });
        if (!res.ok) { Kit.toast('Could not update dev box', { tone: 'danger', detail: res.error }); return; }
        Kit.toast(machine.name + (machine.enabled === false ? ' enabled' : ' disabled'));
        await load();
        if (typeof onChange === 'function') void onChange();
        return;
      }
      if (name === 'remove') {
        const yes = await Kit.confirm({
          title: 'Remove ' + machine.name + '?',
          body: 'This removes the saved connection and token from T3 Code. It does not uninstall anything from the remote machine.',
          confirm: 'Remove machine',
          tone: 'danger',
        });
        if (!yes) return;
        const res = await api('/devboxes/remove', { body: { id: machine.id } });
        if (!res.ok) { Kit.toast('Could not remove dev box', { tone: 'danger', detail: res.error }); return; }
        Kit.toast('Removed ' + machine.name);
        await load();
        if (typeof onChange === 'function') void onChange();
      }
    };

    const content = () => html`<div id="devboxes-panel" data-owned="true">${renderInner()}</div>`;
    const activate = (refresh = false) => { void load(refresh); };

    return { content, activate, command };
  };

  return { create };
})();
