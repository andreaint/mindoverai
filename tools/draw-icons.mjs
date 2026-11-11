// Draws the icons in /icons. Run: node tools/draw-icons.mjs
//
// Style: 32x32 (16x16 for the small variants), solid white on transparent,
// chunky strokes, no antialiasing.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { asciiToPng } from './png.mjs';

const ICONS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'icons');

const ICONS = {
  // A folder with a tab: the project button.
  folder: [
    '................................',
    '................................',
    '................................',
    '................................',
    '................................',
    '...##########...................',
    '..############..................',
    '..#############.................',
    '..##############################',
    '..##############################',
    '..##############################',
    '..####......................####',
    '..####......................####',
    '..####......................####',
    '..####......................####',
    '..####......................####',
    '..####......................####',
    '..####......................####',
    '..####......................####',
    '..####......................####',
    '..####......................####',
    '..####......................####',
    '..####......................####',
    '..##############################',
    '..##############################',
    '..#############################.',
    '................................',
    '................................',
    '................................',
    '................................',
    '................................',
    '................................',
  ],

  // Speech bubble with a tail and three dots cut out.
  chat: [
    '................................',
    '................................',
    '................................',
    '................................',
    '................................',
    '................................',
    '......###################.......',
    '....#######################.....',
    '...#########################....',
    '...##########################...',
    '..###########################...',
    '..###########################...',
    '..###########################...',
    '..######...#####...#####...##...',
    '..######...#####...#####...###..',
    '..######...#####...#####...##...',
    '..###########################...',
    '..###########################...',
    '...##########################...',
    '...#########################....',
    '....#######################.....',
    '.....####################.......',
    '......#######...................',
    '......######....................',
    '.....######.....................',
    '.....#####......................',
    '....#####.......................',
    '....###.........................',
    '................................',
    '................................',
    '................................',
    '................................',
  ],

  // Two chunky arrows pointing out to the top-right and bottom-left corners.
  expand: [
    '................................',
    '................................',
    '................................',
    '.................###########....',
    '................############....',
    '................############....',
    '................############....',
    '.......................#####....',
    '......................######....',
    '.....................#######....',
    '....................########....',
    '...................#####.###....',
    '..................#####..###....',
    '.................#####...###....',
    '................#####....###....',
    '...............#####.....##.....',
    '.....##.......#####.............',
    '....###......#####..............',
    '....###.....#####...............',
    '....###....#####................',
    '....###...#####.................',
    '....###.#####...................',
    '....########....................',
    '....#######.....................',
    '....######......................',
    '....#####.......................',
    '....############................',
    '....############................',
    '....############................',
    '....###########.................',
    '................................',
    '................................',
  ],

  // The same arrows turned inwards, meeting near the centre.
  collapse: [
    '................................',
    '................................',
    '................................',
    '..........................####..',
    '.........................####...',
    '................####....####....',
    '................####...####.....',
    '................####..####......',
    '................####.####.......',
    '................########........',
    '................#######.........',
    '................##########......',
    '................##########......',
    '................##########......',
    '................##########......',
    '................................',
    '................................',
    '......##########................',
    '......##########................',
    '......##########................',
    '......##########................',
    '..........######................',
    '.........#######................',
    '........########................',
    '.......####.####................',
    '......####..####................',
    '.....####...####................',
    '....####........................',
    '...####.........................',
    '................................',
    '................................',
    '................................',
  ],
};

// Small 16x16 variants, drawn from shapes (2px strokes) so the arrows stay
// straight at this size. Used where a 32px icon is too big (the card's
// expand button).
function draw16(build) {
  const g = Array.from({ length: 16 }, () => Array(16).fill('.'));
  const rect = (x0, y0, x1, y1) => {
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) g[y][x] = '#';
  };
  // A 2px-thick 45° stroke from (ax, ay) to (bx, by).
  const diag = (ax, ay, bx, by) => {
    const n = Math.abs(bx - ax), sx = Math.sign(bx - ax), sy = Math.sign(by - ay);
    for (let i = 0; i <= n; i++) for (let k = 0; k < 2; k++) {
      const x = ax + sx * i + k, y = ay + sy * i;
      if (x >= 0 && x < 16 && y >= 0 && y < 16) g[y][x] = '#';
    }
  };
  build(rect, diag);
  return g.map((r) => r.join(''));
}

