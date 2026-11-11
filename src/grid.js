import * as THREE from 'three';
import { GRID } from './defs.js';

// Infinite XY grid drawn as a full-screen quad behind everything else.
// One kind of line, all the same colour and weight. Spacing is GRID.size at
// 100% zoom and halves or doubles as you zoom, so lines always fall on
// multiples of the default size and stay within ~0.7–1.4× of it on screen.
// Lines are dashed, with thickness and dash pattern in CSS pixels
// (src/defs.js), drawn without antialiasing. Dashes are measured from the
// nearest line intersection, so every crossing shows a "+" and the pattern
// doesn't slide there while zooming.


const vertexShader = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = vec4(position.xy, 0.0, 1.0);
  }
`;

const fragmentShader = /* glsl */ `
  uniform vec2 uCenter;
  uniform vec2 uViewSize;
  uniform float uWorldPerPx;
  uniform float uSpacing;
  uniform vec3 uColor;
  uniform float uThickness;
  uniform float uDash;
  uniform float uGap;
  varying vec2 vUv;

  // Distance in screen px from p to the nearest multiple of spacing.
  vec2 distPx(vec2 p, float spacing) {
    return abs(fract(p / spacing - 0.5) - 0.5) * spacing / uWorldPerPx;
  }

  // 1 inside a dash, 0 in a gap, hard-edged (dry pixels); t = px from the
  // nearest crossing.
  float dash(float t) {
    float s = mod(t + uDash * 0.5, uDash + uGap);
    return 1.0 - step(uDash, s);
  }

  // Coverage of dashed lines every 'spacing' world units. Dashes are
  // centred on the crossings.
  float dashedGrid(vec2 p, float spacing) {
    vec2 d = distPx(p, spacing);
    vec2 along = distPx(p, spacing);
    vec2 line = 1.0 - step(uThickness * 0.5, d); // hard edges, no antialiasing
    // Vertical lines (x = const) are dashed along y, horizontal ones along x.
    return max(line.x * dash(along.y), line.y * dash(along.x));
  }

  void main() {
    vec2 p = uCenter + (vUv - 0.5) * uViewSize;

    float alpha = dashedGrid(p, uSpacing);

    if (alpha <= 0.0) discard;
    gl_FragColor = vec4(uColor, alpha);
  }
`;

export function createGrid() {
  const material = new THREE.ShaderMaterial({
    vertexShader,
    fragmentShader,
    transparent: true,
    depthTest: false,
    depthWrite: false,
    uniforms: {
      uCenter: { value: new THREE.Vector2() },
      uViewSize: { value: new THREE.Vector2(1, 1) },
      uWorldPerPx: { value: 1 },
      uSpacing: { value: GRID.size },
      // The shader writes this value to the screen as is, so skip three's
      // sRGB → linear conversion: the hex in defs.js is the colour you see.
      uColor: { value: new THREE.Color().setHex(GRID.color, THREE.LinearSRGBColorSpace) },
      uThickness: { value: GRID.thickness },
      uDash: { value: GRID.dash },
      uGap: { value: GRID.gap },
    },
  });

  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), material);
  mesh.frustumCulled = false;
  mesh.renderOrder = -1;

  function update(camera) {
    const u = material.uniforms;
    u.uCenter.value.set(camera.position.x, camera.position.y);
    u.uViewSize.value.set(
      (camera.right - camera.left) / camera.zoom,
      (camera.top - camera.bottom) / camera.zoom
    );
    // World units are CSS px at zoom 1, so defs.js sizes are CSS px and
    // look the same on high-DPI screens.
    u.uWorldPerPx.value = 1 / camera.zoom;

    // Power-of-two multiple of the default size closest to it on screen.
    u.uSpacing.value = GRID.size * Math.pow(2, Math.round(Math.log2(1 / camera.zoom)));
  }

  return { mesh, update };
}
