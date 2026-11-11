import { iconHtml } from './icons.js';
import { ProjectButton } from './ProjectButton.js';
import { MAP_COLORS } from '../defs.js';
import { cssColor } from '../theme.js';

// Left column listing the root concepts (workspaces). Clicking a row opens
// that root's canvas; "New Mind Map" creates a root and names it in place;
// double-click a row to rename. Agent-proposed roots show Accept / Reject,
// and a row shows how many proposals wait inside it.
//
// The open root is remembered per browser and project, so a reload returns
// to it. The project button at the top switches the host to another folder.

const STORAGE_KEY = 'mindover.activeRoot';
const SESSION_KEY = 'mindover.session';
const REFRESH_MS = 300;


export class Sidebar {
  constructor(parent, { mindMap, host }) {
    this.mindMap = mindMap;
    this.host = host;
    this.editing = null; // root id whose name is being edited
    this.signature = '';

    this.element = document.createElement('aside');
    this.element.className = 'sidebar';
    this.element.innerHTML = `
      <button type="button" class="panel-button sidebar-new">${iconHtml('new')}<span>New Mind Map</span></button>
      <ul class="root-list" role="listbox" aria-label="Concepts"></ul>`;
    this.list = this.element.querySelector('.root-list');
    this.projectButton = new ProjectButton(this.element, host);
    this.element.querySelector('.sidebar-new').addEventListener('click', () => this.createRoot());

    this.list.addEventListener('click', (e) => {
      const row = e.target.closest('.root-row');
      if (!row || e.target.closest('input')) return;
      const action = e.target.closest('[data-action]')?.dataset.action;
      const node = mindMap.getNode(row.dataset.id);
      if (action === 'accept') mindMap.acceptProposals([node, ...this.descendantProposals(node)]);
      else if (action === 'reject') {
        // Everything inside goes with it, so nothing is left orphaned.
        for (const n of this.descendants(node)) mindMap.removeNode(n.id);
        mindMap.rejectProposals([node]);
      }
      else this.open(row.dataset.id);
    });
    this.list.addEventListener('dblclick', (e) => {
      const row = e.target.closest('.root-row');
      if (row && !e.target.closest('[data-action]')) this.rename(row.dataset.id);
    });

    parent.append(this.element);
    mindMap.onRootChange((id) => {
      try {
        if (id) localStorage.setItem(this.storageKey(), id);
      } catch {
        // storage unavailable: just don't remember
      }
      this.render(true);
    });
    host.onChange(() => this.render());
    this.timer = setInterval(() => this.render(), REFRESH_MS);
    this.render();
  }

  // Root ids repeat across projects, so remember the open one per project.
  storageKey() {
    const project = this.host.project?.id;
    return project ? `${STORAGE_KEY}.${project}` : STORAGE_KEY;
  }

  open(id) {
    this.mindMap.setActiveRoot(id);
  }

  createRoot() {
    const node = this.mindMap.createRoot({ title: '' });
    this.open(node.id);
    this.rename(node.id);
  }

  descendants(root) {
    return [...this.mindMap.nodes.values()].filter((n) => n !== root && this.mindMap.rootOf(n) === root);
  }

  descendantProposals(root) {
    return this.descendants(root).filter((n) => this.mindMap.isProposed(n));
  }

  // Open a root if none is: the remembered one, else the first. There is
  // always one: the host creates one for each session, and without a host
  // (or if the last root was removed) it is created here. Not while
  // connecting, since the host's state would replace it.
  //
  // A new host session opens its fresh untitled map once; reloading the page
  // in the same session keeps the map the user was on.
  ensureActive(roots) {
    const map = this.mindMap;
    if (this.host.online && !this.host.hasProject) return; // the project panel asks for one
    const session = this.host.session;
    if (session && this.sessionSeen !== session.id && map.getNode(session.root)) {
      this.sessionSeen = session.id;
      let known = null;
      try {
        known = localStorage.getItem(SESSION_KEY);
        localStorage.setItem(SESSION_KEY, session.id);
      } catch {
        // storage unavailable: treat every load as a new session
      }
      if (known !== session.id) {
        map.setActiveRoot(session.root);
        return;
      }
    }
    if (map.activeRoot && map.getNode(map.activeRoot)) return;
    if (!roots.length) {
      if (this.host.status !== 'online' && this.host.status !== 'offline') return;
      roots = [map.createRoot({ title: '' })];
    }
    let stored = null;
    try {
      stored = localStorage.getItem(this.storageKey());
    } catch {
      // ignore
    }
    const pick = roots.find((r) => r.id === stored) ?? roots[0];
    if (pick) map.setActiveRoot(pick.id);
  }

