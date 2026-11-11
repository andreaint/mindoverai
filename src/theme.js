import { COLORS, CONNECTION } from './defs.js';
import { applyPixelShapes } from './pixel.js';

// Publishes the colours (and sizes) from defs.js as CSS variables on :root,
// named in kebab case (nodeDivider → --node-divider), so style.css can use
// them.
export function applyTheme(root = document.documentElement) {
  for (const [name, value] of Object.entries(COLORS)) root.style.setProperty(cssName(name), cssColor(value));
  root.style.setProperty('--connection-thickness', `${CONNECTION.thickness}px`);
  applyPixelShapes(root);
}

function cssName(name) {
  return `--${name.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`;
}

export function cssColor(hex) {
  return `#${hex.toString(16).padStart(6, '0')}`;
}
