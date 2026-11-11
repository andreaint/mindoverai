// Agent-facing text format (DESIGN §5): a line-oriented outline for queries,
// and the delta syntax used both for sync output and for mindover_edit input.
//
// Concept line:
//   <id> <title>[  ^<parent>][  !<kind>][  #list][  @<ref>]*[  <<hook> <label>]*[  : <note>]
// Markers are separated by two spaces. Notes are one line, with "\n" for
// newlines. Connections are written by their endpoints, never by id:
//   <end> -- <end>        end = <node> (main hook) | <node>.<hook>
//
// Delta lines:
//   + <concept line> | + <end> -- <end>
//   ~ <id>  <field>=<value>  ...
//   - <id> | - <end> -- <end>
//   ok <id> ...           the user accepted these proposals unchanged
//   ! <notice>
//
// In mindover_edit, new concepts take a placeholder instead of an id
// (`+ $a Title`), and `$a` can be used anywhere later in the same edit.

import { CONNECTION_TYPE, MAIN_HOOK } from '../shared/ops.js';

export const NOTE_LIMIT = 120;

const EDITABLE_FIELDS = ['title', 'note', 'kind', 'parent', 'ordered', 'refs', 'hooks'];

// --- Rendering ---

export function conceptLine(id, e, { noteLimit = Infinity, showParent = true } = {}) {
  let line = `${id} ${oneLine(e.title) || '(untitled)'}`;
  if (showParent && e.parent) line += `  ^${e.parent}`;
  if (e.kind) line += `  !${oneLine(e.kind)}`;
  if (e.ordered) line += '  #list';
  for (const ref of e.refs ?? []) line += `  @${ref}`;
  for (const hook of e.hooks ?? []) {
    line += `  <${hook.id}${hook.label ? ` ${oneLine(hook.label)}` : ''}`;
  }
  if (e.note) line += `  : ${escapeNote(truncate(e.note, noteLimit))}`;
  return line;
}

export function endpointText({ node, hook }) {
  return hook && hook !== MAIN_HOOK ? `${node}.${hook}` : node;
}

export function connectionText({ a, b }) {
  return `${endpointText(a)} -- ${endpointText(b)}`;
}

// Delta ops (from the commit log, already folded) to text lines. `-` and `~`
// ops carry `was` (the entity before the change) so connections can be
// written by their endpoints.
export function renderOps(ops) {
  const lines = [];
  const accepted = [];
  for (const op of ops) {
    const type = op.fields?.type ?? op.was?.type;
    const isConnection = type === CONNECTION_TYPE;
    if (op.op === '+' && op.asProposed) {
      if (isConnection) lines.push(`ok ${connectionText(op.fields)}`);
      else accepted.push(op.id);
    } else if (op.op === '+') {
      lines.push(`+ ${isConnection ? connectionText(op.fields) : conceptLine(op.id, op.fields)}`);
    } else if (op.op === '-') {
      lines.push(`- ${isConnection ? connectionText(op.was) : op.id}`);
    } else if (isConnection) {
      // Endpoints changed: written as remove + add.
      lines.push(`- ${connectionText(op.was)}`);
      lines.push(`+ ${connectionText({ ...op.was, ...op.fields })}`);
    } else {
      const parts = Object.entries(op.fields)
        .filter(([key]) => EDITABLE_FIELDS.includes(key))
        .map(([key, value]) => `${key}=${formatValue(key, value)}`);
      if (parts.length) lines.push(`~ ${op.id}  ${parts.join('  ')}`);
    }
  }
  if (accepted.length) lines.unshift(`ok ${accepted.join(' ')}`);
  return lines;
}

function formatValue(key, value) {
  if (value === null || value === undefined) return 'null';
  if (key === 'hooks') return JSON.stringify(Object.fromEntries(value.map((h) => [h.id, h.label])));
  if (key === 'parent' || key === 'kind') return String(value);
  return JSON.stringify(value);
}

function oneLine(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim();
}

