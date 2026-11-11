// HTML overlay for nodes, stacked above the WebGL canvas. Children are laid
// out in world units (1 CSS px = 1 world unit at zoom 1) and a single CSS
// transform on the layer follows the camera. World Y points up, DOM Y points
// down, so nodes are placed at top = -y.
//
// The overlay ignores the pointer, so canvas input keeps working; only text
// fields being edited opt back in.

export function createNodeLayer(container) {
  const viewport = document.createElement('div');
  viewport.className = 'node-viewport';

  const element = document.createElement('div');
  element.className = 'node-layer';
  viewport.appendChild(element);
  container.appendChild(viewport);

  let lastTransform = '';

  function update(camera) {
    const w = camera.right - camera.left;
    const h = camera.top - camera.bottom;
    const z = camera.zoom;
    const tx = w / 2 - camera.position.x * z;
    const ty = h / 2 + camera.position.y * z;
    const transform = `translate(${tx}px, ${ty}px) scale(${z})`;
    // Only touch the style when the camera moved, so text isn't re-rasterized.
    if (transform !== lastTransform) {
      element.style.transform = transform;
      lastTransform = transform;
    }
  }

  return { element, update };
}

// Position an overlay element by its top-left corner in world coordinates.
// Whole world units, so content lands on whole pixels.
export function placeElement(el, x, y) {
  el.style.transform = `translate(${Math.round(x)}px, ${Math.round(-y)}px)`;
}
