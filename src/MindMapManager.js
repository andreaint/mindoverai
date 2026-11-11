import { ConceptNode } from './nodes/ConceptNode.js';
import { createConnectionLayer } from './connectionLayer.js';
import {
  CONNECTION_TYPE,
  NON_SEMANTIC_FIELDS,
  compareIds,
  diffMaps,
  endpointPairKey,
  normalizeEndpoint,
} from '../shared/ops.js';

// The app's central owner of map state in the UI. It creates and removes
// nodes and the connections between their hooks, keeps the last committed
// semantic snapshot, and creates/accepts diffs against it. Graph auto-layout
// will also be supervised from here.
//
// With a host (server/host.js), the host owns the map: HostClient loads its
// state here, pushes local changes as ops and applies remote ones through
// applyRemote(). Ids then come from blocks leased by the host. Without a host
// the map works locally and is lost on reload.
//
// A connection is undirected: { id, a: endpoint, b: endpoint }, where an
// endpoint is { node, hook? } and a missing hook means the node's main hook.
// Connections are stored once, here; each hook's `connections` list holds the
// ids of the connections attached to it and is kept in sync by connect() and
// disconnect(). Agent proposals carry `status: 'proposed'`.
//
// Root concepts (no `parent`) are workspaces: the sidebar lists them, and
// the canvas shows the descendants of the active root only. Roots themselves
// never appear on a canvas. Nodes of other roots stay loaded (and synced),
// just hidden.
//
// The action graph: each root may link one of its concepts' hooks to the
// hook on top of the commit row (`root.actionLink = { node, hook }`), with
// the action context written there (`root.actionContext`). Pressing Action
// runs the linked network through the agent (server/actionGraph.js). Both
// are UI state, kept in the root's layout entry: never semantic, never in a
// commit.

const ACTION_LINK_ID = 'action-link'; // its segment in the connection layer

const NODE_TYPES = {
  [ConceptNode.type]: ConceptNode,
};

const PROPOSED = 'proposed';

export class MindMapManager {
  // `scene` is the WebGL scene (the grid); nodes and connections live in the
  // HTML `nodeLayer`.
  constructor({ scene, nodeLayer }) {
    this.scene = scene;
    this.nodeLayer = nodeLayer;
    this.connectionLayer = createConnectionLayer(nodeLayer, {
      onCut: (id) => (id === ACTION_LINK_ID ? this.clearActionLink() : this.cutConnection(id)),
    });
    // Node-layer anchor of the commit row's action hook; set by CommitPanel.
    this.actionAnchor = null;
    this.expandedNode = null; // at most one node is expanded at a time
    this.selection = new Set(); // selected nodes: dragged together; targets of copy, duplicate and delete

    nodeLayer.addEventListener('nodeexpand', (e) => {
      if (this.expandedNode !== e.detail) this.expandedNode?.collapse();
      this.expandedNode = e.detail;
      this.bringToFront(e.detail);
      this.select(e.detail);
    });
    nodeLayer.addEventListener('proposalaccept', (e) => this.acceptProposals([e.detail]));
    nodeLayer.addEventListener('proposalreject', (e) => this.rejectProposals([e.detail]));
    nodeLayer.addEventListener('hookrename', (e) => this.renameHook(e.detail, e.detail.label));
    this.nodes = new Map(); // id -> BaseNode
    this.connections = new Map(); // id -> { id, a, b, status?, origin? }
    this.committed = new Map(); // id -> serialized semantic state at last commit
    this.nextId = 1; // base36 ids are never reused
    this.leases = []; // [{ next, end }] id blocks from the host, oldest first
    this.onLeaseLow = null; // called when the leased ids run low
    this.topLayer = 0;
    this.activeRoot = null; // id of the root whose canvas is open
    this.rootListeners = new Set();
  }

  // --- Ids ---