  render(force = false) {
    const map = this.mindMap;
    // No project open yet: nothing to add maps to.
    this.element.querySelector('.sidebar-new').disabled = this.host.online && !this.host.hasProject;
    this.ensureActive(map.roots());
    const roots = map.roots();
    if (this.editing) return; // don't rebuild under the text field

    const rows = roots.map((root, index) => ({
      id: root.id,
      color: cssColor(MAP_COLORS[index % MAP_COLORS.length]),
      title: root.title?.trim() || 'Untitled Concept Map',
      untitled: !root.title?.trim(),
      proposed: map.isProposed(root),
      pending: this.descendantProposals(root).length,
      active: root.id === map.activeRoot,
    }));
    const signature = JSON.stringify(rows);
    if (!force && signature === this.signature) return;
    this.signature = signature;

    this.list.replaceChildren(...rows.map((row) => {
      const li = document.createElement('li');
      li.className = 'root-row';
      li.dataset.id = row.id;
      li.style.setProperty('--map', row.color); // the open map's rose overrides it
      li.setAttribute('role', 'option');
      li.setAttribute('aria-selected', String(row.active));
      li.classList.toggle('active', row.active);
      li.classList.toggle('proposed', row.proposed);
      const title = document.createElement('span');
      title.className = 'root-title';
      title.classList.toggle('untitled', row.untitled);
      title.textContent = row.title;
      li.append(title);
      if (row.pending && !row.proposed) {
        const badge = document.createElement('span');
        badge.className = 'root-pending';
        badge.title = `${row.pending} agent proposal${row.pending === 1 ? '' : 's'} inside`;
        badge.innerHTML = `<span>${row.pending}</span>`;
        li.append(badge);
      }
      if (row.proposed) {
        const actions = document.createElement('span');
        actions.className = 'root-actions';
        actions.innerHTML = `
          <button type="button" data-action="accept" title="Accept this concept and everything the agent proposed inside it"><span>Accept</span></button>
          <button type="button" data-action="reject" title="Reject this concept and everything inside it"><span>Reject</span></button>`;
        li.append(actions);
      }
      return li;
    }));
  }

  // Edit a root's name in place. Enter or blur saves, Escape cancels; an
  // empty name stays empty and shows as "Untitled Concept Map".
  rename(id) {
    const node = this.mindMap.getNode(id);
    const row = this.list.querySelector(`.root-row[data-id="${CSS.escape(id)}"]`);
    if (!node || !row) return;
    this.editing = id;
    const input = document.createElement('input');
    input.className = 'root-input';
    input.value = node.title ?? '';
    input.placeholder = 'Concept map name';
    input.spellcheck = false;
    row.querySelector('.root-title').replaceWith(input);
    input.focus();
    input.select();

    let cancelled = false;
    input.addEventListener('keydown', (e) => {
      e.stopPropagation(); // keep canvas shortcuts out of the text field
      if (e.key === 'Enter') input.blur();
      if (e.key === 'Escape') {
        cancelled = true;
        input.blur();
      }
    });
    input.addEventListener('blur', () => {
      if (!cancelled) node.applyFields({ title: input.value.replace(/\s+/g, ' ').trim() });
      this.editing = null;
      this.render(true);
    }, { once: true });
  }

  dispose() {
    clearInterval(this.timer);
    this.element.remove();
  }
}
