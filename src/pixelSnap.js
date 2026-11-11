// Whole-pixel widths for boxes sized by their text.
//
// Text advances are fractional, so a button or pill that fits its label is
// e.g. 183.11px wide: its far edge (and, when it is right-aligned, its whole
// box) lands between pixels and its stepped corners blend. This rounds such
// boxes up to whole pixels with a min-width, re-measured whenever they
// resize or their text changes (label edits, new text). Fires a bubbling 'pixelsnap' event when a
// box changes size.

const SELECTOR = [
  '.hook',
  '.hook-label', // the dot after it must start on a whole pixel
  '.panel-button',
  '.panel-button > span', // labels: whatever follows them starts on a whole pixel
  '.pending-badge',
  '.root-pending',
  '.chat-unread',
  '.chat-message',
  '.concept-proposal button',
  '.root-actions button',
].join(', ');

export function snapTextBoxes(root = document.body) {
  // Snapping inside the ResizeObserver callback would resize the observed
  // boxes again in the same frame ("ResizeObserver loop" errors), so
  // observations are queued and handled on the next animation frame.
  const queue = new Set();
  let scheduled = false;

  const snap = (el) => {
    const before = el.style.minWidth;
    el.style.minWidth = '';
    // The used width in layout px, unrounded (offsetWidth would be rounded).
    const width = parseFloat(getComputedStyle(el).width);
    el.style.minWidth = width && !Number.isInteger(width) ? `${Math.ceil(width)}px` : '';
    // Let owners re-lay out around the new size (hook pills move their dot).
    if (el.style.minWidth !== before) el.dispatchEvent(new Event('pixelsnap', { bubbles: true }));
  };

  const flush = () => {
    scheduled = false;
    const elements = [...queue];
    queue.clear();
    for (const el of elements) if (el.isConnected) snap(el);
  };

  const enqueue = (el) => {
    queue.add(el);
    if (!scheduled) {
      scheduled = true;
      requestAnimationFrame(flush);
    }
  };

  const resizes = new ResizeObserver((entries) => {
    for (const { target } of entries) enqueue(target);
  });
  const watch = (node) => {
    if (!(node instanceof Element)) return;
    if (node.matches(SELECTOR)) resizes.observe(node);
    for (const el of node.querySelectorAll(SELECTOR)) resizes.observe(el);
  };

  watch(root);
  new MutationObserver((mutations) => {
    for (const m of mutations) {
      for (const node of m.addedNodes) watch(node);
      // Shorter text: a box held by its min-width doesn't shrink, so the
      // ResizeObserver never sees it. Re-snap the boxes around the change,
      // innermost first (a pill is measured after its label).
      for (let el = m.target instanceof Element ? m.target : m.target.parentElement; el; el = el.parentElement) {
        if (el.matches(SELECTOR)) enqueue(el);
      }
    }
  }).observe(root, { childList: true, subtree: true, characterData: true });
}
