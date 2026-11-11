// MCP tools (DESIGN §7): a small surface with terse descriptions, since tool
// definitions cost tokens on every turn. The grammar lives in the server
// instructions, which clients load once.

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

const WAIT_DEFAULT_S = 300;
const WAIT_MAX_S = 3600;

const INSTRUCTIONS = `Mindover holds the user's concept map for this project: what should exist, how parts relate, and rules. It never contains code. Do not read .mindover/ directly.

Call mindover_sync at the start of each task; act on what it returns (the user's commit messages are instructions). Use mindover_query for detail.

Format (one concept per line; markers are separated by TWO spaces):
  <id> <title>  ^<parent>  !<kind>  #list  @<path[#symbol]>  <<hook> <label>  : <note>
Indentation = nesting. "?" before an id = your pending proposal. Notes use \\n for newlines and are truncated in queries ("full" for whole notes).
Connections (undirected): <id>.<hook> -- <id>.<hook>. Hooks are MANDATORY: every connection joins a labelled hook on each concept, never a concept's body (the user manages links through hooks). Give each concept one hook per thing it connects to, labelled with the role of that link ("<data", "<auth", "<items").

Delta lines (sync output, and mindover_edit input):
  + <concept line>          sync: added. edit: use a placeholder id, e.g. "+ $a Session store  ^k3  !module"
  + <id>.<hook> -- <id>.<hook>   connect two hooks ($placeholders allowed: $a.h1)
  ~ <id>  field=value  ...  modified; fields: title note kind parent ordered refs hooks; strings as JSON ("..."); null clears; hooks={"h1":"api"}
  - <id>   or   - <id>.<hook> -- <id>.<hook>
  ok <id> ...               the user accepted your proposals unchanged
  #<n> "<message>"          a user commit and its message
  ! <notice>                e.g. rejected proposals
  > <text>                  a chat message from the user (consecutive lines = one message)
  run <json>                the user pressed Action in the canvas: execute the JSON graph with the mindover-action skill. master.context (the user's action context) is the master prompt pulling the graph; work from the leaves ("order", deepest level first) in towards it, treating each concept's title and note as an action (never re-run a node marked "done": its "outputs" are its result), then fulfil the master last. Report progress and the result with mindover_reply, and attach the files each node produced with mindover_assets.

Concept maps: top-level concepts (no ^parent) are concept maps. The user's canvas lists them in a sidebar and shows one at a time, with every concept nested under it. Every concept you add must be nested under a concept map (^<map id>, or under another concept of that map).
- Whenever the user asks you to create something in Mindover (a map, graph, plan, design, breakdown, …), ALWAYS create a brand-new concept map for it, even if a related one exists. Give it a name: a short, specific title for what it is (never empty or generic like "New map"), plus a one-line note on what it covers. Then add its concepts and connections, all in the same edit:
    + $m Todo app  : Single-page todo list with local persistence
    + $ui Task list  ^$m  <tasks
    + $store Storage  ^$m  !module  <tasks  : localStorage, JSON
    + $ui.h1 -- $store.h1
- Only add to an existing concept map when the user explicitly asks you to extend or change that one (find it with mindover_query; depth 0 lists the maps).
- Connect concepts within the same map only, always hook to hook; use parent nesting for "part of". To connect to one of the user's existing concepts, use a hook it already has (you can't add hooks to the user's concepts; if none fits, ask the user to add one). The host lays the nodes out.

mindover_edit creates proposals the user accepts or rejects; you can only modify or remove your own pending proposals. New hooks are numbered h1, h2… in the order written ("<api" or "<h1 api").

mindover_assets is for action runs only: when you finish executing a "run <json>" graph, attach the files its nodes produced (text, images, .glb meshes) so the canvas previews them inside those nodes' cards. Never call it for work prompted by commits or chat messages (vibe mode); it rejects concepts that aren't part of a delivered action graph.

The user watches the Mindover canvas, not your terminal. Answer their chat messages, and report progress and completion briefly, with mindover_reply. Map changes and messages may also arrive on their own (a Mindover hook wakes you): act on them as if the user had sent them.`;