  allocateId() {
    if (!this.leases.length) return (this.nextId++).toString(36);
    const lease = this.leases[0];
    const id = (lease.next++).toString(36);
    if (lease.next >= lease.end) this.leases.shift();
    const remaining = this.leases.reduce((sum, l) => sum + l.end - l.next, 0);
    if (remaining < 16) this.onLeaseLow?.();
    if (!this.leases.length) {
      // Out of leased ids before a new block arrived: continue locally, past
      // everything known, and hope the host hasn't handed these out.
      this.nextId = Math.max(this.nextId, lease.end);
    }
    return id;
  }

  addLease({ start, end }) {
    this.leases.push({ next: start, end });
  }

  // Keep the counter ahead of ids that came from elsewhere (diffs, files).
  reserveId(id) {
    const n = parseInt(id, 36);
    if (Number.isFinite(n) && n >= this.nextId) this.nextId = n + 1;
  }

  // --- Nodes ---

  addNode(node) {
    this.reserveId(node.id);
    this.nodes.set(node.id, node);
    node.mount(this.nodeLayer);
    this.bringToFront(node);
    return node;
  }

  // A concept on the open canvas, nested in the active root.
  createConcept({ x = 0, y = 0, ...fields } = {}) {
    return this.addNode(
      new ConceptNode({ id: this.allocateId(), x, y, parent: this.activeRoot ?? undefined, ...fields })
    );
  }

  // --- Roots (workspaces) ---

  isRoot(node) {
    return Boolean(node) && !node.parent;
  }

  roots() {
    return [...this.nodes.values()].filter((n) => this.isRoot(n)).sort((a, b) => compareIds(a.id, b.id));
  }

  // The root a node is nested in (itself for a root). Guards against cycles.
  rootOf(node) {
    const seen = new Set();
    while (node?.parent && !seen.has(node.id)) {
      seen.add(node.id);
      const parent = this.nodes.get(node.parent);
      if (!parent) return null; // orphan: its root is gone
      node = parent;
    }
    return node ?? null;
  }

  createRoot(fields = {}) {
    const node = this.addNode(new ConceptNode({ id: this.allocateId(), ...fields }));
    node.visible = false;
    return node;
  }

  setActiveRoot(id) {
    if (id === this.activeRoot) return;
    this.collapseExpanded();
    this.select(null);
    const previous = this.activeRoot;
    this.activeRoot = id;
    this.refreshVisibility();
    for (const fn of this.rootListeners) fn(id, previous);
  }

  onRootChange(fn) {
    this.rootListeners.add(fn);
    return () => this.rootListeners.delete(fn);
  }

  // Show exactly the descendants of the active root. Cheap enough to run
  // every frame, which also covers nodes added or reparented remotely.
  refreshVisibility() {
    if (this.activeRoot && !this.nodes.has(this.activeRoot)) this.setActiveRoot(this.roots()[0]?.id ?? null);
    for (const node of this.nodes.values()) {
      const root = this.rootOf(node);
      const visible = !this.isRoot(node) && root?.id === this.activeRoot && this.activeRoot !== null;
      // A map the agent proposed is accepted or rejected as a whole from its
      // sidebar row, so its concepts drop their own proposal bars.
      node.element.classList.toggle('in-proposed-map', this.isProposed(root));
      if (!visible && node === this.expandedNode) this.collapseExpanded();
      if (!visible && this.selection.has(node)) this.deselect([node]);
      node.visible = visible;
    }
  }

  removeNode(id) {
    const node = this.nodes.get(id);
    if (!node) return;
    for (const connection of this.connectionsOf(id)) this.disconnect(connection.id);
    if (this.expandedNode === node) this.expandedNode = null;
    this.deselect([node]);
    node.dispose();
    this.nodes.delete(id);
  }

  getNode(id) {
    return this.nodes.get(id);
  }

  // Topmost node under a world point, or null. `margin` grows every node's
  // box, e.g. to include the hooks floating outside it.
  nodeAt(x, y, margin = 0) {
    let hit = null;
    for (const node of this.nodes.values()) {
      if (node.visible && node.containsPoint(x, y, margin) && (!hit || node.layer > hit.layer)) hit = node;
    }
    return hit;
  }

  bringToFront(node) {
    node.layer = ++this.topLayer;
  }

