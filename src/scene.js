import * as THREE from 'three';
import { createCanvasControls } from './controls.js';
import { createGrid } from './grid.js';
import { createNodeLayer } from './nodeLayer.js';
import { COLORS } from './defs.js';
import { uiScale, visualScale, watchDisplayScale } from './display.js';

// World units map 1:1 to CSS pixels at zoom 1.
const CAMERA_DEPTH = 1000;

export function createScene(container) {
  // No antialiasing: dry pixels everywhere.
  const renderer = new THREE.WebGLRenderer({ antialias: false });
  // Whole physical pixels per UI pixel (src/display.js), so nothing resamples.
  renderer.setPixelRatio(uiScale());
  renderer.setSize(container.clientWidth, container.clientHeight);
  container.appendChild(renderer.domElement);

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(COLORS.background);

  // Orthographic camera looking down -Z at the XY plane.
  const camera = new THREE.OrthographicCamera(0, 0, 0, 0, 0.1, CAMERA_DEPTH * 2);
  camera.position.set(0, 0, CAMERA_DEPTH);
  camera.lookAt(0, 0, 0);
  setFrustum();

  const controls = createCanvasControls(camera, renderer.domElement);

  const grid = createGrid();
  scene.add(grid.mesh);

  // Nodes are HTML cards in an overlay that follows the camera.
  const nodeLayer = createNodeLayer(container);

  const updaters = [];

  function setFrustum() {
    const w = container.clientWidth;
    const h = container.clientHeight;
    camera.left = -w / 2;
    camera.right = w / 2;
    camera.top = h / 2;
    camera.bottom = -h / 2;
    camera.updateProjectionMatrix();
  }

  function onResize() {
    setFrustum();
    renderer.setPixelRatio(uiScale());
    renderer.setSize(container.clientWidth, container.clientHeight);
  }
  window.addEventListener('resize', onResize);
  watchDisplayScale(onResize);

  // Pixel-perfect pan: render with the camera nudged (< 1px) so that world
  // pixels land on whole screen pixels. The logical camera, which input
  // moves, keeps its exact position.
  function snapCamera() {
    const w = camera.right - camera.left;
    const h = camera.top - camera.bottom;
    const z = camera.zoom;
    camera.position.x = (w / 2 - Math.round(w / 2 - camera.position.x * z)) / z;
    camera.position.y = (Math.round(h / 2 + camera.position.y * z) - h / 2) / z;
  }

  // Client (CSS pixel) coordinates to a point on the world XY plane.
  function screenToWorld(clientX, clientY) {
    const rect = renderer.domElement.getBoundingClientRect();
    const scale = visualScale(renderer.domElement); // pointer px are zoomed
    const sx = (clientX - rect.left - rect.width / 2) / scale;
    const sy = (clientY - rect.top - rect.height / 2) / scale;
    return {
      x: camera.position.x + sx / camera.zoom,
      y: camera.position.y - sy / camera.zoom,
    };
  }

  // Register a function to run every frame before rendering.
  function onUpdate(fn) {
    updaters.push(fn);
  }

  renderer.setAnimationLoop(() => {
    for (const fn of updaters) fn();
    const { x, y } = camera.position;
    snapCamera();
    grid.update(camera);
    nodeLayer.update(camera);
    renderer.render(scene, camera);
    camera.position.x = x;
    camera.position.y = y;
  });

  return {
    scene,
    camera,
    renderer,
    controls,
    nodeLayer: nodeLayer.element,
    screenToWorld,
    onUpdate,
  };
}
