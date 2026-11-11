// The Mindover host (DESIGN §2): one local process that shows one project at
// a time. It owns that project's map, persists .mindover/, serves the canvas
// UI, syncs it over a WebSocket and exposes the MCP server over HTTP. The
// canvas can switch it to another project folder, which is set up for
// Claude Code on the way (server/setup.js).
//
//   /        canvas UI (Vite middleware, with HMR)
//   /ws      UI sync, chat and action runs (see src/net/HostClient.js for the protocol)
//   /mcp     MCP, Streamable HTTP, stateless
//   /api/pending      unseen changes for the UserPromptSubmit hook ('' when none)
//   /api/wait         long poll for the background watcher hook (bin/mindover.js watch)
//   /api/permission   relays a PermissionRequest hook to the canvas
//   /asset/<path>     a file the agent attached to a concept (server/assets.js);
//                     only registered asset paths are served, nothing else
//
// /api/* needs the token from .mindover/host.json, which the hooks read. All
// requests must name a loopback Host, and browser requests must come from
// this origin, so other web pages can't push text into the agent or approve
// its tools.

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { MapStore } from './MapStore.js';
import { contentType } from './assets.js';
import { createMcpServer, createUnavailableServer } from './mcp.js';
import { PROJECT_HEADER, projectId, setupProject } from './setup.js';
import { addRecent, claudeConfigDir, launchClaude, pickFolder, readRecent } from './projects.js';

const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const DEFAULT_PORT = 4747;
const WAIT_MAX_MS = 20 * 60 * 1000; // per long poll; the watcher polls again
const PERMISSION_WAIT_MS = 90 * 1000; // then the terminal dialog takes over
const PREVIEW_LIMIT = 600;