  // --- Selection ---

  // Replace the selection (null or [] clears it).
  setSelection(nodes) {
    const next = new Set(nodes ?? []);
    for (const node of this.selection) if (!next.has(node)) node.element.classList.remove('selected');
    for (const node of next) node.element.classList.add('selected');
    this.selection = next;
  }

  select(node) {
    this.setSelection(node ? [node] : []);
  }

  deselect(nodes) {
    this.setSelection([...this.selection].filter((n) => !nodes.includes(n)));
  }

  // The selected nodes, in draw order.
  selectedNodes() {
    return [...this.selection].sort((a, b) => a.layer - b.layer);
  }

  // Visible nodes whose box overlaps a world rectangle.
  nodesIn({ left, top, right, bottom }) {
    return [...this.nodes.values()].filter(
      (n) => n.visible && n.x <= right && n.x + n.width >= left && n.y >= bottom && n.y - n.height <= top
    );
  }

  // A detached copy of a node's content and layout, for the clipboard.
  // Connections are not copied: they belong to the map, not the node.
  copyNode(node) {
    return { data: node.serialize(), layout: node.serializeLayout() };
  }

  // Create a new node from copyNode() output with its top-left at (x, y).
  // The copy is a fresh user draft with its own id; hook ids are per node,
  // so they carry over unchanged.
  pasteNode({ data, layout }, { x, y }) {
    const Type = NODE_TYPES[data.type];
    if (!Type) return null;
    // Pasted into the open canvas, whichever root it was copied from. The
    // agent's asset previews stay with the original.
    const { assets, assetsPrompt, ...rest } = layout;
    const node = Type.fromData(
      { ...data, id: this.allocateId(), parent: this.activeRoot ?? undefined, origin: 'user', status: 'draft' },
      { ...rest, x, y }
    );
    return this.addNode(node);
  }

  collapseExpanded() {
    this.expandedNode?.collapse();
    this.expandedNode = null;
  }

  // --- Connections ---

  // The hook object an endpoint refers to, or null if it doesn't exist.
  hookOf({ node, hook }) {
    return this.nodes.get(node)?.hooks.get(hook) ?? null;
  }

  // Connect two hooks ({ node, hook }). Returns the connection, or null if
  // it is invalid (an end without a hook, a missing hook, the same node) or
  // already exists. Hooks are mandatory: connections never attach to a
  // node's body. `extra` carries status/origin for connections from the host.
  connect(a, b, id = null, extra = {}) {
    a = normalizeEndpoint(a);
    b = normalizeEndpoint(b);
    if (a.node === b.node || !a.hook || !b.hook) return null;
    const hookA = this.hookOf(a);
    const hookB = this.hookOf(b);
    if (!hookA || !hookB) return null;

    const key = endpointPairKey(a, b);
    for (const c of this.connections.values()) {
      if (endpointPairKey(c.a, c.b) === key) return null;
    }

    if (id) this.reserveId(id);
    const connection = { id: id ?? this.allocateId(), a, b };
    if (extra.status) connection.status = extra.status;
    if (extra.origin) connection.origin = extra.origin;
    this.connections.set(connection.id, connection);
    hookA.connections.push(connection.id);
    hookB.connections.push(connection.id);
    return connection;
  }

  disconnect(id) {
    const connection = this.connections.get(id);
    if (!connection) return;
    for (const end of [connection.a, connection.b]) {
      const hook = this.hookOf(end);
      if (hook) hook.connections = hook.connections.filter((c) => c !== id);
    }
    this.connections.delete(id);
  }

  // The user cut a connection (scissors on the canvas). Hooks exist to hold
  // connections, so an end left with none is deleted too.
  cutConnection(id) {
    const connection = this.connections.get(id);
    if (!connection) return;
    this.disconnect(id);
    for (const end of [connection.a, connection.b]) this.dropHookIfEmpty(end);
  }

  // Remove a hook left holding nothing: no connections and no action link.
  dropHookIfEmpty(end) {
    if (this.hookOf(end)?.connections.length === 0 && !this.isActionHook(end)) {
      this.nodes.get(end.node).hooks.remove(end.hook);
    }
  }

