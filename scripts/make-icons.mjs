// public/icons/icon.svg から PNG・ICO アイコンを作る（npm run icons）
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dir = path.join(root, 'public', 'icons');
const svg = fs.readFileSync(path.join(dir, 'icon.svg'));

const png = (size) => sharp(svg, { density: Math.max(72, (size / 512) * 72 * 4) }).resize(size, size).png().toBuffer();

await fs.promises.writeFile(path.join(dir, 'icon-192.png'), await png(192));
await fs.promises.writeFile(path.join(dir, 'icon-512.png'), await png(512));
// iOS のホーム画面用（角丸は iOS が付けるので四角い背景で塗りつぶす）
const flat = Buffer.from(svg.toString().replace('rx="112"', 'rx="0"'));
await fs.promises.writeFile(path.join(dir, 'apple-touch-icon.png'), await sharp(flat, { density: 72 * 2 }).resize(180, 180).png().toBuffer());

// ICO（PNG を埋め込む形式）: Windows のショートカット・favicon 用
const sizes = [16, 24, 32, 48, 64, 128, 256];
const images = await Promise.all(sizes.map(png));
const header = Buffer.alloc(6);
header.writeUInt16LE(0, 0);
header.writeUInt16LE(1, 2);
header.writeUInt16LE(sizes.length, 4);
const entries = [];
let offset = 6 + 16 * sizes.length;
sizes.forEach((s, i) => {
  const e = Buffer.alloc(16);
  e.writeUInt8(s >= 256 ? 0 : s, 0);
  e.writeUInt8(s >= 256 ? 0 : s, 1);
  e.writeUInt8(0, 2);
  e.writeUInt8(0, 3);
  e.writeUInt16LE(1, 4);
  e.writeUInt16LE(32, 6);
  e.writeUInt32LE(images[i].length, 8);
  e.writeUInt32LE(offset, 12);
  offset += images[i].length;
  entries.push(e);
});
const ico = Buffer.concat([header, ...entries, ...images]);
await fs.promises.writeFile(path.join(dir, 'favicon.ico'), ico);
await fs.promises.writeFile(path.join(root, 'scripts', 'app.ico'), ico);
console.log('icons generated');
