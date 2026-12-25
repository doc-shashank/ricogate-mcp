'use strict';

const zlib = require('zlib');

const DEFAULT_ACCENT_HEX = '#f59e0b';
const pngCache = new Map();

function normalizeHexColor(hex, fallback = DEFAULT_ACCENT_HEX) {
  const s = String(hex || '').trim();
  return /^#[0-9a-f]{6}$/i.test(s) ? s.toLowerCase() : fallback;
}

function hexToRgb(hex) {
  const clean = normalizeHexColor(hex).slice(1);
  return [
    parseInt(clean.slice(0, 2), 16),
    parseInt(clean.slice(2, 4), 16),
    parseInt(clean.slice(4, 6), 16)
  ];
}

function mixRgb(a, b, t) {
  return [
    Math.round(a[0] + (b[0] - a[0]) * t),
    Math.round(a[1] + (b[1] - a[1]) * t),
    Math.round(a[2] + (b[2] - a[2]) * t)
  ];
}

/**
 * Official Ricogate MCP Emblem — Portal Gate + Geometric R Keystone.
 * Clean, symmetric silhouette designed to stay crisp at 16px, 32px, 64px, and 128px.
 */
function buildRicogateIconSvg(accentHex = DEFAULT_ACCENT_HEX) {
  const accent = normalizeHexColor(accentHex);
  const [r, g, b] = hexToRgb(accent);
  const [lr, lg, lb] = mixRgb([r, g, b], [255, 255, 255], 0.35);
  const accentLight = `#${((1 << 24) | (lr << 16) | (lg << 8) | lb).toString(16).slice(1)}`;
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">`,
    `<defs>`,
    `<linearGradient id="rgBg" x1="0" y1="0" x2="1" y2="1">`,
    `<stop offset="0%" stop-color="#17151a"/>`,
    `<stop offset="100%" stop-color="#0a0a0d"/>`,
    `</linearGradient>`,
    `<linearGradient id="rgMark" x1="0" y1="0" x2="1" y2="1">`,
    `<stop offset="0%" stop-color="${accentLight}"/>`,
    `<stop offset="100%" stop-color="${accent}"/>`,
    `</linearGradient>`,
    `</defs>`,
    `<rect width="64" height="64" rx="15" fill="url(#rgBg)"/>`,
    `<rect x="2.5" y="2.5" width="59" height="59" rx="12.5" fill="none" stroke="${accent}" stroke-opacity="0.65" stroke-width="2.2"/>`,
    // Outer gate arch frame (left pillar, top arch, right upper bracket)
    `<path d="M14 48V24a18 18 0 0 1 36 0v5h-6v-5a12 12 0 0 0-24 0v24h-6z" fill="${accent}" fill-opacity="0.24"/>`,
    // Primary geometric R-Gate monogram
    `<path d="M21 18h14.5c7.2 0 12 4 12 10.2 0 4.6-2.7 8-7.1 9.4L48.5 48h-8.4l-6.8-9.2H28V48h-7V18zm7 5.8v9.4h7c3.6 0 5.7-1.8 5.7-4.7 0-2.9-2.1-4.7-5.7-4.7h-7z" fill="url(#rgMark)"/>`,
    // Portal keystone dot
    `<circle cx="46.5" cy="18.5" r="3.2" fill="${accentLight}"/>`,
    `</svg>`
  ].join('');
}

function buildRicogateIconDataUri(accentHex = DEFAULT_ACCENT_HEX) {
  const svg = buildRicogateIconSvg(accentHex);
  return 'data:image/svg+xml,' + encodeURIComponent(svg);
}

// --- Zero-dependency PNG encoder & supersampled SDF rasterizer ---

const CRC32_TABLE = (() => {
  const tbl = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    tbl[i] = c >>> 0;
  }
  return tbl;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function encodeRgbaPng(width, height, rgba) {
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    raw[rowStart] = 0; // filter type None
    rgba.copy(raw, rowStart + 1, y * stride, (y + 1) * stride);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const idat = zlib.deflateSync(raw, { level: 9 });
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([
    sig,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0))
  ]);
}

function sdRoundedRect(px, py, cx, cy, hw, hh, r) {
  const qx = Math.abs(px - cx) - hw + r;
  const qy = Math.abs(py - cy) - hh + r;
  const out = Math.hypot(Math.max(qx, 0), Math.max(qy, 0));
  const inn = Math.min(Math.max(qx, qy), 0);
  return out + inn - r;
}

