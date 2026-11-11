// Project setup (DESIGN §7): wires a project folder up for Claude Code so
// that running `claude` in it connects to Mindover. Merges into the shared
// project files, keeping whatever else is there:
//
//   .mindover/project.json   { id }: tells the host which project an MCP call is for
//   .mcp.json                the mindover HTTP server, with the project id header
//   .claude/settings.json    MCP enabled and allowed, plus the four Mindover hooks
//   .claude/skills/<name>/   Mindover's agent skills (server/skills), e.g. mindover-action,
//                            which runs action concepts; kept in step with this install
//
// Idempotent: a second run changes nothing. Hook commands use this install's
// absolute path, and any older Mindover hooks are replaced rather than
// duplicated. A file that isn't valid JSON aborts the setup before any write.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(PKG_ROOT, 'bin', 'mindover.js').replace(/\\/g, '/');
const SKILLS_DIR = path.join(PKG_ROOT, 'server', 'skills');
const HOOK_MARK =/mindover\.js["']?\s+(watch|pending|permission)\b/;

export const PROJECT_HEADER = 'x-mindover-project';

const hook = (sub, extra) => ({ type: 'command', command: `node "${BIN}" ${sub}`, ...extra });
const HOOKS = {
  SessionStart: hook('watch', { asyncRewake: true, timeout: 86400 }),
  Stop: hook('watch', { asyncRewake: true, timeout: 86400 }),
  UserPromptSubmit: hook('pending', { timeout: 5 }),
  PermissionRequest: hook('permission', { timeout: 120 }),
};

// The project's id, created on first use. Committed with the map.
export function projectId(root, create = true) {
  const file = path.join(root, '.mindover', 'project.json');
  const existing = readJson(file);
  if (existing?.id) return existing.id;
  if (!create) return null;
  const id = crypto.randomBytes(8).toString('hex');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify({ id }, null, 2)}\n`);
  return id;
}

export function setupProject(root, { port }) {
  if (!fs.statSync(root, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`Not a folder: ${root}`);
  const mcpFile = path.join(root, '.mcp.json');
  const settingsFile = path.join(root, '.claude', 'settings.json');
  // Read both first, so a broken file stops us before anything is written.
  const mcp = readJson(mcpFile, true) ?? {};
  const settings = readJson(settingsFile, true) ?? {};
  const id = projectId(root);
  const changes = [];

  const server = { type: 'http', url: `http://127.0.0.1:${port}/mcp`, headers: { 'X-Mindover-Project': id } };
  mcp.mcpServers ??= {};
  if (JSON.stringify(mcp.mcpServers.mindover) !== JSON.stringify(server)) {
    mcp.mcpServers.mindover = server;
    changes.push('.mcp.json: mindover server');
  }

  const before = JSON.stringify(settings);
  settings.enabledMcpjsonServers = addOnce(settings.enabledMcpjsonServers, 'mindover');
  settings.permissions ??= {};
  settings.permissions.allow = addOnce(settings.permissions.allow, 'mcp__mindover');
  settings.hooks ??= {};
  for (const [event, ours] of Object.entries(HOOKS)) {
    // Drop older Mindover hooks (and groups left empty), then add ours.
    const groups = (settings.hooks[event] ?? [])
      .map((g) => ({ ...g, hooks: (g.hooks ?? []).filter((h) => !HOOK_MARK.test(h.command ?? '')) }))
      .filter((g) => g.hooks.length);
    settings.hooks[event] = [...groups, { hooks: [ours] }];
  }
  if (JSON.stringify(settings) !== before) changes.push('.claude/settings.json: Mindover hooks and MCP permission');

  if (changes.some((c) => c.startsWith('.mcp.json'))) writeJson(mcpFile, mcp);
  if (JSON.stringify(settings) !== before) writeJson(settingsFile, settings);
  changes.push(...installSkills(root));
  return { id, changes };
}

// Copy each skill's SKILL.md into the project, where Claude Code finds it.
// Rewritten only when missing or out of date.
function installSkills(root) {
  const changes = [];
  let names = [];
  try {
    names = fs.readdirSync(SKILLS_DIR, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
  } catch {
    return changes;
  }
  for (const name of names) {
    const source = path.join(SKILLS_DIR, name, 'SKILL.md');
    const target = path.join(root, '.claude', 'skills', name, 'SKILL.md');
    let content;
    try {
      content = fs.readFileSync(source, 'utf8');
    } catch {
      continue;
    }
    let existing = null;
    try {
      existing = fs.readFileSync(target, 'utf8');
    } catch {
      // not installed yet
    }
    if (existing === content) continue;
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
    changes.push(`.claude/skills/${name}: Mindover skill`);
  }
  return changes;
}

function addOnce(list, value) {
  const out = Array.isArray(list) ? list : [];
  return out.includes(value) ? out : [...out, value];
}

function readJson(file, strict = false) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  try {
    return JSON.parse(text);
  } catch {
    if (strict) throw new Error(`${file} is not valid JSON; fix it and try again (nothing was changed).`);
    return null;
  }
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}
