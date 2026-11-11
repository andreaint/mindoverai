// The host's single owner of map state (DESIGN §2), persisted to .mindover/.
//
// State:
//   entities   Map<id, entity>  working state: concepts and connections,
//                               including user drafts and agent proposals
//   layout     Map<id, layout>  UI-only node layout, never sent to the agent
//   committed  Map<id, entity>  semantic snapshot at the last commit
//   meta       head commit, agent cursor, notices, queued user messages, id counter, …
//   chat       the conversation between the user and the agent (chat.json)
//
// The agent sees the committed snapshot plus its own pending proposals, and
// receives commits as folded deltas through sync(). Agent writes become
// proposals that the user accepts (status proposed → draft, so they join the
// next commit) or rejects (removed, reported to the agent as a notice).
//
// Root concepts (no parent) are workspaces: the canvas sidebar lists them and
// each one's canvas shows its descendants. Roots have no layout.
//
// Events: 'ops' and 'commit' for UI sync, 'chat' for new chat messages,
// 'unseen' when something the agent should act on arrives (a commit or a
// user message, or a run of an action concept; wakes waiting agents),
// 'delivered' when the agent took it.

import { EventEmitter } from 'node:events';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  CONNECTION_TYPE,
  NON_SEMANTIC_FIELDS,
  applyOps,
  compareIds,
  diffFields,
  diffMaps,
  endpointPairKey,
  foldOps,
  normalizeEndpoint,
} from '../shared/ops.js';
import { buildActionGraph } from './actionGraph.js';
import { resolveAsset } from './assets.js';
import { promptKey } from '../shared/promptKey.js';
import { NOTE_LIMIT, conceptLine, connectionText, numberHooks, parseEdit, renderOps } from './format.js';

const CONCEPT_TYPE = 'concept';
const SAVE_DELAY_MS = 200;
const ID_LEASE = 64;
const CHAT_LIMIT = 500;

// Auto-layout for agent proposals: a forest in a column right of the map.
const PROPOSAL_GAP_X = 320; // from the existing nodes of the root to the new group
const PROPOSAL_COLUMN_X = 320; // between layers of the new group
const PROPOSAL_ROW_Y = 180; // between nodes within a layer

export class MapStore extends EventEmitter {
  constructor(root) {
    super();
    this.root = path.resolve(root);
    this.dir = path.join(this.root, '.mindover');
    this.entities = new Map();
    this.layout = new Map();
    this.committed = new Map();
    this.meta = {
      version: 1,
      nextId: 1,
      head: 0,
      agentCursor: 0,
      notices: [], // pending notices for the agent's next sync
      pendingUserMessages: [], // chat messages the agent hasn't received yet
      pendingActions: [], // { json }: action graphs run but not yet delivered
      actionNodes: [], // concept ids of delivered action graphs: the only ones mindover_assets may attach to
      agentKnown: {}, // id -> semantic entity as the agent last wrote it
      commits: [], // { n, time, message, git }
    };
    this.chat = []; // { id, from: 'user' | 'agent' | 'system', text, time }
    this.saveTimer = null;
  }

  // --- Persistence ---

  load() {
    fs.mkdirSync(path.join(this.dir, 'log'), { recursive: true });
    const map = readJson(path.join(this.dir, 'map.json'));
    const layout = readJson(path.join(this.dir, 'layout.json'));
    const committed = readJson(path.join(this.dir, 'committed.json'));
    const state = readJson(path.join(this.dir, 'state.json'));
    this.chat = readJson(path.join(this.dir, 'chat.json'))?.messages ?? [];

    if (state) Object.assign(this.meta, state);
    if (map) {
      this.meta.nextId = Math.max(this.meta.nextId, map.nextId ?? 1);
      for (const e of [...Object.values(map.concepts ?? {}), ...Object.values(map.connections ?? {})]) {
        this.entities.set(e.id, e);
      }
    }
    for (const [id, l] of Object.entries(layout?.nodes ?? {})) this.layout.set(id, l);
    for (const e of [...Object.values(committed?.concepts ?? {}), ...Object.values(committed?.connections ?? {})]) {
      this.committed.set(e.id, e);
    }
    this.migrateToRoots();
    this.migrateConnectionsToHooks();
    this.saveNow();
    return this;
  }

