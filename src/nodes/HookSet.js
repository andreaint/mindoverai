// A node's hooks: the attachment points for connections.
//
// Every node has an implicit main hook (the node body, id MAIN_HOOK) plus a
// list of labelled hooks. Each labelled hook sits on one side of the node and
// is drawn as a horizontal pill with a dot at one end. Dragging the dot starts
// a connection; dragging the pill slides the hook around the node's edges.
// Each side also has a new-connection hook: an empty "+" pill, never
// connected itself, that creates hooks when a connection is dragged from or
// to it (see ToolManager.finishConnection).
//   - left/right: the pill floats just beside the edge, dot outermost
//   - top/bottom: the pill floats just above/below the edge, dot on the
//     right (the label reads first)
//
// Hooks are kept in clockwise order (top: left→right, right: top→bottom,
// bottom: right→left, left: bottom→top), but every side reads the same way
// on screen: a compact group with fixed spacing, centred on the side, laid
// out left→right or top→bottom, with the new-connection hook at the end.
// Resizing or expanding the node re-centres the group but never spreads hooks
// out. Left/right hooks sit one SLOT apart; top/bottom pills are packed by
// their measured widths, GAP apart. A side without hooks shows just its
// new-connection hook, centred. The node grows (min-width / min-height) so
// groups always fit with START to spare at both ends: moving a hook only
// changes its side and its order.
//
// Coordinates here are node-local DOM px (origin at the node's top-left
// border corner, Y down), unless a method says otherwise.

export const SIDES = ['top', 'right', 'bottom', 'left']; // clockwise
export const MAIN_HOOK = 'main';
// The name a hook gets when its name is left blank. Such a hook shows an
// empty pill (just its dot).
export const UNNAMED = 'connection';
const shownLabel = (label) => (label === UNNAMED ? '' : label);

const SLOT = 28; // spacing between hook centres along the left/right sides
const GAP = 8; // gap between pills along the top/bottom sides
const START = 10; // minimum room between a corner and the side's group
const FLOAT_GAP = 3; // pills float just outside the border, on every side
const DOT_INSET = 10; // distance from a pill's dot end to its dot centre (5px padding + half the 10px dot)
const DRAG_SLOP_PX = 3;

const NORMALS = {
  top: { x: 0, y: -1 },
  right: { x: 1, y: 0 },
  bottom: { x: 0, y: 1 },
  left: { x: -1, y: 0 },
};

const isHorizontalSide = (side) => side === 'top' || side === 'bottom';

// Sides that read against their clockwise direction: hooks are still
// listed clockwise, but laid out left→right (bottom) and top→bottom (left),
// so the new-connection hook comes first clockwise and new hooks are
// inserted at index 0.
const PLUS_FIRST = new Set(['bottom', 'left']);

export class HookSet {
  constructor(node) {
    this.node = node;
    this.main = { id: MAIN_HOOK, label: '', connections: [] };
    this.list = []; // labelled hooks, clockwise: { id, label, side, connections, element }
    this.nextId = 1;

    // One new-connection hook per side: an empty pill that is never
    // connected itself. Dragging it creates real hooks (ToolManager).
    this.newHooks = {};
    for (const side of SIDES) {
      const element = this.createNewElement(side);
      this.newHooks[side] = { side, element, dot: null, center: 0 };
      node.element.appendChild(element);
    }
    // A pill rounded to whole pixels (src/pixelSnap.js) changed width.
    node.element.addEventListener('pixelsnap', (e) => {
      if (e.target.classList.contains('hook')) this.layout();
    });
  }

  // --- Data ---

  get(id) {
    if (id === undefined || id === null || id === MAIN_HOOK) return this.main;
    return this.list.find((h) => h.id === id) ?? null;
  }

  // All hooks including the main one.
  all() {
    return [this.main, ...this.list];
  }

  onSide(side) {
    return this.list.filter((h) => h.side === side);
  }

  // Append a hook at the clockwise end of a side.
  add(side, label = '', id = null) {
    if (id) this.reserveId(id);
    const hook = { id: id ?? `h${this.nextId++}`, label, side, connections: [], element: null };
    hook.element = this.createElement(hook);
    this.insert(hook, side, this.onSide(side).length);
    this.node.element.appendChild(hook.element);
    this.layout();
    return hook;
  }

  // Add a hook at the end of a side as the user sees it (left→right,
  // top→bottom), next to that side's new-connection hook: on the bottom and
  // left it is first clockwise (see PLUS_FIRST), so new hooks go first there.
  addAtEnd(side, label = '') {
    const hook = this.add(side, label);
    if (PLUS_FIRST.has(side)) {
      this.insert(hook, side, 0);
      this.layout();
    }
    return hook;
  }

