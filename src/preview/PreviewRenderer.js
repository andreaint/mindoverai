import * as THREE from 'three';

// One three.js context for every 3D asset preview (DESIGN §7): previews
// borrow the canvas's own WebGLRenderer (src/scene.js) instead of each
// opening a WebGL context of their own, which browsers cap at a handful.
//
// A preview owns a 2D <canvas> inside its card. When it needs a frame, it
// asks for one (requestRender); once per frame, update() renders each
// waiting preview's scene into a shared render target, reads the pixels back
// and paints them into that preview's canvas. The previews stay ordinary DOM
// in their cards, so they stack, zoom and hide with them.
//
// Frames are drawn on demand only (load, rotate, resize, shown again), never
// every frame.
//
// A preview is { canvas, scene, camera, width, height } where width/height
// are the canvas's backing size in physical pixels.

const MAX_PER_FRAME = 4; // readbacks are synchronous: spread a burst over frames

let renderer = null;
let mainCanvas = null;
let target = null;
let pixels = new Uint8Array(0);
const queue = new Set();

export function initPreviewRenderer(webglRenderer) {
  renderer = webglRenderer;
  mainCanvas = webglRenderer.domElement;
}

// The canvas the app's navigation listens on: previews forward the wheel and
// the middle/right buttons there, so the canvas still pans and zooms over them.
export function navigationCanvas() {
  return mainCanvas;
}

export function requestRender(preview) {
  queue.add(preview);
}

export function cancelRender(preview) {
  queue.delete(preview);
}

// Render waiting previews. Run once per frame, before the canvas renders.
export function updatePreviews() {
  if (!renderer || !queue.size) return;
  let done = 0;
  for (const preview of [...queue]) {
    if (done >= MAX_PER_FRAME) break;
    // Off the page or on a hidden card: it asks again when shown.
    if (!preview.canvas.isConnected || !preview.canvas.offsetParent) {
      queue.delete(preview);
      continue;
    }
    queue.delete(preview);
    if (draw(preview)) done++;
  }
}

function draw({ canvas, scene, camera, width, height }) {
  if (!width || !height) return false;
  if (!target || target.width < width || target.height < height) {
    target?.dispose();
    target = new THREE.WebGLRenderTarget(Math.max(width, target?.width ?? 0), Math.max(height, target?.height ?? 0), {
      depthBuffer: true,
    });
    // sRGB storage, so the read-back bytes match what the screen would show.
    target.texture.colorSpace = THREE.SRGBColorSpace;
  }
  const previous = renderer.getRenderTarget();
  target.viewport.set(0, 0, width, height);
  target.scissor.set(0, 0, width, height);
  target.scissorTest = true;
  renderer.setRenderTarget(target);
  renderer.render(scene, camera);
  if (pixels.length < width * height * 4) pixels = new Uint8Array(width * height * 4);
  renderer.readRenderTargetPixels(target, 0, 0, width, height, pixels);
  renderer.setRenderTarget(previous);

  // WebGL rows run bottom-up; canvas rows top-down.
  const image = new ImageData(width, height);
  const row = width * 4;
  for (let y = 0; y < height; y++) {
    image.data.set(pixels.subarray((height - 1 - y) * row, (height - y) * row), y * row);
  }
  if (canvas.width !== width) canvas.width = width;
  if (canvas.height !== height) canvas.height = height;
  canvas.getContext('2d').putImageData(image, 0, 0);
  return true;
}
