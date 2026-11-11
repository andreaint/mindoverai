import { ToolManager } from '../tools/ToolManager.js';
import { iconHtml } from './icons.js';

// Tool buttons floating at the top left of the canvas, with no panel behind
// them. Clicking a button arms its tool in the ToolManager; the active
// tool's button stays highlighted.

const TOOLS = [
  { tool: ToolManager.Tools.NewConceptNode, label: 'New concept', icon: iconHtml('new') },];

export class ToolPalette {
  constructor(parent, toolManager, tools = TOOLS) {
    this.toolManager = toolManager;
    this.buttons = new Map(); // tool -> button

    this.element = document.createElement('div');
    this.element.className = 'tool-palette';
    this.element.setAttribute('role', 'toolbar');
    this.element.setAttribute('aria-label', 'Tools');

    for (const { tool, label, icon } of tools) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'tool-button';
      button.title = label;
      button.setAttribute('aria-label', label);
      button.setAttribute('aria-pressed', 'false');
      button.innerHTML = icon;
      button.addEventListener('click', () => toolManager.toggle(tool));
      this.buttons.set(tool, button);
      this.element.appendChild(button);
    }

    parent.appendChild(this.element);
    this.unsubscribe = toolManager.onChange((active) => this.render(active));
  }

  render(active) {
    for (const [tool, button] of this.buttons) {
      const on = tool === active;
      button.classList.toggle('active', on);
      button.setAttribute('aria-pressed', String(on));
    }
  }

  dispose() {
    this.unsubscribe();
    this.element.remove();
  }
}
