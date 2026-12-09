/**
 * 零外部依赖 PNG / SVG 二维码编码器（基于 Node.js 内置 node:zlib + Kazuhiko Arase MIT qrcode 矩阵）
 *
 * 确保在 Antigravity 客户端 Sidecar、MCP App 与独立浏览器全环境下 100% 稳定生成清晰锐利的扫码登录二维码。
 */

import { Buffer } from 'node:buffer';
import { deflateSync } from 'node:zlib';
import qrcode from './vendor/qrcode.js';

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) === 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc = CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const sum = Buffer.alloc(4);
  sum.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, sum]);
}

/**
 * 将文本编码为 8 位灰度 PNG 二维码 Buffer
 * @param {string} text
 * @param {{ width?: number, scale?: number, margin?: number, ec?: 'L'|'M'|'Q'|'H' }} [options]
 */
export function renderQrPng(text, options = {}) {
  const margin = options.margin === undefined ? 2 : Number(options.margin);
  const ec = options.ec || 'M';
  if (!Number.isInteger(margin) || margin < 0 || margin > 16 || !['L', 'M', 'Q', 'H'].includes(ec)) {
    throw new Error('二维码参数无效');
  }
  const qr = qrcode(0, ec);
  qr.addData(String(text || ''), 'Byte');
  qr.make();

  const modules = qr.getModuleCount();
  const inner = modules + margin * 2;
  const targetWidth = Number.isInteger(options.width) && options.width > 0 ? options.width : 240;
  const scale = Number.isInteger(options.scale) && options.scale > 0
    ? options.scale
    : Math.max(2, Math.floor(targetWidth / inner) || 6);

  const drawn = inner * scale;
  const size = Math.max(drawn, targetWidth);
  if (size > 2048) throw new Error('二维码尺寸超限');

  const offset = Math.floor((size - drawn) / 2);
  const raw = Buffer.alloc((size + 1) * size, 0xff);
  for (let y = 0; y < size; y += 1) {
    raw[y * (size + 1)] = 0;
  }

  for (let r = 0; r < modules; r += 1) {
    for (let c = 0; c < modules; c += 1) {
      if (!qr.isDark(r, c)) continue;
      const y0 = offset + (margin + r) * scale;
      const x0 = offset + (margin + c) * scale;
      for (let dy = 0; dy < scale; dy += 1) {
        const rowStart = (y0 + dy) * (size + 1) + 1;
        raw.fill(0x00, rowStart + x0, rowStart + x0 + scale);
      }
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 0;

  const png = Buffer.concat([
    PNG_SIGNATURE,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw, { level: 9 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);

  return { png, size, modules };
}

/**
 * 将文本编码为可直接嵌入 `<img src="...">` 的 Base64 PNG Data URL
 */
export function renderQrDataUrl(text, options = {}) {
  const { png } = renderQrPng(text, options);
  return `data:image/png;base64,${png.toString('base64')}`;
}
