import { ConceptNode } from '../nodes/ConceptNode.js';
import { placeElement } from '../nodeLayer.js';

// Owns the active canvas tool. Pointer events only record input state; the
// per-frame update() reads it and dispatches to the active tool's update
// function. With no tool active, the default behaviour is selecting nodes
// (click, or drag a rectangle on empty canvas; Shift adds, Ctrl removes),
// dragging the selection, double-click to expand a node (or, on empty
// canvas, to create a concept), and hover highlighting. Dragging from a
// hook's dot (started by the hook itself) is handled here too, by
// updateConnecting. Panning and zooming are src/controls.js (middle and
// right button, wheel).

const CLICK_SLOP_PX = 4; // max pointer travel for a press/release to count as a click
const PASTE_OFFSET = 24; // world px between a copy and its source when not pasting at the cursor
const HOVER_MARGIN = 24; // world px around a node that still hover it: its floating hook pills (3px gap + 20px)

export class ToolManager {
  static Tools = {
    None: null,
    NewConceptNode: 'newConceptNode',
  };

  constructor({ element, nodeLayer, mindMap, screenToWorld }) {
    this.element = element;
    this.nodeLayer = nodeLayer;
    this.mindMap = mindMap;
    this.screenToWorld = screenToWorld;

    this.activeTool = ToolManager.Tools.None;
    this.listeners = new Set();

    // Input state, written by event handlers and consumed by update().
    // `shift` / `ctrl` are the modifiers held when the left button went down.
    this.pointer = { x: 0, y: 0, inside: false, down: false, downX: 0, downY: 0, shift: false, ctrl: false };
    this.pressed = false; // left button went down since the last update
    this.released = false; // left button went up since the last update
    this.clicked = false; // a release that qualified as a click
    this.doubleClicked = false;
    this.command = null; // 'copy' | 'paste' | 'duplicate' | 'delete', from the keyboard

    this.clipboard = null; // MindMapManager.copyNode() output per copied node
    this.pasteCount = 0; // pastes of the current clipboard, to cascade them

    this.ghost = null; // NewConceptNode preview element
    this.draggedNodes = []; // the selection, while it is being dragged
    this.hoveredNode = null;
    // Rectangle selection on empty canvas: { mode: 'replace' | 'add' | 'remove',
    // base: the selection when it started, moved }
    this.marquee = null;
    this.marqueeElement = document.createElement('div');
    this.marqueeElement.className = 'selection-rect';
    this.marqueeElement.hidden = true;
    document.body.appendChild(this.marqueeElement);
    // Connection being dragged from a hook dot:
    // { from: endpoint, x, y, released, target, targetElement }
    this.connecting = null;

    this.onPointerMove = this.onPointerMove.bind(this);
    this.onPointerDown = this.onPointerDown.bind(this);
    this.onPointerUp = this.onPointerUp.bind(this);
    this.onPointerLeave = this.onPointerLeave.bind(this);
    this.onDoubleClick = this.onDoubleClick.bind(this);
    this.onKeyDown = this.onKeyDown.bind(this);
    this.onConnectStart = this.onConnectStart.bind(this);
    this.onConnectMove = this.onConnectMove.bind(this);
    this.onConnectEnd = this.onConnectEnd.bind(this);

    element.addEventListener('pointermove', this.onPointerMove);
    element.addEventListener('pointerdown', this.onPointerDown);
    element.addEventListener('pointerup', this.onPointerUp);
    element.addEventListener('pointercancel', this.onPointerUp);
    element.addEventListener('pointerleave', this.onPointerLeave);
    element.addEventListener('dblclick', this.onDoubleClick);
    window.addEventListener('keydown', this.onKeyDown);
    nodeLayer.addEventListener('hookconnectstart', this.onConnectStart);
    // The connect gesture crosses canvas and overlay elements, so follow it on
    // the window.
    window.addEventListener('pointermove', this.onConnectMove);
    window.addEventListener('pointerup', this.onConnectEnd);
    window.addEventListener('pointercancel', this.onConnectEnd);
  }

  // --- Activation ---

  activate(tool) {
    if (tool === this.activeTool) return;
    this.deactivate();
    this.activeTool = tool;

    if (tool === ToolManager.Tools.NewConceptNode) {
      this.ghost = ConceptNode.createGhostElement();
      this.ghost.hidden = true;
      this.nodeLayer.appendChild(this.ghost);
    }

    this.element.classList.toggle('tool-active', tool !== ToolManager.Tools.None);
    this.emitChange();
  }

