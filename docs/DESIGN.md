# Mindover — High-Level Design

Status: draft · Items marked *(proposal)* are open for review.

---

## 1. Concept and goals

Mindover is a mind-mapping tool for codebases that are developed with a coding agent. It is useful in two situations:

- the code is being built from scratch with an agent, or
- the code already exists and the user wants to keep working on it with an agent.

The user places **concepts** on an infinite 2D canvas. Each concept is a node that can be moved freely, nested, linked to other concepts and grouped into lists. The map captures *intent and structure*: what exists, what should exist, how the pieces relate, and which rules apply.

**Mindover never writes code.** The user brings their own coding agent (Claude Code, Codex, Cursor, …). That agent is told about Mindover and uses the map as a compact, authoritative description of what the user means.

### Two flows

| Flow | Trigger | Result |
|---|---|---|
| **User → agent** | The user edits the map and presses **Vibe** | The agent receives a minimal delta of what changed. Free-form instructions go through the chat (§7) |
| **Agent → user** | The user asks the agent to "map the auth subsystem", for example | The agent reads code with its own tools and writes concepts into Mindover through MCP. They appear as *proposals* that the user accepts or rejects |

### Priorities (in order)

1. **Minimal agent token consumption.** Every byte the agent reads must earn its place.
2. **Agent-agnostic.** The core works with any MCP-capable agent. Claude Code gets an optional fast path.
3. **Plain files in the repo.** The map lives next to the code, is versioned with git and stays diffable.

### Non-goals (v1)

- Generating, editing or running code.
- Parsing or indexing the codebase. The agent already does this well and we don't duplicate it.
- Real-time collaboration between several human users.

---

## 2. Architecture

A browser page cannot write files into the user's repo or serve an MCP endpoint. A local **host** process is therefore required. How it is packaged (an `npx mindover` daemon or a Tauri/Electron desktop app) is still open (§10). The logical architecture is the same either way:

```
 ┌──────────────┐   WebSocket    ┌─────────────────────────┐     MCP (stdio / HTTP)   ┌───────────────┐
 │  Canvas UI   │ ◄────────────► │      Mindover host      │ ◄──────────────────────► │ Coding agent  │
 │ (three.js)   │  live state,   │ • owns map state        │   sync / query / edit    │ (user's own)  │
 └──────────────┘  edits, commit │ • commit + delta engine │                          └───────┬───────┘
                                 │ • MCP server            │                                  │ reads/writes
                                 │ • CLI (`mindover …`)    │                                  ▼
                                 └───────────┬─────────────┘                          ┌───────────────┐
                                             │ read/write                             │ User codebase │
                                             ▼                                        │   (the repo)  │
                                 ┌─────────────────────────┐   checks anchor paths    │               │
                                 │ .mindover/ (in the repo)│ ───────────────────────► │               │
                                 └─────────────────────────┘                          └───────────────┘
```

| Component | Responsibility |
|---|---|
| **Canvas UI** | The current Vite + three.js app (`src/`). It renders the map, handles interaction and shows pending changes and proposals. It holds no authoritative state. |
| **Host** | The single owner of map state. It persists to `.mindover/`, computes commits and deltas, serves the UI and runs the MCP server. It also exposes a small CLI that hooks can call. |
| **Map store** | The `.mindover/` directory at the root of the user's repo. It is committed to git with the project. |
| **Coding agent** | The user's agent. It talks to Mindover **only** through MCP (and an optional hook). It never parses `.mindover/` files directly. |
| **Codebase** | Mindover only *references* it through code anchors. The host checks that anchored paths still exist and does nothing else with the code. |

### The host as built (M2–M4)

One Node process that shows **one project at a time**: `node bin/mindover.js [project-dir] [--port 4747] [--open]` (`npm run host`). Without a directory it reopens the most recent project that still exists, and with none it starts empty and the canvas asks for one. One HTTP port serves everything:

| Path | What |
|---|---|
| `/` | The canvas UI, through Vite in middleware mode (with HMR), so the UI is developed and used from the same process |
| `/ws` | UI sync over a WebSocket (protocol in `src/net/HostClient.js`) |
| `/mcp` | The MCP server, **Streamable HTTP, stateless** (a fresh server and transport per request, JSON responses). Agents connect with `{"type": "http", "url": "http://127.0.0.1:4747/mcp", "headers": {"X-Mindover-Project": "<id>"}}` (written by the project setup, below) |
| `/api/pending` | Unseen changes as text for the `UserPromptSubmit` hook; empty when there are none |
| `/api/wait` | Long poll for the background watcher hook: `200` with the unseen text as soon as there is any, `204` on timeout or when a newer watcher of the same session replaces it (`x-mindover-wait: superseded`) |
| `/api/permission` | Relays a `PermissionRequest` hook to the canvas and waits up to 90s for a verdict |

| Module | Role |
|---|---|
| `bin/mindover.js` | CLI: starts the host; `setup <dir>` wires a project up without opening it; and the hook commands `pending`, `watch` and `permission` (§7). The hooks find the host through `.mindover/host.json` in `$CLAUDE_PROJECT_DIR` (else the cwd) and stay silent when it isn't running |
| `server/host.js` | HTTP server, Vite middleware, WebSocket sync, MCP endpoint; opens, closes and switches projects |
| `server/setup.js` | Project setup for Claude Code (below) and the project id |
| `server/projects.js` | Recent projects (`~/.mindover/recent.json`, 10 at most) and the native folder dialog |
| `server/MapStore.js` | The single owner of map state: persistence, id allocation and leases, commits, sync, query, agent edits, proposal placement |
| `server/format.js` | The agent-facing text format: outline and delta rendering, edit parsing (§5) |
| `server/mcp.js` | The five MCP tools, the server instructions that carry the grammar, and the stand-in server for calls meant for another project |
| `shared/ops.js` | Diff ops shared by the UI and the host: `diffMaps`, `applyOps`, `foldOps` |

**Security.** Text sent to the host reaches the agent, and permission verdicts approve its tools, so:
- the host binds to 127.0.0.1 only;
- every request must name a loopback `Host` (against DNS rebinding);
- `/ws` and `/mcp` reject browser requests from any other `Origin`;
- `/api/*` requires a random per-run token. The host writes it to `.mindover/host.json` (`{port, token, pid}`), where the hook commands find the host, and `.mindover/.gitignore` keeps that file out of git. The file is removed on exit.

### Projects

**Opening a project** (the project button in the canvas, `openProject` over `/ws`, or the CLI argument) checks that the folder exists, sets it up, closes the current project and opens the new one, then tells every canvas to reload. Closing saves the map, removes `host.json`, ends the open watcher polls (the watchers go back to polling for `host.json`, so they reconnect when the project is reopened) and hands open permission requests back to the terminal. Each opening is a new session (§3: it starts on a fresh untitled map), and a system line in the chat says what was set up and to run `claude` in the folder.

