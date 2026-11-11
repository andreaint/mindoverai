// Pixel-exact shapes for CSS. Browsers antialias border-radius, so rounded
// shapes are clip-paths instead: polygons whose corners are pixel staircases
// tracing a circle, with every edge on a whole pixel ("dry" pixels).
// Coordinates use calc(100% - Npx), so one polygon fits any element size.

// How far in from the edge each pixel row of a corner starts, for radius r.
// Row 0 is the outermost row.
function insets(r) {
  const rows = [];
  for (let y = 0; y < r; y++) {
    const dy = r - (y + 0.5);
    rows.push(Math.round(r - Math.sqrt(Math.max(0, r * r - dy * dy))));
  }
  return rows;
}

// Points (as [x, y] CSS lengths) of a rounded rectangle traced clockwise from
// the top-left corner, inset by `pad` px on every side. `radii` is a number
// or [topLeft, topRight, bottomRight, bottomLeft].
function outline(radii, pad = 0) {
  const [tl, tr, br, bl] = (Array.isArray(radii) ? radii : [radii, radii, radii, radii]).map((r) =>
    Math.max(0, Math.round(r))
  );
  const near = (n) => `${n + pad}px`;
  const far = (n) => `calc(100% - ${n + pad}px)`;
  const pts = [];
  // Top-left: up the staircase from the left edge to the top edge.
  const a = insets(tl);
  if (!tl) pts.push([near(0), near(0)]);
  for (let y = tl - 1; y >= 0; y--) pts.push([near(a[y]), near(y + 1)], [near(a[y]), near(y)]);
  // Top-right: down from the top edge to the right edge.
  const b = insets(tr);
  if (!tr) pts.push([far(0), near(0)]);
  for (let y = 0; y < tr; y++) pts.push([far(b[y]), near(y)], [far(b[y]), near(y + 1)]);
  // Bottom-right: from the right edge to the bottom edge.
  const c = insets(br);
  if (!br) pts.push([far(0), far(0)]);
  for (let y = br - 1; y >= 0; y--) pts.push([far(c[y]), far(y + 1)], [far(c[y]), far(y)]);
  // Bottom-left: from the bottom edge up to the left edge.
  const d = insets(bl);
  if (!bl) pts.push([near(0), far(0)]);
  for (let y = 0; y < bl; y++) pts.push([near(d[y]), far(y)], [near(d[y]), far(y + 1)]);
  return pts;
}

const list = (pts) => pts.map(([x, y]) => `${x} ${y}`).join(', ');

// A filled rounded rectangle.
export function pixelShape(radii) {
  return `polygon(${list(outline(radii))})`;
}

// A ring `width` px thick along the inside of a rounded rectangle: the outer
// outline and the inner one (radius reduced by the width) in one even-odd
// polygon, joined by a zero-width seam.
export function pixelRing(radii, width) {
  const inner = (Array.isArray(radii) ? radii : [radii, radii, radii, radii]).map((r) => Math.max(0, r - width));
  const outer = outline(radii);
  const hole = outline(inner, width);
  return `polygon(evenodd, ${list(outer)}, ${list([outer[0], hole[0]])}, ${list(hole)}, ${list([hole[0], outer[0]])})`;
}

// The shapes the stylesheet uses, published as CSS variables:
//   --px-r<N>             rounded rectangle with radius N
//   --px-ring-<N>-<W>     ring W px thick inside radius N
//   --px-bubble-user / --px-bubble-agent   chat bubbles (one tight corner)
const RADII = [4, 5, 6, 7, 8, 9, 10];
const RINGS = [[10, 4], [10, 2], [9, 2], [6, 2], [0, 2]];

export function applyPixelShapes(root = document.documentElement) {
  for (const r of RADII) root.style.setProperty(`--px-r${r}`, pixelShape(r));
  for (const [r, w] of RINGS) root.style.setProperty(`--px-ring-${r}-${w}`, pixelRing(r, w));
  root.style.setProperty('--px-bubble-user', pixelShape([10, 10, 3, 10]));
  root.style.setProperty('--px-bubble-agent', pixelShape([10, 10, 10, 3]));
}
