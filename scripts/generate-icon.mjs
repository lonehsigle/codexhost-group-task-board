import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const outPath = path.resolve(__dirname, "../assets/icon.png");

const SIZE = 128;
const rgba = new Uint8Array(SIZE * SIZE * 4);

function blendPixel(x, y, r, g, b, a) {
  if (x < 0 || y < 0 || x >= SIZE || y >= SIZE || a <= 0) return;
  const idx = (y * SIZE + x) * 4;
  const sa = Math.min(1, Math.max(0, a));
  const da = rgba[idx + 3] / 255;
  const outA = sa + da * (1 - sa);
  if (outA <= 0) return;
  rgba[idx] = Math.round((r * sa + rgba[idx] * da * (1 - sa)) / outA);
  rgba[idx + 1] = Math.round((g * sa + rgba[idx + 1] * da * (1 - sa)) / outA);
  rgba[idx + 2] = Math.round((b * sa + rgba[idx + 2] * da * (1 - sa)) / outA);
  rgba[idx + 3] = Math.round(outA * 255);
}

function roundedRectDist(px, py, x, y, w, h, radius) {
  const cx = x + w / 2;
  const cy = y + h / 2;
  const dx = Math.abs(px - cx) - (w / 2 - radius);
  const dy = Math.abs(py - cy) - (h / 2 - radius);
  return Math.hypot(Math.max(dx, 0), Math.max(dy, 0)) + Math.min(Math.max(dx, dy), 0) - radius;
}

function drawRoundedRect(x, y, w, h, radius, colorFn) {
  const x0 = Math.max(0, Math.floor(x - 2));
  const y0 = Math.max(0, Math.floor(y - 2));
  const x1 = Math.min(SIZE - 1, Math.ceil(x + w + 2));
  const y1 = Math.min(SIZE - 1, Math.ceil(y + h + 2));
  for (let py = y0; py <= y1; py++) {
    for (let px = x0; px <= x1; px++) {
      const d = roundedRectDist(px + 0.5, py + 0.5, x, y, w, h, radius);
      if (d < 1) {
        const alpha = Math.max(0, Math.min(1, 0.5 - d));
        const [r, g, b, a = 1] = colorFn(px + 0.5, py + 0.5);
        blendPixel(px, py, r, g, b, alpha * a);
      }
    }
  }
}

function drawCircle(cx, cy, radius, color) {
  const x0 = Math.max(0, Math.floor(cx - radius - 2));
  const y0 = Math.max(0, Math.floor(cy - radius - 2));
  const x1 = Math.min(SIZE - 1, Math.ceil(cx + radius + 2));
  const y1 = Math.min(SIZE - 1, Math.ceil(cy + radius + 2));
  for (let py = y0; py <= y1; py++) {
    for (let px = x0; px <= x1; px++) {
      const d = Math.hypot(px + 0.5 - cx, py + 0.5 - cy) - radius;
      if (d < 1) {
        const alpha = Math.max(0, Math.min(1, 0.5 - d));
        blendPixel(px, py, color[0], color[1], color[2], alpha * (color[3] ?? 1));
      }
    }
  }
}

// Background rounded square with rich indigo-slate gradient
drawRoundedRect(6, 6, 116, 116, 28, (px, py) => {
  const t = ((px - 6) * 0.45 + (py - 6) * 0.55) / 116;
  const r = Math.round(31 + t * 18);
  const g = Math.round(47 + t * 32);
  const b = Math.round(86 + t * 44);
  return [r, g, b, 1];
});

// Subtle inner card surface
drawRoundedRect(20, 22, 88, 84, 16, () => [255, 255, 255, 0.11]);

// Three Kanban-style task rows with status dots (emerald, amber, sky)
drawRoundedRect(29, 32, 70, 17, 7, () => [255, 255, 255, 0.94]);
drawCircle(39, 40.5, 4.2, [16, 185, 129, 1]);
drawRoundedRect(48, 38, 42, 5, 2.5, () => [51, 65, 85, 0.82]);

drawRoundedRect(29, 55.5, 70, 17, 7, () => [255, 255, 255, 0.94]);
drawCircle(39, 64, 4.2, [245, 158, 11, 1]);
drawRoundedRect(48, 61.5, 34, 5, 2.5, () => [51, 65, 85, 0.82]);

drawRoundedRect(29, 79, 70, 17, 7, () => [255, 255, 255, 0.84]);
drawCircle(39, 87.5, 4.2, [59, 130, 246, 1]);
drawRoundedRect(48, 85, 28, 5, 2.5, () => [71, 85, 105, 0.72]);

// Small MCP linkage badge dot at bottom-right
drawCircle(94, 94, 12.5, [15, 23, 42, 0.92]);
drawCircle(94, 94, 8.2, [56, 189, 248, 1]);
drawCircle(94, 94, 3.6, [255, 255, 255, 1]);

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) {
      c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBytes = Buffer.from(type, "ascii");
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBytes, data])), 0);
  return Buffer.concat([len, typeBytes, data, crc]);
}

function encodePng(width, height, pixels) {
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (width * 4 + 1)] = 0;
    const srcOff = y * width * 4;
    const dstOff = y * (width * 4 + 1) + 1;
    Buffer.from(pixels.buffer, pixels.byteOffset + srcOff, width * 4).copy(raw, dstOff);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([
    sig,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw, { level: 9 })),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

mkdirSync(path.dirname(outPath), { recursive: true });
const png = encodePng(SIZE, SIZE, rgba);
writeFileSync(outPath, png);
console.log(`Generated ${outPath} (${png.length} bytes)`);