function sdSegment(px, py, ax, ay, bx, by) {
  const pax = px - ax;
  const pay = py - ay;
  const bax = bx - ax;
  const bay = by - ay;
  const h = Math.max(0, Math.min(1, (pax * bax + pay * bay) / (bax * bax + bay * bay || 1)));
  return Math.hypot(pax - bax * h, pay - bay * h);
}

function pointInRMonogram(x, y) {
  // Left vertical stem: x in [21, 28], y in [18, 48]
  if (x >= 21 && x <= 28 && y >= 18 && y <= 48) return true;
  // Upper bowl (rounded right cap): center at (35.2, 28.5), outer rx=12.3, ry=10.5, inner hole rx=5.5, ry=4.7
  if (x >= 27.5 && y >= 18 && y <= 39) {
    const dx = Math.max(0, x - 35.2);
    const dy = y - 28.5;
    const outer = (dx * dx) / (12.3 * 12.3) + (dy * dy) / (10.5 * 10.5);
    const inner = (dx * dx) / (5.5 * 5.5) + (dy * dy) / (4.7 * 4.7);
    if (outer <= 1 && (x < 28 || inner >= 1)) return true;
  }
  // Diagonal leg from (33.5, 37.2) to (44.2, 48), width ~7.8
  if (y >= 36.2 && y <= 48 && sdSegment(x, y, 35.5, 37.0, 44.3, 48.0) <= 3.95) {
    return true;
  }
  return false;
}

function pointInGateArch(x, y) {
  // Subtle portal arch behind the R: center (32, 24), outer r=18, inner r=12
  const dx = x - 32;
  const dy = y - 24;
  if (y <= 24) {
    const dist = Math.hypot(dx, dy);
    return dist <= 18 && dist >= 12;
  }
  // Left pillar down to y=48
  if (x >= 14 && x <= 20 && y <= 48) return true;
  // Right upper bracket down to y=29
  if (x >= 44 && x <= 50 && y <= 29) return true;
  return false;
}

function renderRicogatePng(size = 128, accentHex = DEFAULT_ACCENT_HEX) {
  const s = Math.max(16, Math.min(256, Math.round(Number(size) || 128)));
  const accent = hexToRgb(accentHex);
  const accentLight = mixRgb(accent, [255, 255, 255], 0.35);
  const bgTop = [23, 21, 26];
  const bgBot = [10, 10, 13];
  const rgba = Buffer.alloc(s * s * 4);
  const sub = 3; // 3x3 supersampling for clean anti-aliased edges
  const invSub2 = 1 / (sub * sub);

  for (let py = 0; py < s; py++) {
    for (let px = 0; px < s; px++) {
      let accR = 0;
      let accG = 0;
      let accB = 0;
      let accA = 0;

      for (let sy = 0; sy < sub; sy++) {
        for (let sx = 0; sx < sub; sx++) {
          const u = ((px + (sx + 0.5) / sub) / s) * 64;
          const v = ((py + (sy + 0.5) / sub) / s) * 64;

          const outerD = sdRoundedRect(u, v, 32, 32, 32, 32, 15);
          if (outerD > 0) continue;

          const gradT = Math.max(0, Math.min(1, (u + v) / 128));
          let cr = bgTop[0] + (bgBot[0] - bgTop[0]) * gradT;
          let cg = bgTop[1] + (bgBot[1] - bgTop[1]) * gradT;
          let cb = bgTop[2] + (bgBot[2] - bgTop[2]) * gradT;

          // Subtle inner border ring
          const ringD = Math.abs(sdRoundedRect(u, v, 32, 32, 29.5, 29.5, 12.5));
          if (ringD <= 1.15) {
            const alpha = 0.65;
            cr = cr * (1 - alpha) + accent[0] * alpha;
            cg = cg * (1 - alpha) + accent[1] * alpha;
            cb = cb * (1 - alpha) + accent[2] * alpha;
          }

          // Subtle gate arch backing
          if (pointInGateArch(u, v)) {
            const alpha = 0.24;
            cr = cr * (1 - alpha) + accent[0] * alpha;
            cg = cg * (1 - alpha) + accent[1] * alpha;
            cb = cb * (1 - alpha) + accent[2] * alpha;
          }

          // Bold R monogram
          if (pointInRMonogram(u, v)) {
            const mt = Math.max(0, Math.min(1, ((u - 20) + (v - 16)) / 62));
            cr = accentLight[0] + (accent[0] - accentLight[0]) * mt;
            cg = accentLight[1] + (accent[1] - accentLight[1]) * mt;
            cb = accentLight[2] + (accent[2] - accentLight[2]) * mt;
          }

          // Portal keystone dot
          if (Math.hypot(u - 46.5, v - 18.5) <= 3.2) {
            cr = accentLight[0];
            cg = accentLight[1];
            cb = accentLight[2];
          }

          accR += cr;
          accG += cg;
          accB += cb;
          accA += 255;
        }
      }

      const idx = (py * s + px) * 4;
      const a = Math.round(accA * invSub2);
      if (a > 0) {
        const covered = accA / 255;
        rgba[idx] = Math.round(accR / covered);
        rgba[idx + 1] = Math.round(accG / covered);
        rgba[idx + 2] = Math.round(accB / covered);
        rgba[idx + 3] = a;
      }
    }
  }
  return encodeRgbaPng(s, s, rgba);
}

