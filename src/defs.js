// Shared visual definitions. Tweak the look of the canvas here.

// The palette: four greys, then fourteen hues around the colour wheel, each
// as a dark (half brightness) and bright pair. Values are 0xRRGGBB (opaque).
export const PALETTE = {
  // Greys
  black: 0x000000,
  darkGrey: 0x404040,
  grey: 0x808080,
  white: 0xffffff,

  // Hues: dark, bright
  maroon: 0x7f0000,
  red: 0xff0000,
  brown: 0x7f3300,
  orange: 0xff6a00,
  olive: 0x7f6a00,
  yellow: 0xffd800,
  moss: 0x5b7f00,
  lime: 0xb6ff00,
  forest: 0x267f00,
  chartreuse: 0x4cff00,
  jungle: 0x007f0e,
  green: 0x00ff21,
  pine: 0x007f46,
  mint: 0x00ff90,
  teal: 0x007f7f,
  cyan: 0x00ffff,
  ocean: 0x004a7f,
  azure: 0x0094ff,
  navy: 0x00137f,
  blue: 0x0026ff,
  midnight: 0x21007f,
  indigo: 0x4800ff,
  grape: 0x57007f,
  violet: 0xb200ff,
  plum: 0x7f006e,
  magenta: 0xff00dc,
  wine: 0x7f0037,
  rose: 0xff006e,
};

// Colours of the UI, by role. They become CSS variables (--background,
// --node-text, …; see src/theme.js), which src/style.css uses throughout.
// The UI has no borders: shapes are told apart by fill alone.
export const COLORS = {
  background: PALETTE.blue, // the canvas behind the grid

  // Concept cards: no border; a selected or expanded card gets a 4px ring
  node: PALETTE.black,
  nodeText: PALETTE.grey, // the name
  nodeNote: PALETTE.grey, // the body text


  // Hooks and connections. Hook pills and "+" buttons share the card look.
  hook: PALETTE.black, // pill background
  hookText: PALETTE.grey,
  hookDot: PALETTE.white,
  connection: PALETTE.white,
  cut: PALETTE.red, // the scissors over a hovered connection

  // Floating panels: sidebar, tool palette, commit panel, chat
  panel: PALETTE.black,
  panelText: 0xc9d1d9,
  control: PALETTE.black, // buttons, agent chat bubbles
  controlHover: PALETTE.darkGrey, // hovered/active controls, focused fields
  input: PALETTE.black, // text fields and code previews
  scrollbar: PALETTE.darkGrey,

  // Sidebar: concept maps (root concepts)
  newMap: PALETTE.wine, // the "New Mind Map" button
  newMapText: PALETTE.white,
  map: PALETTE.darkGrey, // a concept map entry (fallback; see MAP_COLORS)
  mapText: PALETTE.white,
  mapActive: PALETTE.rose, // the open concept map
  mapActiveText: PALETTE.white,

  // Text
  text: 0xe6edf3, // strong text on controls and inputs
  textMuted: 0x8b949e, // secondary text
  textFaint: 0x6e7681, // placeholders, icons, system lines

  // The action graph: the commit row's Action button (replaces Vibe while a
  // concept is connected to the commit row's hook)
  action: PALETTE.green,
  actionHover: PALETTE.lime,
  actionText: PALETTE.black, // text and play icon on the bright button

  // A concept whose outputs came from its current prompt: the action graph
  // won't run it again (the dot on its card)
  done: PALETTE.green,

  // Asset previews inside cards (text, images, .glb meshes)
  previewBackground: PALETTE.grey,
  previewGrid: PALETTE.darkGrey, // the mesh preview's floor grid
  previewText: PALETTE.black, // text assets on the grey background

  // Accents and states
  selection: PALETTE.white, // ring around a selected/expanded card or dragged hook
  accent: PALETTE.pine, // focus, hover, active tool, connection drop targets
  primary: PALETTE.pine, // Vibe, user chat bubbles, badges
  onPrimary: 0xffffff, // text on primary
  proposal: 0xd29922, // agent proposals and permission requests
  proposalBackground: PALETTE.black,
  success: 0x3fb950, // online status, accept hover
  allow: 0x238636, // the Allow button
  danger: 0xf85149, // offline status, reject/deny hover
  shadow: 0x000000,
};

// Fills of the inactive concept maps in the sidebar, handed out in list
// order so each map gets its own colour (they repeat only past 13 maps).
// The dark hues, minus wine (the "New Mind Map" button) so nothing clashes
// with it or with the open map's rose.
export const MAP_COLORS = [
  PALETTE.wine
];

export const CONNECTION = {
  thickness: 4, // line width, in CSS px (constant on screen at any zoom)
};

export const GRID = {
  size: 100, // line spacing at 100% zoom, in world units (CSS px at zoom 1)
  color: PALETTE.grey, // every grid line, at full strength
  thickness: 2, // line width, in CSS px (constant on screen at any zoom)
  dash: 6, // dash length, in CSS px
  gap: 5, // gap between dashes, in CSS px
};
