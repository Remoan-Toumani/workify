// Draws the Workify app and tray icons into assets/. Run: npm run icons
'use strict';
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
function png(size, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0;
    rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0)),
  ]);
}

function segDist(px, py, ax, ay, bx, by) {
  const dx = bx - ax, dy = by - ay;
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

const WHITE = [255, 255, 255];

// Workify: a clock at 10:10 whose hands make a tick (time logged), with a sparkle (AI)
// in a gap of the dial that the minute hand points at. Indigo → violet → pink background.
const STOPS = [[79, 70, 229], [139, 61, 236], [219, 39, 119]];
const SPARK = [255, 226, 122];
const mix = (a, b, t) => a.map((v, i) => v + (b[i] - v) * t);
function gradient(x, y) {
  const t = Math.min(1, Math.max(0, (x * 0.55 + y * 0.45 - 0.05) / 0.9));
  return t < 0.5 ? mix(STOPS[0], STOPS[1], t * 2) : mix(STOPS[1], STOPS[2], (t - 0.5) * 2);
}

// A four-pointed star with curved sides, centred on cx, cy.
function sparkle(x, y, cx, cy, size) {
  const dx = Math.abs(x - cx) / size, dy = Math.abs(y - cy) / size;
  return Math.sqrt(dx) + Math.sqrt(dy) <= 1;
}

const deg = (a) => (a * Math.PI) / 180;
const handEnd = (angle, len) => [0.5 + len * Math.cos(deg(angle)), 0.5 - len * Math.sin(deg(angle))];
const HOUR = handEnd(150, 0.13); // pointing at 10
const MINUTE = handEnd(32, 0.2); // pointing at 2, towards the sparkle

// Returns the colour at a point in 0..1 coordinates, or null for transparent.
function appIcon(x, y) {
  const m = 0.03, r = 0.23;
  const qx = Math.max(Math.abs(x - 0.5) - (0.5 - m - r), 0), qy = Math.max(Math.abs(y - 0.5) - (0.5 - m - r), 0);
  if (Math.hypot(qx, qy) > r) return null;
  const bg = gradient(x, y);
  if (sparkle(x, y, 0.705, 0.295, 0.105)) return SPARK;
  const d = Math.hypot(x - 0.5, y - 0.5);
  const angle = (Math.atan2(-(y - 0.5), x - 0.5) * 180) / Math.PI;
  if (d < 0.318 && d > 0.258 && !(angle > 18 && angle < 72)) return WHITE; // dial with a gap at top right
  if (segDist(x, y, 0.5, 0.5, ...HOUR) < 0.034) return WHITE;
  if (segDist(x, y, 0.5, 0.5, ...MINUTE) < 0.034) return WHITE;
  return bg;
}

// Small sizes: the tick-shaped hands on the gradient, no dial.
function trayIcon(x, y) {
  if (Math.hypot(x - 0.5, y - 0.5) > 0.5) return null;
  const h = handEnd(150, 0.24), mi = handEnd(32, 0.36);
  const cy = 0.08; // shift the tick down a little so it sits centred
  if (segDist(x, y - cy, 0.5, 0.5, ...h) < 0.085) return WHITE;
  if (segDist(x, y - cy, 0.5, 0.5, ...mi) < 0.085) return WHITE;
  return gradient(x, y);
}

function render(size, shape, ss = 4) {
  const out = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let sy = 0; sy < ss; sy++) {
        for (let sx = 0; sx < ss; sx++) {
          const c = shape((x + (sx + 0.5) / ss) / size, (y + (sy + 0.5) / ss) / size);
          if (!c) continue;
          r += c[0]; g += c[1]; b += c[2]; a += 1;
        }
      }
      const i = (y * size + x) * 4;
      if (a) {
        out[i] = Math.round(r / a); out[i + 1] = Math.round(g / a); out[i + 2] = Math.round(b / a);
        out[i + 3] = Math.round((a / (ss * ss)) * 255);
      }
    }
  }
  return png(size, out);
}

const dir = path.join(__dirname, '..', 'assets');
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(dir, 'icon.png'), render(256, appIcon));
fs.writeFileSync(path.join(dir, 'tray.png'), render(16, trayIcon, 8));
fs.writeFileSync(path.join(dir, 'tray@2x.png'), render(32, trayIcon, 8));
console.log('Icons written to', dir);
