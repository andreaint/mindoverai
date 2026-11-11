import { iconHtml } from './icons.js';

// The project button at the top of the sidebar: shows which folder the host
// has open, and opens a panel to switch to another one by path, through the
// OS folder dialog (shown by the host), or from the recent list. The host
// sets the folder up for Claude Code, switches, and reloads the page.
//
// At the bottom of the panel, Start Claude asks the host to open a terminal running `claude` in
// the project folder, with the project's own config folder (<folder>.claude).
//
// With no project open (a fresh install), the panel opens by itself and
// stays open until one is chosen.

export class ProjectButton {
  constructor(parent, host) {
    this.host = host;
    this.busy = false;

    this.button = document.createElement('button');
    this.button.type = 'button';
    this.button.className = 'panel-button project-button';
    this.button.addEventListener('click', () => this.setOpen(this.panel.hidden));
    parent.prepend(this.button);

    this.launching = false; // waiting for the host to start Claude
    this.claudeError = ''; // shown on the button for a moment

    this.panel = document.createElement('div');
    this.panel.className = 'project-panel';
    this.panel.hidden = true;
    this.panel.setAttribute('role', 'dialog');
    this.panel.setAttribute('aria-label', 'Open a project');
    this.panel.innerHTML = `
      <div class="project-heading">Open a project</div>
      <form class="project-form">
        <input class="project-input" type="text" spellcheck="false" autocomplete="off" placeholder="Project folder path" />
        <button type="submit" class="panel-button project-open"><span>Open</span></button>
      </form>
      <div class="project-actions">
        <button type="button" class="panel-button project-browse"><span>Browse…</span></button>
        <span class="project-error" hidden></span>
      </div>
      <div class="project-label" hidden>Recent</div>
      <ul class="project-recent"></ul>
      <p class="project-hint">Mindover adds its MCP server and hooks to the folder's .mcp.json and .claude/settings.json, so running <code>claude</code> there connects to this canvas.</p>
      <button type="button" class="panel-button project-button claude-button"></button>`;
    document.body.append(this.panel);

    this.claudeButton = this.panel.querySelector('.claude-button');
    this.claudeButton.addEventListener('click', () => this.launchClaude());

    this.input = this.panel.querySelector('.project-input');
    this.error = this.panel.querySelector('.project-error');
    this.recentList = this.panel.querySelector('.project-recent');
    this.browseButton = this.panel.querySelector('.project-browse');

    this.panel.querySelector('.project-form').addEventListener('submit', (e) => {
      e.preventDefault();
      this.openPath(this.input.value);
    });
    this.browseButton.addEventListener('click', () => {
      this.setBusy(true, 'Choose a folder in the dialog…');
      host.pickFolder();
    });
    this.recentList.addEventListener('click', (e) => {
      const row = e.target.closest('[data-path]');
      if (row) this.openPath(row.dataset.path);
    });
    // Keep canvas shortcuts (Delete, Ctrl+C…) out of the panel.
    this.panel.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Escape') this.setOpen(false);
    });
    document.addEventListener('pointerdown', (e) => {
      if (!this.panel.hidden && !this.panel.contains(e.target) && !this.button.contains(e.target)) this.setOpen(false);
    });

    host.onProjectEvent(({ picked, launched, error }) => {
      if (this.launching && (launched || error)) {
        this.launched(error);
        return;
      }
      this.setBusy(false);
      if (error) this.showError(error);
      else if (picked) this.openPath(picked);
    });
    host.onChange(() => this.render());
    this.render();
  }

  get required() {
    return this.host.online && !this.host.hasProject;
  }

  setOpen(open) {
    if (!open && this.required) return;
    if (!this.host.online) open = false; // nothing to switch without a host
    this.panel.hidden = !open;
    if (open) {
      this.showError('');
      this.renderRecent();
      this.input.focus();
    }
  }

  launchClaude() {
    if (this.launching) return;
    this.launching = true;
    this.claudeError = '';
    this.render();
    this.host.launchClaude();
  }

  launched(error = '') {
    this.launching = false;
    this.claudeError = error ?? '';
    clearTimeout(this.claudeErrorTimer);
    if (error) {
      this.claudeErrorTimer = setTimeout(() => {
        this.claudeError = '';
        this.render();
      }, CLAUDE_ERROR_MS);
    }
    this.render();
  }

  openPath(path) {
    path = path.trim();
    if (!path || this.busy) return;
    this.input.value = path;
    this.setBusy(true, 'Opening…');
    this.host.openProject(path); // the host answers with a reload, or an error
  }

  setBusy(busy, message = '') {
    this.busy = busy;
    for (const el of this.panel.querySelectorAll('button:not(.claude-button), input')) el.disabled = busy;
    this.showError(message, !!message);
  }

  showError(message, info = false) {
    this.error.textContent = message;
    this.error.hidden = !message;
    this.error.classList.toggle('info', info);
  }

  render() {
    const { project, online } = this.host;
    const name = project?.name ?? (online ? 'Open a project…' : 'No host');
    const html = `${iconHtml('folderSmall')}<span class="project-name">${escapeHtml(name)}</span>`;
    if (this.button.innerHTML !== html) this.button.innerHTML = html;
    this.button.title = project
      ? `${project.root}\nClick to open another project`
      : online
        ? 'Open a project'
        : 'No host: start Mindover with start.bat (npm run host), then open http://127.0.0.1:4747';
    this.button.disabled = !online;

    if (!online) this.launching = false; // no answer is coming
    const label = this.launching ? 'Starting…' : this.claudeError ? "Couldn't start Claude" : 'Start Claude';
    const claudeHtml = `${iconHtml('terminalSmall')}<span class="project-name">${label}</span>`;
    if (this.claudeButton.innerHTML !== claudeHtml) this.claudeButton.innerHTML = claudeHtml;
    this.claudeButton.disabled = !online || !project || this.launching;
    this.claudeButton.title =
      this.claudeError ||
      (project
        ? `Open a terminal running claude in ${project.root}\nCLAUDE_CONFIG_DIR=${project.root.replace(/[\\/]$/, '')}.claude`
        : 'Open a project first');
    if (this.required && this.panel.hidden) this.setOpen(true);
  }

  renderRecent() {
    const current = this.host.project?.root;
    const recent = this.host.recent ?? [];
    this.panel.querySelector('.project-label').hidden = !recent.length;
    this.recentList.innerHTML = recent
      .map(
        (p) => `<li class="project-row${p.path === current ? ' active' : ''}" data-path="${escapeHtml(p.path)}" title="${escapeHtml(p.path)}">
          <span class="project-row-name">${escapeHtml(p.name)}</span>
          <span class="project-row-path">${escapeHtml(p.path)}</span>
        </li>`
      )
      .join('');
  }
}

const CLAUDE_ERROR_MS = 5000;

function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}
