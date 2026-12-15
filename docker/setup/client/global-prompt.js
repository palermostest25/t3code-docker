// Global System Prompt panel inside Setup -> Instructions & skills.
// Owns its own DOM container (#global-prompt-panel) so background status polls
// never disrupt unsaved edits in the prompt textarea.
const T3GlobalPromptUI = (() => {
  'use strict';
  const { html, raw, icon } = Kit;
  const M = T3Model;

  const create = ({ api, onChange }) => {
    let data = null;
    let draft = '';
    let loading = false;
    let saving = false;
    let error = null;
    let loaded = false;

    const isDirty = () => Boolean(data) && draft !== data.content;

    const paint = () => {
      const mount = document.getElementById('global-prompt-panel');
      if (!mount) return;
      const focused = document.activeElement?.id === 'gp-textarea';
      const selStart = focused ? document.activeElement.selectionStart : null;
      const selEnd = focused ? document.activeElement.selectionEnd : null;
      Kit.patch(mount, renderInner());
      const ta = mount.querySelector('#gp-textarea');
      if (ta && ta.value !== draft) ta.value = draft;
      if (focused && ta) {
        ta.focus();
        if (selStart !== null && selEnd !== null) {
          try { ta.setSelectionRange(selStart, selEnd); } catch {}
        }
      }
    };

    const load = async (force = false) => {
      if (loading || (loaded && !force)) return;
      loading = true;
      error = null;
      paint();
      try {
        const res = await api('/global-prompt');
        if (!res.ok) {
          error = res.error || 'Could not load Global System Prompt.';
          return;
        }
        const wasDirty = isDirty();
        data = res.data;
        if (!loaded || !wasDirty) draft = data.content || '';
        loaded = true;
      } finally {
        loading = false;
        paint();
      }
    };

    const save = async ({ enabled, content, reset = false } = {}) => {
      if (saving) return;
      saving = true;
      error = null;
      paint();
      try {
        const body = { revision: data?.revision ?? null };
        if (enabled !== undefined) body.enabled = enabled;
        if (reset) body.reset = true;
        else if (content !== undefined) body.content = content;
        const res = await api('/global-prompt', { body });
        if (!res.ok) {
          error = res.error || 'Could not save Global System Prompt.';
          Kit.toast('Could not save Global System Prompt', { tone: 'danger', detail: error });
          return;
        }
        data = res.data;
        draft = data.content || '';
        loaded = true;
        const label = reset
          ? 'Global System Prompt reset to defaults'
          : enabled !== undefined && content === undefined
            ? (data.enabled ? 'Global System Prompt enabled' : 'Global System Prompt disabled')
            : 'Global System Prompt saved';
        Kit.toast(label, {
          tone: 'ok',
          detail: data.enabled
            ? `Applied to ${data.appliedCount} of ${data.totalCount} agents. Start a new thread to use changes.`
            : 'Disabled across all agents. Your saved text is kept.',
        });
        if (typeof onChange === 'function') void onChange();
      } finally {
        saving = false;
        paint();
      }
    };

    const renderInner = () => {
      if (!loaded && loading) {
        return html`<div class="tc-group tc-gp-card"><div class="tc-empty tc-empty--compact"><span class="tc-spinner"></span><span class="tc-empty-desc">Loading Global System Prompt…</span></div></div>`;
      }
      if (!data && error) {
        return html`<div class="tc-group tc-gp-card"><div class="tc-notice tc-notice--danger" role="alert">${icon('circle-alert')}<div class="tc-notice-body"><strong>Global System Prompt unavailable</strong><span class="tc-notice-desc">${error}</span></div><button class="tc-btn tc-btn--sm" type="button" data-cmd="globalPrompt.reload">${icon('refresh-cw')}Retry</button></div></div>`;
      }
      const enabled = data ? data.enabled !== false : true;
      const dirty = isDirty();
      const bytes = new TextEncoder().encode(draft).length;
      const maxBytes = data?.maxBytes || 49152;
      const overLimit = bytes > maxBytes;
      const agents = data?.agents || [];
      return html`
        <section class="tc-gp-section" aria-labelledby="gp-heading">
          <div class="tc-ins-section-head">
            <div>
              <h2 class="tc-insp-label" id="gp-heading">Global System Prompt</h2>
              <span class="tc-hint">Applied automatically to every new agent session across all providers. Repository instructions remain intact.</span>
            </div>
            <div class="tc-gp-head-actions">
              <span class="tc-badge tc-badge--${enabled ? 'ok' : 'outline'} tc-badge--sm">${enabled ? `Enabled · ${data?.appliedCount ?? 0}/${data?.totalCount ?? 8} agents` : 'Disabled'}</span>
              <button class="tc-btn tc-btn--${enabled ? 'ghost' : 'primary'} tc-btn--sm" type="button" data-cmd="globalPrompt.toggle"${saving ? raw(' disabled') : ''}>${enabled ? 'Disable' : 'Enable'}</button>
            </div>
          </div>
          <div class="tc-group tc-gp-card">
            ${error ? html`<div class="tc-notice tc-notice--danger" role="alert">${icon('circle-alert')}<div class="tc-notice-body"><strong>Couldn’t save</strong><span class="tc-notice-desc">${error}</span></div></div>` : ''}
            <div class="tc-gp-editor-wrap">
              <label class="tc-sr" for="gp-textarea">Global System Prompt instructions</label>
              <textarea
                id="gp-textarea"
                class="tc-gp-textarea"
                rows="10"
                spellcheck="true"
                placeholder="Write your global development preferences and instructions..."
                ${saving ? raw(' disabled') : ''}
              >${draft}</textarea>
            </div>
            <div class="tc-gp-agents" aria-label="Agent coverage">
              ${agents.map(agent => html`<span class="tc-gp-pill" data-applied="${String(Boolean(agent.applied))}" title="${agent.applied ? 'Active (' + (agent.mode || 'shared') + ')' : (enabled ? 'Not linked' : 'Disabled')}">${icon(agent.applied ? 'circle-check' : 'circle-stop')}${agent.name}</span>`)}
            </div>
            <div class="tc-gp-foot">
              <span class="tc-hint${overLimit ? ' tc-danger' : ''}">${M.formatBytes(bytes)} / ${M.formatBytes(maxBytes)}${dirty ? ' · Unsaved changes' : data?.updatedAt ? ' · Saved ' + M.relTime(data.updatedAt, Date.now()) : ''}</span>
              <span class="tc-spacer"></span>
              <button class="tc-btn tc-btn--ghost tc-btn--sm" type="button" data-cmd="globalPrompt.reset"${saving || (data?.isDefault && !dirty) ? raw(' disabled') : ''}>Reset defaults</button>
              ${dirty ? html`<button class="tc-btn tc-btn--ghost tc-btn--sm" type="button" data-cmd="globalPrompt.revert"${saving ? raw(' disabled') : ''}>Revert</button>` : ''}
              <button class="tc-btn tc-btn--primary tc-btn--sm" type="button" data-cmd="globalPrompt.save"${saving || !dirty || overLimit ? raw(' disabled') : ''}>${saving ? html`<span class="tc-spinner"></span>` : icon('check')}Save prompt</button>
            </div>
          </div>
        </section>`;
    };

    const bindEvents = () => {
      document.addEventListener('input', event => {
        if (event.target?.id !== 'gp-textarea') return;
        draft = event.target.value;
        paint();
      });
      document.addEventListener('keydown', event => {
        if (event.target?.id !== 'gp-textarea') return;
        if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
          event.preventDefault();
          if (isDirty() && !saving) void save({ content: draft });
        }
      });
    };
    bindEvents();

    const command = async (name) => {
      if (name === 'reload') { await load(true); return; }
      if (name === 'toggle') { await save({ enabled: !(data?.enabled !== false) }); return; }
      if (name === 'save') { await save({ content: draft }); return; }
      if (name === 'revert') { draft = data?.content || ''; error = null; paint(); return; }
      if (name === 'reset') {
        const yes = await Kit.confirm({
          title: 'Reset Global System Prompt to defaults?',
          body: 'This replaces your current text with the default development preferences.',
          confirm: 'Reset defaults',
        });
        if (yes) await save({ reset: true });
      }
    };

    const content = () => html`<div id="global-prompt-panel" data-owned="true">${renderInner()}</div>`;
    const activate = (force = false) => { void load(force); };

    return { content, activate, command };
  };

  return { create };
})();