function truncate(text, limit) {
  return text.length > limit ? `${text.slice(0, limit).trimEnd()}…` : text;
}

function escapeNote(text) {
  return text.replace(/\\/g, '\\\\').replace(/\r?\n/g, '\\n');
}

function unescapeNote(text) {
  return text.replace(/\\(\\|n)/g, (_, c) => (c === 'n' ? '\n' : '\\'));
}

// --- Parsing (mindover_edit input) ---

// Parse edit text into raw commands. Ids and placeholders are resolved later
// by the store. Throws nothing: problems are returned as `errors`.
//   { kind: 'addConcept', ref, fields }
//   { kind: 'addConnection', a, b }      a/b: { node, hook? } with raw ids
//   { kind: 'modify', id, fields }
//   { kind: 'removeConcept', id }
//   { kind: 'removeConnection', a, b }
export function parseEdit(text) {
  const commands = [];
  const errors = [];
  String(text ?? '')
    .split(/\r?\n/)
    .forEach((raw, i) => {
      const line = raw.trim();
      if (!line || line.startsWith('#')) return;
      const fail = (message) => errors.push(`line ${i + 1}: ${message}`);
      const op = line[0];
      const body = line.slice(1).trim();
      if (!['+', '~', '-'].includes(op) || line[1] !== ' ') {
        return fail('expected "+ ", "~ " or "- "');
      }
      try {
        if (op === '+') commands.push(parseAdd(body));
        else if (op === '-') commands.push(parseRemove(body));
        else commands.push(parseModify(body));
        commands[commands.length - 1].line = i + 1;
      } catch (err) {
        fail(err.message);
      }
    });
  return { commands, errors };
}

const CONNECTION_RE = /^(\S+)\s+--\s+(\S+)$/;

function parseEndpoint(text) {
  const [node, hook, extra] = text.split('.');
  if (!node || extra !== undefined) throw new Error(`bad endpoint "${text}"`);
  return hook && hook !== MAIN_HOOK ? { node, hook } : { node };
}

function parseAdd(body) {
  const connection = CONNECTION_RE.exec(body);
  if (connection) {
    return { kind: 'addConnection', a: parseEndpoint(connection[1]), b: parseEndpoint(connection[2]) };
  }
  const match = /^(\$\w+)\s+(.*)$/.exec(body);
  if (!match) throw new Error('new concepts need a placeholder: "+ $a Title"');
  return { kind: 'addConcept', ref: match[1], fields: parseConceptBody(match[2]) };
}

function parseRemove(body) {
  const connection = CONNECTION_RE.exec(body);
  if (connection) {
    return { kind: 'removeConnection', a: parseEndpoint(connection[1]), b: parseEndpoint(connection[2]) };
  }
  if (!/^\S+$/.test(body)) throw new Error('expected "- <id>" or "- <end> -- <end>"');
  return { kind: 'removeConcept', id: body };
}

// "<title>  ^parent  !kind  #list  @ref  <h1 label  : note"
function parseConceptBody(text) {
  let rest = text;
  const fields = {};

  const noteAt = rest.search(/(^|\s{2,}): /);
  if (noteAt !== -1) {
    const start = rest.indexOf(': ', noteAt) + 2;
    fields.note = unescapeNote(rest.slice(start).trim());
    rest = rest.slice(0, noteAt);
  }

  const segments = rest.split(/\s{2,}|\t+/).filter(Boolean);
  // Tolerate single-space markers at the end of the title.
  const titleWords = (segments.shift() ?? '').split(' ');
  while (titleWords.length > 1 && /^(\^|!|@)\S+$|^#list$/.test(titleWords[titleWords.length - 1])) {
    segments.unshift(titleWords.pop());
  }
  fields.title = titleWords.join(' ').trim();
  if (!fields.title) throw new Error('missing title');

  const hooks = [];
  for (const segment of segments) {
    const value = segment.slice(1).trim();
    switch (segment[0]) {
      case '^':
        fields.parent = value;
        break;
      case '!':
        fields.kind = value;
        break;
      case '@':
        (fields.refs ??= []).push(value);
        break;
      case '#':
        if (value !== 'list') throw new Error(`unknown marker "${segment}"`);
        fields.ordered = true;
        break;
      case '<': {
        const m = /^(h\d+)(?:\s+(.*))?$/.exec(value);
        hooks.push(m ? { id: m[1], label: m[2] ?? '' } : { id: null, label: value });
        break;
      }
      default:
        throw new Error(`unexpected "${segment}" (markers need two spaces before them)`);
    }
  }
  if (hooks.length) fields.hooks = numberHooks(hooks);
  return fields;
}