  // The side facing a point given in world coordinates (Y up).
  sideFacing(x, y) {
    const cx = this.node.x + this.node.width / 2;
    const cy = this.node.y - this.node.height / 2;
    const dx = x - cx;
    const dy = y - cy;
    if (Math.abs(dx) >= Math.abs(dy)) return dx > 0 ? 'right' : 'left';
    return dy > 0 ? 'top' : 'bottom';
  }

  remove(id) {
    const hook = this.get(id);
    if (!hook || hook === this.main) return;
    hook.element.remove();
    this.list.splice(this.list.indexOf(hook), 1);
    this.layout();
  }

  reserveId(id) {
    const n = parseInt(String(id).slice(1), 10);
    if (Number.isFinite(n) && n >= this.nextId) this.nextId = n + 1;
  }

  // Place `hook` on `side` at position `index` among that side's hooks,
  // keeping the whole list in clockwise order.
  insert(hook, side, index) {
    const at = this.list.indexOf(hook);
    if (at !== -1) this.list.splice(at, 1);
    hook.side = side;

    const sideOrder = SIDES.indexOf(side);
    const siblings = this.onSide(side);
    let pos;
    if (index < siblings.length) {
      pos = this.list.indexOf(siblings[index]);
    } else if (siblings.length) {
      pos = this.list.indexOf(siblings[siblings.length - 1]) + 1;
    } else {
      // First hook on this side: after every hook on an earlier side.
      pos = this.list.filter((h) => SIDES.indexOf(h.side) < sideOrder).length;
    }
    this.list.splice(pos, 0, hook);
  }

  // Semantic: labels only. Connections are stored once, on the map.
  serialize() {
    return this.list.map(({ id, label }) => ({ id, label }));
  }

  // Layout: side per hook, in clockwise order.
  serializeLayout() {
    return this.list.map(({ id, side }) => ({ id, side }));
  }

  // Replace the labelled hooks from serialized data, keeping connections of
  // hooks that survive. `sides` comes from serializeLayout().
  load(hooks = [], sides = null) {
    const sideOf = new Map((sides ?? this.serializeLayout()).map((h) => [h.id, h.side]));
    const order = new Map((sides ?? this.serializeLayout()).map((h, i) => [h.id, i]));
    const previous = new Map(this.list.map((h) => [h.id, h]));

    for (const hook of this.list) hook.element.remove();
    this.list = [];

    const sorted = [...hooks].sort(
      (a, b) => (order.get(a.id) ?? Infinity) - (order.get(b.id) ?? Infinity)
    );
    for (const { id, label = '' } of sorted) {
      const hook = this.add(sideOf.get(id) ?? 'right', label, id);
      hook.connections = previous.get(id)?.connections ?? [];
    }
    this.layout();
  }

  // --- Layout ---

  sideLength(side) {
    return side === 'top' || side === 'bottom' ? this.node.width : this.node.height;
  }

  // Node-local point on `side` at clockwise distance `t`.
  edgePoint(side, t) {
    const { width: w, height: h } = this.node;
    switch (side) {
      case 'top':
        return { x: t, y: 0 };
      case 'right':
        return { x: w, y: t };
      case 'bottom':
        return { x: w - t, y: h };
      default:
        return { x: 0, y: h - t };
    }
  }

  layout() {
    const style = this.node.element.style;
    for (const side of SIDES) {
      for (const hook of this.onSide(side)) {
        hook.element.className = `hook hook-${side}${hook.label === UNNAMED ? ' hook-unnamed' : ''}`;
      }
    }

    // Grow the node so every side's group fits, with START free at both ends.
    const vertical = Math.max(...['left', 'right'].map((side) => this.groupLength(side)));
    const horizontal = Math.max(...['top', 'bottom'].map((side) => this.groupLength(side)));
    style.minHeight = this.list.some((h) => !isHorizontalSide(h.side)) ? `${2 * START + vertical}px` : '';
    style.minWidth = this.list.some((h) => isHorizontalSide(h.side)) ? `${Math.ceil(2 * START + horizontal)}px` : '';
    this.node.measure(false);

    for (const side of SIDES) this.layoutSide(side);
  }

  // The side's pills in clockwise order (its hooks and its new-connection
  // hook), each with its length along the side.
  sideItems(side) {
    const size = (hook) => (isHorizontalSide(side) ? hook.element.offsetWidth : SLOT);
    const hooks = this.onSide(side).map((hook) => ({ hook, size: size(hook) }));
    const newHook = this.newHooks[side];
    const plus = { hook: newHook, size: size(newHook) };
    return PLUS_FIRST.has(side) ? [plus, ...hooks] : [...hooks, plus];
  }

