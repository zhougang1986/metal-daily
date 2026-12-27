/**
 * gen-avatar.js — 生成「金属日帖」小程序头像（144×144 PNG，无第三方依赖）
 *
 * 设计方向：期刊印章 / 每日一帖
 *  - 米白 #F3F1EA 底 + 深绿 #14524A，与 app.json 的 navigationBar / tabBar 选色一致
 *  - 细圆环：一「帖」的边界，也保证微信裁成圆形头像后不丢元素
 *  - 中央几何金属锭（上窄下宽的梯形）+ 顶面斜带：金属报价的抽象符号
 *  - 锭面三条递减的米白刻线：价目表的行 / 每日采集的字段
 *  - 顶部实心圆点：当日快照、日更
 * 全图形为纯色几何，无渐变、无文字，144px 下仍清晰可辨。
 *
 * 用法：node server/scripts/gen-avatar.js [输出路径]
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const W = 144, H = 144;
const BG = [243, 241, 234];   // #F3F1EA
const INK = [20, 82, 74];     // #14524A
const TOP = [46, 122, 110];   // #2E7A6E 锭顶面
const buf = Buffer.alloc(W * H * 4);

function px(x, y, c) {
  x = Math.round(x); y = Math.round(y);
  if (x < 0 || y < 0 || x >= W || y >= H) return;
  const i = (y * W + x) * 4;
  buf[i] = c[0]; buf[i + 1] = c[1]; buf[i + 2] = c[2]; buf[i + 3] = 255;
}
function rect(x0, y0, x1, y1, c) {
  for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) px(x, y, c);
}
function ring(cx, cy, outer, inner, c) {
  for (let y = Math.floor(cy - outer); y <= Math.ceil(cy + outer); y++) {
    for (let x = Math.floor(cx - outer); x <= Math.ceil(cx + outer); x++) {
      const d = Math.hypot(x - cx, y - cy);
      if (d <= outer && d >= inner) px(x, y, c);
    }
  }
}
function disc(cx, cy, r, c) {
  for (let y = Math.floor(cy - r); y <= Math.ceil(cy + r); y++) {
    for (let x = Math.floor(cx - r); x <= Math.ceil(cx + r); x++) {
      if (Math.hypot(x - cx, y - cy) <= r) px(x, y, c);
    }
  }
}
// 扫描线填充凸多边形，vertices: [[x,y],...]
function poly(v, c) {
  const y0 = Math.floor(Math.min(...v.map(p => p[1])));
  const y1 = Math.ceil(Math.max(...v.map(p => p[1])));
  for (let y = y0; y <= y1; y++) {
    const xs = [];
    for (let k = 0; k < v.length; k++) {
      const a = v[k], b = v[(k + 1) % v.length];
      if ((a[1] <= y && b[1] > y) || (b[1] <= y && a[1] > y)) {
        xs.push(a[0] + (y - a[1]) * (b[0] - a[0]) / (b[1] - a[1]));
      }
    }
    xs.sort((m, n) => m - n);
    for (let k = 0; k + 1 < xs.length; k += 2) {
      for (let x = Math.round(xs[k]); x <= Math.round(xs[k + 1]); x++) px(x, y, c);
    }
  }
}

// 1. 底色
rect(0, 0, W - 1, H - 1, BG);
// 2. 圆环（帖的边界）
ring(71.5, 71.5, 62, 57, INK);
// 3. 当日快照圆点
disc(72, 36, 5, INK);
// 4. 金属锭主体 + 顶面斜带
poly([[54, 52], [90, 52], [102, 95], [42, 95]], INK);
poly([[54, 52], [90, 52], [86, 60], [58, 60]], TOP);
// 5. 价目表三行刻线（长度递减）
rect(55, 68, 88, 70, BG);
rect(55, 77, 82, 79, BG);
rect(55, 86, 76, 88, BG);

// --- PNG 编码 ---
function crc32(b) {
  let c, t = [];
  for (let n = 0; n < 256; n++) {
    c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  let r = 0xFFFFFFFF;
  for (let i = 0; i < b.length; i++) r = t[(r ^ b[i]) & 0xFF] ^ (r >>> 8);
  return (r ^ 0xFFFFFFFF) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(W, 0); ihdr.writeUInt32BE(H, 4);
ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
const raw = Buffer.alloc((W * 4 + 1) * H);
for (let y = 0; y < H; y++) {
  raw[y * (W * 4 + 1)] = 0; // filter: none
  buf.copy(raw, y * (W * 4 + 1) + 1, y * W * 4, (y + 1) * W * 4);
}
const png = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]),
  chunk('IHDR', ihdr),
  chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
  chunk('IEND', Buffer.alloc(0))
]);

const out = process.argv[2] ||
  path.join(__dirname, '../../docs/phase5/avatar-metal-daily-144.png');
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, png);
console.log('PASS  头像已生成:', out, png.length, 'bytes', W + 'x' + H);