**Setup** (`server/setup.js`) merges into the project's shared, normally committed files, keeping everything else in them, and is idempotent:
- `.mindover/project.json`: `{ id }`, a random project id, created once;
- `.mcp.json`: the `mindover` HTTP server, with the id as an `X-Mindover-Project` header;
- `.claude/settings.json`: `mindover` in `enabledMcpjsonServers`, `mcp__mindover` in `permissions.allow`, and the four hooks of §7. Hook commands use the absolute path of this Mindover install (`node "C:/…/bin/mindover.js" watch`); older Mindover hooks are replaced, never duplicated, so a teammate on another machine re-runs the setup. A file that isn't valid JSON stops the setup before anything is written.

Setup does not touch `CLAUDE.md`: the MCP server instructions carry the rules.

**Project guard.** Since one host serves one project at a time, a Claude session can outlive the project it was started for. An MCP call whose `X-Mindover-Project` doesn't match the open project, or any call while none is open, is answered by a stand-in server (`createUnavailableServer`) whose tools all say "Mindover is showing another project; ask the user to open this one", so nothing is written into the wrong map. Calls without the header are accepted (older configs). `/api/*` answers 503 while no project is open.

**Folder dialog.** `pickFolder` over `/ws` makes the host show the OS dialog (PowerShell `FolderBrowserDialog` with a topmost owner on Windows, `osascript` on macOS, `zenity` on Linux), since a browser can't reveal a real folder path.

**Start Claude.** `launchClaude` over `/ws` makes the host open a terminal running `claude` in the open project's folder, with `CLAUDE_CONFIG_DIR` set to a sibling `<folder>.claude` (created if missing), so each project keeps its own Claude sessions and memory. On Windows it is a new console (`start "Claude Code" cmd /k claude`, which stays open if `claude` exits); on macOS a Terminal window (`osascript`); on Linux `x-terminal-emulator`. The host answers `claudeLaunched` or a `projectError`, and posts a system line in the chat. Setup has already written `.mcp.json` and the hooks, so the session connects to the canvas by itself.

**Starting.** `start.bat` (or `npm start`) runs the host and opens the canvas at `http://127.0.0.1:4747`. The open project lives in the host, so reloading the page keeps it, and a restarted host reopens the most recent project from `~/.mindover/recent.json`.

An HTTP MCP server is not launched by the agent, so the host must be running before the agent starts. Without a host (plain `npm run dev`), the UI works locally and says changes are not saved; the project button says "No host" and its tooltip says how to start one.

---

## 3. Data model

### Concept

| Field | Type | Notes |
|---|---|---|
| `id` | string | Short, stable, base36 (`k3f`). It is never reused, and short ids keep agent output cheap. |
| `title` | string | Required. Kept short, like a label. |
| `note` | string? | Free text. It is truncated in agent views and can be expanded on demand. |
| `kind` | string? | Optional tag: `module`, `feature`, `rule`, `todo`, `question`, … |
| `parent` | id? | Nesting. A concept with children is a group. A concept **without** a parent is a **root**: a workspace with its own canvas (see below). |
| `ordered` | bool? | Set to `true` when the children form a **list**. Lists are not a separate type. |
| `refs` | anchor[] | Links to code (see below). |
| `origin` | `user` \| `agent` | Who created it. |
| `status` | `draft` \| `committed` \| `proposed` | See §6 and §7. |

### Root concepts (workspaces)

Root concepts are listed in the canvas sidebar, and each has its own canvas, which shows every concept nested under it (at any depth). Roots have no canvas position. A user or the agent starts a new graph by creating a root. Nesting uses only the existing `parent` field, so the outline and deltas already express it: roots are the top-level lines.

- New canvas concepts are nested under the open root.
- Connections are meant to stay within one root. The canvas draws only connections whose ends are both on the open canvas.
- **Migration.** Maps from before workspaces had parentless concepts placed directly on the canvas. On load, the host moves those (parentless, positioned and childless) into a new root, "Main".

### Hooks

Every node has a list of **hooks**, which are the attachment points for connections.

| Field | Type | Notes |
|---|---|---|
| `id` | string | Unique within the node (`h1`, `h2`, …) and never reused. |
| `label` | string | A short name for what attaches there, such as "api" or "db". |
| `connections` | id[] | The ids of the connections attached to this hook. This is a runtime index kept in sync by the map; it is not stored separately (see below). |

Every node also declares a **main hook** (id `main`), which is the node itself. It has no label and is not stored in `hooks`. **The main hook is never a connection endpoint**: connections always join labelled hooks (below).

### Connection

`{ id, a: endpoint, b: endpoint }`, where an endpoint is `{ node: id, hook: id }`.

- **Hooks are mandatory.** Both ends of every connection are labelled hooks, never a node's body. The hooks name each link and are where the user manages it, so a connection without them couldn't be managed. The host rejects agent edits that connect a body. On the canvas, hooks are created by connecting: dragging to or from a node's new-connection hook (or dropping on its body) creates one there (§8).
- **Migration.** Older maps could connect a node's body (an endpoint without `hook`). On load, the host gives such a node a new hook, named after the hook at the other end (or the other node's title) and facing it, and points the connection at it. The change shows up in the next commit like any edit.

- Connections are **undirected** and have no label. The hook labels carry the meaning.
- A connection always joins two different nodes, and the same pair of endpoints can be connected only once.
- Connections use the same base36 id space as concepts.
- Each connection is stored **once**, on the map. Hooks only index connections, so adding a connection is a single `+` op and never touches the two nodes.
- Removing a node or a hook removes its connections.

This replaces the earlier directed, labelled `Link` (`{ from, to, label? }`).

### Code anchors *(proposal)*

Format: `path` plus an optional `#symbol`, for example `src/auth/session.ts#createSession` or `src/auth/`.

- **Line numbers are never used.** They drift with every edit and would make the map go stale constantly.
- The host watches the filesystem and marks an anchor as **broken** when its path disappears. The UI shows broken anchors, and they are reported to the agent in the next sync.
- Validating symbols (through tree-sitter, for example) is deferred (§10).

### Semantics and layout are kept apart *(proposal, key token saver)*

Position, size, colour, collapsed state, hook sides and order, and viewport are **layout**. They are stored separately and **never sent to the agent**. Moving a node does not count as a change, produces no delta and costs the agent nothing.

---

## 4. Files on disk

```
.mindover/
  map.json         working state: concepts and connections, including drafts and
                   pending proposals, with status/origin; the id counter
  committed.json   semantic snapshot at the last commit (what the next commit diffs against)
  layout.json      UI-only: positions, expanded sizes, hook sides, agent-attached asset
                   previews; per map (root): the action link and context
  log/
    0001.json      one entry per commit, append-only: { n, time, message, ops }
  state.json       head commit, agent cursor, pending notices for the agent,
                   what the agent last wrote (agentKnown), commit list with git SHA
```