  // --- Action graph (the commit row's hook) ---

  activeRootNode() {
    return this.activeRoot ? this.nodes.get(this.activeRoot) ?? null : null;
  }

  // The open map's link, or null. A link whose hook is gone is dropped.
  actionLink() {
    const root = this.activeRootNode();
    const link = root?.actionLink;
    if (!link) return null;
    if (!this.hookOf(link) || this.rootOf(this.nodes.get(link.node)) !== root) {
      delete root.actionLink;
      return null;
    }
    return link;
  }

  // Link a concept's hook to the commit row, replacing the open map's link.
  setActionLink({ node, hook }) {
    const root = this.activeRootNode();
    if (!root || !this.hookOf({ node, hook })) return;
    const previous = root.actionLink;
    root.actionLink = { node, hook };
    if (previous && (previous.node !== node || previous.hook !== hook)) this.dropHookIfEmpty(previous);
  }

  clearActionLink() {
    const root = this.activeRootNode();
    const previous = root?.actionLink;
    if (!previous) return;
    delete root.actionLink;
    this.dropHookIfEmpty(previous);
  }

  actionContext() {
    return this.activeRootNode()?.actionContext ?? '';
  }

  setActionContext(text) {
    const root = this.activeRootNode();
    if (!root) return;
    if (text) root.actionContext = text;
    else delete root.actionContext;
  }

  // Whether any map's action link uses this hook.
  isActionHook({ node, hook }) {
    for (const root of this.roots()) {
      const link = root.actionLink;
      if (link && link.node === node && link.hook === hook) return true;
    }
    return false;
  }

  // A root's layout entry: just its action state (roots have no position).
  rootLayout(root) {
    const layout = {};
    if (root.actionLink) layout.actionLink = { ...root.actionLink };
    if (root.actionContext) layout.actionContext = root.actionContext;
    return Object.keys(layout).length ? layout : null;
  }

  // Apply a root's layout fields from the host; null (or `clear`) removes.
  applyRootLayout(root, fields, clear = false) {
    for (const key of ['actionLink', 'actionContext']) {
      if (clear || fields?.[key] === null) delete root[key];
      else if (fields && key in fields) root[key] = key === 'actionLink' ? { ...fields[key] } : fields[key];
    }
  }

  // Both ends of a connection share one name: renaming a hook renames the
  // hooks directly connected to it (not further).
  renameHook(endpoint, label) {
    const hook = this.hookOf(endpoint);
    if (!hook) return;
    this.nodes.get(endpoint.node).hooks.setLabel(hook.id, label);
    for (const id of hook.connections) {
      const c = this.connections.get(id);
      if (!c) continue;
      const other = c.a.node === endpoint.node && c.a.hook === hook.id ? c.b : c.a;
      this.nodes.get(other.node)?.hooks.setLabel(other.hook, label);
    }
  }

  connectionsOf(nodeId) {
    return [...this.connections.values()].filter(
      (c) => c.a.node === nodeId || c.b.node === nodeId
    );
  }

  // Drop connections whose hooks no longer exist (e.g. after a hooks diff).
  pruneConnections() {
    for (const c of [...this.connections.values()]) {
      if (!this.hookOf(c.a) || !this.hookOf(c.b)) this.disconnect(c.id);
    }
  }

  // Attachment point of an endpoint in node-layer coordinates. The main hook
  // attaches on the border, facing `toward`. While a connection is dragged,
  // an endpoint may be a side's new-connection hook ({ node, side }).
  anchorOf(endpoint, toward) {
    if (endpoint.action) return this.actionAnchor?.() ?? { x: 0, y: 0, nx: 0, ny: -1 };
    const hooks = this.nodes.get(endpoint.node).hooks;
    return endpoint.side ? hooks.newAnchor(endpoint.side) : hooks.anchor(endpoint.hook, toward);
  }

  nodeCenter(node) {
    return { x: node.x + node.width / 2, y: -node.y + node.height / 2 };
  }

