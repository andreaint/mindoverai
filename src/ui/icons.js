import newIcon from '../../icons/newIcon.png';
import chatIcon from '../../icons/chatIcon.png';
import expandIcon from '../../icons/expandIcon.png';
import collapseIcon from '../../icons/collapseIcon.png';
import expandSmallIcon from '../../icons/expandSmallIcon.png';
import collapseSmallIcon from '../../icons/collapseSmallIcon.png';
import folderIcon from '../../icons/folderIcon.png';
import folderSmallIcon from '../../icons/folderSmallIcon.png';
import scissorsIcon from '../../icons/scissorsIcon.png';
import terminalSmallIcon from '../../icons/terminalSmallIcon.png';
import playSmallIcon from '../../icons/playSmallIcon.png';
import clearSmallIcon from '../../icons/clearSmallIcon.png';

// UI icons: 32x32 PNGs drawn for Mindover, kept in /icons (the generated ones
// come from tools/draw-icons.mjs). Imported so Vite serves them in dev and
// fingerprints them in builds.
export const ICONS = {
  new: newIcon,
  chat: chatIcon,
  expand: expandIcon,
  collapse: collapseIcon,
  folder: folderIcon,
  scissors: scissorsIcon,
  // 16x16 variants, for places where 32px is too big.
  expandSmall: expandSmallIcon,
  collapseSmall: collapseSmallIcon,
  folderSmall: folderSmallIcon,
  terminalSmall: terminalSmallIcon,
  playSmall: playSmallIcon,
  clearSmall: clearSmallIcon,
};

const SMALL_ICONS = new Set(['expandSmall', 'collapseSmall', 'folderSmall', 'terminalSmall', 'playSmall', 'clearSmall']);

export const ICON_SIZE = 32;
export const SMALL_ICON_SIZE = 16;

// An <img> for an icon. Decorative: the button around it carries the label.
export function iconHtml(name, extraClass = '') {
  const size = SMALL_ICONS.has(name) ? SMALL_ICON_SIZE : ICON_SIZE;
  return `<img class="icon ${extraClass}" src="${ICONS[name]}" width="${size}" height="${size}" alt="" draggable="false" />`;
}