- **JSON is used for storage** because it is easy to work with in tools. Output is deterministic: ids and keys are sorted and indentation is stable, so git diffs stay clean. Writes go through a temp file and a rename.
- **Log entries are JSON ops, not delta text.** A sync merges commits by folding their ops (`foldOps`). `-` and `~` ops keep a `was` with the entity's type (and a connection's endpoints) so they can still be rendered later. Only the agent ever sees the text form.
- **The agent never reads these files.** It gets the compact text renderings described in §5 through MCP. The instructions snippet (§7) tells the agent not to open `.mindover/` itself.
- `layout.json` could be git-ignored if a team doesn't want layout churn in history. The default is to commit it.
- Recording the git SHA at each commit lets us later answer "what did the map say when the code looked like X".

---

## 5. Agent-facing format and token budget

JSON is token-heavy: every field name, quote and brace is repeated for every node. The agent sees a **line-oriented outline** instead (`mindover_query`):

```
k3f Auth flow  @src/auth/
  k40 Session token  @src/auth/session.ts#createSession
  k41 Refresh must be silent  !rule
  ?k43 Refresh endpoint  <h1 api                               ← "?" = the agent's pending proposal
k52 Event bus  <h1 events  <h2 admin  : Fan-out of domain eve…  ← hooks: <id label; note truncated
k3f.h2 -- k52.h1                                                ← connection: hook h2 of k3f ↔ hook h1 of k52
```

Concept line: `<id> <title>  ^<parent>  !<kind>  #list  @<ref>  <<hook> <label>  : <note>`

- Markers are separated by **two spaces**, so titles may contain single spaces and marker characters. (The parser also accepts `^`, `!`, `@` and `#list` after a single space at the end of a title.)
- Indentation shows nesting. `^parent` is written only where indentation can't show it (deltas, scoped queries).
- `@` marks a code anchor, `!` a kind and `#list` an ordered parent.
- Notes are one line with `\n` for newlines. Queries truncate them to 120 characters (`full` returns them whole). Deltas always carry full notes, because the note is the user's instruction.
- **Connections are written by their endpoints, never by id**: `a -- b`, where each end is `node.hook` (hooks are mandatory; older maps may still show a bare `node` until migrated). Connection ids stay internal, so the agent never has to learn them.
- A scoped query marks concepts with hidden children as `(+N)`.

### Delta syntax

```
#7 "Add refresh flow, then implement it"     ← commit number + user message (one line per commit with a message)
+ k43 Refresh endpoint  ^k3f  @src/auth/refresh.ts
~ k41  title="Refresh must be silent and retry once"  kind=rule
- k39
+ k43.h1 -- k40
- k45.h1 -- k52.h1
ok k47 k48                                    ← the user accepted these proposals unchanged
ok k47.h1 -- k40
! rejected k49                                ← notices
```

| Op | Meaning |
|---|---|
| `+` | Add a concept, or a connection (`+ a -- b`) |
| `~` | Modify a concept, with only the fields that changed: `title note kind parent ordered refs hooks`. Strings are JSON (`"..."`), `null` clears a field, and hooks are written `{"h1":"api"}` |
| `-` | Remove a concept by id, or a connection by its endpoints |
| `ok` | Proposals the user accepted without changes. If the user edited a proposal before accepting it, it arrives as a full `+` instead |
| `!` | A notice from the host, such as a rejected proposal |
| `>` | A chat message from the user; each line of a multi-line message gets its own `> ` |

When several commits are merged and none has a message, the sync starts with `#5..7`. A connection whose endpoints changed is written as a `-` plus a `+`. Reparenting is `~ id  parent=…`: the planned `mv` op was folded into `~`.

**Writing (`mindover_edit`)** uses the same lines.

- New concepts take a placeholder instead of an id (`+ $a Session store  ^k3f  <api`). The placeholder can be used anywhere in the same edit (`+ $a.h1 -- k40`, `^$a`).
- New hooks are numbered `h1`, `h2`… in the order written, or given an id explicitly (`<h3 api`).
- **Connections must name a hook on both ends** (`+ $a.h1 -- $b.h1`). A bare concept end is rejected with an explanation. The agent can't add hooks to the user's concepts, so it connects to their existing hooks, or asks the user to add one.
- The edit is all-or-nothing. Every line is validated (unknown ids, missing hooks, duplicate connections, …) before anything changes, and errors come back per line.
- The result maps placeholders to ids: `ok $a=k43 $b=k44`.

### Token rules

1. **Send nothing when nothing changed.** "Up to date" is a single line.
2. **Send deltas, not snapshots.** If the merged delta since the agent's cursor is larger than a scoped snapshot, the host sends the snapshot instead.
3. **Never send layout.**
4. **Scope queries.** Queries by id or search come with a depth limit, so the agent never has to pull the whole map.
5. **Truncate notes.** The full text is available on demand.
6. **Keep the MCP tool surface small.** Use about three tools with terse descriptions, because tool definitions cost tokens on every turn.
7. **Measure.** Before freezing the format, compare JSON and the outline on sample maps of 20, 100 and 500 concepts with a real tokenizer.

---

## 6. Commit workflow: "Vibe"

```
 user edits ──► working draft ──[Vibe]──► commit #N ──► agent syncs ──► cursor = N
                (status=draft)            (log/N.json)
```

1. **Draft.** User edits change the working state right away (and it is persisted, so nothing is lost), but they are marked `draft`. The UI shows a pending-changes badge with a count.
2. **Commit.** Pressing **Vibe**:
   - computes the *semantic* diff between the last commit and the draft (layout is ignored),
   - folds redundant ops (add then remove = nothing; several modifications to one field = the final value),
   - writes `log/NNNN.json`,
   - bumps the head and marks the drafts `committed`.
3. **Agent cursor.** `state.json` records the last commit the agent acknowledged. `mindover_sync` returns everything after the cursor merged into **one** delta and then advances the cursor.

As built:
- The UI pushes every edit to the host as it happens, and the host saves it to `map.json`.
- The pending badge counts the semantic ops between the committed snapshot and the user's working state.
- Pending proposals, and connections that touch them, are left out of a commit.
- The panel shows whether the agent has synced the latest commit.

**No commit message.** The panel has no message field: instructions such as "implement the refresh flow now" go through the chat, which reaches the agent the same way (and wakes it). A commit is purely the map delta. The store and the delta syntax still accept a message (`#7 "…"`) for other clients, but the canvas never sends one.

---

## 7. Agent integration

### The constraint

MCP is **pull-based**. Mindover cannot push into the agent's context; the agent only acts when the user prompts it. The integration is therefore layered so that the agent reliably pulls at the right moment and pays nothing when there is nothing new.