  // Per-frame: redraw connections from the current node and hook layout.
  update() {
    this.refreshVisibility();
    const segments = new Map();
    for (const c of this.connections.values()) {
      const nodeA = this.nodes.get(c.a.node);
      const nodeB = this.nodes.get(c.b.node);
      if (!nodeA.visible || !nodeB.visible) continue;
      // Labelled hooks have fixed anchors; main hooks face the other end.
      let a = c.a.hook ? this.anchorOf(c.a) : null;
      let b = c.b.hook ? this.anchorOf(c.b) : null;
      a ??= this.anchorOf(c.a, b ?? this.nodeCenter(nodeB));
      b ??= this.anchorOf(c.b, a);
      const proposed = c.status === PROPOSED || nodeA.status === PROPOSED || nodeB.status === PROPOSED;
      segments.set(c.id, [a, b, proposed ? 'proposed' : '']);
    }
    // The open map's link to the commit row's hook.
    const link = this.actionLink();
    if (link && this.actionAnchor && this.nodes.get(link.node).visible) {
      segments.set(ACTION_LINK_ID, [this.anchorOf(link), this.actionAnchor(), 'action']);
    }
    this.connectionLayer.render(segments);
  }

  // --- Proposals (agent writes, DESIGN §7) ---

  isProposed(entity) {
    return entity?.status === PROPOSED;
  }

  proposals() {
    return [
      ...[...this.nodes.values()].filter((n) => this.isProposed(n)),
      ...[...this.connections.values()].filter((c) => this.isProposed(c)),
    ];
  }

  // Accepted proposals become drafts and join the user's next commit. A
  // proposed connection is accepted once neither end is still a proposal.
  acceptProposals(items) {
    for (const item of items) {
      if (!this.isProposed(item)) continue;
      if (item instanceof ConceptNode) item.applyFields({ status: 'draft' });
      else delete item.status;
    }
    for (const c of this.connections.values()) {
      if (!this.isProposed(c)) continue;
      const ends = [this.nodes.get(c.a.node), this.nodes.get(c.b.node)];
      if (items.includes(c) || ends.some((n) => items.includes(n))) {
        if (!ends.some((n) => this.isProposed(n))) delete c.status;
      }
    }
  }

  // Rejected proposals are removed; the host reports them to the agent.
  rejectProposals(items) {
    for (const item of items) {
      if (!this.isProposed(item)) continue;
      if (item instanceof ConceptNode) this.removeNode(item.id);
      else this.disconnect(item.id);
    }
  }

  // --- Snapshots ---

  // Full state for syncing with the host: every node and connection,
  // including status and origin.
  snapshot() {
    const state = new Map();
    for (const [id, node] of this.nodes) state.set(id, node.serialize());
    for (const [id, c] of this.connections) state.set(id, { id, type: CONNECTION_TYPE, ...c });
    return state;
  }

  layoutSnapshot() {
    const layout = new Map();
    // Roots are sidebar rows, not canvas nodes: they have no position, only
    // their action state when they have one.
    for (const [id, node] of this.nodes) {
      if (!this.isRoot(node)) layout.set(id, node.serializeLayout());
      else if (this.rootLayout(node)) layout.set(id, this.rootLayout(node));
    }
    return layout;
  }

  // The user's semantic state: without pending proposals, connections that
  // touch them, or non-semantic fields. This is what a commit compares.
  semanticSnapshot() {
    const state = this.snapshot();
    for (const [id, e] of state) {
      const touchesProposal =
        e.type === CONNECTION_TYPE && [e.a.node, e.b.node].some((n) => this.isProposed(this.nodes.get(n)));
      if (this.isProposed(e) || touchesProposal) state.delete(id);
    }
    return state;
  }

  // --- Diffs (layout is never part of a diff, DESIGN §3) ---

  // Semantic ops between the last commit and the current state, sorted by id:
  //   { op: '+', id, fields }  added
  //   { op: '~', id, fields }  modified; only changed fields, null = cleared
  //   { op: '-', id }          removed
  createDiff() {
    return diffMaps(this.committed, this.semanticSnapshot(), NON_SEMANTIC_FIELDS);
  }