  // Connections always join two labelled hooks. Older maps (and older agent
  // proposals) may connect a concept's body: give that concept a new hook,
  // named after the hook at the other end (or the other concept's title),
  // on the side facing it. The changes show up in the next commit.
  migrateConnectionsToHooks() {
    for (const c of this.entities.values()) {
      if (c.type !== CONNECTION_TYPE) continue;
      for (const [end, other] of [[c.a, c.b], [c.b, c.a]]) {
        if (end.hook) continue;
        const node = this.entities.get(end.node);
        const otherNode = this.entities.get(other.node);
        if (!node || !otherNode) continue;
        const label = (other.hook && otherNode.hooks?.find((h) => h.id === other.hook)?.label) || otherNode.title || '';
        const hooks = numberHooks([...(node.hooks ?? []), { id: null, label }]);
        const hook = hooks[hooks.length - 1];
        node.hooks = hooks;
        end.hook = hook.id;
        const layout = this.layout.get(node.id);
        const otherLayout = this.layout.get(other.node);
        if (layout && otherLayout) {
          const dx = otherLayout.x - layout.x;
          const dy = otherLayout.y - layout.y;
          const side = Math.abs(dx) >= Math.abs(dy) ? (dx > 0 ? 'right' : 'left') : dy > 0 ? 'top' : 'bottom';
          layout.hookSides = [...(layout.hookSides ?? []), { id: hook.id, side }];
        }
      }
    }
  }

  // Each host session starts on a fresh, untitled concept map, so the user
  // can add nodes straight away. An untitled map that is still empty (from
  // an earlier session) is reused rather than piling up new ones. Returns
  // the root id; the UI opens it (see the 'session' in the init message).
  startSessionRoot() {
    const concepts = [...this.entities.values()].filter((e) => e.type !== CONNECTION_TYPE);
    const parents = new Set(concepts.map((c) => c.parent).filter(Boolean));
    const empty = concepts
      .filter((c) => !c.parent && !c.title?.trim() && !parents.has(c.id) && c.status !== 'proposed')
      .sort((a, b) => compareIds(b.id, a.id));
    if (empty.length) return empty[0].id;
    const id = this.allocateId();
    this.entities.set(id, { id, type: CONCEPT_TYPE, title: '', origin: 'user', status: 'draft' });
    this.scheduleSave();
    return id;
  }

  // Maps from before workspaces had top-level concepts placed directly on the
  // canvas. Those (parentless, positioned, childless) move into a new root
  // "Main"; the reparenting shows up in the next commit like any edit.
  migrateToRoots() {
    const concepts = [...this.entities.values()].filter((e) => e.type !== CONNECTION_TYPE);
    const parents = new Set(concepts.map((c) => c.parent).filter(Boolean));
    // A position, not just a layout entry: roots keep their action state in
    // layout (src/MindMapManager.js), and an empty map is not a legacy node.
    const positioned = (id) => Number.isFinite(this.layout.get(id)?.x);
    const legacy = concepts.filter((c) => !c.parent && positioned(c.id) && !parents.has(c.id));
    if (!legacy.length) return;
    const id = this.allocateId();
    this.entities.set(id, { id, type: CONCEPT_TYPE, title: 'Main', origin: 'user', status: 'draft' });
    for (const c of legacy) c.parent = id;
  }

