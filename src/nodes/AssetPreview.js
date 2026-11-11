import { MeshPreview } from '../preview/MeshPreview.js';
import { iconHtml } from '../ui/icons.js';

// The preview widget inside a concept card for the files the agent attached
// to it (mindover_assets, DESIGN §7). `assets` is [{ path, type, v }] with
// type 'text' | 'image' | 'mesh'; files are served by the host at /asset/.
//
// One asset shows at a time; with several, a row of tabs picks it. Only the
// shown one loads. A caption names the file (full path on hover). An "x" in
// the view's corner clears the shown preview (onClear): the card drops it and
// the concept is no longer done, so it runs again on the next Action. The
// file itself stays where it is.

const TEXT_LIMIT = 4000; // characters of a text asset shown
const CLEAR_TITLE = 'Clear this preview: the node will run again on the next Action (the file is kept)';

export function assetUrl({ path, v }) {
  return `/asset/${encodeURIComponent(path)}?v=${v ?? 0}`;
}

const fileName = (path) => path.split('/').pop();

export class AssetPreview {
  constructor() {
    this.assets = [];
    this.key = '';
    this.active = 0;
    this.view = null; // { element, dispose?, shown? } for the shown asset

    this.element = document.createElement('div');
    this.element.className = 'asset-preview';
    this.tabs = document.createElement('div');
    this.tabs.className = 'asset-tabs';
    this.frame = document.createElement('div');
    this.frame.className = 'asset-view';
    this.caption = document.createElement('div');
    this.caption.className = 'asset-caption';
    this.element.append(this.tabs, this.frame, this.caption);

    this.onClear = null; // (asset) => void, set by the card
    this.clearButton = document.createElement('button');
    this.clearButton.type = 'button';
    this.clearButton.className = 'asset-clear';
    this.clearButton.title = CLEAR_TITLE;
    this.clearButton.setAttribute('aria-label', 'Clear this preview');
    this.clearButton.innerHTML = iconHtml('clearSmall');
    this.clearButton.addEventListener('mousedown', (e) => e.preventDefault()); // keep focus in the card's fields
    this.clearButton.addEventListener('pointerdown', (e) => e.stopPropagation());
    this.clearButton.addEventListener('click', () => {
      const asset = this.assets[this.active];
      if (asset) this.onClear?.(asset);
    });

    this.tabs.addEventListener('mousedown', (e) => e.preventDefault()); // keep focus in the card's fields
    this.tabs.addEventListener('pointerdown', (e) => e.stopPropagation());
    this.tabs.addEventListener('click', (e) => {
      const tab = e.target.closest('[data-index]');
      if (tab) this.show(Number(tab.dataset.index));
    });
  }

  // Rebuild only when the list really changed (paths, types or versions).
  setAssets(assets) {
    const key = JSON.stringify(assets);
    if (key === this.key) return;
    const current = this.assets[this.active]?.path;
    this.key = key;
    this.assets = assets;
    this.tabs.replaceChildren(
      ...assets.map((asset, i) => {
        const tab = document.createElement('button');
        tab.type = 'button';
        tab.className = 'asset-tab';
        tab.dataset.index = i;
        tab.title = asset.path;
        tab.innerHTML = '<span></span>';
        tab.firstChild.textContent = fileName(asset.path);
        return tab;
      })
    );
    this.tabs.hidden = assets.length < 2;
    const keep = assets.findIndex((a) => a.path === current);
    this.show(keep === -1 ? 0 : keep, true);
  }

  show(index, force = false) {
    if (index === this.active && !force) return;
    this.active = index;
    for (const tab of this.tabs.children) tab.classList.toggle('active', Number(tab.dataset.index) === index);
    this.view?.dispose?.();
    this.view = null;
    this.frame.replaceChildren();
    const asset = this.assets[index];
    if (!asset) return;
    this.caption.textContent = fileName(asset.path);
    this.caption.title = asset.path;
    this.frame.dataset.type = asset.type;
    this.view = createView(asset, (message) => this.showError(message));
    this.frame.append(this.view.element, this.clearButton);
  }

  // A broken preview can still be cleared.
  showError(message) {
    const error = document.createElement('div');
    error.className = 'asset-error';
    error.textContent = message;
    this.view?.dispose?.();
    this.view = null;
    this.frame.replaceChildren(error, this.clearButton);
  }

  // The card became visible again (map switched back): redraw a mesh.
  shown() {
    this.view?.shown?.();
  }

  dispose() {
    this.view?.dispose?.();
    this.view = null;
    this.element.remove();
  }
}

function createView(asset, onError) {
  const url = assetUrl(asset);
  if (asset.type === 'image') {
    const img = document.createElement('img');
    img.className = 'asset-image';
    img.alt = fileName(asset.path);
    img.draggable = false;
    img.addEventListener('error', () => onError("Couldn't load the image"));
    img.src = url;
    return { element: img };
  }
  if (asset.type === 'mesh') {
    const mesh = new MeshPreview();
    mesh.onError = onError;
    mesh.load(url);
    return { element: mesh.canvas, dispose: () => mesh.dispose(), shown: () => mesh.requestRender() };
  }
  // Plain text: the start of the file.
  const pre = document.createElement('pre');
  pre.className = 'asset-text';
  let cancelled = false;
  fetch(url)
    .then((res) => (res.ok ? res.text() : Promise.reject(new Error(`HTTP ${res.status}`))))
    .then((text) => {
      if (cancelled) return;
      pre.textContent = text.length > TEXT_LIMIT ? `${text.slice(0, TEXT_LIMIT)}\n…` : text;
      if (!text) pre.textContent = '(empty file)';
    })
    .catch((err) => !cancelled && onError(`Couldn't load the file (${err.message})`));
  return { element: pre, dispose: () => (cancelled = true) };
}