const SMALL = {
  // The folder, as an outline with a tab: the project button.
  folderSmall: draw16((rect) => {
    rect(1, 2, 6, 3); rect(1, 4, 14, 5); rect(1, 6, 2, 13); rect(13, 6, 14, 13); rect(1, 12, 14, 13);
  }),
  // A terminal prompt, ">_": the Start Claude button.
  terminalSmall: draw16((rect, diag) => {
    diag(2, 3, 6, 7); diag(6, 8, 2, 12);
    rect(9, 11, 14, 12);
  }),
  // Arrows pointing out to the top-right and bottom-left corners.
  expandSmall: draw16((rect, diag) => {
    rect(8, 2, 13, 3); rect(12, 2, 13, 7); diag(11, 4, 4, 11);
    rect(2, 12, 7, 13); rect(2, 8, 3, 13);
  }),
  // The same arrows pointing in, heads meeting near the centre.
  collapseSmall: draw16((rect, diag) => {
    rect(8, 2, 9, 7); rect(8, 6, 13, 7); diag(13, 1, 9, 5);
    rect(6, 8, 7, 13); rect(2, 8, 7, 9); diag(1, 14, 5, 10);
  }),
  // A chunky "x" (2px strokes corner to corner): clears an asset preview.
  clearSmall: draw16((rect, diag) => {
    diag(3, 3, 12, 12); diag(12, 3, 3, 12);
  }),
  // A solid play triangle pointing right: the Action button in the commit row.
  playSmall: draw16((rect) => {
    // Rows 2..13, 2px wider per row towards a 2-row tip at x=13.
    for (let r = 0; r < 12; r++) rect(3, 2 + r, 3 + 2 * Math.min(r, 11 - r), 2 + r);
  }),
};

// A 32x32 icon from round shapes: pixels whose centre falls inside are set.
function draw32(build) {
  const g = Array.from({ length: 32 }, () => Array(32).fill('.'));
  const fill = (inside) => {
    for (let y = 0; y < 32; y++) for (let x = 0; x < 32; x++) if (inside(x + 0.5, y + 0.5)) g[y][x] = '#';
  };
  const clear = (inside) => {
    for (let y = 0; y < 32; y++) for (let x = 0; x < 32; x++) if (inside(x + 0.5, y + 0.5)) g[y][x] = '.';
  };
  build(fill, clear);
  return g.map((r) => r.join(''));
}

// Distance from (px, py) to the segment (ax, ay)-(bx, by).
function segmentDistance(px, py, ax, ay, bx, by) {
  const dx = bx - ax, dy = by - ay;
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

// A plus: two 6px bars, 24px long, centred on the grid, with each arm's
// end corners cut by a pixel. The New concept tool and New Mind Map.
ICONS.new = draw32((fill, clear) => {
  const bar = (x, y) => x > 4 && x < 28 && y > 13 && y < 19;
  fill((x, y) => bar(x, y) || bar(y, x));
  // Pixel centres of each arm end's two corners.
  for (const [cx, cy] of [[4.5, 13.5], [4.5, 18.5], [27.5, 13.5], [27.5, 18.5]]) {
    clear((x, y) => (x === cx && y === cy) || (x === cy && y === cx));
  }
});

// Open scissors, blades up, crossing at the pivot, with two ring handles
// below: shown over a connection to cut it.
ICONS.scissors = draw32((fill, clear) => {
  const rings = [[8, 25], [24, 25]];
  // Each blade runs from its handle up through the pivot to the far side,
  // tapering to a point.
  fill((x, y) => segmentDistance(x, y, 11, 21, 25, 3) < 2 - Math.max(0, 14 - y) * 0.08);
  fill((x, y) => segmentDistance(x, y, 21, 21, 7, 3) < 2 - Math.max(0, 14 - y) * 0.08);
  for (const [cx, cy] of rings) fill((x, y) => Math.hypot(x - cx, y - cy) < 5.5);
  for (const [cx, cy] of rings) clear((x, y) => Math.hypot(x - cx, y - cy) < 2.8);
});

for (const [name, rows] of [...Object.entries(ICONS), ...Object.entries(SMALL)]) {
  const size = name in SMALL ? 16 : 32;
  if (rows.length !== size || rows.some((r) => r.length !== size)) throw new Error(`${name}: must be ${size}x${size}`);
  fs.writeFileSync(path.join(ICONS_DIR, `${name}Icon.png`), asciiToPng(rows));
  console.log(`${name}Icon.png`);
  if (name in SMALL) console.log(rows.join('\n'));
}
