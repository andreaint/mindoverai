import { BaseNode } from './BaseNode.js';
import { AssetPreview } from './AssetPreview.js';
import { promptKey } from '../../shared/promptKey.js';
import { iconHtml } from '../ui/icons.js';

// A concept on the map (DESIGN §3), drawn as an HTML card in the node layer:
//   - a name row on top (`title`), wrapping onto several lines when long
//   - a body (`note`): free text that guides the agent
//   - a meta line with `kind` and code `refs`, when set (by the agent)
//   - for agent proposals, an accept/reject bar on top
//   - previews of files the agent generated for it (`assets`, a layout field
//     set by the host; see AssetPreview.js), under the body
//   - a green dot (top right) while those outputs came from the concept's
//     current prompt (`assetsPrompt`, shared/promptKey.js): an action graph
//     won't run it again until its title or note changes
//
// Two view modes:
//   - collapsed: compact card; the body shows as a short clipped preview.
//     Fields are read-only and ignore the pointer, so the card can be dragged.
//   - expanded: editable, larger, and resizable from the bottom-right corner.
//     Entered by double-click, the expand button, or right after creation.

// Semantic fields, in serialization order. Empty optionals are omitted.
const FIELDS = ['title', 'note', 'kind', 'parent', 'ordered', 'refs', 'origin', 'status'];

const TITLE_PLACEHOLDER = 'Concept name';
const NOTE_PLACEHOLDER = 'Describe this concept for the agent…';

const DONE_TITLE = "This node won't regenerate its content unless its prompt is changed.";

const DEFAULT_EXPANDED_SIZE = { width: 320, height: 260 };
const MIN_EXPANDED_SIZE = { width: 200, height: 120 };

// Both icons are in the button; CSS shows the one for the current mode.
const EXPAND_ICON = `${iconHtml('expandSmall', 'icon-expand')}${iconHtml('collapseSmall', 'icon-collapse')}`;

function createField(className, placeholder) {
  const field = document.createElement('textarea');
  field.className = className;
  field.placeholder = placeholder;
  field.rows = 1;
  field.readOnly = true;
  field.tabIndex = -1;
  field.spellcheck = false;
  return field;
}

// Grow a textarea to fit its content. scrollHeight excludes borders, so add
// them back for border-box sizing. CSS max-height may still clip it.
function autosize(field) {
  field.style.height = 'auto';
  field.style.height = `${field.scrollHeight + field.offsetHeight - field.clientHeight}px`;
}

function buildCard(element) {
  element.classList.add('concept');

  const expandButton = document.createElement('button');
  expandButton.type = 'button';
  expandButton.className = 'concept-expand';
  expandButton.title = 'Expand';
  expandButton.setAttribute('aria-label', 'Expand');
  expandButton.innerHTML = EXPAND_ICON;

  const proposal = document.createElement('div');
  proposal.className = 'concept-proposal';
  proposal.innerHTML = `
    <span>Agent proposal</span>
    <button type="button" class="proposal-accept" title="Accept"><span>Accept</span></button>
    <button type="button" class="proposal-reject" title="Reject"><span>Reject</span></button>`;

  const title = createField('concept-title', TITLE_PLACEHOLDER);
  const meta = document.createElement('div');
  meta.className = 'concept-meta';
  const note = createField('concept-note', NOTE_PLACEHOLDER);

  const resizeHandle = document.createElement('div');
  resizeHandle.className = 'concept-resize';
  resizeHandle.setAttribute('aria-hidden', 'true');

  // Shown while the concept is done (its outputs came from its current prompt).
  const doneDot = document.createElement('span');
  doneDot.className = 'concept-done';
  doneDot.title = DONE_TITLE;

  element.append(proposal, expandButton, doneDot, title, meta, note, resizeHandle);
  return { expandButton, proposal, title, meta, note, resizeHandle };
}

// Mouse presses on card controls must not move focus out of the text fields.
function keepFocus(el) {
  el.addEventListener('mousedown', (e) => e.preventDefault());
}

export class ConceptNode extends BaseNode {
  static type = 'concept';

