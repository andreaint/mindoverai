import { applyOps, diffMaps } from '../../shared/ops.js';

// Keeps the MindMapManager in sync with the Mindover host over a WebSocket.
//
// Protocol (JSON messages):
//   host → ui  init     { entities, layout, committed, head, lease, chat, permissions, session,
//                         project: { id, name, root }, recent: [{ path, name, opened }] }
//              noProject { project: null, recent }   the host has no project open yet
//              reload                              the host switched project: start over
//              folderPicked { path | null }        answer to pickFolder
//              projectError { message }            openProject or launchClaude failed
//              claudeLaunched                      answer to launchClaude
//              ops      { ops, layoutOps, message? }  changes from the agent or other tabs
//              commit   { n, committed }               a new commit
//              agent    { head, cursor, listening }    what the agent has seen; whether a
//                                                      Claude Code session is waiting to be woken
//              chat     { message }                    { id, from: user|agent|system, text, time }
//              permission { request }                  the agent asks to use a tool
//              permissionResolved { id, behavior }
//              lease    { start, end }                 more ids
//              commitResult { n | null }
//   ui → host  ops      { ops, layoutOps }             local changes
//              commit
//              chat     { text }
//              verdict  { id, behavior: allow|deny|terminal }
//              lease
//              openProject { path }                set up and switch to a project folder
//              pickFolder                          show the OS folder dialog on the host
//              launchClaude                        open a terminal running claude in the project
//              runAction { root, node, hook, context }  Action in the commit row: the host sends
//                                                  the network linked to its hook (node.hook) to
//                                                  the agent, with `context` as the master
//                                                  prompt (answered by a system chat line)
//
// Local changes are found by diffing the map against the last state both
// sides agree on (`synced`) a few times a second, so the rest of the UI
// doesn't have to report every edit. Remote ops are applied to the map and
// to `synced` alike, so they are not echoed back.

const FLUSH_INTERVAL_MS = 150;
const RECONNECT_MS = 1500;
const INIT_TIMEOUT_MS = 3000; // a server that accepts /ws but never says hello isn't a host

export class HostClient {
  constructor(mindMap, { url = defaultUrl() } = {}) {
    this.mindMap = mindMap;
    this.url = url;
    this.status = 'connecting'; // 'connecting' | 'online' | 'reconnecting' | 'offline'
    this.agent = null; // { head, cursor }
    this.head = 0;
    this.agentMessage = '';
    this.messages = []; // chat, oldest first
    this.permissions = []; // open permission requests
    this.project = null; // { id, name, root } once the host has one open
    this.recent = []; // recently opened projects, newest first
    this.hasProject = false; // false while online without a project
    this.synced = null; // { entities, layout } as last agreed with the host
    this.listeners = new Set();
    this.leaseRequested = false;
    this.commitWaiters = [];
    this.projectListeners = new Set(); // ({ picked } | { launched } | { error }) answers to project requests

    mindMap.onLeaseLow = () => this.requestLease();    this.connect();
    this.timer = setInterval(() => this.flush(), FLUSH_INTERVAL_MS);
  }