// Give hooks without an explicit id the next free h<n>.
export function numberHooks(hooks, taken = []) {
  const used = new Set([...taken, ...hooks.map((h) => h.id).filter(Boolean)]);
  let n = 1;
  return hooks.map((hook) => {
    if (hook.id) return { id: hook.id, label: hook.label };
    while (used.has(`h${n}`)) n++;
    used.add(`h${n}`);
    return { id: `h${n}`, label: hook.label };
  });
}

// "<id>  field=value  field=value"; values are JSON when they start with
// " { [ or are null/true/false, otherwise raw text up to the next two spaces.
function parseModify(body) {
  const idMatch = /^(\S+)\s*/.exec(body);
  const id = idMatch[1];
  let s = body.slice(idMatch[0].length);
  const fields = {};
  while (s.length) {
    const key = /^([a-z]+)=/.exec(s);
    if (!key) throw new Error(`expected field=value at "${s.slice(0, 20)}"`);
    const name = key[1];
    if (!EDITABLE_FIELDS.includes(name)) throw new Error(`unknown field "${name}"`);
    s = s.slice(key[0].length);
    const [raw, rest] = readValue(s);
    fields[name] = coerceField(name, raw);
    s = rest.replace(/^\s+/, '');
  }
  if (!Object.keys(fields).length) throw new Error('nothing to modify');
  return { kind: 'modify', id, fields };
}

function readValue(s) {
  if (s[0] === '"' || s[0] === '{' || s[0] === '[') {
    // Scan to the end of the JSON value, respecting strings.
    let depth = 0;
    let inString = false;
    for (let i = 0; i < s.length; i++) {
      const c = s[i];
      if (inString) {
        if (c === '\\') i++;
        else if (c === '"') {
          inString = false;
          if (depth === 0) return [JSON.parse(s.slice(0, i + 1)), s.slice(i + 1)];
        }
      } else if (c === '"') inString = true;
      else if (c === '{' || c === '[') depth++;
      else if (c === '}' || c === ']') {
        depth--;
        if (depth === 0) return [JSON.parse(s.slice(0, i + 1)), s.slice(i + 1)];
      }
    }
    throw new Error('unterminated value');
  }
  const end = s.search(/\s{2,}/);
  const raw = (end === -1 ? s : s.slice(0, end)).trim();
  const rest = end === -1 ? '' : s.slice(end);
  if (raw === 'null') return [null, rest];
  if (raw === 'true') return [true, rest];
  if (raw === 'false') return [false, rest];
  return [raw, rest];
}

function coerceField(name, value) {
  if (value === null) return null;
  switch (name) {
    case 'ordered':
      return value === true || value === 'true';
    case 'refs':
      return Array.isArray(value) ? value.map(String) : String(value).split(/\s+/).filter(Boolean);
    case 'hooks': {
      const list = Array.isArray(value)
        ? value.map((h) => (typeof h === 'string' ? { id: null, label: h } : { id: h.id ?? null, label: h.label ?? '' }))
        : typeof value === 'object'
          ? Object.entries(value).map(([id, label]) => ({ id, label: String(label ?? '') }))
          : String(value).split(',').map((label) => ({ id: null, label: label.trim() }));
      return numberHooks(list);
    }
    case 'note':
      return String(value);
    default:
      return typeof value === 'string' ? value.trim() : String(value);
  }
}
