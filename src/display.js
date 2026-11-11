// Pixel-perfect display scale.
//
// One UI pixel (a CSS px of layout) is drawn as a whole number of physical
// pixels: the nearest whole multiple of the screen's devicePixelRatio, at
// least 1. At 125% Windows scaling the UI draws at 1x (a little smaller than
// other apps); at 150–200% it draws at 2x. A CSS zoom on <html> makes that
// happen for the DOM; the WebGL canvas renders at the same ratio.
//
// Pointer events and getBoundingClientRect() report zoomed ("visual") px,
// while layout sizes (clientWidth, offsetWidth) stay in UI px. Code that
// mixes them divides by visualScale(element).

export function uiScale() {
  return Math.max(1, Math.round(window.devicePixelRatio || 1));
}

export function pageZoom() {
  return uiScale() / (window.devicePixelRatio || 1);
}

export function applyDisplayScale() {
  const zoom = pageZoom();
  document.documentElement.style.zoom = zoom === 1 ? '' : String(zoom);
}

// Visual px per UI px for an element (1 unless the page is zoomed).
export function visualScale(element) {
  const width = element.clientWidth || element.offsetWidth;
  return width ? element.getBoundingClientRect().width / width : 1;
}

// Re-apply when the ratio changes (browser zoom, moving to another screen).
export function watchDisplayScale(onChange) {
  let ratio = window.devicePixelRatio;
  window.addEventListener('resize', () => {
    if (window.devicePixelRatio === ratio) return;
    ratio = window.devicePixelRatio;
    applyDisplayScale();
    onChange?.();
  });
}