  scheduleSave() {
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => this.saveNow(), SAVE_DELAY_MS);
  }

  saveNow() {
    clearTimeout(this.saveTimer);
    this.saveTimer = null;
    const split = (map) => {
      const out = { concepts: {}, connections: {} };
      for (const id of [...map.keys()].sort(compareIds)) {
        const e = map.get(id);
        out[e.type === CONNECTION_TYPE ? 'connections' : 'concepts'][id] = sortKeys(e);
      }
      return out;
    };
    const { nextId, ...state } = this.meta;
    writeJson(path.join(this.dir, 'map.json'), { version: 1, nextId, ...split(this.entities) });
    writeJson(path.join(this.dir, 'layout.json'), {
      nodes: Object.fromEntries([...this.layout.keys()].sort(compareIds).map((id) => [id, this.layout.get(id)])),
    });
    writeJson(path.join(this.dir, 'committed.json'), split(this.committed));
    writeJson(path.join(this.dir, 'state.json'), state);
    writeJson(path.join(this.dir, 'chat.json'), { messages: this.chat });
  }

  // --- Ids ---

  allocateId() {
    return (this.meta.nextId++).toString(36);
  }

  reserveId(id) {
    const n = parseInt(id, 36);
    if (Number.isFinite(n) && n >= this.meta.nextId) this.meta.nextId = n + 1;
  }

  // A block of ids for a UI client, so it can create nodes without a round
  // trip and without colliding with ids the agent is given.
  leaseIds(count = ID_LEASE) {
    const start = this.meta.nextId;
    this.meta.nextId += count;
    this.scheduleSave();
    return { start, end: start + count };
  }

  // Return the unused end of a lease if nothing was allocated after it.
  // Ids at or above the highest one in use are free.
  returnIds({ start, end }) {
    if (this.meta.nextId !== end) return;
    let next = start;
    for (const id of this.entities.keys()) {
      const n = parseInt(id, 36);
      if (n >= start && n < end) next = Math.max(next, n + 1);
    }
    this.meta.nextId = next;
    this.scheduleSave();
  }

  // --- UI sync ---

  clientState() {
    return {
      entities: [...this.entities.values()],
      layout: [...this.layout.entries()].map(([id, l]) => ({ id, ...l })),
      committed: [...this.committed.values()],
      head: this.meta.head,
    };
  }

  // Ops from a UI client. Removing a proposal rejects it.
  applyClientOps({ ops = [], layoutOps = [] }, source) {
    for (const { op, id } of ops) {
      if (op === '+') this.reserveId(id);
      const before = this.entities.get(id);
      if (op === '-' && before?.status === 'proposed') this.noteRejected(before);
    }
    applyOps(this.entities, ops);
    applyOps(this.layout, layoutOps.map(stripLayoutId));
    for (const { op, id } of ops) if (op === '-') this.layout.delete(id);
    this.scheduleSave();
    this.emit('ops', { ops, layoutOps }, source);
  }

  noteRejected(entity) {
    delete this.meta.agentKnown[entity.id];
    if (entity.type === CONNECTION_TYPE) {
      // Connections of a rejected concept go with it; only report lone ones.
      const ends = [entity.a.node, entity.b.node];
      if (ends.every((id) => this.entities.get(id)?.status !== 'proposed')) {
        this.meta.notices.push(`rejected ${connectionText(entity)}`);
      }
    } else {
      this.meta.notices.push(`rejected ${entity.id}`);
    }
  }

  // --- Commits ---

  // The user's semantic state: everything except pending proposals and
  // connections that touch them.
  workingSnapshot() {
    const snapshot = new Map();
    const isLive = (id) => {
      const e = this.entities.get(id);
      return e && e.status !== 'proposed';
    };
    for (const [id, e] of this.entities) {
      if (e.status === 'proposed') continue;
      if (e.type === CONNECTION_TYPE && !(isLive(e.a.node) && isLive(e.b.node))) continue;
      snapshot.set(id, semantic(e));
    }
    return snapshot;
  }

  // "Vibe": freeze the working state as commit #N.
  commit(message = '') {
    message = message.trim();
    const working = this.workingSnapshot();
    const ops = diffMaps(this.committed, working, NON_SEMANTIC_FIELDS);
    if (!ops.length && !message) return null;

    for (const op of ops) {
      const before = this.committed.get(op.id);
      if (before) op.was = before.type === CONNECTION_TYPE ? { type: before.type, a: before.a, b: before.b } : { type: before.type };
      const known = this.meta.agentKnown[op.id];
      if (op.op === '+' && known && JSON.stringify(sortKeys(semantic({ id: op.id, ...op.fields }))) === JSON.stringify(sortKeys(known))) {
        op.asProposed = true;
      }
      delete this.meta.agentKnown[op.id];
    }

    const n = this.meta.head + 1;
    const entry = { n, time: new Date().toISOString(), message, ops };
    writeJson(path.join(this.dir, 'log', `${String(n).padStart(4, '0')}.json`), entry);
    this.meta.commits.push({ n, time: entry.time, message, git: gitHead(this.root) });
    this.meta.head = n;
    this.committed = working;

    // Drafts are now committed.
    const statusOps = [];
    for (const [id, e] of this.entities) {
      if (e.status === 'draft') statusOps.push({ op: '~', id, fields: { status: 'committed' } });
    }
    applyOps(this.entities, statusOps);
    this.saveNow();
    this.emit('ops', { ops: statusOps, layoutOps: [] }, null);
    this.emit('commit', { n, committed: [...this.committed.values()] });
    this.emit('unseen');
    return { n, ops };
  }

  readLog(n) {
    return readJson(path.join(this.dir, 'log', `${String(n).padStart(4, '0')}.json`));
  }

  // --- Chat ---

  addChat(from, text) {
    text = String(text ?? '').trim();
    if (!text) return null;
    const last = this.chat[this.chat.length - 1];
    const message = { id: (last?.id ?? 0) + 1, from, text, time: new Date().toISOString() };
    this.chat.push(message);
    if (this.chat.length > CHAT_LIMIT) this.chat.splice(0, this.chat.length - CHAT_LIMIT);
    if (from === 'user') this.meta.pendingUserMessages.push(text);
    this.scheduleSave();
    this.emit('chat', message);
    if (from === 'user') this.emit('unseen');
    return message;
  }

  // --- Action graph ---

  // The user pressed Action in the commit row: queue the network linked to
  // its hook (server/actionGraph.js), pulled by the action context, and wake
  // the agent. Returns { ok, count } or { ok: false, error }.
  runAction({ root, node, hook, context } = {}) {
    const result = buildActionGraph(this.entities, {
      root: String(root ?? ''),
      node: String(node ?? ''),
      hook: String(hook ?? ''),
      context: String(context ?? ''),
      layout: this.layout, // outputs of earlier runs: concepts already done
    });
    if (!result.ok) return result;
    this.meta.pendingActions.push({ json: result.json });
    this.scheduleSave();
    const what = result.count === 1 ? '1 concept' : `${result.count} concepts`;
    const kept = result.done ? `, ${result.done} kept from earlier output` : '';
    this.addChat('system', `Action: ${what} sent to the agent${kept}`);
    this.emit('unseen');
    return { ok: true, count: result.count };
  }

  // --- Asset previews ---

  // The agent reports files it generated for concepts (mindover_assets):
  // [{ id, paths }]. Each listed concept's list is replaced (an empty list
  // clears it). Valid entries apply even when others fail. Lists live in the
  // concepts' layout entries, so they reach the canvas as layout ops and never
  // the agent's view of the map. Returns { ok, text }.
  //
  // Previews belong to action runs only: a concept must be a node of an
  // action graph delivered to the agent ("run <json>") and not yet reported.
  // Work done in vibe mode (commits, chat) never attaches assets. Reporting a
  // node uses up its allowance, so the next run has to deliver it again.
  setAssets(nodes = []) {
    const lines = [];
    const layoutOps = [];
    const reported = new Set();
    const allowed = new Set(this.meta.actionNodes ?? []);
    let attached = 0;
    for (const { id, paths = [] } of Array.isArray(nodes) ? nodes : []) {
      const e = this.entities.get(String(id));
      if (!e || e.type === CONNECTION_TYPE) {
        lines.push(`! ${id}: no such concept`);
        continue;
      }
      if (!e.parent) {
        lines.push(`! ${id}: a concept map has no card to preview in; attach to one of its concepts`);
        continue;
      }
      if (!allowed.has(e.id)) {
        lines.push(`! ${id}: not part of an action graph being run; previews are only attached for action runs, not vibe work`);
        continue;
      }
      const assets = [];
      for (const rel of paths) {
        const result = resolveAsset(this.root, rel);
        if (!result.ok) lines.push(`! ${id}: ${result.error}`);
        else if (!assets.some((a) => a.path === result.asset.path)) assets.push(result.asset);
      }
      if (!assets.length && paths.length) continue; // nothing valid: leave it as it was
      // The prompt these outputs came from: while it is unchanged, the concept
      // is done and an action graph reuses them (shared/promptKey.js).
      const fields = assets.length
        ? { assets, assetsPrompt: promptKey(e.title, e.note) }
        : { assets: null, assetsPrompt: null };
      layoutOps.push(this.layout.has(e.id) ? { op: '~', id: e.id, fields } : { op: '+', id: e.id, fields: { x: 0, y: 0, ...fields } });
      lines.push(assets.length ? `ok ${id}: ${assets.map((a) => `${a.path} (${a.type})`).join(', ')}` : `ok ${id}: cleared`);
      reported.add(e.id);
      if (assets.length) attached++;
    }
    if (!layoutOps.length) return { ok: false, text: lines.join('\n') || 'nothing to attach' };
    this.meta.actionNodes = [...allowed].filter((id) => !reported.has(id));
    applyOps(this.layout, layoutOps);
    this.scheduleSave();
    this.emit('ops', { ops: [], layoutOps }, null);
    if (attached) this.addChat('system', `Agent attached assets to ${attached} concept${attached === 1 ? '' : 's'}`);
    return { ok: true, text: lines.join('\n') };
  }

  // The file behind a registered asset path, or null: /asset/ serves only
  // these, never anything else in the project.
  assetPath(rel) {
    for (const l of this.layout.values()) {
      if (!l.assets?.some((a) => a.path === rel)) continue;
      const result = resolveAsset(this.root, rel);
      return result.ok ? result.abs : null;
    }
    return null;
  }

  // --- Agent: sync ---

  // Whether there is something that should wake a waiting agent. Notices
  // alone (e.g. rejected proposals) don't: they ride along with the next sync.
  hasUnseen() {
    const { head, agentCursor, pendingUserMessages, pendingActions } = this.meta;
    return head > agentCursor || pendingUserMessages.length > 0 || pendingActions.length > 0;
  }

  // Everything since the agent's cursor as one folded delta, plus notices
  // the user's chat messages ("> " lines) and action graphs ("run <json>",
  // after the messages). Returns '' when there is
  // nothing new. Advances the cursor; `via` tells the UI how it was taken.
  takeUnseen(via = 'sync') {
    const { head, agentCursor } = this.meta;
    const lines = [];
    if (head > agentCursor) {
      const entries = [];
      for (let n = agentCursor + 1; n <= head; n++) {
        const entry = this.readLog(n);
        if (entry) entries.push(entry);
      }
      const withMessages = entries.filter((e) => e.message);
      if (withMessages.length) {
        for (const e of withMessages) lines.push(`#${e.n} ${JSON.stringify(e.message)}`);
      } else {
        lines.push(head - agentCursor === 1 ? `#${head}` : `#${agentCursor + 1}..${head}`);
      }
      lines.push(...renderOps(foldOps(entries.map((e) => e.ops))));
    }
    for (const notice of this.meta.notices) lines.push(`! ${notice}`);
    const messages = this.meta.pendingUserMessages;
    for (const text of messages) lines.push(...text.split(/\r?\n/).map((l) => `> ${l}`));

    const actions = this.meta.pendingActions;
    const actionNodes = new Set(this.meta.actionNodes ?? []);
    for (const action of actions) {
      lines.push(`run ${action.json}`);
      try {
        for (const node of JSON.parse(action.json).nodes ?? []) actionNodes.add(String(node.id));
      } catch {
        // malformed graph: nothing to allow
      }
    }
    this.meta.actionNodes = [...actionNodes];

    const delivered = { from: agentCursor, to: head, messages: messages.length, actions: actions.length, via };
    this.meta.agentCursor = head;
    this.meta.notices = [];
    this.meta.pendingUserMessages = [];
    this.meta.pendingActions = [];
    this.scheduleSave();
    if (head > agentCursor || messages.length || actions.length) this.emit('delivered', delivered);
    return lines.join('\n');
  }

  // Resolves true as soon as there is something unseen (immediately if there
  // already is), or false on timeout or abort.
  waitForUnseen(timeoutMs, signal) {
    if (this.hasUnseen()) return Promise.resolve(true);
    return new Promise((resolve) => {
      const done = (value) => {
        clearTimeout(timer);
        this.off('unseen', onUnseen);
        signal?.removeEventListener('abort', onAbort);
        resolve(value);
      };
      const onUnseen = () => done(true);
      const onAbort = () => done(false);
      const timer = setTimeout(() => done(false), timeoutMs);
      this.on('unseen', onUnseen);
      signal?.addEventListener('abort', onAbort);
    });
  }

  sync() {
    return this.takeUnseen() || `up to date (#${this.meta.head})`;
  }

  // --- Agent: query ---

  // What the agent may see: the committed map plus its own pending proposals.
  agentView() {
    const view = new Map();
    for (const [id, e] of this.committed) view.set(id, { ...e });
    for (const [id, e] of this.entities) {
      if (e.status === 'proposed') view.set(id, { ...semantic(e), proposed: true });
    }
    return view;
  }

  query({ ids, search, depth, full = false } = {}) {
    const view = this.agentView();
    const concepts = [...view.values()].filter((e) => e.type !== CONNECTION_TYPE).sort((a, b) => compareIds(a.id, b.id));
    const children = new Map();
    for (const c of concepts) {
      const parent = c.parent && view.has(c.parent) ? c.parent : null;
      if (!children.has(parent)) children.set(parent, []);
      children.get(parent).push(c);
    }

    const lines = [];
    let roots;
    let maxDepth;
    if (ids?.length) {
      roots = [];
      for (const id of ids) {
        const e = view.get(id);
        if (e && e.type !== CONNECTION_TYPE) roots.push(e);
        else lines.push(`? ${id} not found`);
      }
      maxDepth = depth ?? 1;
    } else if (search) {
      const needle = search.toLowerCase();
      roots = concepts.filter((c) =>
        [c.title, c.note, c.kind, ...(c.refs ?? []), ...(c.hooks ?? []).map((h) => h.label)]
          .some((v) => v && String(v).toLowerCase().includes(needle))
      );
      if (!roots.length) lines.push(`no match for ${JSON.stringify(search)}`);
      maxDepth = depth ?? 0;
    } else {
      roots = children.get(null) ?? [];
      maxDepth = depth ?? Infinity;
    }

    const shown = new Set();
    const noteLimit = full ? Infinity : NOTE_LIMIT;
    const visit = (c, indent, d, isRoot) => {
      if (shown.has(c.id)) return;
      shown.add(c.id);
      const kids = children.get(c.id) ?? [];
      let line = '  '.repeat(indent) + (c.proposed ? '?' : '') +
        conceptLine(c.id, c, { noteLimit, showParent: isRoot && Boolean(ids?.length || search) });
      if (kids.length && d >= maxDepth) line += `  (+${kids.length})`;
      lines.push(line);
      if (d < maxDepth) for (const k of kids) visit(k, indent + 1, d + 1, false);
    };
    for (const r of roots) visit(r, 0, 0, true);

    for (const e of view.values()) {
      if (e.type !== CONNECTION_TYPE) continue;
      if (shown.has(e.a.node) || shown.has(e.b.node)) lines.push(`${e.proposed ? '?' : ''}${connectionText(e)}`);
    }

    if (!concepts.length && !ids?.length) return 'map is empty';
    if (this.meta.head > this.meta.agentCursor || this.meta.notices.length) {
      lines.push('(unseen changes: call mindover_sync)');
    }
    return lines.join('\n');
  }

  // --- Agent: edit ---

  // Apply delta-syntax ops as proposals. All or nothing: nothing changes
  // until every line has been validated.
  edit(text, message = '') {
    const { commands, errors } = parseEdit(text);
    if (errors.length) return { ok: false, text: errors.join('\n') };
    if (!commands.length) return { ok: false, text: 'no ops' };

    const view = this.agentView();
    const fail = [];
    let next = this.meta.nextId;
    const newId = () => (next++).toString(36);

    // Placeholders get ids up front so they can be used before their line.
    const refs = new Map(); // $placeholder -> id
    for (const c of commands) {
      if (c.kind !== 'addConcept') continue;
      if (refs.has(c.ref)) fail.push(`line ${c.line}: ${c.ref} defined twice`);
      else refs.set(c.ref, newId());
    }
    const resolve = (raw) => (raw.startsWith('$') ? refs.get(raw) : raw);

    // Staged state: entities created or changed by this edit, and removals.
    const staged = new Map();
    const removed = new Set();
    const current = (id) => (removed.has(id) ? null : staged.get(id) ?? this.entities.get(id) ?? null);
    const conceptExists = (id) =>
      !removed.has(id) && (staged.has(id) || view.has(id)) && (staged.get(id) ?? view.get(id)).type !== CONNECTION_TYPE;
    const hooksOf = (id) => (staged.get(id) ?? view.get(id))?.hooks ?? [];

    const resolveEnd = (end, line) => {
      const node = resolve(end.node);
      if (!node || !conceptExists(node)) return void fail.push(`line ${line}: unknown concept ${end.node}`);
      // Connections always join two labelled hooks (never a concept's body).
      if (!end.hook) {
        return void fail.push(
          `line ${line}: ${end.node} needs a hook: connections join hooks on both ends (<id>.<hook>). ` +
            'Declare hooks on the concept line ("<label", numbered h1, h2… in order) and connect e.g. $a.h1 -- $b.h1'
        );
      }
      if (!hooksOf(node).some((h) => h.id === end.hook)) {
        return void fail.push(`line ${line}: ${end.node} has no hook ${end.hook}`);
      }
      return normalizeEndpoint({ node, hook: end.hook });
    };
    const findConnection = (a, b) => {
      const key = endpointPairKey(a, b);
      const ids = new Set([...this.entities.keys(), ...staged.keys()]);
      for (const id of ids) {
        const e = current(id);
        if (e?.type === CONNECTION_TYPE && endpointPairKey(e.a, e.b) === key) return e;
      }
      return null;
    };
    const ownProposal = (id, line) => {
      const e = current(id);
      if (!e) fail.push(`line ${line}: unknown id ${id}`);
      else if (e.status !== 'proposed') {
        fail.push(`line ${line}: ${id} belongs to the user; only your pending proposals can be changed`);
      } else return e;
      return null;
    };
    const resolveParent = (fields, line) => {
      if (!fields.parent) return fields;
      const parent = resolve(fields.parent);
      if (!parent || !conceptExists(parent)) fail.push(`line ${line}: unknown parent ${fields.parent}`);
      return { ...fields, parent };
    };
    const remove = (id) => {
      removed.add(id);
      // Connections go with their concepts.
      for (const otherId of new Set([...this.entities.keys(), ...staged.keys()])) {
        const e = current(otherId);
        if (e?.type === CONNECTION_TYPE && (e.a.node === id || e.b.node === id)) removed.add(otherId);
      }
    };

    for (const c of commands) {
      if (c.kind === 'addConcept') {
        const id = refs.get(c.ref);
        const fields = resolveParent(c.fields, c.line);
        staged.set(id, { id, type: CONCEPT_TYPE, ...fields, origin: 'agent', status: 'proposed' });
      } else if (c.kind === 'addConnection') {
        const a = resolveEnd(c.a, c.line);
        const b = resolveEnd(c.b, c.line);
        if (!a || !b) continue;
        if (a.node === b.node) fail.push(`line ${c.line}: a connection needs two different concepts`);
        else if (findConnection(a, b)) fail.push(`line ${c.line}: already connected`);
        else {
          const id = newId();
          staged.set(id, { id, type: CONNECTION_TYPE, a, b, origin: 'agent', status: 'proposed' });
        }
      } else if (c.kind === 'modify') {
        const id = resolve(c.id);
        const e = id && ownProposal(id, c.line);
        if (e) staged.set(id, { ...e, ...resolveParent(c.fields, c.line) });
      } else if (c.kind === 'removeConcept') {
        const id = resolve(c.id);
        if (id && ownProposal(id, c.line)) remove(id);
      } else {
        const a = resolveEnd(c.a, c.line);
        const b = resolveEnd(c.b, c.line);
        if (!a || !b) continue;
        const e = findConnection(a, b);
        if (!e) fail.push(`line ${c.line}: not connected`);
        else if (ownProposal(e.id, c.line)) removed.add(e.id);
      }
    }
    if (fail.length) return { ok: false, text: fail.join('\n') };

    // Turn the staged state into ops against the working state.
    const ops = [];
    for (const [id, e] of staged) {
      if (removed.has(id)) continue;
      const before = this.entities.get(id);
      if (!before) ops.push({ op: '+', id, fields: withoutId(e) });
      else {
        const fields = diffFields(before, e);
        if (Object.keys(fields).length) ops.push({ op: '~', id, fields });
      }
    }
    for (const id of removed) if (this.entities.has(id)) ops.push({ op: '-', id });
    ops.sort((a, b) => compareIds(a.id, b.id));

    this.meta.nextId = next;
    const layoutOps = this.placeProposals(ops);
    applyOps(this.entities, ops);
    applyOps(this.layout, layoutOps);
    for (const op of ops) {
      if (op.op === '-') {
        this.layout.delete(op.id);
        delete this.meta.agentKnown[op.id];
      } else {
        this.meta.agentKnown[op.id] = semantic(this.entities.get(op.id));
      }
    }
    this.scheduleSave();
    this.emit('ops', { ops, layoutOps, message }, null);

    const assigned = [...refs].filter(([, id]) => this.entities.has(id)).map(([ref, id]) => `${ref}=${id}`);
    return {
      ok: true,
      text: `ok${assigned.length ? ` ${assigned.join(' ')}` : ''} (proposed; the user will accept or reject)`,
    };
  }

  // Lay out new proposed concepts per root (each root is its own canvas).
  // Within a root, the new nodes are layered by their links (connections
  // and nesting among them): each connected group runs left→right from its
  // first node, groups stack downwards. The whole block goes right of the
  // root's existing nodes, or is centred on the origin in an empty root,
  // which is where a freshly opened canvas looks. New roots get no layout.
  // Returns layout ops.
  placeProposals(ops) {
    const parentOf = new Map([...this.entities].map(([id, e]) => [id, e.parent]));
    for (const op of ops) if (op.op !== '-' && op.fields && 'parent' in op.fields) parentOf.set(op.id, op.fields.parent);
    const rootOf = (id) => {
      const seen = new Set();
      while (parentOf.get(id) && !seen.has(id)) {
        seen.add(id);
        id = parentOf.get(id);
      }
      return id;
    };

    const added = ops.filter((op) => op.op === '+' && op.fields.type !== CONNECTION_TYPE && op.fields.parent);
    const newIds = new Set(added.map((op) => op.id));
    const byRoot = new Map();
    for (const op of added) {
      const root = rootOf(op.id);
      if (!byRoot.has(root)) byRoot.set(root, []);
      byRoot.get(root).push(op);
    }

    const layoutOps = [];
    for (const [root, group] of byRoot) {
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (const [id, l] of this.layout) {
        // Roots' entries hold action state, not positions.
        if (newIds.has(id) || rootOf(id) !== root || !Number.isFinite(l.x)) continue;
        maxX = Math.max(maxX, l.x);
        maxY = Math.max(maxY, l.y);
      }
      const cells = layerGroup(group, ops);
      const columns = Math.max(...cells.map((c) => c.column)) + 1;
      const rows = Math.max(...cells.map((c) => c.row)) + 1;
      const fresh = !Number.isFinite(maxX);
      // Node positions are top-left corners (world Y up).
      const baseX = fresh ? -((columns - 1) * PROPOSAL_COLUMN_X) / 2 - 110 : maxX + PROPOSAL_GAP_X;
      const baseY = fresh ? ((rows - 1) * PROPOSAL_ROW_Y) / 2 + 60 : maxY;
      for (const { id, column, row } of cells) {
        layoutOps.push({ op: '+', id, fields: { x: baseX + column * PROPOSAL_COLUMN_X, y: baseY - row * PROPOSAL_ROW_Y } });
      }

    }
    this.placeHooks(ops, layoutOps);
    return layoutOps;
  }

  // Put each hook of a new proposed concept on the side facing what it
  // connects to (right when unconnected), keeping the hooks' order.
  placeHooks(ops, layoutOps) {
    const positions = new Map([...this.layout].map(([id, l]) => [id, l]));
    for (const { id, fields } of layoutOps) positions.set(id, fields);
    const connections = [
      ...[...this.entities.values()].filter((e) => e.type === CONNECTION_TYPE),
      ...ops.filter((op) => op.op === '+' && op.fields.type === CONNECTION_TYPE).map((op) => op.fields),
    ];
    // Approximate card centre from the top-left anchor (world Y up).
    const centre = (l) => ({ x: l.x + 110, y: l.y - 60 });

    for (const layoutOp of layoutOps) {
      const hooks = ops.find((op) => op.id === layoutOp.id)?.fields.hooks ?? [];
      if (!hooks.length) continue;
      const here = centre(layoutOp.fields);
      layoutOp.fields.hookSides = hooks.map((hook) => {
        const c = connections.find((c) =>
          [c.a, c.b].some((end) => end.node === layoutOp.id && end.hook === hook.id));
        const other = c && positions.get(c.a.node === layoutOp.id && c.a.hook === hook.id ? c.b.node : c.a.node);
        if (!other) return { id: hook.id, side: 'right' };
        const there = centre(other);
        const dx = there.x - here.x;
        const dy = there.y - here.y;
        const side = Math.abs(dx) >= Math.abs(dy) ? (dx > 0 ? 'right' : 'left') : dy > 0 ? 'top' : 'bottom';
        return { id: hook.id, side };
      });
    }
  }
}