  onChange(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  emitChange() {
    for (const fn of this.listeners) fn(this);
  }

  get online() {
    return this.status === 'online';
  }

  connect() {
    const ws = new WebSocket(this.url);
    this.ws = ws;
    const initTimer = setTimeout(() => {
      if (this.ws === ws && !this.greeted) ws.close();
    }, INIT_TIMEOUT_MS);
    ws.addEventListener('close', () => clearTimeout(initTimer));
    ws.addEventListener('message', (e) => this.onMessage(JSON.parse(e.data)));
    ws.addEventListener('close', () => {
      // Never connected: plain `vite` without a host, so work locally.
      // Lost the host: keep retrying. Edits made meanwhile are replaced by
      // the host's state on reconnect.
      const wasOnline = this.status === 'online' || this.status === 'reconnecting';
      this.status = wasOnline ? 'reconnecting' : 'offline';
      this.synced = null;
      this.greeted = false;
      this.mindMap.leases = [];
      this.emitChange();
      if (wasOnline) setTimeout(() => this.connect(), RECONNECT_MS);
    });
  }

  onMessage(msg) {
    const map = this.mindMap;
    switch (msg.type) {
      case 'init':
        // Came back to a host showing another project: start over on it.
        if (this.project && msg.project && msg.project.id !== this.project.id) {
          location.reload();
          return;
        }
        this.greeted = true;
        this.project = msg.project ?? null;
        this.hasProject = true;
        this.recent = msg.recent ?? [];
        map.load(msg);
        map.leases = [];
        map.addLease(msg.lease);
        this.head = msg.head;
        this.messages = msg.chat ?? [];
        this.permissions = msg.permissions ?? [];
        this.session = msg.session ?? null; // { id, root }: this host run's fresh map
        this.synced = { entities: map.snapshot(), layout: map.layoutSnapshot() };
        this.status = 'online';
        break;
      case 'noProject':
        this.greeted = true;
        this.project = null;
        this.hasProject = false;
        this.recent = msg.recent ?? [];
        this.status = 'online';
        break;
      case 'reload':
        location.reload();
        return;
      case 'folderPicked':
        for (const listener of this.projectListeners) listener({ picked: msg.path });
        return;
      case 'claudeLaunched':
        for (const listener of this.projectListeners) listener({ launched: true });
        return;
      case 'projectError':
        for (const listener of this.projectListeners) listener({ error: msg.message });
        return;
      case 'ops':
        map.applyRemote(msg.ops, msg.layoutOps);
        if (this.synced) {
          applyOps(this.synced.entities, msg.ops);
          applyOps(this.synced.layout, msg.layoutOps ?? []);
          for (const { op, id } of msg.ops) if (op === '-') this.synced.layout.delete(id);
        }
        if (msg.message) this.agentMessage = msg.message;
        break;
      case 'commit':
        map.committed = new Map(msg.committed.map((e) => [e.id, e]));
        this.head = msg.n;
        break;
      case 'agent':
        this.agent = { head: msg.head, cursor: msg.cursor, listening: msg.listening };
        break;
      case 'chat':
        this.messages.push(msg.message);
        break;
      case 'permission':
        this.permissions.push(msg.request);
        break;
      case 'permissionResolved':
        this.permissions = this.permissions.filter((r) => r.id !== msg.id);
        break;
      case 'lease':
        map.addLease(msg);
        this.leaseRequested = false;
        break;
      case 'commitResult':
        this.commitWaiters.shift()?.(msg.n);
        break;
    }
    this.emitChange();
  }

  send(message) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(message));
  }

  requestLease() {
    if (this.leaseRequested || !this.online) return;
    this.leaseRequested = true;
    this.send({ type: 'lease' });
  }

  // Push local changes since the last sync.
  flush() {
    if (!this.online || !this.synced) return;
    const entities = this.mindMap.snapshot();
    const layout = this.mindMap.layoutSnapshot();
    const ops = diffMaps(this.synced.entities, entities);
    const layoutOps = diffMaps(this.synced.layout, layout);
    if (!ops.length && !layoutOps.length) return;
    this.send({ type: 'ops', ops, layoutOps });
    this.synced = { entities, layout };
  }

  sendChat(text) {
    text = text.trim();
    if (!text || !this.online) return false;
    this.send({ type: 'chat', text });
    return true;
  }

  // Run the action graph: the network linked to the commit row's hook at
  // `node`.`hook` in map `root`, pulled by `context`. Local edits go first,
  // so the host builds the graph from what the user sees.
  runAction({ root, node, hook, context = '' }) {
    if (!this.online) return false;
    this.flush();
    this.send({ type: 'runAction', root, node, hook, context });
    return true;
  }

  // behavior: 'allow' | 'deny' | 'terminal' (leave it to the terminal dialog)
  sendVerdict(id, behavior) {
    this.send({ type: 'verdict', id, behavior });
  }

  // Switches the host to another project folder; it answers with 'reload',
  // or a projectError.
  openProject(path) {
    this.send({ type: 'openProject', path });
  }

  pickFolder() {
    this.send({ type: 'pickFolder' });
  }

  // Answered with claudeLaunched or a projectError.
  launchClaude() {
    this.send({ type: 'launchClaude' });
  }

  onProjectEvent(fn) {
    this.projectListeners.add(fn);
    return () => this.projectListeners.delete(fn);
  }

  // "Vibe". Resolves with the commit number, or null when there
  // was nothing to commit.
  commit() {
    if (!this.online) return Promise.resolve(null);
    this.flush();
    this.agentMessage = '';
    return new Promise((resolve) => {
      this.commitWaiters.push(resolve);
      this.send({ type: 'commit' });
    });
  }

  dispose() {
    clearInterval(this.timer);
    this.ws?.close();
  }
}

function defaultUrl() {
  const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${protocol}//${location.host}/ws`;
}