function getRicogateIconPngBuffer(size = 128, accentHex = DEFAULT_ACCENT_HEX) {
  const s = Math.max(16, Math.min(256, Math.round(Number(size) || 128)));
  const hex = normalizeHexColor(accentHex);
  const key = `${s}:${hex}`;
  let buf = pngCache.get(key);
  if (!buf) {
    buf = renderRicogatePng(s, hex);
    pngCache.set(key, buf);
  }
  return buf;
}

function getRicogateIconPngDataUri(size = 64, accentHex = DEFAULT_ACCENT_HEX) {
  const buf = getRicogateIconPngBuffer(size, accentHex);
  return `data:image/png;base64,${buf.toString('base64')}`;
}

function buildMcpServerIcons(publicBaseUrl = '') {
  const base = String(publicBaseUrl || '').trim().replace(/\/+$/, '');
  const isHttps = /^https:\/\//i.test(base);
  const icons = [];
  if (isHttps) {
    icons.push({
      src: `${base}/icon.png`,
      mimeType: 'image/png',
      sizes: ['128x128']
    });
    icons.push({
      src: `${base}/icon.svg`,
      mimeType: 'image/svg+xml',
      sizes: ['any']
    });
  }
  icons.push({
    src: getRicogateIconPngDataUri(64),
    mimeType: 'image/png',
    sizes: ['64x64']
  });
  return icons;
}

function isPublicIconPath(pathname) {
  return pathname === '/icon.png'
    || pathname === '/icon.svg'
    || pathname === '/favicon.ico'
    || pathname === '/apple-touch-icon.png'
    || /^\/w\/(?:ws_default|ws_[a-f0-9]{6,12})\/icon\.(?:png|svg)$/.test(String(pathname || ''));
}

let icoCache = null;

function buildRicogateIcoBuffer(accentHex = DEFAULT_ACCENT_HEX) {
  const hex = normalizeHexColor(accentHex);
  if (hex === DEFAULT_ACCENT_HEX && icoCache) return icoCache;
  const png = getRicogateIconPngBuffer(64, hex);
  // ICO header (6 bytes) + 1 directory entry (16 bytes) + PNG payload
  const header = Buffer.alloc(22);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type: 1 = ICO
  header.writeUInt16LE(1, 4); // count: 1 image
  header[6] = 64;             // width
  header[7] = 64;             // height
  header[8] = 0;              // color palette
  header[9] = 0;              // reserved
  header.writeUInt16LE(1, 10); // color planes
  header.writeUInt16LE(32, 12); // bits per pixel
  header.writeUInt32LE(png.length, 14); // image size
  header.writeUInt32LE(22, 18); // offset to PNG data
  const buf = Buffer.concat([header, png]);
  if (hex === DEFAULT_ACCENT_HEX) icoCache = buf;
  return buf;
}

module.exports = {
  DEFAULT_ACCENT_HEX,
  buildRicogateIconSvg,
  buildRicogateIconDataUri,
  buildRicogateIconPng: getRicogateIconPngBuffer,
  buildRicogateIcoBuffer,
  getRicogateIconPngBuffer,
  getRicogateIconPngDataUri,
  buildMcpServerIcons,
  getMcpServerIcons: buildMcpServerIcons,
  isPublicIconPath
};
