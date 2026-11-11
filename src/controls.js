// 2D canvas navigation for an orthographic camera looking down -Z.
// Middle drag pans the XY plane; wheel and right drag zoom around the cursor.
// The left button is left to the ToolManager (selection, node dragging).
//
// Zoom moves between fixed steps rather than smoothly, so that world pixels
// always land on whole screen pixels at 100% and above (pixel-perfect).

import { visualScale } from './display.js';

export const ZOOM_STEPS = [0.25, 0.5, 1, 2, 3, 4];
const WHEEL_NOTCH = 100; // deltaY of one mouse-wheel notch; trackpads accumulate
const DRAG_ZOOM_PX = 40; // right-drag distance per zoom step, along either axis

export function createCanvasControls(camera, element) {
  let mode = null; // 'pan' | 'zoom'
  let lastX = 0;
  let lastY = 0;
  let anchorX = 0; // screen point the right-drag zoom is centred on
  let anchorY = 0;
  let pending = 0; // accumulated wheel / drag distance towards the next step

  // Screen (visual) px per world unit.
  const pxPerWorld = () => camera.zoom * visualScale(element);

  function stepIndex() {
    let best = 0;
    ZOOM_STEPS.forEach((z, i) => {
      if (Math.abs(z - camera.zoom) < Math.abs(ZOOM_STEPS[best] - camera.zoom)) best = i;
    });
    return best;
  }

  // Zoom to `newZoom` keeping the world point under the cursor fixed.
  function zoomTo(screenX, screenY, newZoom) {
    const oldZoom = camera.zoom;
    if (newZoom === oldZoom) return;
    const rect = element.getBoundingClientRect();
    const scale = visualScale(element);
    const sx = (screenX - rect.left - rect.width / 2) / scale;
    const sy = (screenY - rect.top - rect.height / 2) / scale;
    camera.position.x += sx / oldZoom - sx / newZoom;
    camera.position.y -= sy / oldZoom - sy / newZoom;
    camera.zoom = newZoom;
    camera.updateProjectionMatrix();
  }

  // Move `steps` zoom steps in (positive) or out (negative).
  function zoomBy(screenX, screenY, steps) {
    const i = Math.min(ZOOM_STEPS.length - 1, Math.max(0, stepIndex() + steps));
    zoomTo(screenX, screenY, ZOOM_STEPS[i]);
  }

  // Turn accumulated distance into whole steps.
  function accumulate(delta, perStep, screenX, screenY) {
    pending += delta;
    const steps = Math.trunc(pending / perStep);
    if (!steps) return;
    pending -= steps * perStep;
    zoomBy(screenX, screenY, steps);
  }

  function onPointerDown(e) {
    if (e.button === 1) {
      e.preventDefault(); // no autoscroll
      mode = 'pan';
    } else if (e.button === 2) mode = 'zoom';
    else return;

    lastX = anchorX = e.clientX;
    lastY = anchorY = e.clientY;
    pending = 0;
    element.setPointerCapture(e.pointerId);
  }

  function onPointerMove(e) {
    if (!mode) return;
    const dx = e.clientX - lastX;
    const dy = e.clientY - lastY;
    lastX = e.clientX;
    lastY = e.clientY;

    if (mode === 'pan') {
      camera.position.x -= dx / pxPerWorld();
      camera.position.y += dy / pxPerWorld();
    } else {
      // Drag up or right to zoom in, down or left to zoom out.
      accumulate(dx - dy, DRAG_ZOOM_PX, anchorX, anchorY);
    }
  }

  function onPointerUp(e) {
    if (!mode) return;
    mode = null;
    element.releasePointerCapture(e.pointerId);
  }

  function onWheel(e) {
    e.preventDefault();
    // Lines/pages (deltaMode 1/2) count as whole notches.
    const delta = e.deltaMode === 0 ? e.deltaY : Math.sign(e.deltaY) * WHEEL_NOTCH;
    accumulate(-delta, WHEEL_NOTCH, e.clientX, e.clientY);
  }

  function onContextMenu(e) {
    e.preventDefault();
  }

  // Windows starts autoscroll on a middle mousedown.
  function onMouseDown(e) {
    if (e.button === 1) e.preventDefault();
  }

  element.addEventListener('pointerdown', onPointerDown);
  element.addEventListener('pointermove', onPointerMove);
  element.addEventListener('pointerup', onPointerUp);
  element.addEventListener('pointercancel', onPointerUp);
  element.addEventListener('wheel', onWheel, { passive: false });
  element.addEventListener('contextmenu', onContextMenu);
  element.addEventListener('mousedown', onMouseDown);

  return {
    zoomTo,
    zoomBy,
    dispose() {
      element.removeEventListener('pointerdown', onPointerDown);
      element.removeEventListener('pointermove', onPointerMove);
      element.removeEventListener('pointerup', onPointerUp);
      element.removeEventListener('pointercancel', onPointerUp);
      element.removeEventListener('wheel', onWheel);
      element.removeEventListener('contextmenu', onContextMenu);
      element.removeEventListener('mousedown', onMouseDown);
    },
  };
}