### Layer 1: instructions snippet (any agent)

For agents other than Claude Code, a short block in `AGENTS.md` (or `CLAUDE.md`) helps; the host does not write it, since the MCP server instructions already carry the same rules:

> This project uses Mindover for its concept map. At the start of each task call `mindover_sync`. Use `mindover_query` for details on specific concepts. When asked to map code, write concepts with `mindover_edit`. Do not read `.mindover/` directly.

### Layer 2: MCP tools

| Tool | Input | Returns |
|---|---|---|
| `mindover_sync` | none | The merged delta, messages and notices since the cursor, or `up to date (#N)`. Advances the cursor. |
| `mindover_query` | `ids?`, `search?`, `depth?`, `full?` | An outline (§5) of the committed map plus the agent's pending proposals. With no arguments, the whole map. With `ids`, those concepts and their children down to `depth` (default 1). With `search`, matching concepts (title, note, kind, refs, hook labels). |
| `mindover_edit` | `ops` (delta syntax), `message?` | Applies the ops as **proposals** and returns the assigned ids |
| `mindover_reply` | `text` | Sends a message to the user, shown in the canvas chat. The agent uses it to answer and to report progress, since the user watches the canvas rather than the terminal |
| `mindover_wait` | `timeout?` (seconds, default 300) | Blocks until there is something unseen (a commit or a user message), then returns it like `mindover_sync`; otherwise `nothing new (#N)`. For agents that the host can't wake (see Layer 3) |

The grammar is sent once, as the MCP server's `instructions`, so each tool description stays one line. Five tools stretch token rule 6 a little; `reply` and `wait` earn their place by making the link two-way.

The map may also be exposed as an MCP resource (`mindover://map`) for clients that support resources. Subscriptions / `resources/updated` notifications are supported but **not relied on**, because client support varies.

### Layer 3: Claude Code hooks (live link)

Four project hooks in `.claude/settings.json` make Claude Code feel live, with no extra flags. The project setup (§2, Projects) writes them. Each runs `node "<mindover>/bin/mindover.js" <command>` with an absolute path:

| Hook | Command | What it does |
|---|---|---|
| `UserPromptSubmit` | `pending` | Adds unseen commits and messages to the user's prompt. Prints nothing when there is nothing new, so it costs **zero tokens** |
| `SessionStart`, `Stop` | `watch`, with `"asyncRewake": true` and a long `timeout` | Runs in the background and long-polls `/api/wait`. When the user commits or sends a chat message, it writes the delta to stderr and exits 2, and Claude Code **wakes the idle session** with it as a system reminder. `Stop` re-arms it after every turn, and a newer watcher of the same session replaces the older one |
| `PermissionRequest` | `permission` | When the canvas is open, shows the tool call as a card with Allow / Deny / Ask in terminal, and returns the decision. With no canvas, or after 90s, or on "Ask in terminal", it prints nothing and Claude Code shows its usual dialog |

- **Push on commit.** The full delta goes straight into the session, so **Vibe** really proceeds. While a watcher is armed, the panel says "Connected to Claude".
- **One cursor.** `pending`, `watch`, `mindover_sync` and `mindover_wait` all go through `takeUnseen()`, so each commit and each message is delivered exactly once, whichever path gets there first.
- **Why not channels.** Claude Code channels (an MCP server pushing `notifications/claude/channel`) do the same more directly. But during the research preview a custom channel needs `--dangerously-load-development-channels` and a warning dialog, which is too much to ask of users. Hooks only need the usual workspace trust.
- **Requirements.** A Claude Code version with `asyncRewake` hooks. Other agents can use `mindover_wait` in a loop to get the same effect.
- **Trade-off.** While a permission card is open on the canvas, the terminal dialog waits for it (90s at most).

### Agent writes: proposals

- Concepts and connections created through `mindover_edit` get `origin=agent` and `status=proposed`.
- **Hooks are mandatory.** The instructions tell the agent to give each concept one hook per thing it connects to, labelled with the role of that link, and to connect hook to hook only. `mindover_edit` enforces it.
- **New requests get a new concept map.** When the user asks the agent to create something in Mindover, the instructions tell it to always start a brand-new concept map (a root concept) named with a short, specific title and a one-line note, and to build the graph inside it in the same edit. It only adds to an existing map when the user explicitly asks to extend that one. This keeps every agent-built graph in a fresh workspace the user can accept, rename or reject as a whole.
- **The agent can only change or remove its own pending proposals.** Edits to the user's concepts are refused, with an explanation. Proposing changes to user concepts is future work (§9).
- The canvas shows them distinctly (outlined or translucent) and lets the user accept or reject them individually or in bulk.
- Accepted proposals become part of the user's next commit. Rejected ones are discarded.
- **Mapping existing code:** the agent explores the codebase with its own tools and writes concepts with anchors. Mindover does not parse code in v1.
- New proposals still need a layout. The host lays them out **per root**. Within a root, the new nodes are layered by their links to each other (connections and nesting): each connected group runs left→right from its first node in breadth-first columns, and the groups stack downwards. The block goes to the right of the root's existing nodes, or is centred on the origin in an empty root, which is where a freshly opened canvas looks. Each new hook is turned towards the concept it connects to. The user can rearrange everything freely.
- **Rejecting** removes the proposal and its connections. Deleting a proposal with the Delete key also rejects it. The agent gets `! rejected <id>` on its next sync.
- **Accepting** turns the proposal into a user draft (`status: draft`; `origin` stays `agent`). A proposed connection is accepted once neither end is still a proposal. Accepted proposals reach the agent in the next commit, as `ok` if they are unchanged.

### Action graph

The commit row has an **action hook** on its top edge. Connecting a concept's hook to it (dragging either way; a drop on a card's body gets a new hook named `action`) links that concept to the commit row. Each concept map has at most one link. While a concept is linked:

- The commit row shows a 3-row **action context** field above the button.
- **Vibe becomes Action**, a bright green button with a play icon in place of the pending-changes badge. Committing needs the link cut first: cut it with the scissors, like any connection.

Pressing Action runs the linked network through the agent, without a commit.

