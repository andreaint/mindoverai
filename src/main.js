import { createScene } from './scene.js';
import { MindMapManager } from './MindMapManager.js';
import { ToolManager } from './tools/ToolManager.js';
import { ToolPalette } from './ui/ToolPalette.js';
import { CommitPanel } from './ui/CommitPanel.js';
import { ChatPanel } from './ui/ChatPanel.js';
import { Sidebar } from './ui/Sidebar.js';
import { HostClient } from './net/HostClient.js';
import { initPreviewRenderer, updatePreviews } from './preview/PreviewRenderer.js';
import { applyTheme } from './theme.js';
import { applyDisplayScale } from './display.js';
import { snapTextBoxes } from './pixelSnap.js';
import '@fontsource/inter/400.css';
import '@fontsource/inter/500.css';
import '@fontsource/inter/600.css';

applyDisplayScale();
applyTheme();
snapTextBoxes();

const container = document.getElementById('app');

const { scene, camera, renderer, nodeLayer, screenToWorld, onUpdate } = createScene(container);

// 3D asset previews in cards share the canvas's WebGL context.
initPreviewRenderer(renderer);

const mindMap = new MindMapManager({ scene, nodeLayer });
const tools = new ToolManager({ element: renderer.domElement, nodeLayer, mindMap, screenToWorld });
const host = new HostClient(mindMap);
new Sidebar(document.body, { mindMap, host });
new ToolPalette(document.body, tools);
new CommitPanel(document.body, { mindMap, host, screenToWorld });
new ChatPanel(document.body, host);

// Each root keeps its own view: leaving a canvas remembers the camera, and
// opening one restores it (a new root starts centred at 100%).
const views = new Map(); // root id -> { x, y, zoom }
mindMap.onRootChange((id, previous) => {
  if (previous) views.set(previous, { x: camera.position.x, y: camera.position.y, zoom: camera.zoom });
  const view = views.get(id) ?? { x: 0, y: 0, zoom: 1 };
  camera.position.x = view.x;
  camera.position.y = view.y;
  camera.zoom = view.zoom;
  camera.updateProjectionMatrix();
});

onUpdate(() => {
  tools.update();
  mindMap.update();
  updatePreviews();
});

if (import.meta.env.DEV) Object.assign(window, { mindMap, tools, host });