export function createMcpServer(store, log = () => {}) {
  const server = new McpServer({ name: 'mindover', version: '0.1.0' }, { instructions: INSTRUCTIONS });
  const text = (t) => ({ content: [{ type: 'text', text: t }] });

  server.registerTool(
    'mindover_sync',
    { description: 'Map changes and user messages since your last sync, as one delta.', inputSchema: {} },
    async () => {
      const out = store.sync();
      log('sync', out);
      return text(out);
    }
  );

  server.registerTool(
    'mindover_query',
    {
      description: 'Outline of the map: all of it, given ids (with children to depth), or a text search.',
      inputSchema: {
        ids: z.array(z.string()).optional(),
        search: z.string().optional(),
        depth: z.number().int().min(0).optional(),
        full: z.boolean().optional().describe('untruncated notes'),
      },
    },
    async (args) => {
      const out = store.query(args);
      log('query', JSON.stringify(args));
      return text(out);
    }
  );

  server.registerTool(
    'mindover_edit',
    {
      description: 'Propose map changes in delta syntax (see server instructions). Anything new the user asks you to create goes in a new, named concept map. Returns assigned ids.',
      inputSchema: {
        ops: z.string(),
        message: z.string().optional().describe('shown to the user with the proposals'),
      },
    },
    async ({ ops, message }) => {
      const result = store.edit(ops, message);
      log('edit', `${ops}\n→ ${result.text}`);
      return { ...text(result.text), isError: !result.ok };
    }
  );

  server.registerTool(
    'mindover_reply',
    {
      description: 'Send a message to the user, shown in the Mindover canvas chat.',
      inputSchema: { text: z.string() },
    },
    async ({ text: message }) => {
      const sent = store.addChat('agent', message);
      log('reply', message);
      return text(sent ? 'sent' : 'empty message, nothing sent');
    }
  );

  server.registerTool(
    'mindover_assets',
    {
      description: "Action runs only: attach files (text, image, .glb) the run's nodes produced as previews in their cards; replaces each listed node's list ([] clears).",
      inputSchema: {
        nodes: z.array(z.object({ id: z.string(), paths: z.array(z.string()).describe('relative to the project root') })),
      },
    },
    async ({ nodes }) => {
      const result = store.setAssets(nodes);
      log('assets', `${JSON.stringify(nodes)}\n→ ${result.text}`);
      return { ...text(result.text), isError: !result.ok };
    }
  );

  server.registerTool(
    'mindover_wait',
    {
      description: 'Block until the user commits or sends a message, then return it like mindover_sync. For agents that are not woken automatically.',
      inputSchema: { timeout: z.number().int().min(1).max(WAIT_MAX_S).optional().describe('seconds, default 300') },
    },
    async ({ timeout = WAIT_DEFAULT_S }, extra) => {
      const got = await store.waitForUnseen(timeout * 1000, extra?.signal);
      const out = got ? store.takeUnseen('wait') : '';
      log('wait', out || 'timed out');
      return text(out || `nothing new (#${store.meta.head})`);
    }
  );

  return server;
}

// Stands in when the call is for a project the host isn't showing (or none
// is open): the same tools, each answering with `message`, so the agent can
// tell the user instead of writing into the wrong map.
export function createUnavailableServer(message) {
  const server = new McpServer({ name: 'mindover', version: '0.1.0' }, { instructions: INSTRUCTIONS });
  for (const name of ['mindover_sync', 'mindover_query', 'mindover_edit', 'mindover_reply', 'mindover_assets', 'mindover_wait']) {
    server.registerTool(name, { description: 'Unavailable: Mindover is not showing this project.', inputSchema: {} }, async () => ({
      content: [{ type: 'text', text: message }],
      isError: true,
    }));
  }
  return server;
}
