// Asset previews (DESIGN §7): files the agent generated for concepts, shown
// as previews inside those concepts' cards. The agent reports them with
// mindover_assets; the host keeps each concept's list in its layout entry
// (`assets: [{ path, type, v }]`) and serves exactly those files at
// /asset/<path>.
//
// Paths are relative to the project root, with forward slashes. A path must
// stay inside the project, outside .mindover/ and every other dot-folder, and
// name an existing file of a type the canvas can preview.

import fs from 'node:fs';
import path from 'node:path';

const TEXT = 'txt md markdown json csv tsv log xml yaml yml toml ini js mjs cjs ts tsx jsx py rb go rs c h cpp hpp java cs sh ps1 html css sql'.split(' ');
const IMAGE = 'png jpg jpeg gif webp svg bmp'.split(' ');
const MESH = ['glb'];

export const ASSET_TYPES = Object.fromEntries([
  ...TEXT.map((ext) => [ext, 'text']),
  ...IMAGE.map((ext) => [ext, 'image']),
  ...MESH.map((ext) => [ext, 'mesh']),
]);

const IMAGE_TYPES = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml', bmp: 'image/bmp' };

// Text is always served as plain text, so an .html or .svg-as-text asset
// can't run in the canvas's origin. SVG images are only ever shown in <img>.
export function contentType(file) {
  const ext = extension(file);
  if (ASSET_TYPES[ext] === 'text') return 'text/plain; charset=utf-8';
  if (ext === 'glb') return 'model/gltf-binary';
  return IMAGE_TYPES[ext] ?? 'application/octet-stream';
}

function extension(file) {
  return path.extname(file).slice(1).toLowerCase();
}

// Normalise and check a project-relative path. Returns
// { ok: true, asset: { path, type, v }, abs } or { ok: false, error }.
export function resolveAsset(root, rel) {
  const raw = String(rel ?? '').trim().replace(/\\/g, '/');
  if (!raw) return { ok: false, error: 'empty path' };
  if (path.isAbsolute(raw) || /^[a-z]:/i.test(raw)) return { ok: false, error: `${raw}: use a path relative to the project root` };
  const normal = path.posix.normalize(raw).replace(/^\.\//, '');
  const segments = normal.split('/');
  if (segments.some((s) => s === '..')) return { ok: false, error: `${raw}: outside the project` };
  if (segments.some((s) => s.startsWith('.'))) return { ok: false, error: `${raw}: files in dot-folders can't be previewed` };
  const type = ASSET_TYPES[extension(normal)];
  if (!type) return { ok: false, error: `${raw}: unsupported type (text, images and .glb can be previewed)` };
  const abs = path.join(root, ...segments);
  // Belt and braces: the resolved file must still be under the root.
  if (path.relative(root, abs).startsWith('..')) return { ok: false, error: `${raw}: outside the project` };
  const stat = fs.statSync(abs, { throwIfNoEntry: false });
  if (!stat?.isFile()) return { ok: false, error: `${raw}: no such file` };
  // A symlink must not lead out of the project either.
  const real = path.relative(fs.realpathSync(root), fs.realpathSync(abs));
  if (real.startsWith('..') || path.isAbsolute(real)) return { ok: false, error: `${raw}: outside the project` };
  return { ok: true, asset: { path: normal, type, v: Math.round(stat.mtimeMs) }, abs };
}
