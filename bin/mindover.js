#!/usr/bin/env node
// mindover [project-dir] [--port N] [--open]   start the host, showing that project
//                       (default: the last one opened; with none, the canvas asks)
// mindover setup <dir>  only wire a project up for Claude Code (.mcp.json and
//                       .claude/settings.json); the host does this when it opens one
//
// Claude Code hook commands (run in the project directory; they find the
// host through .mindover/host.json and stay silent when it isn't running):
// mindover pending      UserPromptSubmit: print unseen map changes and messages
// mindover watch        SessionStart/Stop with asyncRewake: wait in the background
//                       for a commit or message, then exit 2 to wake Claude
// mindover permission   PermissionRequest: ask the canvas, else the terminal decides

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const DEFAULT_PORT = 4747;
const WATCH_RETRY_MS = 5000;
const PERMISSION_TIMEOUT_MS = 100 * 1000;

const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(name);
  if (i === -1) return null;
  const [, value] = args.splice(i, 2);
  return value;
};
const has = (name) => {
  const i = args.indexOf(name);
  if (i !== -1) args.splice(i, 1);
  return i !== -1;
};

const port = Number(flag('--port') ?? process.env.MINDOVER_PORT ?? DEFAULT_PORT);
const commands = { pending, watch, permission, setup };
await (commands[args[0]] ?? host)();

// --- Hook helpers ---

// The running host for this project, or null. Claude Code names the project
// directory, which stays put when the session cd's into a subfolder.
function findHost() {
  const dir = process.env.CLAUDE_PROJECT_DIR || process.cwd();
  try {
    const { port, token } = JSON.parse(fs.readFileSync(path.join(dir, '.mindover', 'host.json'), 'utf8'));
    return { base: `http://127.0.0.1:${port}`, token };
  } catch {
    return null;
  }
}

// Hook input arrives as JSON on stdin; nothing when run by hand.
async function readHookInput() {
  if (process.stdin.isTTY) return {};
  let data = '';
  for await (const chunk of process.stdin) data += chunk;
  try {
    return JSON.parse(data || '{}');
  } catch {
    return {};
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

// --- Commands ---

// A "run <json>" line: the user pressed Action in the canvas's commit row.
// (Functions, not consts: the command runs from the top-level await above.)
function hasActionRun(text) {
  return /^run \{/m.test(text);
}

function actionHint() {
  return (
    'The "run <json>" line is an action graph the user pressed Action on: use the mindover-action skill to execute it. ' +
    'When done, attach the files each node produced with mindover_assets so the canvas previews them; ' +
    "if that tool isn't available, tell the user (with the node ids and files) and ask them to restart this Claude session."
  );
}

async function pending() {
  const host = findHost();
  if (!host) return;
  try {
    const res = await fetch(`${host.base}/api/pending`, {
      headers: { 'x-mindover-token': host.token },
      signal: AbortSignal.timeout(2000),
    });
    const text = res.ok ? await res.text() : '';
    if (text) {
      console.log('Mindover: new map changes or messages from the user since your last sync (cursor advanced):');
      console.log(text);
      if (hasActionRun(text)) console.log(actionHint());
    }
  } catch {
    // Host not running: say nothing, cost nothing.
  }
}

async function watch() {
  const input = await readHookInput();
  const session = encodeURIComponent(input.session_id ?? 'manual');
  for (;;) {
    const host = findHost();
    if (!host) {
      await sleep(WATCH_RETRY_MS);
      continue;
    }
    let res;
    try {
      res = await fetch(`${host.base}/api/wait?session=${session}`, { headers: { 'x-mindover-token': host.token } });
    } catch {
      await sleep(WATCH_RETRY_MS); // host went away mid-wait
      continue;
    }
    const text = await res.text();
    if (res.status === 200 && text) {
      // stderr + exit 2 wakes Claude; the text arrives as a system reminder.
      process.stderr.write(
        'Mindover: the user just sent this from the canvas (map delta and/or chat messages; your cursor is advanced). ' +
          'Act on it now as if the user had sent it, and reply with mindover_reply.\n' +
          `${text}\n` +
          (hasActionRun(text) ? `${actionHint()}\n` : '')
      );
      process.exit(2);
    }
    if (res.status === 204 && res.headers.get('x-mindover-wait') === 'superseded') process.exit(0);
    if (res.status !== 204) await sleep(WATCH_RETRY_MS); // e.g. stale token after a host restart
  }
}

async function permission() {
  const input = await readHookInput();
  const host = findHost();
  if (!host) return;
  try {
    const res = await fetch(`${host.base}/api/permission`, {
      method: 'POST',
      headers: { 'x-mindover-token': host.token, 'content-type': 'application/json' },
      body: JSON.stringify({ tool_name: input.tool_name, tool_input: input.tool_input }),
      signal: AbortSignal.timeout(PERMISSION_TIMEOUT_MS),
    });
    if (res.status !== 200) return; // no answer: Claude Code shows its own dialog
    const { behavior } = await res.json();
    const decision = behavior === 'deny' ? { behavior, message: 'Denied from the Mindover canvas.' } : { behavior };
    console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision } }));
  } catch {
    // Host gone or timed out: fall back to the terminal dialog.
  }
}

async function setup() {
  const root = path.resolve(args[1] ?? process.cwd());
  const { setupProject } = await import('../server/setup.js');
  try {
    const { changes } = setupProject(root, { port });
    console.log(changes.length ? `Set up ${root}:\n  ${changes.join('\n  ')}` : `${root} is already set up.`);
    console.log('Start the host, then run `claude` in that folder.');
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}

async function host() {
  const open = has('--open');
  const { readRecent } = await import('../server/projects.js');
  const root = args[0]
    ? path.resolve(args[0])
    : readRecent().find((p) => fs.statSync(p.path, { throwIfNoEntry: false })?.isDirectory())?.path ?? null;
  const { startHost } = await import('../server/host.js');
  let running;
  try {
    running = await startHost({ root, port });
  } catch (err) {
    if (err.code === 'EADDRINUSE') {
      console.error(`Port ${port} is in use. Is another Mindover host running? Use --port to pick another.`);
      process.exit(1);
    }
    throw err;
  }
  const url = `http://127.0.0.1:${port}`;
  console.log(root ? `Mindover host for ${root}` : 'Mindover host (no project yet: pick one in the canvas)');
  console.log(`  canvas  ${url}`);
  console.log(`  mcp     ${url}/mcp`);
  if (open) {
    const [cmd, cmdArgs] =
      process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]] :
      process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
    spawn(cmd, cmdArgs, { stdio: 'ignore', detached: true }).unref();
  }

  const shutdown = async () => {
    await running.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
