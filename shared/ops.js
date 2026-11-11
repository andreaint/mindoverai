// Diff ops over id-keyed entity maps, shared by the canvas UI and the host.
//
// An entity is a plain object `{ id, type, ...fields }`: a concept
// (`type: 'concept'`) or a connection (`type: 'connection'`, with endpoints
// `a` and `b`). Concepts and connections share one id space.
//
// Ops:
//   { op: '+', id, fields }  added (all fields)
//   { op: '~', id, fields }  modified; only changed fields, null = cleared
//   { op: '-', id }          removed
//
// The same shape carries layout changes, with layout objects as entities.

export const CONNECTION_TYPE = 'connection';
export const MAIN_HOOK = 'main';

// Fields that describe commit state or authorship rather than meaning. They
// sync between the UI and the host, but are never part of a commit.
export const NON_SEMANTIC_FIELDS = ['status', 'origin'];

export function diffFields(before, after, ignore = []) {
  const fields = {};
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  for (const key of keys) {
    if (key === 'id' || ignore.includes(key)) continue;
    if (!(key in after)) fields[key] = null;
    else if (!sameValue(before[key], after[key])) fields[key] = after[key];
  }
  return fields;
}

// Ops that turn `before` into `after` (both Map<id, object>), sorted by id.
export function diffMaps(before, after, ignore = []) {
  const ids = [...new Set([...before.keys(), ...after.keys()])].sort(compareIds);
  const ops = [];
  for (const id of ids) {
    const a = before.get(id);
    const b = after.get(id);
    if (!a) ops.push({ op: '+', id, fields: diffFields({}, b, ignore) });
    else if (!b) ops.push({ op: '-', id });
    else {
      const fields = diffFields(a, b, ignore);
      if (Object.keys(fields).length) ops.push({ op: '~', id, fields });
    }
  }
  return ops;
}

// Apply ops to a Map<id, object> in place. `~` on a missing id is ignored.
export function applyOps(map, ops) {
  for (const { op, id, fields = {} } of ops) {
    if (op === '+') map.set(id, withoutNulls({ id, ...fields }));
    else if (op === '-') map.delete(id);
    else if (op === '~' && map.has(id)) {
      map.set(id, withoutNulls({ ...map.get(id), ...fields }));
    }
  }
  return map;
}

// Merge consecutive op lists into one, as if they were a single diff:
// add + modify = add, add + remove = nothing, modify + modify = modify,
// modify + remove = remove. Extra keys on an op (e.g. `was`) are kept from
// the earliest op, which describes the state before the whole range.
export function foldOps(lists) {
  const merged = new Map();
  for (const ops of lists) {
    for (const op of ops) {
      const prev = merged.get(op.id);
      if (!prev) {
        merged.set(op.id, structuredClone(op));
      } else if (op.op === '-') {
        if (prev.op === '+') merged.delete(op.id);
        else merged.set(op.id, { ...prev, op: '-', fields: undefined });
      } else if (op.op === '~') {
        const fields = { ...prev.fields, ...op.fields };
        merged.set(op.id, { ...prev, fields: prev.op === '+' ? withoutNulls(fields) : fields });
      } else {
        merged.set(op.id, structuredClone(op)); // re-added after removal
      }
    }
  }
  return [...merged.values()].sort((a, b) => compareIds(a.id, b.id));
}

export function compareIds(a, b) {
  const d = parseInt(a, 36) - parseInt(b, 36);
  return d || (a < b ? -1 : a > b ? 1 : 0);
}

// Endpoints omit `hook` when they refer to the main hook.
export function normalizeEndpoint({ node, hook }) {
  return hook && hook !== MAIN_HOOK ? { node, hook } : { node };
}

// Order-independent key, since connections are undirected.
export function endpointPairKey(a, b) {
  const key = (e) => `${e.node}.${e.hook ?? MAIN_HOOK}`;
  return [key(a), key(b)].sort().join('|');
}

function withoutNulls(object) {
  for (const key of Object.keys(object)) if (object[key] === null) delete object[key];
  return object;
}

function sameValue(a, b) {
  return a === b || JSON.stringify(a) === JSON.stringify(b);
}