// `root` is optional: without it the canvas asks for a project.
export async function startHost({ root = null, port = DEFAULT_PORT }) {
  const log = (kind, detail = '') => {
    const time = new Date().toLocaleTimeString();
    console.log(`[${time}] ${kind}${detail ? `\n  ${String(detail).replace(/\n/g, '\n  ')}` : ''}`);
  };

  const allowedHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`]);
  const allowedOrigins = new Set([...allowedHosts].map((h) => `http://${h}`));
  const hostAllowed = (req) => allowedHosts.has(req.headers.host);
  const originAllowed = (req) => !req.headers.origin || allowedOrigins.has(req.headers.origin);

  // The open project, or null. See openProject().
  let project = null;

  const server = http.createServer();
  const { createServer: createViteServer } = await import('vite');
  const vite = await createViteServer({
    root: PKG_ROOT,
    configFile: path.join(PKG_ROOT, 'vite.config.js'),
    server: { middlewareMode: true, ws: { server } },
    appType: 'spa',
    logLevel: 'warn',
  });

  server.on('request', async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    try {
      if (!hostAllowed(req)) return reply(res, 403, 'forbidden host');
      if (url.pathname === '/mcp') {
        if (!originAllowed(req)) return reply(res, 403, 'forbidden origin');
        return await handleMcp(req, res);
      }
      if (url.pathname.startsWith('/asset/')) return handleAsset(req, res, url);
      if (url.pathname.startsWith('/api/')) {
        if (!project) return reply(res, 503, 'no project open');
        const given = req.headers['x-mindover-token'] ?? url.searchParams.get('token');
        if (given !== project.token) return reply(res, 401, 'bad token');
        if (url.pathname === '/api/pending' && req.method === 'GET') {
          const out = project.store.takeUnseen('hook');
          if (out) log('pending (hook)', out);
          return reply(res, 200, out);
        }
        if (url.pathname === '/api/wait' && req.method === 'GET') return await handleWait(project, res, url);
        if (url.pathname === '/api/permission' && req.method === 'POST') return await handlePermission(project, req, res);
        return reply(res, 404, 'not found');
      }
      vite.middlewares(req, res);
    } catch (err) {
      console.error(err);
      if (!res.headersSent) res.writeHead(500);
      res.end(String(err.message ?? err));
    }
  });

  // Stateless MCP: a fresh server and transport per request. A call carrying
  // another project's id (from its .mcp.json) gets a stand-in server whose
  // tools say so, and never touches the open map.
  async function handleMcp(req, res) {
    if (req.method !== 'POST') {
      res.writeHead(405, { allow: 'POST' });
      return res.end();
    }
    const body = await readBody(req);
    const wanted = req.headers[PROJECT_HEADER];
    const mcp = !project
      ? createUnavailableServer('No project is open in Mindover. Ask the user to open this project from the project button in the Mindover canvas.')
      : wanted && wanted !== project.id
        ? createUnavailableServer(`Mindover is showing another project ("${project.name}"). Ask the user to open this project from the project button in the Mindover canvas, then try again.`)
        : createMcpServer(project.store, log);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => {
      transport.close();
      mcp.close();
    });
    await mcp.connect(transport);
    await transport.handleRequest(req, res, JSON.parse(body || 'null') ?? undefined);
  }

  // --- Asset previews ---

  // Streams a file the agent attached to a concept. Only paths registered on
  // the open map are served (MapStore.assetPath), so nothing else in the
  // project, and never .mindover/, is reachable here.
  function handleAsset(req, res, url) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return reply(res, 405, 'method not allowed');
    if (!originAllowed(req)) return reply(res, 403, 'forbidden origin');
    let rel;
    try {
      rel = decodeURIComponent(url.pathname.slice('/asset/'.length));
    } catch {
      return reply(res, 400, 'bad path');
    }
    const file = project?.store.assetPath(rel);
    if (!file) return reply(res, 404, 'not an asset');
    const stat = fs.statSync(file, { throwIfNoEntry: false });
    if (!stat?.isFile()) return reply(res, 404, 'not an asset');
    res.writeHead(200, {
      'content-type': contentType(file),
      'content-length': stat.size,
      'cache-control': 'no-cache',
      'x-content-type-options': 'nosniff',
      // Opened directly (e.g. an SVG), an asset must not run script in the
      // canvas's origin. <img> and fetch() are unaffected.
      'content-security-policy': "sandbox; default-src 'none'; img-src data:; style-src 'unsafe-inline'",
    });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(file).on('error', () => res.destroy()).pipe(res);
  }

  // --- Background watcher (one per agent session) ---
  //
  // Answers 200 with the unseen text as soon as there is any, 204 when a
  // newer watcher of the same session replaces this one, the poll times out
  // or the project is closed.

  const listening = () => (project?.waiters.size ?? 0) > 0;

  async function handleWait(p, res, url) {
    const { store, waiters } = p;
    const session = url.searchParams.get('session') || 'default';
    const timeout = Math.min(Number(url.searchParams.get('timeout')) || WAIT_MAX_MS, WAIT_MAX_MS);
    waiters.get(session)?.abort.abort(); // superseded
    const abort = new AbortController();
    const entry = { res, abort };
    waiters.set(session, entry);
    res.on('close', () => abort.abort()); // client went away (req 'close' fires once the request is read)
    broadcast(agentStatus());

    const deadline = Date.now() + timeout;
    let out = '';
    // Several sessions may wake on the same event; only one takes it, the
    // others keep waiting.
    while (!out && !abort.signal.aborted && Date.now() < deadline) {
      if (!(await store.waitForUnseen(deadline - Date.now(), abort.signal))) break;
      out = store.takeUnseen('watch');
    }
    const superseded = waiters.get(session) !== entry;
    if (!superseded) waiters.delete(session);
    if (p === project) broadcast(agentStatus());
    if (out) log(`woke agent (${session.slice(0, 8)})`, out);
    if (res.writableEnded || res.destroyed) return;
    if (out) return reply(res, 200, out);
    res.writeHead(204, { 'x-mindover-wait': superseded ? 'superseded' : 'timeout' });
    res.end();
  }

  // --- Permission relay (PermissionRequest hook) ---

  let nextPermissionId = 1;

  async function handlePermission(p, req, res) {
    const input = JSON.parse((await readBody(req)) || '{}');
    if (![...wss.clients].length) return reply(res, 204, ''); // nobody to ask: terminal dialog
    const request = {
      id: String(nextPermissionId++),
      tool: input.tool_name ?? 'tool',
      summary: summarizeTool(input.tool_name, input.tool_input ?? {}),
      preview: preview(input.tool_input),
      time: new Date().toISOString(),
    };
    const verdict = await new Promise((resolve) => {
      const timer = setTimeout(() => resolve(null), PERMISSION_WAIT_MS);
      p.permissions.set(request.id, {
        request,
        resolve: (behavior) => {
          clearTimeout(timer);
          resolve(behavior);
        },
      });
      res.on('close', () => resolve(null));
      broadcast({ type: 'permission', request });
    });
    p.permissions.delete(request.id);
    if (p === project) broadcast({ type: 'permissionResolved', id: request.id, behavior: verdict });
    log(`permission ${request.tool}`, verdict ?? 'left to the terminal');
    if (verdict === 'allow' || verdict === 'deny') reply(res, 200, JSON.stringify({ behavior: verdict }), 'application/json');
    else reply(res, 204, '');
  }

  // --- Projects ---

  // Loads a project and tells its hooks where the host is. Each opening is a
  // session: it starts on a fresh untitled map.
  function openProject(dir, { setup = true } = {}) {
    const { id, changes } = setup ? setupProject(dir, { port }) : { id: projectId(dir), changes: [] };
    const store = new MapStore(dir).load();
    const p = {
      root: dir,
      name: path.basename(dir),
      id,
      store,
      session: { id: crypto.randomBytes(6).toString('hex'), root: store.startSessionRoot() },
      token: crypto.randomBytes(16).toString('hex'),
      hostFile: path.join(store.dir, 'host.json'),
      waiters: new Map(), // session -> { res, abort }
      permissions: new Map(), // id -> { request, resolve }
      changes,
    };

    store.on('ops', (payload, source) => broadcast({ type: 'ops', ...payload }, source));
    store.on('commit', ({ n, committed }) => {
      broadcast({ type: 'commit', n, committed });
      broadcast(agentStatus());
    });
    store.on('chat', (message) => broadcast({ type: 'chat', message }));
    store.on('delivered', ({ from, to, messages, actions, via }) => {
      broadcast(agentStatus());
      const what = [
        to > from && (to - from === 1 ? `#${to}` : `#${from + 1}–${to}`),
        messages && `${messages} message${messages === 1 ? '' : 's'}`,
        actions && `${actions} action${actions === 1 ? '' : 's'}`,
      ].filter(Boolean).join(' and ');
      const how = { watch: 'woken', hook: 'with the prompt', sync: 'via sync', wait: 'via wait' }[via] ?? via;
      store.addChat('system', `Agent received ${what} (${how})`);
    });

    // The token is per run and never committed.
    fs.writeFileSync(p.hostFile, `${JSON.stringify({ port, token: p.token, pid: process.pid }, null, 2)}\n`);
    fs.writeFileSync(path.join(store.dir, '.gitignore'), 'host.json\n');
    recent = addRecent(dir);
    project = p;
    log('project', `${dir}${changes.length ? `\nset up: ${changes.join(', ')}` : ''}`);
    return p;
  }

  function closeProject() {
    const p = project;
    if (!p) return;
    project = null;
    p.store.saveNow();
    p.store.removeAllListeners();
    try {
      if (JSON.parse(fs.readFileSync(p.hostFile, 'utf8')).token === p.token) fs.rmSync(p.hostFile);
    } catch {
      // already gone
    }
    // Watchers fall back to polling for host.json; pending permissions go
    // back to the terminal dialog.
    for (const { abort } of p.waiters.values()) abort.abort();
    for (const { resolve } of p.permissions.values()) resolve(null);
  }

  // Opens another project (setting it up for Claude Code), then reloads every
  // canvas so it starts clean on the new map.
  function switchProject(dir) {
    dir = path.resolve(String(dir ?? '').trim().replace(/^"(.*)"$/, '$1'));
    if (!fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`Not a folder: ${dir}`);
    // Set up first: a broken config file stops the switch before anything closes.
    const { changes } = setupProject(dir, { port });
    closeProject();
    const p = openProject(dir, { setup: false });
    const setUp = changes.length ? ` Set up Claude Code (${changes.map((c) => c.split(':')[0]).join(', ')}).` : '';
    p.store.addChat(
      'system',
      `Opened ${dir}.${setUp} Press Start Claude (or run \`claude\` in that folder) to connect it; restart it if it was already running.`
    );
    broadcast({ type: 'reload' });
  }

  let recent = readRecent();

  // --- UI sync ---

  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    if (new URL(req.url, 'http://localhost').pathname !== '/ws') return; // Vite HMR handles its own
    if (!hostAllowed(req) || !originAllowed(req)) {
      socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  });

  const send = (ws, message) => ws.readyState === ws.OPEN && ws.send(JSON.stringify(message));
  const broadcast = (message, except = null) => {
    for (const ws of wss.clients) if (ws !== except) send(ws, message);
  };
  const agentStatus = () => ({
    type: 'agent',
    head: project?.store.meta.head ?? 0,
    cursor: project?.store.meta.agentCursor ?? 0,
    listening: listening(),
  });
  const projectInfo = () => project && { id: project.id, name: project.name, root: project.root };

  wss.on('connection', (ws) => {
    const p = project;
    if (p) {
      ws.lease = p.store.leaseIds();
      send(ws, {
        type: 'init',
        ...p.store.clientState(),
        lease: ws.lease,
        chat: p.store.chat,
        permissions: [...p.permissions.values()].map((x) => x.request),
        session: p.session,
        project: projectInfo(),
        recent,
      });
      send(ws, agentStatus());
    } else {
      send(ws, { type: 'noProject', project: null, recent });
    }
    // Hand back the unused tail of the client's last lease, so reloading the
    // page doesn't burn ids.
    ws.on('close', () => ws.lease && p?.store.returnIds(ws.lease));
    ws.on('message', async (data) => {
      let msg;
      try {
        msg = JSON.parse(data);
      } catch {
        return;
      }
      if (msg.type === 'openProject') {
        try {
          switchProject(msg.path);
        } catch (err) {
          send(ws, { type: 'projectError', message: String(err.message ?? err) });
        }
        return;
      }
      if (msg.type === 'pickFolder') {
        send(ws, { type: 'folderPicked', path: await pickFolder() });
        return;
      }
      if (msg.type === 'launchClaude') {
        const open = project;
        const error = open ? await launchClaude(open.root) : 'Open a project first.';
        if (error) {
          send(ws, { type: 'projectError', message: error });
          return;
        }
        log('claude', `${open.root}
CLAUDE_CONFIG_DIR=${claudeConfigDir(open.root)}`);
        open.store.addChat('system', `Started Claude in ${open.root} (config: ${claudeConfigDir(open.root)}).`);
        send(ws, { type: 'claudeLaunched' });
        return;
      }
      // Everything else is for the project this socket was opened on.
      if (!p || p !== project) return;
      const { store } = p;
      if (msg.type === 'ops') store.applyClientOps(msg, ws);
      else if (msg.type === 'lease') {
        ws.lease = store.leaseIds();
        send(ws, { type: 'lease', ...ws.lease });
      } else if (msg.type === 'commit') {
        const result = store.commit(msg.message ?? '');
        if (result) log(`commit #${result.n}`, msg.message);
        send(ws, { type: 'commitResult', n: result?.n ?? null });
      } else if (msg.type === 'chat') {
        const message = store.addChat('user', msg.text);
        if (message) log('chat (user)', message.text);
      } else if (msg.type === 'runAction') {
        // The socket's ops arrive in order, so the graph includes the edits
        // flushed just before.
        const { root, node, hook, context } = msg;
        const result = store.runAction({ root, node, hook, context });
        if (result.ok) log(`action (${node}.${hook})`, `${result.count} concepts${context ? `\n${context}` : ''}`);
        else store.addChat('system', `Couldn't run the action: ${result.error}`);
      } else if (msg.type === 'verdict') {
        const behavior = ['allow', 'deny'].includes(msg.behavior) ? msg.behavior : null;
        p.permissions.get(String(msg.id))?.resolve(behavior);
      }
    });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  if (root) {
    try {
      openProject(path.resolve(root));
    } catch (err) {
      // e.g. a broken .mcp.json: open the map anyway, unwired
      console.error(`Couldn't set up Claude Code: ${err.message}`);
      openProject(path.resolve(root), { setup: false });
    }
  }

  const close = async () => {
    closeProject();
    for (const ws of wss.clients) ws.terminate();
    await vite.close();
    server.close();
    server.closeAllConnections?.();
  };
  return {
    get store() {
      return project?.store ?? null;
    },
    get project() {
      return project;
    },
    switchProject,
    server,
    url: `http://127.0.0.1:${port}`,
    get token() {
      return project?.token ?? null;
    },
    close,
  };
}

function reply(res, status, body = '', type = 'text/plain; charset=utf-8') {
  res.writeHead(status, { 'content-type': type });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => (data += chunk));
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

// One line saying what a tool call will do, for the permission card.
function summarizeTool(tool, input) {
  if (input.command) return String(input.description || input.command);
  if (input.file_path) return `${tool} ${input.file_path}`;
  if (input.url) return `${tool} ${input.url}`;
  if (input.pattern) return `${tool} ${input.pattern}`;
  return tool ?? 'tool';
}

function preview(input) {
  if (!input) return '';
  const text = input.command ?? JSON.stringify(input, null, 2);
  return text.length > PREVIEW_LIMIT ? `${text.slice(0, PREVIEW_LIMIT)}…` : text;
}
