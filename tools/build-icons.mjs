// SPDX-License-Identifier: GPL-3.0-or-later
// Draws the PNG icons that iOS and some launchers need, with the same geometry as site/icon.svg.
//   node tools/build-icons.mjs

import { crc32, deflateSync } from "node:zlib";
import { writeFile } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

/** File name and size of each icon, in site/. */
export const ICONS = [["apple-touch-icon.png", 180], ["icon-512.png", 512]];

// Shapes in the 512-unit space of icon.svg, in drawing order. Each gives the distance from a point to
// the shape's edge, negative inside.
const BACKGROUND = "#131418";
const PIECE = [[136, 256], [216, 256], [216, 336], [296, 336], [296, 416], [136, 416]];
const SHAPES = [
  { colour: "#48cfa4", distance: (x, y) => polygon(PIECE, x, y) - 8 }, // 16-unit stroke, round joins
  { colour: "#edece6", distance: (x, y) => arc(66, x, y) - 12 },
  { colour: "#edece6", distance: (x, y) => arc(124, x, y) - 12 },
  { colour: "#edece6", distance: (x, y) => Math.hypot(x - 256, y - 256) - 22 },
];

function polygon(points, x, y) {
  let nearest = Infinity;
  let inside = false;
  points.forEach(([ax, ay], i) => {
    const [bx, by] = points[(i + 1) % points.length];
    const along = ((x - ax) * (bx - ax) + (y - ay) * (by - ay)) / ((bx - ax) ** 2 + (by - ay) ** 2);
    const t = Math.min(1, Math.max(0, along));
    nearest = Math.min(nearest, Math.hypot(x - ax - t * (bx - ax), y - ay - t * (by - ay)));
    if (ay > y !== by > y && x < ax + ((y - ay) * (bx - ax)) / (by - ay)) inside = !inside;
  });
  return inside ? -nearest : nearest;
}

/** Distance to the centre line of a quarter circle, upper right of (256, 256). */
function arc(radius, x, y) {
  const dx = x - 256;
  const dy = y - 256;
  if (dx >= 0 && dy <= 0) return Math.abs(Math.hypot(dx, dy) - radius);
  return Math.min(Math.hypot(dx, dy + radius), Math.hypot(dx - radius, dy));
}

const rgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));

/** RGB pixels, three bytes each. @param {number} size */
export function drawIcon(size) {
  const pixels = Buffer.alloc(size * size * 3);
  const scale = 512 / size;
  for (let row = 0; row < size; row++) {
    for (let column = 0; column < size; column++) {
      let colour = rgb(BACKGROUND);
      for (const shape of SHAPES) {
        // Coverage of a pixel by an edge at this distance from its centre.
        const cover = Math.min(1, Math.max(0, 0.5 - shape.distance((column + 0.5) * scale, (row + 0.5) * scale) / scale));
        if (cover > 0) colour = rgb(shape.colour).map((v, i) => colour[i] + (v - colour[i]) * cover);
      }
      colour.forEach((v, i) => { pixels[(row * size + column) * 3 + i] = Math.round(v); });
    }
  }
  return pixels;
}

function chunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, "latin1");
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

/** A PNG file: 8-bit RGB without transparency, which iOS would show as black. @param {number} size */
export function encodePng(size) {
  const pixels = drawIcon(size);
  const stride = size * 3;
  const rows = Buffer.alloc((stride + 1) * size); // each row starts with filter type 0
  for (let row = 0; row < size; row++) pixels.copy(rows, row * (stride + 1) + 1, row * stride, (row + 1) * stride);
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header), chunk("IDAT", deflateSync(rows, { level: 9 })), chunk("IEND", Buffer.alloc(0)),
  ]);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  for (const [name, size] of ICONS) {
    await writeFile(fileURLToPath(new URL(`../site/${name}`, import.meta.url)), encodePng(size));
  }
}
