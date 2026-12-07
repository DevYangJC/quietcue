'use strict';
// 生成应用图标和托盘图标（纯 Node，无第三方依赖）。
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}

function png(width, height, rgba) {
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (width * 4 + 1)] = 0;
    rgba.copy(raw, y * (width * 4 + 1) + 1, y * width * 4, (y + 1) * width * 4);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// 带 4x4 超采样的形状绘制：shape(x, y) 返回 [r,g,b,a] 或 null（坐标 0~1）
function render(size, shape) {
  const buf = Buffer.alloc(size * size * 4);
  const ss = 4;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let sy = 0; sy < ss; sy++) {
        for (let sx = 0; sx < ss; sx++) {
          const c = shape((x + (sx + 0.5) / ss) / size, (y + (sy + 0.5) / ss) / size);
          if (c) {
            const ca = c[3] / 255;
            r += c[0] * ca; g += c[1] * ca; b += c[2] * ca; a += ca;
          }
        }
      }
      const i = (y * size + x) * 4;
      const n = ss * ss;
      buf[i] = a ? Math.round(r / a) : 0;
      buf[i + 1] = a ? Math.round(g / a) : 0;
      buf[i + 2] = a ? Math.round(b / a) : 0;
      buf[i + 3] = Math.round((a / n) * 255);
    }
  }
  return buf;
}

function inRoundRect(x, y, x0, y0, x1, y1, r) {
  if (x < x0 || x > x1 || y < y0 || y > y1) return false;
  const cx = Math.min(Math.max(x, x0 + r), x1 - r);
  const cy = Math.min(Math.max(y, y0 + r), y1 - r);
  return (x - cx) ** 2 + (y - cy) ** 2 <= r * r;
}

// 三条"文字行"：第一条长、高亮，表示提词
const LINES = [
  { y: 0.36, x1: 0.74, h: 0.075 },
  { y: 0.5, x1: 0.66, h: 0.06 },
  { y: 0.62, x1: 0.56, h: 0.06 },
];

function appIcon(x, y) {
  if (!inRoundRect(x, y, 0.06, 0.06, 0.94, 0.94, 0.2)) return null;
  for (let i = 0; i < LINES.length; i++) {
    const l = LINES[i];
    if (inRoundRect(x, y, 0.24, l.y - l.h / 2, l.x1, l.y + l.h / 2, l.h / 2)) {
      return i === 0 ? [126, 166, 255, 255] : [200, 206, 218, 255];
    }
  }
  const t = y;
  return [Math.round(30 - 8 * t), Math.round(34 - 8 * t), Math.round(44 - 8 * t), 255];
}

function trayShape(color) {
  return (x, y) => {
    const ls = [
      { y: 0.3, x1: 0.88 },
      { y: 0.52, x1: 0.74 },
      { y: 0.74, x1: 0.58 },
    ];
    for (const l of ls) if (inRoundRect(x, y, 0.12, l.y - 0.075, l.x1, l.y + 0.075, 0.075)) return color;
    return null;
  };
}

const out = path.join(__dirname, '..', 'assets');
fs.mkdirSync(out, { recursive: true });
fs.writeFileSync(path.join(out, 'icon.png'), png(1024, 1024, render(1024, appIcon)));
fs.writeFileSync(path.join(out, 'trayTemplate.png'), png(16, 16, render(16, trayShape([0, 0, 0, 255]))));
fs.writeFileSync(path.join(out, 'trayTemplate@2x.png'), png(32, 32, render(32, trayShape([0, 0, 0, 255]))));
// Windows / Linux 托盘：用缩小的应用图标（深色底），浅色和深色任务栏上都看得清
fs.writeFileSync(path.join(out, 'tray.png'), png(16, 16, render(16, appIcon)));
fs.writeFileSync(path.join(out, 'tray@2x.png'), png(32, 32, render(32, appIcon)));
console.log('icons written to', out);
