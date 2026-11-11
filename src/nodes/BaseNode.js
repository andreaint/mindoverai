import { placeElement } from '../nodeLayer.js';
import { HookSet } from './HookSet.js';

// Common interface for everything that lives on the canvas as a node:
// an overlay element, hooks for connections, hit testing, dragging and
// serialization.
//
// Position is the node's top-left corner in world units (Y up), so nodes grow
// downwards as their content grows. Width and height track the element's
// laid-out size.
//
// Serialization follows the semantics/layout split (DESIGN §3): `serialize()`
// returns what the agent may see, `serializeLayout()` returns UI-only data.

export class BaseNode {
  static type = 'base';

  constructor({ id, x = 0, y = 0, hookSides = null }) {
    this.id = id;
    // Positions are whole world units (pixel-perfect at 100% zoom and up).
    this.x = Math.round(x);
    this.y = Math.round(y);
    this.width = 0;
    this.height = 0;
    this.layerIndex = 0;
    this.shown = true; // false when the node belongs to another root's canvas

    this.element = document.createElement('div');
    this.element.className = 'node';
    this.element.dataset.nodeId = id;
    placeElement(this.element, x, y);

    // Every node declares a main hook (the body) plus labelled hooks.
    this.hooks = new HookSet(this);
    this.initialHookSides = hookSides; // layout for the first hooks load

    // Layout size is unaffected by the layer's zoom transform, so it is
    // already in world units.
    this.resizeObserver = new ResizeObserver(() => this.measure());
    this.resizeObserver.observe(this.element);

    this.dragOffset = null; // set while dragging
  }

  get type() {
    return this.constructor.type;
  }

  get position() {
    return { x: this.x, y: this.y };
  }

  set position({ x, y }) {
    this.x = Math.round(x);
    this.y = Math.round(y);
    placeElement(this.element, this.x, this.y);
  }

  // Whether the node is on the open canvas. Hidden nodes keep their state
  // and keep syncing; they just don't render or take input.
  get visible() {
    return this.shown;
  }

  set visible(value) {
    if (value === this.shown) return;
    this.shown = value;
    this.element.hidden = !value;
    if (value) {
      this.measure();
      this.onShown();
    }
  }

  // Back on the open canvas (e.g. its map was opened again).
  onShown() {}

  // Draw order among nodes; higher draws on top and wins hit tests.
  get layer() {
    return this.layerIndex;
  }

  set layer(value) {
    this.layerIndex = value;
    this.element.style.zIndex = value;
  }

  // Attach to the node layer. Subclasses that need layout (e.g. autosizing
  // text) hook into onMount.
  mount(parent) {
    parent.appendChild(this.element);
    this.onMount();
    this.measure();
  }

  onMount() {}

  get mainHook() {
    return this.hooks.main;
  }

  // Read the laid-out size. Hooks are spread along the edges, so they are
  // re-laid out when the size changes (HookSet.layout passes false to avoid
  // recursing).
  measure(relayoutHooks = true) {
    const width = this.element.offsetWidth;
    const height = this.element.offsetHeight;
    const changed = width !== this.width || height !== this.height;
    this.width = width;
    this.height = height;
    if (changed && relayoutHooks) this.hooks.layout();
  }

  // `margin` grows the box on every side (world px).
  containsPoint(x, y, margin = 0) {
    return (
      x >= this.x - margin &&
      x <= this.x + this.width + margin &&
      y <= this.y + margin &&
      y >= this.y - this.height - margin
    );
  }

  // --- Dragging ---

  get isDragging() {
    return this.dragOffset !== null;
  }

  beginDrag(x, y) {
    this.dragOffset = { x: this.x - x, y: this.y - y };
    this.element.classList.add('dragging');
  }

  dragTo(x, y) {
    if (!this.dragOffset) return;
    this.position = { x: x + this.dragOffset.x, y: y + this.dragOffset.y };
  }

  endDrag() {
    this.dragOffset = null;
    this.element.classList.remove('dragging');
  }

  // --- Serialization ---

  // Hook labels are semantic; connections are serialized once, on the map.
  serialize() {
    const data = { id: this.id, type: this.type };
    if (this.hooks.list.length) data.hooks = this.hooks.serialize();
    return data;
  }

  // Hook sides and order are layout.
  serializeLayout() {
    const layout = this.position;
    if (this.hooks.list.length) layout.hookSides = this.hooks.serializeLayout();
    return layout;
  }

  // Apply semantic fields; a null value clears the field.
  applyFields(fields) {
    for (const [key, value] of Object.entries(fields)) {
      if (key === 'id' || key === 'type') continue;
      if (key === 'hooks') {
        this.hooks.load(value ?? [], this.initialHookSides);
        this.initialHookSides = null;
      } else if (value === null) delete this[key];
      else this[key] = value;
    }
  }

  dispose() {
    this.resizeObserver.disconnect();
    this.element.remove();
  }
}