  // Local commit, used without a host: freeze the current state as committed
  // and return what changed.
  commit() {
    const ops = this.createDiff();
    for (const node of this.nodes.values()) {
      if (node.status === 'draft') node.status = 'committed';
    }
    this.committed = this.semanticSnapshot();
    return ops;
  }

  // Replace everything with state from the host.
  load({ entities, layout, committed }) {
    this.collapseExpanded();
    this.select(null);
    for (const id of [...this.nodes.keys()]) this.removeNode(id);
    const layoutOps = layout.map(({ id, ...fields }) => ({ op: '+', id, fields }));
    this.applyRemote(entities.map(({ id, ...fields }) => ({ op: '+', id, fields })), layoutOps);
    this.committed = new Map(committed.map((e) => [e.id, e]));
  }

  // Apply ops from the host: entity ops plus layout ops. A new node takes
  // its layout from the matching '+' layout op.
  applyRemote(ops, layoutOps = []) {
    const layoutById = new Map(layoutOps.filter((o) => o.op === '+').map((o) => [o.id, o.fields]));
    this.acceptDiff(ops.map((op) => (op.op === '+' ? { ...op, layout: layoutById.get(op.id) ?? op.layout } : op)));
    for (const { op, id, fields } of layoutOps) {
      const node = this.nodes.get(id);
      if (node && this.isRoot(node)) {
        this.applyRootLayout(node, fields, op === '-');
        continue;
      }
      if (!node || !fields || (op === '+' && ops.some((o) => o.op === '+' && o.id === id))) continue;
      if ('x' in fields || 'y' in fields) node.position = { x: fields.x ?? node.x, y: fields.y ?? node.y };
      // Attached by the agent, with the key of the prompt they came from.
      if ('assets' in fields || 'assetsPrompt' in fields) {
        node.setAssets?.('assets' in fields ? fields.assets ?? null : node.assets, 'assetsPrompt' in fields ? fields.assetsPrompt : undefined);
      }
      if ('expandedSize' in fields && node.resizeTo) {
        if (fields.expandedSize) node.resizeTo(fields.expandedSize.width, fields.expandedSize.height);
        else node.expandedSize = null;
      }
    }
  }

  // Apply ops produced by createDiff() or received from elsewhere (agent
  // proposals). '+' ops may carry a `layout` with the node's position.
  // Node ops run first so connections can refer to nodes and hooks created
  // in the same diff.
  acceptDiff(ops) {
    const isConnectionOp = ({ id, fields }) =>
      fields?.type === CONNECTION_TYPE || this.connections.has(id);
    const nodeOps = ops.filter((o) => !isConnectionOp(o));
    const connectionOps = ops.filter(isConnectionOp);

    for (const { op, id, fields = {}, layout } of nodeOps) {
      if (op === '+') {
        const Type = NODE_TYPES[fields.type ?? ConceptNode.type];
        if (!Type) throw new Error(`Unknown node type: ${fields.type}`);
        if (this.nodes.has(id)) this.removeNode(id);
        this.addNode(Type.fromData({ ...fields, id: id ?? this.allocateId() }, layout));
      } else if (op === '~') {
        this.nodes.get(id)?.applyFields(fields);
      } else if (op === '-') {
        this.removeNode(id);
      } else {
        throw new Error(`Unknown diff op: ${op}`);
      }
    }
    this.pruneConnections();

    for (const { op, id, fields = {} } of connectionOps) {
      if (op === '+') {
        this.disconnect(id);
        this.connect(fields.a, fields.b, id, fields);
      } else if (op === '~') {
        const current = this.connections.get(id);
        if (!current) continue;
        const next = { ...current, ...fields };
        for (const key of Object.keys(fields)) if (fields[key] === null) delete next[key];
        this.disconnect(id);
        this.connect(next.a, next.b, id, next);
      } else if (op === '-') {
        this.disconnect(id);
      } else {
        throw new Error(`Unknown diff op: ${op}`);
      }
    }
  }
}