  constructor({
    id,
    x,
    y,
    hookSides,
    expandedSize = null,
    assets = null,
    assetsPrompt = null,
    title = '',
    origin = 'user',
    status = 'draft',
    ...fields
  }) {
    super({ id, x, y, hookSides });
    this.title = title;
    this.origin = origin;
    this.status = status;
    this.expanded = false;
    this.expandedSize = expandedSize; // layout; null until the user resizes

    const { expandButton, proposal, title: titleField, meta, note, resizeHandle } = buildCard(this.element);
    this.fields = { title: titleField, note };
    this.proposalBar = proposal;
    this.metaLine = meta;
    this.expandButton = expandButton;
    this.resizeHandle = resizeHandle;

    this.assets = null; // [{ path, type, v }] the agent attached (layout)
    this.assetsPrompt = null; // promptKey() of the prompt those came from (layout)
    this.preview = null; // AssetPreview while there are assets

    this.bindFields();
    this.bindControls();
    this.applyFields(fields);
    this.setAssets(assets, assetsPrompt);
  }

  // --- Asset previews ---

  // From the host (layout). null or [] removes the preview. `prompt` is the
  // key of the prompt the assets came from; undefined keeps the current one.
  setAssets(assets, prompt) {
    this.assets = assets?.length ? assets.map((a) => ({ ...a })) : null;
    if (prompt !== undefined) this.assetsPrompt = prompt ?? null;
    this.renderDone();
    if (!this.assets) {
      this.preview?.dispose();
      this.preview = null;
      return;
    }
    if (!this.preview) {
      this.preview = new AssetPreview();
      this.preview.onClear = (asset) => this.clearAsset(asset.path);
      this.element.insertBefore(this.preview.element, this.metaLine);
    }
    this.preview.setAssets(this.assets);
  }

  // The user cleared one preview: drop it, and the done state with it, since
  // an output was discarded the concept must run again. The layout diff
  // carries this to the host, which stops serving the file. The file stays.
  clearAsset(path) {
    const remaining = (this.assets ?? []).filter((a) => a.path !== path);
    this.setAssets(remaining.length ? remaining : null, null);
  }

  // Done: outputs from the prompt the concept has now. The same test as the
  // host's (server/actionGraph.js isDone), so the dot means what Action does.
  get done() {
    return Boolean(this.assets && this.assetsPrompt && this.assetsPrompt === promptKey(this.title, this.note));
  }

  renderDone() {
    this.element.classList.toggle('done', this.done);
  }

  onShown() {
    this.preview?.shown();
  }

  dispose() {
    this.preview?.dispose();
    super.dispose();
  }

  // Translucent preview used by the New Concept tool. Not a node.
  static createGhostElement() {
    const element = document.createElement('div');
    element.className = 'node ghost';
    buildCard(element);
    return element;
  }

  static fromData(data, layout = {}) {
    return new ConceptNode({ ...data, ...layout });
  }