  deactivate() {
    if (this.activeTool === ToolManager.Tools.None) return;

    if (this.ghost) {
      this.ghost.remove();
      this.ghost = null;
    }

    this.activeTool = ToolManager.Tools.None;
    this.element.classList.remove('tool-active');
    this.emitChange();
  }

  toggle(tool) {
    if (this.activeTool === tool) this.deactivate();
    else this.activate(tool);
  }

  onChange(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  emitChange() {
    for (const fn of this.listeners) fn(this.activeTool);
  }

  // --- Per-frame update ---

  update() {
    const { x, y } = this.screenToWorld(this.pointer.x, this.pointer.y);

    if (this.connecting) {
      this.updateConnecting();
      this.pressed = this.released = this.clicked = this.doubleClicked = false;
      return;
    }

    switch (this.activeTool) {
      case ToolManager.Tools.NewConceptNode:
        this.updateNewConceptNode(x, y);
        break;      default:
        this.updateDefault(x, y);
    }

    if (this.command) this.runCommand(this.command, x, y);
    this.command = null;
    this.pressed = this.released = this.clicked = this.doubleClicked = false;
  }

  // Keyboard commands act on the selected nodes, which keep their layout
  // relative to each other. A paste lands centred on the cursor when it is
  // over the canvas, otherwise offset from the source (and from each earlier
  // paste of the same copy). Duplicate never touches the clipboard. The
  // copies become the selection.
  runCommand(command, x, y) {
    const selected = this.mindMap.selectedNodes();
    if (command === 'copy') {
      if (!selected.length) return;
      this.clipboard = selected.map((node) => this.mindMap.copyNode(node));
      this.pasteCount = 0;
    } else if (command === 'paste') {
      if (!this.clipboard || !this.mindMap.activeRoot) return;
      const offset = PASTE_OFFSET * ++this.pasteCount;
      const nodes = this.pasteAll(this.clipboard, offset);
      if (nodes.length && this.pointer.inside) {
        // Centre the pasted group on the cursor.
        const { left, top, right, bottom } = bounds(nodes);
        const dx = x - (left + right) / 2;
        const dy = y - (top + bottom) / 2;
        for (const node of nodes) node.position = { x: node.x + dx, y: node.y + dy };
      }
    } else if (command === 'duplicate') {
      if (!selected.length) return;
      this.pasteAll(selected.map((node) => this.mindMap.copyNode(node)), PASTE_OFFSET);
    } else if (command === 'delete') {
      if (!selected.length || this.connecting || this.draggedNodes.length) return;
      if (selected.includes(this.hoveredNode)) this.setHovered(null);
      for (const node of selected) this.mindMap.removeNode(node.id); // also removes their connections
    }
  }

  // Paste copyNode() outputs `offset` right and down of their originals, and
  // select them.
  pasteAll(copies, offset) {
    const nodes = copies
      .map((copy) => this.mindMap.pasteNode(copy, { x: copy.layout.x + offset, y: copy.layout.y - offset }))
      .filter(Boolean);
    this.mindMap.setSelection(nodes);
    return nodes;
  }

  updateNewConceptNode(x, y) {
    // Concepts live in a root's canvas; with none open there is nowhere to drop.
    if (!this.mindMap.activeRoot) {
      this.deactivate();
      return;
    }
    // Nodes are anchored at their top-left corner; centre the ghost on the cursor.
    this.ghost.hidden = !this.pointer.inside;
    const left = x - this.ghost.offsetWidth / 2;
    const top = y + this.ghost.offsetHeight / 2;
    placeElement(this.ghost, left, top);

    if (this.clicked) {
      const node = this.mindMap.createConcept({ x: left, y: top });
      this.deactivate();
      node.expand('title');
    }
  }

  updateConnecting() {
    const c = this.connecting;
    const world = this.screenToWorld(c.x, c.y);
    const pointer = { x: world.x, y: -world.y }; // node-layer coordinates

    const target = this.connectTargetAt(c.x, c.y);
    // The commit row's action hook joins a concept, never itself.
    let valid = false;
    if (target && (target.action || c.from.action)) valid = Boolean(target.action) !== Boolean(c.from.action);
    else if (target) valid = target.node !== c.from.node;
    this.setConnectTarget(valid ? target : null);

    if (c.released) {
      if (valid) this.finishConnection(c.from, target);
      this.endConnecting();
      return;
    }

    // Preview: snap to the target hook (or the target node's border).
    const end = valid ? this.mindMap.anchorOf(target, pointer) : pointer;
    const start = this.mindMap.anchorOf(c.from, end);
    this.mindMap.connectionLayer.showPreview(start, end);
  }

  // Connections always join two hooks. Either end may be a hook ({ node,
  // hook }) or a new-connection hook ({ node, side }), which gets a brand new
  // hook on its side; a drop on a node's body counts as its new-connection
  // hook on the side facing the source. Both ends share one name:
  //   hook → hook        the target takes the source's name
  //   new → hook         the new source hook takes the target's name
  //   hook → new         the new target hook takes the source's name
  //   new → new          both start empty
  // A new target hook is opened for renaming, which renames both ends.
  // Either end may also be the commit row's action hook ({ action: true }):
  // that makes the open map's action link instead (finishActionLink).
  finishConnection(from, target) {
    if (from.action || target.action) {
      this.finishActionLink(from.action ? target : from);
      return;
    }
    const source = this.mindMap.getNode(from.node);
    const node = this.mindMap.getNode(target.node);
    if (!target.hook && !target.side) {
      const sourceAnchor = this.mindMap.anchorOf(from);
      target = { node: target.node, side: node.hooks.sideFacing(sourceAnchor.x, -sourceAnchor.y) };
    }
    const labelOf = (end, hooks) => (end.hook ? hooks.get(end.hook)?.label ?? '' : '');
    const label = from.hook ? labelOf(from, source.hooks) : labelOf(target, node.hooks);

    const created = [];
    const resolve = (end, hooks) => {
      if (end.hook) return end;
      const hook = hooks.addAtEnd(end.side, label);
      created.push(() => hooks.remove(hook.id));
      return { node: end.node, hook: hook.id };
    };
    const a = resolve(from, source.hooks);
    const b = resolve(target, node.hooks);
    if (!this.mindMap.connect(a, b)) {
      for (const undo of created) undo(); // e.g. already connected
      return;
    }
    if (from.hook && target.hook) this.mindMap.renameHook(b, label);
    if (!target.hook) node.hooks.editLabel(node.hooks.get(b.hook));
  }

  // A concept end joined to the commit row's action hook (the action graph).
  // An existing hook is used as it is; a new-connection hook, or a drop on
  // the body (the side facing the commit row), gets a new hook named
  // "action". It replaces the open map's previous link.
  finishActionLink(end) {
    const node = this.mindMap.getNode(end.node);
    if (!node) return;
    let hook = end.hook;
    if (!hook) {
      const anchor = this.mindMap.anchorOf({ action: true });
      const side = end.side ?? node.hooks.sideFacing(anchor.x, -anchor.y);
      hook = node.hooks.addAtEnd(side, 'action').id;
    }
    this.mindMap.setActionLink({ node: node.id, hook });
  }

  // The endpoint under a screen point: a hook or a new-connection hook, else
  // a node (dropping on its body counts as its new-connection hook), or the
  // commit row's action hook ({ action: true }).
  connectTargetAt(clientX, clientY) {
    const el = document.elementFromPoint(clientX, clientY);
    if (el?.closest('.action-hook')) return { action: true };
    const nodeEl = el?.closest('.node:not(.ghost)');
    if (nodeEl) {
      const node = nodeEl.dataset.nodeId;
      const hookEl = el.closest('.hook');
      if (!hookEl) return { node };
      const { newSide, hookId } = hookEl.dataset;
      return newSide ? { node, side: newSide } : { node, hook: hookId };
    }
    // Collapsed cards ignore the pointer, so fall back to a hit test.
    const { x, y } = this.screenToWorld(clientX, clientY);
    const node = this.mindMap.nodeAt(x, y);
    return node ? { node: node.id } : null;
  }

  setConnectTarget(target) {
    const c = this.connecting;
    const hooks = target?.node && this.mindMap.getNode(target.node).hooks;
    let element = null;
    if (target?.action) element = document.querySelector('.action-hook');
    else if (target?.hook) element = hooks.get(target.hook)?.element ?? null;
    else if (target?.side) element = hooks.newHooks[target.side].element;
    else if (target) element = hooks.node.element;
    if (element === c.targetElement) return;
    c.targetElement?.classList.remove('connect-target');
    element?.classList.add('connect-target');
    c.targetElement = element;
  }

  endConnecting() {
    if (!this.connecting) return;
    this.connecting.targetElement?.classList.remove('connect-target');
    this.mindMap.connectionLayer.hidePreview();
    this.element.classList.remove('connecting');
    this.nodeLayer.classList.remove('connecting');
    this.connecting = null;
  }

  setHovered(node) {
    if (node === this.hoveredNode) return;
    this.hoveredNode?.element.classList.remove('hovered');
    node?.element.classList.add('hovered');
    this.hoveredNode = node;
  }

  updateDefault(x, y) {
    // Hovering a node, or the band around it where its hooks float, reveals
    // its new-connection hooks. Over the overlay (hooks, buttons) the canvas
    // reports `inside = false`, so keep the last hover.
    if (this.pointer.inside && !this.draggedNodes.length && !this.marquee) {
      this.setHovered(this.mindMap.nodeAt(x, y, HOVER_MARGIN));
    }

    // Double-click expands a node; on empty canvas it creates a concept
    // centred on the cursor, ready for its name (like the New concept tool).
    if (this.doubleClicked) {
      const node = this.mindMap.nodeAt(x, y);
      if (node) {
        node.expand();
      } else if (this.mindMap.activeRoot) {
        const created = this.mindMap.createConcept({ x, y });
        created.position = { x: x - created.width / 2, y: y + created.height / 2 };
        created.expand('title');
      }
    }

    if (this.pressed && !this.draggedNodes.length && !this.marquee) this.press();

    if (this.draggedNodes.length) {
      for (const node of this.draggedNodes) node.dragTo(x, y);
      if (this.released) {
        for (const node of this.draggedNodes) node.endDrag();
        this.draggedNodes = [];
      }
    }

    if (this.marquee) this.updateMarquee();
  }

  // A left press. On a node: Ctrl takes it out of the selection, Shift adds
  // it, a plain press selects just it (unless it is already selected, so a
  // group can be dragged); then the selection drags along. On empty canvas: a
  // rectangle selection starts.
  press() {
    const { downX, downY, shift, ctrl } = this.pointer;
    const { x, y } = this.screenToWorld(downX, downY);
    const map = this.mindMap;
    const node = map.nodeAt(x, y);
    // Pressing anywhere but the expanded node collapses it.
    if (map.expandedNode && node !== map.expandedNode) map.collapseExpanded();

    if (!node) {
      this.marquee = { mode: ctrl ? 'remove' : shift ? 'add' : 'replace', base: [...map.selection], moved: false };
      return;
    }
    if (ctrl) {
      map.deselect([node]);
      return;
    }
    if (shift) map.setSelection([...map.selection, node]);
    else if (!map.selection.has(node)) map.select(node);

    this.draggedNodes = map.selectedNodes();
    for (const n of this.draggedNodes) {
      map.bringToFront(n);
      n.beginDrag(x, y);
    }
  }

  // Draw the rectangle from the press to the pointer and select what it
  // touches, live. A release that never moved is a click: without modifiers
  // it clears the selection.
  updateMarquee() {
    const m = this.marquee;
    const { downX, downY } = this.pointer;
    const { x: px, y: py } = this.pointer;
    if (!m.moved && Math.hypot(px - downX, py - downY) >= CLICK_SLOP_PX) m.moved = true;

    if (m.moved) {
      const left = Math.round(Math.min(downX, px));
      const top = Math.round(Math.min(downY, py));
      const style = this.marqueeElement.style;
      style.transform = `translate(${left}px, ${top}px)`;
      style.width = `${Math.round(Math.max(downX, px)) - left}px`;
      style.height = `${Math.round(Math.max(downY, py)) - top}px`;
      this.marqueeElement.hidden = false;

      // Screen Y grows down, world Y grows up.
      const a = this.screenToWorld(downX, downY);
      const b = this.screenToWorld(px, py);
      const hits = this.mindMap.nodesIn({
        left: Math.min(a.x, b.x),
        right: Math.max(a.x, b.x),
        top: Math.max(a.y, b.y),
        bottom: Math.min(a.y, b.y),
      });
      if (m.mode === 'replace') this.mindMap.setSelection(hits);
      else if (m.mode === 'add') this.mindMap.setSelection([...m.base, ...hits]);
      else this.mindMap.setSelection(m.base.filter((n) => !hits.includes(n)));
    }

    if (this.released) {
      if (!m.moved && m.mode === 'replace') this.mindMap.select(null);
      this.marqueeElement.hidden = true;
      this.marquee = null;
    }
  }

  // --- Input events ---

  onPointerMove(e) {
    this.pointer.x = e.clientX;
    this.pointer.y = e.clientY;
    this.pointer.inside = true;
  }

  onPointerDown(e) {
    this.onPointerMove(e);
    if (e.button !== 0) return;
    // Keep receiving moves while dragging nodes or a rectangle off the canvas.
    this.element.setPointerCapture(e.pointerId);
    this.pointer.down = true;
    this.pointer.downX = e.clientX;
    this.pointer.downY = e.clientY;
    this.pointer.shift = e.shiftKey;
    this.pointer.ctrl = e.ctrlKey || e.metaKey;
    this.pressed = true;
  }

  onPointerUp(e) {
    // pointercancel reports button -1, so only filter real releases.
    if (!this.pointer.down || (e.type === 'pointerup' && e.button !== 0)) return;
    this.onPointerMove(e);
    this.pointer.down = false;
    this.released = true;
    const travel = Math.hypot(e.clientX - this.pointer.downX, e.clientY - this.pointer.downY);
    this.clicked = e.type === 'pointerup' && travel < CLICK_SLOP_PX;
  }

  onPointerLeave() {
    this.pointer.inside = false;
  }

  onDoubleClick(e) {
    this.onPointerMove(e);
    this.doubleClicked = true;
  }

  onConnectStart(e) {
    const { node, hookId, side, action, pointerId, clientX, clientY } = e.detail;
    let from;
    if (action) from = { action: true }; // the commit row's hook
    else from = side ? { node: node.id, side } : { node: node.id, hook: hookId };
    this.connecting = {
      from,
      pointerId,
      x: clientX,
      y: clientY,
      released: false,
      targetElement: null,
    };
    this.element.classList.add('connecting');
    // Shows every node's new-connection hooks as drop targets.
    this.nodeLayer.classList.add('connecting');
  }

  onConnectMove(e) {
    if (!this.connecting || e.pointerId !== this.connecting.pointerId) return;
    this.connecting.x = e.clientX;
    this.connecting.y = e.clientY;
  }

  onConnectEnd(e) {
    if (!this.connecting || e.pointerId !== this.connecting.pointerId) return;
    this.onConnectMove(e);
    this.connecting.released = true;
  }

  onKeyDown(e) {
    const command = keyCommand(e);
    if (command) {
      // Text fields keep their native copy/paste/delete.
      if (isEditable(e.target)) return;
      e.preventDefault(); // Ctrl+D would bookmark the page
      this.command = command;
      return;
    }
    if (e.key !== 'Escape') return;
    if (this.connecting) this.endConnecting();
    else if (this.marquee) this.cancelMarquee();
    else if (this.activeTool !== ToolManager.Tools.None) this.deactivate();
    else this.mindMap.collapseExpanded();
  }

  // Escape mid-rectangle: back to the selection it started from.
  cancelMarquee() {
    this.mindMap.setSelection(this.marquee.base);
    this.marqueeElement.hidden = true;
    this.marquee = null;
  }

  dispose() {
    this.deactivate();
    this.marqueeElement.remove();
    this.element.removeEventListener('pointermove', this.onPointerMove);
    this.element.removeEventListener('pointerdown', this.onPointerDown);
    this.element.removeEventListener('pointerup', this.onPointerUp);
    this.element.removeEventListener('pointercancel', this.onPointerUp);
    this.element.removeEventListener('pointerleave', this.onPointerLeave);
    this.element.removeEventListener('dblclick', this.onDoubleClick);
    window.removeEventListener('keydown', this.onKeyDown);
    this.nodeLayer.removeEventListener('hookconnectstart', this.onConnectStart);
    window.removeEventListener('pointermove', this.onConnectMove);
    window.removeEventListener('pointerup', this.onConnectEnd);
    window.removeEventListener('pointercancel', this.onConnectEnd);
  }
}

// Delete, Backspace and Cmd+Backspace delete; Ctrl/Cmd + C, V, D copy,
// paste and duplicate.
// The world-space box around some nodes (Y up).
function bounds(nodes) {
  return {
    left: Math.min(...nodes.map((n) => n.x)),
    right: Math.max(...nodes.map((n) => n.x + n.width)),
    top: Math.max(...nodes.map((n) => n.y)),
    bottom: Math.min(...nodes.map((n) => n.y - n.height)),
  };
}

function keyCommand(e) {
  if (e.altKey || e.shiftKey) return null;
  const mod = e.ctrlKey || e.metaKey;
  if (e.key === 'Delete' || e.key === 'Backspace') return !e.ctrlKey ? 'delete' : null;
  if (!mod) return null;
  return { c: 'copy', v: 'paste', d: 'duplicate' }[e.key.toLowerCase()] ?? null;
}

function isEditable(el) {
  return el instanceof HTMLElement && (el.isContentEditable || el.matches('textarea, input, select'));
}
