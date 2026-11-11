import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { DRACOLoader } from 'three/addons/loaders/DRACOLoader.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';
import { COLORS } from '../defs.js';
import { uiScale } from '../display.js';
import { cancelRender, navigationCanvas, requestRender } from './PreviewRenderer.js';

// A .glb asset in a card: grey background, a dark grid under the model, and
// left-drag to orbit around it (rotate only: the wheel and the other buttons
// still belong to the canvas). Frames come from the shared PreviewRenderer.

// Compressed meshes: Draco (KHR_draco_mesh_compression) decodes in a worker
// with the decoder copied from three/examples/jsm/libs/draco into
// public/draco (served locally, no CDN); meshopt (EXT_meshopt_compression)
// is plain JS.
const draco = new DRACOLoader().setDecoderPath(`${import.meta.env.BASE_URL}draco/`);
const loader = new GLTFLoader().setDRACOLoader(draco).setMeshoptDecoder(MeshoptDecoder);

export class MeshPreview {
  constructor() {
    this.canvas = document.createElement('canvas');
    this.canvas.className = 'asset-mesh';
    this.width = 0;
    this.height = 0;
    this.disposed = false;

    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(COLORS.previewBackground);
    this.scene.add(new THREE.HemisphereLight(0xffffff, COLORS.previewGrid, 2));
    const sun = new THREE.DirectionalLight(0xffffff, 2);
    sun.position.set(3, 5, 4);
    this.scene.add(sun);

    this.camera = new THREE.PerspectiveCamera(40, 4 / 3, 0.01, 1000);
    this.camera.position.set(2, 1.5, 2.5);
    this.grid = this.makeGrid(2);
    this.scene.add(this.grid);

    this.controls = new OrbitControls(this.camera, this.canvas);
    this.controls.enableZoom = false;
    this.controls.enablePan = false;
    this.controls.enableDamping = false; // frames only on input
    this.controls.mouseButtons = { LEFT: THREE.MOUSE.ROTATE, MIDDLE: null, RIGHT: null };
    this.controls.addEventListener('change', () => this.requestRender());

    this.forwardNavigation();
    this.resizes = new ResizeObserver(() => this.resize());
    this.resizes.observe(this.canvas);
  }

  makeGrid(size) {
    return new THREE.GridHelper(size, 10, COLORS.previewGrid, COLORS.previewGrid);
  }

  // The canvas navigation listens on the WebGL canvas: hand it the wheel and
  // the middle (pan) and right (zoom) buttons pressed over the preview.
  forwardNavigation() {
    const target = () => navigationCanvas();
    this.canvas.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault();
        target()?.dispatchEvent(new WheelEvent('wheel', e));
      },
      { passive: false }
    );
    // Capture phase, so OrbitControls never sees the other buttons: it would
    // track the pointer and, missing its release, stop orbiting afterwards.
    this.canvas.addEventListener(
      'pointerdown',
      (e) => {
        if (e.button === 0) return;
        e.stopImmediatePropagation();
        e.preventDefault();
        target()?.dispatchEvent(new PointerEvent('pointerdown', e));
      },
      { capture: true }
    );
    this.canvas.addEventListener('contextmenu', (e) => e.preventDefault());
  }

  async load(url) {
    try {
      const gltf = await loader.loadAsync(url);
      if (this.disposed) {
        disposeObject(gltf.scene);
        return;
      }
      this.model = gltf.scene;
      this.scene.add(this.model);
      this.frame();
      this.requestRender();
    } catch (err) {
      this.onError?.(`Couldn't load the mesh (${err.message ?? err})`);
    }
  }

  // Centre the model on the origin, rest it on the grid, and back the camera
  // off to fit its bounding sphere.
  frame() {
    const box = new THREE.Box3().setFromObject(this.model);
    if (box.isEmpty()) return;
    const centre = box.getCenter(new THREE.Vector3());
    this.model.position.sub(new THREE.Vector3(centre.x, box.min.y, centre.z));
    const size = box.getSize(new THREE.Vector3());
    const radius = Math.max(size.length() / 2, 1e-3);

    this.scene.remove(this.grid);
    this.grid.geometry.dispose();
    this.grid.material.dispose();
    this.grid = this.makeGrid(Math.max(size.x, size.z) * 2 || 2);
    this.scene.add(this.grid);

    const target = new THREE.Vector3(0, size.y / 2, 0);
    const distance = radius / Math.sin(THREE.MathUtils.degToRad(this.camera.fov / 2));
    const direction = new THREE.Vector3(1, 0.7, 1.2).normalize();
    this.camera.position.copy(target).addScaledVector(direction, distance);
    this.camera.near = distance / 100;
    this.camera.far = distance * 100;
    this.camera.updateProjectionMatrix();
    this.controls.target.copy(target);
    this.controls.update();
  }

  // Backing size: the canvas's layout size in physical pixels, whole pixels
  // (src/display.js), so nothing resamples at 100% zoom.
  resize() {
    const scale = uiScale();
    const width = Math.round(this.canvas.clientWidth * scale);
    const height = Math.round(this.canvas.clientHeight * scale);
    if (!width || !height || (width === this.width && height === this.height)) return;
    this.width = width;
    this.height = height;
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
    this.requestRender();
  }

  requestRender() {
    if (!this.disposed) requestRender(this);
  }

  dispose() {
    this.disposed = true;
    cancelRender(this);
    this.resizes.disconnect();
    this.controls.dispose();
    disposeObject(this.scene);
    this.canvas.remove();
  }
}

function disposeObject(root) {
  root.traverse((object) => {
    object.geometry?.dispose();
    for (const material of [object.material].flat().filter(Boolean)) {
      for (const value of Object.values(material)) if (value?.isTexture) value.dispose();
      material.dispose();
    }
  });
}
