import { ICONS, ICON_SIZE } from './ui/icons.js';

// Draws connections as SVG curves inside the node layer, beneath the nodes.
// Coordinates are node-layer units (world X, world -Y), so the layer's camera
// transform applies to the curves as well. Strokes don't scale with zoom.
//
// Each connection also has a wider, invisible hit path. Hovering it shows red
// scissors at the pointer, and clicking it calls `onCut(id)`.

const SVG_NS = 'http://www.w3.org/2000/svg';

export function createConnectionLayer(nodeLayer, { onCut = () => {} } = {}) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.classList.add('connection-layer');
  nodeLayer.prepend(svg);

  const paths = new Map(); // connection id -> { path, hit }
  const preview = createPath('connection preview');
  preview.style.display = 'none';
  svg.appendChild(preview);

  // On the page, not in the node layer, so it keeps its size at any zoom.
  // The icon is a mask over a red fill (white PNGs can't be tinted).
  const scissors = document.createElement('div');
  scissors.className = 'connection-scissors';
  scissors.style.setProperty('--icon', `url(${ICONS.scissors})`);
  scissors.hidden = true;
  document.body.appendChild(scissors);
  let hovered = null; // id of the connection under the pointer

  function createPath(className) {
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('class', className);
    return path;
  }

  function createHit(id) {
    const hit = createPath('connection-hit');
    hit.addEventListener('pointerenter', (e) => {
      hovered = id;
      moveScissors(e);
    });
    hit.addEventListener('pointermove', moveScissors);
    hit.addEventListener('pointerleave', () => hideScissors(id));
    // Keep the press from reaching anything else (it isn't a pan).
    hit.addEventListener('pointerdown', (e) => e.stopPropagation());
    hit.addEventListener('click', () => {
      hideScissors(id);
      onCut(id);
    });
    return hit;
  }

  // Centred on the pointer, on whole pixels.
  function moveScissors(e) {
    scissors.hidden = false;
    scissors.style.transform = `translate(${Math.round(e.clientX - ICON_SIZE / 2)}px, ${Math.round(e.clientY - ICON_SIZE / 2)}px)`;
  }

  function hideScissors(id) {
    if (hovered !== id) return;
    hovered = null;
    scissors.hidden = true;
  }

  // A cubic curve leaving each end along its outward direction (nx, ny).
  function curve(a, b) {
    const reach = Math.max(30, Math.hypot(b.x - a.x, b.y - a.y) * 0.4);
    const c1x = a.x + (a.nx ?? 0) * reach;
    const c1y = a.y + (a.ny ?? 0) * reach;
    const c2x = b.x + (b.nx ?? 0) * reach;
    const c2y = b.y + (b.ny ?? 0) * reach;
    return `M${a.x},${a.y} C${c1x},${c1y} ${c2x},${c2y} ${b.x},${b.y}`;
  }

  // `segments` is a Map of connection id -> [anchorA, anchorB, extraClass?].
  function render(segments) {
    for (const [id, [a, b, extraClass = '']] of segments) {
      let entry = paths.get(id);
      if (!entry) {
        entry = { path: createPath('connection'), hit: createHit(id) };
        entry.path.dataset.connectionId = id;
        svg.insertBefore(entry.path, preview);
        svg.insertBefore(entry.hit, preview);
        paths.set(id, entry);
      }
      const d = curve(a, b);
      entry.path.setAttribute('d', d);
      entry.hit.setAttribute('d', d);
      entry.path.setAttribute('class', extraClass ? `connection ${extraClass}` : 'connection');
    }
    for (const [id, entry] of paths) {
      if (!segments.has(id)) {
        entry.path.remove();
        entry.hit.remove(); // no pointerleave follows
        hideScissors(id);
        paths.delete(id);
      }
    }
  }

  function showPreview(a, b) {
    preview.style.display = '';
    preview.setAttribute('d', curve(a, b));
  }

  function hidePreview() {
    preview.style.display = 'none';
  }

  return { render, showPreview, hidePreview };
}