- **State.** The link (`actionLink: { node, hook }`) and the context (`actionContext`) are UI state of the map. They live in the root's layout entry, so they sync and persist like layout and never reach the agent's view of the map. The host skips layout entries without a position where it expects positions: the legacy-root migration and proposal layout. A link whose hook disappears is dropped. A hook created for the link is removed again when it ends up holding nothing.
- **What is sent.** The UI flushes its edits and sends `runAction { root, node, hook, context }`. The host (`server/actionGraph.js`) walks the connections breadth-first from the linked concept and collects every concept it can reach. Unaccepted proposals are left out. Drafts are included, because Action runs what the user sees.
- **The hierarchy.** Connections are undirected, so a node's `depth` is its distance from the master. The linked concept is depth 1. `order` lists the levels deepest first.
- **The JSON** (one line): `{ master: {id: "action", map, context}, nodes: [{id,title,note,kind,refs,depth,leaf,done?,outputs?}], connections: [{a,b,label}], order: [[…deepest], …, [depth 1]] }`. The master's edge to the linked concept is `{ a: "action", b: <id>, label: <hook name> }`.
- **Done nodes aren't re-run.** A concept whose attached outputs (see *Asset previews*) came from the prompt it has now, meaning the same title and note, is sent with `done: true` and `outputs: [paths]`. The agent uses those files as the node's result and doesn't execute it again. Editing its title or note (beyond whitespace at the ends) makes it run again on the next Action. Attaching new outputs makes it done again. The run's chat line counts the nodes kept from earlier output. The card shows the state as a green dot (`PALETTE.green`) left of its expand button. Its tooltip reads: "This node won't regenerate its content unless its prompt is changed." The dot follows edits live. The canvas and the host compute the same test from the same fingerprint (`shared/promptKey.js`).
- **Delivery.** Runs queue in `meta.pendingActions` and count as unseen, so they wake a listening agent like a chat message. They arrive as a delta line `run <json>`, after the `>` lines. The chat gets a system line for the run and another once it is delivered.
- **Execution** is taught by the `mindover-action` skill, `server/skills/mindover-action/SKILL.md`. Project setup copies it to `.claude/skills/`. The action context is the master prompt and the puller of the graph. The agent works from the leaves, level by level, in towards it, and executes each concept's text as an action. Outputs flow along connections towards the master, which is fulfilled last. The agent reports through `mindover_reply`. It then attaches the files each node produced with `mindover_assets` (below).

### Asset previews

A concept that produced files can show them in its card: plain text, images (png, jpg, gif, webp, svg, bmp) and `.glb` meshes. The canvas never discovers files on its own; the agent reports them.

- **Reporting.** `mindover_assets { nodes: [{ id, paths }] }`, with paths relative to the project root. Each listed concept's list is replaced, and `[]` clears it. Ids are checked against the working map, drafts included, because action graphs carry draft ids. Concept maps (roots) have no card, so they are refused. Previews belong to action runs only, never to vibe work (commits, chat): the host accepts only nodes of an action graph already delivered to the agent (`meta.actionNodes`, filled when a `run` line is synced). Reporting a node uses that up, so it can't be attached again until the next run delivers it. `server/assets.js` checks each path: it must stay inside the project, outside `.mindover/` and every other dot-folder, and be an existing file of a previewable type (also through symlinks). Valid entries apply even when others fail, and the tool lists each result.
- **State.** Each concept's layout entry gets `assets: [{ path, type, v }]`, where `type` is text, image or mesh and `v` is the file's mtime, used for cache-busting. It also gets `assetsPrompt`, the fingerprint of the concept's title and note when the outputs were attached, which decides whether the concept is done.
- **Clearing.** An "×" in each preview's top-right corner removes the shown file from the card. It also clears `assetsPrompt`: an output was discarded, so the concept is no longer done and runs again on the next Action. The change travels as an ordinary layout op, so the host stops serving that file at once. The file itself is never deleted. A broken preview shows the same button. Assets are UI state: they sync and persist like layout, never reach the agent's view of the map, and go away with the concept. A pasted copy doesn't inherit them.
- **Serving.** `GET /asset/<path>` serves only paths currently registered on the map: an allowlist, so the rest of the project and `.mindover/host.json` are unreachable. Text is always served as `text/plain`, everything is `nosniff`, and a sandboxing CSP keeps an SVG opened directly from running script.
- **The widget** (`src/nodes/AssetPreview.js`) sits under the card's body. It shows a 4:3 view at the card's width, or 200px tall in an expanded card, and a caption with the file name. Several files get tabs, and only the shown one loads. Text shows its first 4,000 characters, monospace on the grey palette background. Images are fit inside the view.
- **Meshes** (`src/preview/MeshPreview.js`) show the model on a grey background (`PALETTE.grey`) with a dark grid (`PALETTE.darkGrey`) under it, centred and framed to its bounding sphere. A left drag orbits it (OrbitControls, rotate only). The wheel and the middle/right buttons are handed to the canvas, so panning and zooming still work over a preview.
- **One WebGL context.** Mesh previews borrow the canvas's own renderer (`src/preview/PreviewRenderer.js`) instead of opening contexts of their own. A preview asks for a frame on load, rotate, resize or when shown again. Once per frame, waiting previews are rendered into a shared sRGB render target, read back and painted into each card's 2D canvas, at most four per frame. The previews stay ordinary DOM in their cards, so they stack, zoom and hide with them, and draw nothing while idle.

---

## 8. Canvas UI

The UI builds on the existing base:

- `src/scene.js`: three.js renderer and orthographic camera, with world units equal to CSS pixels at zoom 1
- `src/controls.js`: pan (middle drag) and zoom around the cursor (wheel, or right drag along either axis: up or right zooms in, down or left zooms out). The left button belongs to the ToolManager (selection, node dragging)
- `src/grid.js`: infinite adaptive grid of dashed lines, all one colour and weight (no major/minor distinction). Spacing is `GRID.size` (default 50) at 100% zoom and halves or doubles with zoom, so lines always fall on multiples of it and stay within ~0.7–1.4× of it on screen; thickness and dashes are constant on screen, and dashes are centred on crossings
- `src/defs.js`: shared visual definitions to tweak the look, starting with the grid (`GRID.size`, `color`, `thickness`, `dash`, `gap`), `CONNECTION.thickness` (connection line width, 4px), the named colour `PALETTE` (four greys, then 14 hues as dark/bright pairs, from maroon/red to wine/rose), and `COLORS`, the colour of every UI element by role (`background`, `node`, `nodeText`, `panel`, `accent`, `proposal`, …). Roles should reference `PALETTE` entries; the ones still written as raw hex predate the palette. `src/theme.js` publishes `COLORS` as CSS variables on `:root` (`nodeBorder` → `--node-border`), and `style.css` uses only those variables, so the whole look is retuned from `defs.js`. **Icons** are hand-drawn 32×32 PNGs in `/icons` (solid white, chunky, on transparent), registered in `src/ui/icons.js` and shown at native size: `newIcon` (the user's; tool button and New Mind Map), `chatIcon` (chat toggle), `expandIcon` / `collapseIcon`, `folderIcon`, plus 16×16 `expandSmallIcon` / `collapseSmallIcon` (the card's expand button, where 32px was too big) and `folderSmallIcon` (the project button). The generated ones are ASCII pixel art in `tools/draw-icons.mjs` (`node tools/draw-icons.mjs` rewrites them, via the tiny PNG writer in `tools/png.mjs`). New icons are drawn the same way.