  groupLength(side) {
    const items = this.sideItems(side);
    const gaps = isHorizontalSide(side) ? GAP * (items.length - 1) : 0;
    return items.reduce((sum, item) => sum + item.size, 0) + gaps;
  }

  // Walk the side clockwise, placing each item. `t` is the clockwise
  // distance along the side. Every group is centred on its side (on whole
  // pixels), which reads the same whichever way the walk goes.
  layoutSide(side) {
    const horizontal = isHorizontalSide(side);
    const n = NORMALS[side];
    let t = Math.round((this.sideLength(side) - this.groupLength(side)) / 2);
    for (const { hook, size } of this.sideItems(side)) {
      const centre = t + size / 2;
      const p = this.edgePoint(side, centre);
      if (horizontal) {
        // Pills float above/below the edge, dot on the right.
        const left = p.x - size / 2;
        const height = hook.element.offsetHeight;
        const y = side === 'top' ? -height - FLOAT_GAP : this.node.height + FLOAT_GAP;
        this.place(hook.element, left, y);
        hook.dot = { x: left + size - DOT_INSET, y: y + height / 2 };
      } else {
        // Pills float beside the edge, dot outermost. Left pills are
        // row-reversed in CSS, so shift them back by their own width.
        const x = p.x + n.x * FLOAT_GAP;
        this.place(hook.element, x, p.y, `translate(${side === 'left' ? '-100%' : '0'}, -50%)`);
        const reach = FLOAT_GAP + hook.element.offsetWidth - DOT_INSET;
        hook.dot = { x: p.x + n.x * reach, y: p.y };
      }
      hook.center = centre;
      t += size + (horizontal ? GAP : 0);
    }
  }

  // Position a child at node-local (border-box) coordinates. Absolute
  // children are laid out from the padding box, inside the border, so
  // subtract the border or every gap is off by its width.
  place(el, x, y, extra = '') {
    const { clientLeft, clientTop } = this.node.element;
    el.style.transform = `translate(${x - clientLeft}px, ${y - clientTop}px) ${extra}`;
  }

  // Where a connection attaches to a hook, in node-layer coordinates (world
  // X, world -Y), with the outward direction for curve control points.
  // The main hook attaches where the line towards `toward` crosses the border.
  anchor(id, toward) {
    const hook = this.get(id);
    if (!hook || hook === this.main) return this.borderAnchor(toward);
    return this.dotAnchor(hook);
  }

  // The dot of a side's new-connection hook, while a connection is dragged
  // from or to it.
  newAnchor(side) {
    return this.dotAnchor(this.newHooks[side]);
  }

  dotAnchor(hook) {
    if (!hook.dot) this.layout();
    const n = NORMALS[hook.side];
    return { x: this.node.x + hook.dot.x, y: -this.node.y + hook.dot.y, nx: n.x, ny: n.y };
  }

  borderAnchor(toward) {
    const { width: w, height: h } = this.node;
    const cx = this.node.x + w / 2;
    const cy = -this.node.y + h / 2;
    let dx = (toward?.x ?? cx + 1) - cx;
    const dy = (toward?.y ?? cy) - cy;
    if (dx === 0 && dy === 0) dx = 1;
    // Scale the direction until it hits the nearer pair of edges
    // (division by zero gives Infinity, which min() ignores).
    const sx = w / 2 / Math.abs(dx);
    const sy = h / 2 / Math.abs(dy);
    const s = Math.min(sx, sy);
    const hitVertical = sx <= sy;
    return {
      x: cx + dx * s,
      y: cy + dy * s,
      nx: hitVertical ? Math.sign(dx) : 0,
      ny: hitVertical ? 0 : Math.sign(dy),
    };
  }

  // Nearest side and clockwise distance along it for a node-local point.
  nearestEdge(px, py) {
    const { width: w, height: h } = this.node;
    const clamp = (v, max) => Math.min(max, Math.max(0, v));
    const candidates = [
      { side: 'top', t: clamp(px, w), d: Math.hypot(px - clamp(px, w), py) },
      { side: 'right', t: clamp(py, h), d: Math.hypot(px - w, py - clamp(py, h)) },
      { side: 'bottom', t: w - clamp(px, w), d: Math.hypot(px - clamp(px, w), py - h) },
      { side: 'left', t: h - clamp(py, h), d: Math.hypot(px, py - clamp(py, h)) },
    ];
    return candidates.reduce((a, b) => (b.d < a.d ? b : a));
  }

  // --- Interaction ---