  bindFields() {
    const { title, note } = this.fields;

    title.addEventListener('input', () => {
      // The name is a single logical line; it only wraps visually.
      if (title.value.includes('\n')) title.value = title.value.replace(/\s*\n\s*/g, ' ');
      this.title = title.value;
      this.layoutFields();
      this.renderDone(); // a changed prompt is no longer done
    });
    note.addEventListener('input', () => {
      this.note = note.value;
      this.layoutFields();
      this.renderDone();
    });

    title.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        note.focus();
      }
    });
    for (const field of [title, note]) {
      field.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
          e.stopPropagation();
          this.collapse();
        }
      });
    }
  }

  bindControls() {
    const { expandButton, resizeHandle } = this;

    // Accept/reject are handled by the map, which owns proposals.
    for (const [selector, type] of [['.proposal-accept', 'proposalaccept'], ['.proposal-reject', 'proposalreject']]) {
      const button = this.proposalBar.querySelector(selector);
      keepFocus(button);
      button.addEventListener('pointerdown', (e) => e.stopPropagation());
      button.addEventListener('click', () => {
        this.element.dispatchEvent(new CustomEvent(type, { bubbles: true, detail: this }));
      });
    }

    keepFocus(expandButton);
    expandButton.addEventListener('click', () => {
      if (this.expanded) this.collapse();
      else this.expand();
    });

    // Resize from the bottom-right corner while expanded.
    keepFocus(resizeHandle);
    let start = null;
    resizeHandle.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || !this.expanded) return;
      e.preventDefault();
      resizeHandle.setPointerCapture(e.pointerId);
      // On-screen px per world unit, i.e. the camera zoom.
      const scale = this.element.getBoundingClientRect().width / this.element.offsetWidth;
      start = {
        x: e.clientX,
        y: e.clientY,
        width: this.element.offsetWidth,
        height: this.element.offsetHeight,
        scale,
      };
    });
    resizeHandle.addEventListener('pointermove', (e) => {
      if (!start) return;
      this.resizeTo(
        start.width + (e.clientX - start.x) / start.scale,
        start.height + (e.clientY - start.y) / start.scale
      );
    });
    const endResize = (e) => {
      if (!start) return;
      start = null;
      resizeHandle.releasePointerCapture(e.pointerId);
    };
    resizeHandle.addEventListener('pointerup', endResize);
    resizeHandle.addEventListener('pointercancel', endResize);
  }

  onMount() {
    this.render();
  }

  // --- View modes ---

  expand(field = 'title') {
    if (!this.expanded) {
      this.expanded = true;
      this.element.classList.add('expanded');
      this.expandButton.title = 'Collapse';
      this.expandButton.setAttribute('aria-label', 'Collapse');
      for (const f of Object.values(this.fields)) {
        f.readOnly = false;
        f.tabIndex = 0;
      }
      this.applySize();
      this.layoutFields();
      // Lets the map keep a single expanded node.
      this.element.dispatchEvent(new CustomEvent('nodeexpand', { bubbles: true, detail: this }));
    }
    const target = this.fields[field];
    target.focus();
    target.setSelectionRange(target.value.length, target.value.length);
  }

  collapse() {
    if (!this.expanded) return;
    this.expanded = false;
    this.element.classList.remove('expanded');
    this.expandButton.title = 'Expand';
    this.expandButton.setAttribute('aria-label', 'Expand');
    if (this.element.contains(document.activeElement)) document.activeElement.blur();
    for (const f of Object.values(this.fields)) {
      f.readOnly = true;
      f.tabIndex = -1;
    }
    this.title = this.title.trim();
    this.note = this.note?.trim();
    this.applySize();
    this.render();
    this.fields.note.scrollTop = 0;
  }

  resizeTo(width, height) {
    this.expandedSize = {
      width: Math.round(Math.max(MIN_EXPANDED_SIZE.width, width)),
      height: Math.round(Math.max(MIN_EXPANDED_SIZE.height, height)),
    };
    this.applySize();
  }

  // Collapsed cards size to their content; expanded cards use expandedSize.
  applySize() {
    const size = this.expandedSize ?? DEFAULT_EXPANDED_SIZE;
    this.element.style.width = this.expanded ? `${size.width}px` : '';
    this.element.style.height = this.expanded ? `${size.height}px` : '';
  }

  // --- Rendering ---

  // Push field values into the card.
  render() {
    const { title, note } = this.fields;
    title.value = this.title ?? '';
    note.value = this.note ?? '';
    this.element.classList.toggle('proposed', this.status === 'proposed');
    this.renderDone();
    const meta = [this.kind, ...(this.refs ?? []).map((ref) => `@${ref}`)].filter(Boolean);
    this.metaLine.textContent = meta.join('  ·  ');
    this.metaLine.hidden = !meta.length;
    this.layoutFields();
  }

  layoutFields() {
    const { title, note } = this.fields;
    note.classList.toggle('empty', !note.value);
    autosize(title);
    if (this.expanded) {
      // The body fills the remaining height and scrolls.
      note.style.height = '';
      note.classList.remove('clipped');
    } else {
      autosize(note);
      note.classList.toggle('clipped', note.scrollHeight > note.clientHeight);
    }
  }

  // --- Serialization ---

  // Only known semantic fields may be set, so incoming diffs can't clobber
  // internals such as `element`.
  applyFields(fields) {
    const known = {};
    for (const key of [...FIELDS, 'hooks']) if (key in fields) known[key] = fields[key];
    super.applyFields(known);
    this.render();
  }

  serialize() {
    const data = super.serialize();
    for (const key of FIELDS) {
      const value = this[key];
      // The title is required, so it is kept even while empty.
      if (key !== 'title' && (value === undefined || value === null || value === '')) continue;
      if (Array.isArray(value) && value.length === 0) continue;
      data[key] = value ?? '';
    }
    return data;
  }

  serializeLayout() {
    const layout = super.serializeLayout();
    if (this.expandedSize) layout.expandedSize = { ...this.expandedSize };
    // As received, so the layout diff never sends it back changed.
    if (this.assets) layout.assets = this.assets.map((a) => ({ ...a }));
    if (this.assetsPrompt) layout.assetsPrompt = this.assetsPrompt;
    return layout;
  }
}
