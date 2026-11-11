// The action graph (DESIGN §7): a concept linked to the hook on top of the
// canvas's commit row, and everything connected to it, sent to the agent as
// JSON when the user presses Action. The agent runs it as a hierarchical
// execution graph (see skills/mindover-action/SKILL.md).
//
// The master is the commit row itself: the action context the user wrote
// there is the master prompt pulling the graph. The network is everything
// reachable from the linked concept through connections, except agent
// proposals the user hasn't accepted (and connections to them). Drafts are
// included: Action runs what the user sees, committed or not.
//
// Connections are undirected, so the hierarchy comes from the distance to the
// master (`depth`: 1 is the linked concept). `order` lists the levels deepest
// first: the agent works from the leaves in towards the master, which is
// fulfilled last.
//
// Concepts that already produced outputs (attached with mindover_assets) from
// the prompt they still have are `done`: the agent must not run them again,
// and uses their `outputs` as their result. Editing a done concept's title or
// note makes it run again (shared/promptKey.js).
//
// JSON:
//   {
//     "master": { id: "action", map, context },
//     "nodes": [ { id, title, note?, kind?, refs?, depth, leaf, done?, outputs? } ],
//     "connections": [ { a, b, label? } ],       a, b: concept ids, or "action" for the master
//     "order": [ [ids at the deepest level], …, [ids at depth 1] ]
//   }

import { CONNECTION_TYPE, compareIds } from '../shared/ops.js';
import { promptKey } from '../shared/promptKey.js';

const PROPOSED = 'proposed';
const UNNAMED = 'connection'; // a hook left blank (src/nodes/HookSet.js): says nothing
export const MASTER_ID = 'action';

const hookLabel = (hook) => {
  const label = hook?.label?.trim() ?? '';
  return label === UNNAMED ? '' : label;
};

// `entities`: Map<id, entity> (the store's working state). `link`: the map
// (`root`), the linked concept and hook (`node`, `hook`), the action
// `context`, and the store's `layout` (where outputs are kept). Returns
// { ok: true, graph, json, count, done } or { ok: false, error }.
export function buildActionGraph(entities, { root, node, hook, context = '', layout = new Map() } = {}) {
  const usable = (id) => {
    const e = entities.get(id);
    return Boolean(e) && e.type !== CONNECTION_TYPE && e.status !== PROPOSED;
  };
  const start = entities.get(node);
  const map = entities.get(root);
  if (!map || map.type === CONNECTION_TYPE || map.parent) return { ok: false, error: 'no concept map is open' };
  if (!usable(node)) return { ok: false, error: 'connect a concept to the action hook first' };
  if (rootOf(entities, node) !== root) return { ok: false, error: 'the connected concept is in another map' };
  const startHook = start.hooks?.find((h) => h.id === hook);
  if (!startHook) return { ok: false, error: 'the connected hook no longer exists' };

  const connections = [...entities.values()].filter(
    (c) => c.type === CONNECTION_TYPE && c.status !== PROPOSED && usable(c.a.node) && usable(c.b.node)
  );
  const neighbours = new Map(); // id -> Set<id>
  for (const c of connections) {
    for (const [x, y] of [[c.a.node, c.b.node], [c.b.node, c.a.node]]) {
      if (!neighbours.has(x)) neighbours.set(x, new Set());
      neighbours.get(x).add(y);
    }
  }

  // Breadth-first from the linked concept, one hop from the master.
  const depth = new Map([[node, 1]]);
  let frontier = [node];
  while (frontier.length) {
    const next = [];
    for (const id of frontier) {
      for (const n of neighbours.get(id) ?? []) {
        if (depth.has(n)) continue;
        depth.set(n, depth.get(id) + 1);
        next.push(n);
      }
    }
    frontier = next;
  }

  const ids = [...depth.keys()].sort(compareIds);
  const nodes = ids.map((id) => {
    const e = entities.get(id);
    const d = depth.get(id);
    const leaf = ![...(neighbours.get(id) ?? [])].some((n) => depth.get(n) > d);
    const out = compact({ id, title: e.title ?? '', note: e.note, kind: e.kind, refs: e.refs, depth: d, leaf });
    if (isDone(e, layout.get(id))) {
      out.done = true;
      out.outputs = layout.get(id).assets.map((a) => a.path);
    }
    return out;
  });

  const edges = [
    compact({ a: MASTER_ID, b: node, label: hookLabel(startHook) }),
    ...connections
      .filter((c) => depth.has(c.a.node) && depth.has(c.b.node))
      .map((c) => compact({ a: c.a.node, b: c.b.node, label: connectionLabel(entities, c) }))
      .sort((x, y) => compareIds(x.a, y.a) || compareIds(x.b, y.b)),
  ];

  const maxDepth = Math.max(...nodes.map((n) => n.depth));
  const order = [];
  for (let d = maxDepth; d >= 1; d--) order.push(nodes.filter((n) => n.depth === d).map((n) => n.id));

  const graph = {
    master: { id: MASTER_ID, map: map.title?.trim() || '(untitled map)', context: String(context ?? '').trim() },
    nodes,
    connections: edges,
    order,
  };
  const done = nodes.filter((n) => n.done).length;
  return { ok: true, graph, json: JSON.stringify(graph), count: nodes.length, done };
}

// Outputs attached from the concept's current prompt.
export function isDone(entity, layout) {
  return Boolean(layout?.assets?.length && layout.assetsPrompt && layout.assetsPrompt === promptKey(entity.title, entity.note));
}

// The root a concept is nested in; guards against cycles.
function rootOf(entities, id) {
  const seen = new Set();
  let e = entities.get(id);
  while (e?.parent && !seen.has(e.id)) {
    seen.add(e.id);
    e = entities.get(e.parent);
  }
  return e?.id ?? null;
}

// Both ends of a connection normally share one hook name; keep both if not.
function connectionLabel(entities, c) {
  const label = (end) => hookLabel(entities.get(end.node)?.hooks?.find((h) => h.id === end.hook));
  const a = label(c.a);
  const b = label(c.b);
  if (!a || !b || a === b) return a || b;
  return `${a} / ${b}`;
}

// Drop empty optional fields to keep the JSON small.
function compact(object) {
  for (const [key, value] of Object.entries(object)) {
    if (value === undefined || value === null || value === '' || (Array.isArray(value) && !value.length)) {
      if (key !== 'title') delete object[key];
    }
  }
  return object;
}