  // A pill: label and dot. The caller sets its class and binds its input.
  createPill(text, placeholder) {
    const element = document.createElement('div');
    const label = document.createElement('span');
    label.className = 'hook-label';
    label.textContent = text;
    label.dataset.placeholder = placeholder;

    const dot = document.createElement('span');
    dot.className = 'hook-dot';

    element.append(label, dot);
    return { element, label, dot };
  }

  createElement(hook) {
    const { element, label, dot } = this.createPill(shownLabel(hook.label), 'hook');
    element.dataset.hookId = hook.id;
    dot.title = 'Drag to connect';
    this.bindDrag(hook, element);
    this.bindConnect(dot, { hookId: hook.id });

    // Listen on the pill, not the label: the drag's pointer capture retargets
    // click and dblclick to the captured element. An unnamed pill is just its
    // dot, so there the dot renames too.
    element.addEventListener('dblclick', (e) => {
      e.stopPropagation();
      if (label.isContentEditable || (e.target === dot && hook.label !== UNNAMED)) return;
      this.editLabel(hook);
    });
    label.addEventListener('input', () => this.layout());
    return element;
  }

  // Drag the pill to slide the hook around the node's edges.
  bindDrag(hook, element) {
    let drag = null;
    element.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || e.target.classList.contains('hook-dot')) return;
      if (e.target.isContentEditable) return; // editing the label
      e.stopPropagation();
      element.setPointerCapture(e.pointerId);
      drag = { x: e.clientX, y: e.clientY, moved: false };
    });
    element.addEventListener('pointermove', (e) => {
      if (!drag) return;
      if (!drag.moved && Math.hypot(e.clientX - drag.x, e.clientY - drag.y) < DRAG_SLOP_PX) return;
      drag.moved = true;
      element.classList.add('dragging');

      const rect = this.node.element.getBoundingClientRect();
      const scale = rect.width / this.node.element.offsetWidth; // camera zoom
      const { side, t } = this.nearestEdge(
        (e.clientX - rect.left) / scale,
        (e.clientY - rect.top) / scale
      );

      // Place it before the first of the side's other hooks whose centre
      // lies further along (clockwise) than the pointer.
      const others = this.onSide(side).filter((h) => h !== hook);
      const index = others.filter((h) => h.center < t).length;
      const current = this.onSide(hook.side).indexOf(hook);
      if (side !== hook.side || index !== current) {
        this.insert(hook, side, index);
        this.layout();
      }
    });
    const end = (e) => {
      if (!drag) return;
      drag = null;
      element.classList.remove('dragging');
      element.releasePointerCapture(e.pointerId);
    };
    element.addEventListener('pointerup', end);
    element.addEventListener('pointercancel', end);
  }

  // The new-connection hook is drag only: pressing anywhere on it starts a
  // connection.
  createNewElement(side) {
    const { element } = this.createPill('', '+');
    element.className = `hook hook-new hook-${side}`;
    element.dataset.newSide = side;
    element.title = 'Drag to connect';
    this.bindConnect(element, { side });
    return element;
  }

  // Pressing `handle` hands the gesture to the ToolManager, which draws the
  // preview and creates the connection on release. `from` is { hookId } for
  // a hook, { side } for a new-connection hook.
  bindConnect(handle, from) {
    handle.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      handle.dispatchEvent(
        new CustomEvent('hookconnectstart', {
          bubbles: true,
          detail: {
            node: this.node,
            ...from,
            pointerId: e.pointerId,
            clientX: e.clientX,
            clientY: e.clientY,
          },
        })
      );
    });
  }

  // A blank name becomes UNNAMED.
  setLabel(id, label) {
    const hook = this.get(id);
    if (!hook || hook === this.main) return;
    hook.label = label || UNNAMED;
    hook.element.querySelector('.hook-label').textContent = shownLabel(hook.label);
    this.layout();
  }

  // Renaming a hook renames the other end of its connections too, so the
  // map listens for 'hookrename'.
  editLabel(hook) {
    const label = hook.element.querySelector('.hook-label');
    label.contentEditable = 'plaintext-only';
    label.focus();
    document.getSelection().selectAllChildren(label);

    const finish = () => {
      label.removeEventListener('keydown', onKey);
      label.contentEditable = 'false';
      this.setLabel(hook.id, label.textContent.replace(/\s+/g, ' ').trim());
      hook.element.dispatchEvent(
        new CustomEvent('hookrename', {
          bubbles: true,
          detail: { node: this.node.id, hook: hook.id, label: hook.label },
        })
      );
    };
    const onKey = (e) => {
      e.stopPropagation();
      if (e.key === 'Enter' || e.key === 'Escape') {
        e.preventDefault();
        label.blur();
      }
    };
    label.addEventListener('keydown', onKey);
    label.addEventListener('blur', finish, { once: true });
  }
}