**Pixel-perfect rendering.** Every UI pixel lands on whole physical pixels, with no resampling:
- **Display scale** (`src/display.js`): the UI draws at the nearest whole multiple of the screen's `devicePixelRatio` (at least 1×; 125% Windows scaling draws at 1×, 150–200% at 2×), via a CSS `zoom` on `<html>`; the WebGL canvas renders at the same ratio. Pointer coordinates are converted with `visualScale()`.
- **Zoom steps** (`src/controls.js`): 25%, 50%, 100%, 200%, 300%, 400%. A wheel notch (or 40px of right-drag, horizontal and vertical movement combined) moves one step, anchored under the cursor.
- **Pan snapping** (`src/scene.js`): each frame renders with the camera nudged by less than a pixel so world pixels land on screen pixels; the logical camera keeps its exact position. Node positions are whole world units.
- **Text** is the one exception: it is antialiased normally, for readability. The UI font is Inter (bundled, `@fontsource/inter`, OFL; plain and legible at small sizes), with the system monospace for code-like text (refs, command previews).
- **Whole-pixel boxes**: line heights are whole pixels (`* { line-height: round(…) }`, spans inherit); boxes sized by their text (buttons, labels, pills, badges, bubbles) are rounded up to whole-pixel widths by `src/pixelSnap.js` (it fires `pixelsnap` so hooks re-lay out); centring never uses `translate(-50%)`; centred children have the same parity as their container (e.g. 10px hook dots in 20px pills).
- **Scrollbars** are flat and square (`::-webkit-scrollbar`).

Verified in headless Chrome at forced 100%, 125% and 150% scaling: shapes, lines and the grid contain only palette colours at 50%, 100% and 200% zoom.

 **Dry pixels**: nothing graphical is antialiased (text excepted, see below). Rounded shapes are `clip-path` polygons whose corners are pixel staircases (`src/pixel.js`, published as `--px-r<N>`, `--px-ring-<N>-<W>` and the chat bubble shapes), and state rings are stepped rings rather than `box-shadow`s. Elements with children or hit areas outside their box (cards, hook pills, dots, the chat button) take their fill from a clipped `::before` layer instead of clipping themselves. There are no blurred shadows or fades. SVG renders with `shape-rendering: crispEdges`, images are `pixelated`, the grid shader uses hard coverage, and WebGL antialiasing is off. **The UI has no borders**: shapes are told apart by fill alone (dark elements are `PALETTE.black`), hover and focus change the fill, and only meaningful states use outlines or rings (selection, proposals). The canvas background is `PALETTE.blue`

**Project button** (`src/ui/ProjectButton.js`): the first row of the sidebar shows the open project's folder name. It opens a panel beside the sidebar with a path field and Open, **Browse…** (the host's folder dialog), and the recent projects as rows like the concept maps (the open one green). Opening reloads the page into the new project. At the bottom of the panel, **Start Claude** (a terminal icon) launches Claude Code in the project (§2); it shows "Starting…" until the host answers, and an error briefly if the terminal couldn't be opened. With no project open, the panel opens by itself and can't be dismissed, and New Mind Map is disabled. The remembered open concept map is kept per project (`mindover.activeRoot.<projectId>`).

Planned interactions:

- create, edit, move and delete concepts
- nest concepts by dragging into a parent, and collapse or expand groups
- create connections by dragging from a hook to another node or hook (done, see below)
- ordered lists
- a **Vibe** button with a pending-changes badge
- a proposals panel with accept/reject
- broken-anchor indicators, and click-to-copy for anchors

Open UI decisions are listed in §10: how to render text, and how much auto-layout to provide.

### Interaction architecture

| Module | Role |
|---|---|
| `MindMapManager` (`src/MindMapManager.js`) | The app's central owner of map state in the UI. It creates and removes nodes and connections (`connect` / `disconnect`), allocates base36 ids (never reused), answers hit tests (`nodeAt`) and manages draw order. It also creates and accepts diffs (below), and `update()` redraws connections every frame. Graph auto-layout will be supervised from here. |
| `nodeLayer` (`src/nodeLayer.js`) | The HTML overlay that holds node elements, stacked above the WebGL canvas. Children are laid out in world units, and one CSS transform per frame follows the camera. |
| `connectionLayer` (`src/connectionLayer.js`) | An SVG inside the node layer, beneath the nodes. It draws each connection as a cubic curve leaving each end along its outward direction. Strokes don't scale with zoom. |
| `HookSet` (`src/nodes/HookSet.js`) | One per node. It holds the main hook and the labelled hooks, draws the pills and each side's new-connection hook, lays them out clockwise, handles sliding hooks around the edges, and computes connection anchors. |
| `BaseNode` (`src/nodes/BaseNode.js`) | The common node interface: a DOM element in the node layer, AABB hit testing, dragging (`beginDrag` / `dragTo` / `endDrag`) and serialization. Position is the node's **top-left corner** (world Y up), so content grows downwards; a `ResizeObserver` keeps `width`/`height` in sync. `serialize()` returns semantic fields only, and `serializeLayout()` returns `{ x, y }`, which keeps the semantics/layout split from §3. |
| `ConceptNode` (`src/nodes/ConceptNode.js`) | `extends BaseNode`. It carries the §3 concept fields and is drawn as a card with a **name row** (`title`, wraps onto several lines) above a **body** (`note`, the free text that guides the agent). It has two view modes, collapsed and expanded (below), and provides the translucent ghost element that tools use. |
| `ToolManager` (`src/tools/ToolManager.js`) | Owns the active tool (`activeTool`, one of `ToolManager.Tools`). Pointer events only record input state. `update()` runs every frame and dispatches to a per-tool function (`updateNewConceptNode`, …). With no tool active, `updateDefault` handles node dragging, double-click to expand, and collapsing the expanded node on a press elsewhere. |
| `HostClient` (`src/net/HostClient.js`) | Syncs the map with the host. On connect it loads the host's state and takes a block of ids (a **lease**: 64 at a time, refilled when low, with the unused tail returned on disconnect). Every 150ms it diffs the map against the last agreed state and sends local edits as ops, so the rest of the UI never has to report edits. Remote ops (agent proposals, other tabs, status changes after a commit) are applied with `MindMapManager.applyRemote`. Without a host (no connection, or no `init` within 3s, e.g. under plain `vite`) it stays offline and the map is local. |
| `CommitPanel` (`src/ui/CommitPanel.js`) | The bottom panel. **Vibe** has a pending-changes badge and is enabled only when there are changes (messages go through `ChatPanel`). A status line shows the host and the agent: "Connected to Claude" when a watcher hook is armed (a commit wakes it), otherwise "#3 ready · prompt your agent" or "Agent is up to date". A proposals row shows the agent's message with **Accept all** and **Reject all**. |
| `ChatPanel` (`src/ui/ChatPanel.js`) | The conversation with the agent, docked on the right behind a toggle with an unread badge. It shows user messages (Enter sends, Shift+Enter adds a newline), agent replies from `mindover_reply`, and system lines such as "Agent received #3 (woken)". Permission cards (tool, summary, input preview, Allow / Deny / Ask in terminal) open the panel by themselves. The history is kept in `.mindover/chat.json` (last 500 messages). |
| `Sidebar` (`src/ui/Sidebar.js`) | The left column listing root concepts, each as a plain filled button like **Vibe**: the open one in `PALETTE.rose`, the others each in their own dark hue from `MAP_COLORS` in `src/defs.js`, handed out in list order. **New Mind Map** (`PALETTE.jungle`) creates a root and names it in place. Clicking a row opens that root's canvas, and double-clicking renames it. An agent-proposed root shows **Accept** / **Reject**, which act on everything inside it. A badge counts proposals waiting inside a root. The open root is remembered per browser. **Each session starts on a fresh untitled concept map**: when the host starts, it creates one (or reuses an untitled map that is still empty from an earlier session, so they don't pile up), sends it as `session: { id, root }` in `init`, and the sidebar opens it, so the user can add nodes straight away. Reloading the page within the same session keeps the map the user was on. Without a host, the sidebar creates a map itself, and also if the last root is removed. `MindMapManager` holds `activeRoot` and hides nodes of other roots (they stay loaded and synced). Each root keeps its own camera position and zoom. |
| `ToolPalette` (`src/ui/ToolPalette.js`) | Tool buttons floating on their own at the top left of the canvas (no panel behind them). A button toggles its tool, and the active tool's button stays highlighted. |

