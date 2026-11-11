---
name: mindover-action
description: Execute a Mindover action graph. Use whenever Mindover delivers a `run <json>` line (from mindover_sync, mindover_wait or a Mindover hook). It means the user pressed Action in the canvas, and the JSON is the network of concepts they connected to the action hook, to be run as a hierarchical execution graph pulled by their action context.
---

# Running a Mindover action graph

In the Mindover canvas, the user connected concepts to the **action hook** at the top of the commit row and wrote an **action context** there. Then they pressed **Action**, and Mindover sent you a line:

```
run <json>
```

Your job is to **carry out** that network as a plan of actions. Do not just describe it.

## The JSON

```json
{
  "master": { "id": "action", "map": "Signup", "context": "Ship the signup flow using the existing auth module." },
  "nodes": [
    { "id": "b2", "title": "Validate input", "note": "…", "depth": 1, "leaf": false },
    { "id": "a1", "title": "Write the form", "note": "…", "kind": "ui", "refs": ["src/Signup.tsx"], "depth": 2, "leaf": true }
  ],
  "connections": [ { "a": "action", "b": "b2", "label": "valid data" }, { "a": "a1", "b": "b2", "label": "fields" } ],
  "order": [["a1"], ["b2"]]
}
```

- **master**: the commit row. It is the **master prompt** and the **puller** of the graph.
  - `context` is what the user wants the whole graph to achieve. It frames every node's goal, scope and constraints.
  - `map` is the name of the concept map the graph comes from.
  - Its id, `"action"`, appears in `connections` where the graph hangs off it.
  - If `context` is empty, the goal is the graph's own text, read as a whole.
- **nodes**: the connected concepts. Agent proposals the user hasn't accepted are left out. Fields:
  - `title` and `note` are the action to perform.
  - `kind` and `refs` (code paths, `path#symbol`) are optional hints.
  - `depth` is the number of hops from the master: 1 is the concept connected to the action hook.
  - `leaf` is true when no neighbour lies deeper than the node.
  - `done: true` with `outputs: [paths]` marks a node that already produced those files from the prompt it has now. **Do not execute it again.** Its `outputs` are its result: read them and pass them along its connections like any other node's output. A node runs again only once the user edits its title or note; Mindover then sends it without `done`.
- **connections**: undirected links between concepts, and the master. `label` names the link's role: what flows between the two ends.
- **order**: the levels to run, **deepest first**. Each inner list is one level.

## How to execute it

1. **Read the master context first.** Understand what the user ultimately wants. Every node is interpreted *in the service of the master*: when a node is vague, the master's intent decides what it means.
2. **Read the whole graph** before acting, so you see how the parts feed each other.
3. **Treat it as a hierarchical execution graph pulled by the master.** The leaves are the most specific, independent pieces of work. Each shallower node depends on the deeper nodes connected to it. Work through `order` level by level:
   - Start with the deepest level, the leaves.
   - Then go one level up, towards the master, and keep going until depth 1.
4. **Skip the nodes marked `done`.** Don't regenerate, rewrite or re-request anything for them: take their `outputs` as already produced (check the files exist; if one is missing, say so in `mindover_reply` and only then regenerate it).
5. **Execute each other node's text as an action in itself.** Its title and note say what to do. Do it for real in this project: write or change code, run commands, research, produce the artifact. Use `refs` to find the code it is about.
6. **Pass results along connections.** What a deeper node produced is input to the shallower nodes it connects to. The connection `label` tells you what is handed over. Before running a node, gather the outputs of its deeper neighbours.
7. **Peers and cycles.** Nodes on the same level, or linked in a loop, are peers. Run them in any sensible order and let each one use what the others produced. Don't loop forever: run each node once, unless the master asks for iteration.
8. **Fulfil the master last.** Combine everything the graph produced to achieve the action context, and check the result against it.
9. **Report what you produced.** While you run the graph, keep track of the files each node created or changed. When you finish, call `mindover_assets` **once** with every node from the JSON that produced files worth seeing, so the canvas can preview them inside those nodes' cards:

   ```json
   { "nodes": [ { "id": "a1", "paths": ["src/Signup.tsx", "docs/signup.md"] }, { "id": "b2", "paths": ["art/logo.png", "models/chair.glb"] } ] }
   ```

   - This is the only time to call `mindover_assets`. It accepts nodes of the action graph you were sent, not other concepts, and never work done outside a `run` (commits or chat messages).
   - Paths are relative to the project root.
   - Previews exist for plain text (code, Markdown, JSON, CSV, logs…), images (png, jpg, gif, webp, svg, bmp) and `.glb` meshes. Other files can't be previewed: don't list them.
   - Attach each file to the node whose action produced it. The master (`"action"`) has no card, so don't use it as an id.
   - Leave `done` nodes out: their previews are already attached, and listing them again isn't needed. Attaching outputs marks a node done for its current prompt, so it is skipped on the next run.
   - List the results that matter, not every intermediate or scratch file.
   - Each call replaces the listed nodes' previews, so re-running a graph and reporting again stays correct. `"paths": []` clears a node.
   - Fix and re-send any entries the tool reports as errors.
   - **Never skip this step silently.** If `mindover_assets` isn't among your tools (the session was started before Mindover was updated), say so in your final `mindover_reply`: list each node id with its files, and ask the user to restart this Claude session so the previews can be attached.

## Working with the user

- The user watches the canvas, not your terminal. Report through `mindover_reply`:
  - a short note when you start, restating the master context and the number of levels
  - a line per level as it completes
  - a final summary of what was done (the previews you attached with `mindover_assets` show the files themselves)
- Ask through `mindover_reply` before you do something destructive or irreversible (deleting data, force-pushing, external side effects), or when a node is too ambiguous to do safely even with the master's guidance.
- Don't edit the Mindover map as part of the run unless a node or the master asks for it. If you do, use `mindover_edit` (proposals) as usual.