// --- Helpers ---

// Layer new concepts by their links to each other: connections between them
// and nesting among them. Breadth-first from each unplaced node (in id
// order) gives columns; each connected group gets its own band of rows.
// Returns [{ id, column, row }].
function layerGroup(group, ops) {
  const ids = group.map((op) => op.id).sort(compareIds);
  const inGroup = new Set(ids);
  const links = new Map(ids.map((id) => [id, []]));
  const link = (x, y) => {
    if (inGroup.has(x) && inGroup.has(y) && x !== y) {
      links.get(x).push(y);
      links.get(y).push(x);
    }
  };
  for (const op of group) link(op.id, op.fields.parent);
  for (const op of ops) {
    if (op.op === '+' && op.fields?.type === CONNECTION_TYPE) link(op.fields.a.node, op.fields.b.node);
  }

  const cells = [];
  const placed = new Set();
  let band = 0; // first free row
  for (const start of ids) {
    if (placed.has(start)) continue;
    const perColumn = [];
    const queue = [[start, 0]];
    placed.add(start);
    while (queue.length) {
      const [id, column] = queue.shift();
      perColumn[column] = (perColumn[column] ?? 0) + 1;
      cells.push({ id, column, row: band + perColumn[column] - 1 });
      for (const next of links.get(id).sort(compareIds)) {
        if (placed.has(next)) continue;
        placed.add(next);
        queue.push([next, column + 1]);
      }
    }
    band += Math.max(...perColumn.filter(Boolean));
  }
  return cells;
}

function semantic(entity) {
  const out = {};
  for (const [key, value] of Object.entries(entity)) {
    if (!NON_SEMANTIC_FIELDS.includes(key) && key !== 'proposed') out[key] = value;
  }
  return out;
}

function withoutId({ id, ...rest }) {
  return rest;
}

function stripLayoutId(op) {
  if (!op.fields) return op;
  const { id, ...fields } = op.fields;
  return { ...op, fields };
}

function sortKeys(object) {
  return Object.fromEntries(Object.keys(object).sort().map((k) => [k, object[k]]));
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw new Error(`Cannot read ${file}: ${err.message}`);
  }
}

// Deterministic, atomic where the platform allows.
function writeJson(file, data) {
  const text = `${JSON.stringify(data, null, 2)}\n`;
  const tmp = `${file}.tmp`;
  try {
    fs.writeFileSync(tmp, text);
    fs.renameSync(tmp, file);
  } catch {
    fs.writeFileSync(file, text);
    fs.rmSync(tmp, { force: true });
  }
}

function gitHead(cwd) {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
  } catch {
    return null;
  }
}