**Tool rules**

- Clicking a palette button *arms* a tool. It does not act immediately.
- A **click** is a left press and release that travels less than 4px. Left-drag still pans while a tool is armed, so only a clean click triggers the tool.
- One-shot tools disengage on their own after acting. Escape or a second click on the same button also cancels the armed tool.
- With no tool active, a left press on a node selects it (see Selection below) and drags the selection, bringing it to the front. A left press on empty canvas starts a rectangle selection. The middle button pans and the right button zooms (`src/controls.js`), so the two never compete for the left button.

**New Concept tool:** a translucent ghost node follows the cursor and is hidden when the cursor leaves the canvas. A click drops a concept centred exactly where the ghost was, the tool disengages, and the new concept opens expanded with the name row focused.

**Concept view modes**

| | Collapsed | Expanded |
|---|---|---|
| Size | 220px wide, height fits the content | `expandedSize` (default 320×260, minimum 200×120) |
| Name | Full, wrapped | Full, wrapped, editable |
| Body | A preview of up to 4 lines, faded when clipped; hidden when empty | Editable; fills the rest of the card and scrolls |
| Pointer | Fields ignore the pointer, so pressing anywhere on the card drags it | Fields take the pointer; pressing the card's padding still drags it |
| Controls | Expand button (top right) | Collapse button (top right) and resize corner (bottom right) |

- **Look:** cards and hook pills share one style: `COLORS.node`/`hook` (black), no border, grey text. A selected or expanded card gets a 4px ring in `COLORS.selection` (white), drawn inside the card so its size never changes; a dragged hook gets the same ring at 2px, scaled to the pill. Agent proposals add a dashed amber outline.
- **Create** with the New concept tool, or by double-clicking empty canvas (the card is centred on the cursor).
- **Expand** with double-click or the expand button. New concepts start expanded. Only one concept is expanded at a time: expanding another collapses the previous one (`MindMapManager.expandedNode`).
- **Collapse** with the collapse button, Escape, or a press anywhere outside the expanded card. Leading and trailing whitespace in the text is trimmed then.
- **Resize** by dragging the bottom-right corner. Screen movement is divided by the camera zoom, so the corner tracks the cursor at any zoom. The size is kept per node as layout (`serializeLayout().expandedSize`) and never diffed.
- Enter in the name row moves to the body. The name stays one logical line (pasted newlines become spaces) and only wraps visually. The body accepts newlines.
- Text is written to the node's fields as it is typed, so `createDiff()` always reflects it. The name maps to `title`, the body to `note`.

**Workspaces**

- The canvas shows one root at a time (§3, root concepts). Switching roots collapses and deselects, and restores that root's camera (a new root starts centred at 100%).
- The New Concept tool, paste and duplicate nest new nodes under the open root.
- Roots aren't deletable from the UI yet.

**Selection, clipboard and deletion**

- **Several nodes can be selected** (`MindMapManager.selection`). Pressing a node selects just it, unless it is already selected; **Shift**-press adds it, **Ctrl**-press (⌘) removes it. Dragging a selected node moves the whole selection.
- **Rectangle selection:** left-drag on empty canvas draws a 2px white rectangle (`.selection-rect`, a square pixel ring) and selects every node it touches, live. Shift adds them to the selection it started from, Ctrl removes them; Escape restores the selection it started from. A click on empty canvas (no drag) clears the selection, unless Shift or Ctrl is held.
- Expanding a node selects just it; pasted or duplicated nodes become the selection.
- **Ctrl+C** (⌘C) copies the selected nodes into an in-app clipboard. The copy is a snapshot (`MindMapManager.copyNode` → `{data, layout}`), so later edits to the source don't change it.
- **Ctrl+V** pastes them as new nodes, keeping their layout relative to each other, with the group centred on the cursor when the cursor is over the canvas. Otherwise it is offset 24px down and right from the source, cascading with each further paste.
- **Ctrl+D** duplicates the selected nodes 24px down and right without touching the clipboard. The browser's bookmark shortcut is suppressed.
- **Delete**, **Backspace** or **⌘Backspace** removes the selected nodes together with their connections. It does nothing while a connection or node drag is in progress.
- A copy gets a fresh id, `origin: user` and `status: draft`. It keeps its fields, hooks (with the same per-node hook ids), hook sides and expanded size, but not its connections, which belong to the map.
- While a text field or a hook label is being edited, these shortcuts (including Delete and Backspace) keep their native text behaviour.

**Hooks and connections**

- **New-connection hooks:** hovering a node (or expanding it) shows an empty **+** pill with a dot at the end of each side's group, styled like a hook. It is drag only: it never holds a connection itself, and dragging it to or from another node creates real hooks (see *Connect*). While any connection is dragged, every node shows its new-connection hooks as drop targets. Hooks are only ever created by connecting.
- **Rename:** double-click a hook (anywhere on the pill except the dot); Enter or Escape finishes. Both ends of a connection share one name: renaming a hook renames the hooks directly connected to it. A name left blank becomes `connection` (what the agent sees), and a hook named `connection` shows as just its dot in a 20px pill (double-click the dot to rename it); editing it starts from an empty field.
- **Hook look:** a **horizontal** pill with fully rounded ends and a dot at one end; labels are never rotated. Every pill floats 3px outside the edge. On the left and right the dot is outermost. On the top and bottom the pill sits above/below the edge, with the dot on the right of the label on both; connections leave the dot upwards/downwards.
- **Layout:** hooks are kept in **clockwise order** (top: left→right, right: top→bottom, bottom: right→left, left: bottom→top), but every side reads the same way on screen: a **compact group with fixed spacing**, **centred along the side** and laid out left→right or top→bottom, with the new-connection hook at the end. A side with no hooks shows only its new-connection hook, centred on that side. Resizing or expanding a node re-centres the groups but never spreads their hooks. Left/right hooks are one 28px slot apart; top/bottom pills are packed by their measured widths, 8px apart. The node grows (`min-height` / `min-width`, re-measured as labels are typed) so the groups always fit.
- **Reposition:** drag a pill (not its dot). The hook follows the nearest edge and is placed before the first of that side's other hooks whose centre lies further along, and the others re-space around it. Only the hook's side and its place in the order change.
- **Connect:** drag from a hook's **dot**, or from anywhere on a new-connection hook, and release over another node's hook, its new-connection hook, or its body (which counts as its new-connection hook on the side facing the source). A new-connection end gets a brand new hook next to it, and the new-connection hook is free again. Names follow the source: hook → hook renames the target after the source; new → hook names the new source hook after the target; hook → new names the new target hook after the source; new → new creates both hooks empty. A new target hook is opened for renaming (Enter keeps the name), which renames both ends. Hooks are mandatory (§3). A dashed preview follows the cursor and snaps to the target, which is highlighted. Escape cancels. Releasing on empty canvas, on the same node, or on a pair that is already connected does nothing.
- **Disconnect:** hovering a connection shows red scissors (`icons/scissorsIcon.png`, `COLORS.cut`) at the pointer in place of the cursor; the line has a 14px invisible hit area. Clicking anywhere on it removes the connection, and each of its two hooks that is left with no connections is deleted.
- **Anchors:** a connection leaves each hook from its dot. (Only unmigrated legacy body connections meet the card border, where the line towards the other end crosses it.)
- Hook labels are semantic (part of the node's `hooks` field). Hook sides and order are layout (`serializeLayout().hookSides`). Connections are their own diff entries (`type: 'connection'`).

**Agent proposals** are drawn with a dashed amber outline and an "Agent proposal · Accept · Reject" bar on the card. Inside a concept map the agent proposed as a whole, the cards drop that bar: the map is accepted or rejected, with everything in it, from its sidebar row. Proposed connections are dashed amber. When `kind` or `refs` are set, a concept shows them on a small meta line (the UI can't edit those fields yet).

**Rendering:** the grid renders in WebGL. Nodes are HTML cards in the node overlay (§10.2), and connections are SVG in the same overlay. The overlay has `pointer-events: none`, so all canvas input still reaches the canvas and `ToolManager`. Only controls opt back in: the fields of an expanded card, hooks (including the new-connection hooks) and the expand buttons. Draw order is `z-index`: connections at the bottom, then nodes, with the ghost always on top.

**Diffs in memory (pre-M2):** `MindMapManager` keeps the last committed semantic snapshot.

- `createDiff()` returns sorted ops: `{op:'+', id, fields}`, `{op:'~', id, fields}` (changed fields only, where `null` means the field was cleared) and `{op:'-', id}`.
- `commit()` freezes the current state as the snapshot.
- `acceptDiff(ops)` applies ops from elsewhere, such as agent proposals later on. A `+` op may carry a `layout`.
- Layout and `status` are never diffed, so moving a node produces no op. These op objects map directly onto the text delta syntax in §5.

---

## 9. Roadmap

| Milestone | Scope |
|---|---|
| **M1: Nodes** | Concept nodes with titles on the canvas: create, move, edit, select. The in-memory data model is split into semantics and layout. *Done:* tool palette, New Concept tool, node dragging, in-memory diffs, editable name and body text, expanded/collapsed views with resizing, single selection, copy/paste/duplicate, deletion. *Pending:* multi-selection. |
| **M2: Host and persistence** | Host process, `.mindover/` files, UI↔host WebSocket, the commit/delta engine and the Vibe button. *Done.* *Pending:* keeping edits made while the host is down (on reconnect they are replaced by the host's state), and edit conflicts between tabs beyond last write wins per op. |
| **M3: MCP read path** | MCP server with `mindover_sync` and `mindover_query`, the outline renderer and the instructions snippet. Token measurements happen here. *Done,* except the token measurements and §5 token rule 2 (send a snapshot when it is smaller than the delta). |
| **M4: MCP write path** | `mindover_edit`, proposals in the UI, the Claude Code `UserPromptSubmit` hook and the `mindover pending` CLI. *Done*, plus the live link: the `watch` and `permission` hooks, `mindover_reply`, `mindover_wait` and the chat panel. *Done:* the host installs the MCP server and hooks into any project it opens, and switches projects from the canvas. *Pending:* proposed changes to user concepts (e.g. the agent adding `@refs` after implementing), editing `kind` and `refs` in the UI. |
| **M5: Structure** | Connections, nesting and lists in the UI, plus broken-anchor detection. *Done:* hooks (add, label, reposition) and connections (create, render, diff). *Done:* root concepts as workspaces (sidebar, one canvas per root). *Done:* cutting connections (which deletes hooks left unconnected). *Pending:* deleting roots, nesting below the root level in the UI, lists, anchors. |

---

## 10. Open questions

1. **Runtime packaging:** an `npx mindover` daemon with a browser UI, or a Tauri/Electron desktop app. *For now:* a Node host with a browser UI (§2), run from this repo.
2. ~~**Text rendering on the canvas.**~~ **Decided:** an HTML overlay (`src/nodeLayer.js`). Native text editing, wrapping and accessibility outweigh the cost of syncing one CSS transform to the camera. Revisit SDF text in WebGL (troika-three-text) only if maps of several hundred nodes turn out to be slow.
3. **Several agent sessions:** do they share one cursor, or does each have its own? Session identity over MCP is weak. *For now:* one shared cursor. Each Claude Code session (by hook `session_id`) has at most one watcher. When something arrives, every listening session wakes, but only the first takes the delta; the others go back to waiting.
4. **Concurrent edits:** if the user edits a concept while the agent proposes a change to it, what wins? The default proposal is that user drafts win and the conflicting proposal is flagged.
5. **Anchor validation:** whether to verify symbols (not just paths) with tree-sitter later.
6. **Scope:** whether one map can span several repos or a monorepo with several packages.
7. **Format freeze:** finalize the outline and delta grammar after the token measurements in M3.
