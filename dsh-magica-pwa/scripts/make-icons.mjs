#!/usr/bin/env node
/**
 * make-icons.mjs — 零依赖 PNG 图标生成器（zlib deflate 手写 PNG 编码）。
 *
 * 生成 PWA 必需的三张图标：
 *   icons/icon-192.png            purpose: any
 *   icons/icon-512.png            purpose: any
 *   icons/icon-maskable-512.png   purpose: maskable（全出血方块 + 内缩安全区）
 *
 * 用法：node dsh-pwa/make-icons.mjs
 */
import { deflateSync } from 'node:zlib';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = join(HERE, 'icons');

/** DeepSeek 品牌蓝，和 dsh 的 --dsw-alias-brand-primary 观感一致。 */
const BRAND = [0x4d, 0x6b, 0xfe, 0xff];
const INK = [0xff, 0xff, 0xff, 0xff];

const CRC_TABLE = (() => {
	const table = new Uint32Array(256);
	for (let n = 0; n < 256; n += 1) {
		let c = n;
		for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		table[n] = c >>> 0;
	}
	return table;
})();

function crc32(buf) {
	let c = 0xffffffff;
	for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
	return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
	const length = Buffer.alloc(4);
	length.writeUInt32BE(data.length, 0);
	const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
	const crc = Buffer.alloc(4);
	crc.writeUInt32BE(crc32(body), 0);
	return Buffer.concat([length, body, crc]);
}

/** 把 RGBA 像素编码成 PNG。 */
function encodePng(width, height, rgba) {
	const stride = width * 4;
	const raw = Buffer.alloc((stride + 1) * height);
	for (let y = 0; y < height; y += 1) {
		raw[y * (stride + 1)] = 0; // filter: None
		Buffer.from(rgba.buffer, rgba.byteOffset + y * stride, stride).copy(raw, y * (stride + 1) + 1);
	}
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(width, 0);
	ihdr.writeUInt32BE(height, 4);
	ihdr[8] = 8; // bit depth
	ihdr[9] = 6; // color type: RGBA
	ihdr[10] = 0;
	ihdr[11] = 0;
	ihdr[12] = 0;
	return Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		chunk('IHDR', ihdr),
		chunk('IDAT', deflateSync(raw, { level: 9 })),
		chunk('IEND', Buffer.alloc(0)),
	]);
}

/** 点到线段的距离，用于把折线画成有宽度的笔画。 */
function distanceToSegment(px, py, x1, y1, x2, y2) {
	const dx = x2 - x1;
	const dy = y2 - y1;
	const lengthSquared = dx * dx + dy * dy;
	const t = lengthSquared === 0 ? 0 : Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / lengthSquared));
	const cx = x1 + t * dx;
	const cy = y1 + t * dy;
	return Math.hypot(px - cx, py - cy);
}

/**
 * 画一张图标：可选圆角底 + 终端提示符 ">_" 字形。
 * 全部按归一化坐标计算，再 4x 超采样降采样做抗锯齿。
 */
function drawIcon(size, { rounded, glyphScale }) {
	const SS = 4;
	const big = size * SS;
	const acc = new Float32Array(size * size * 4);
	const radius = rounded ? big * 0.22 : 0;

	const cx = big / 2;
	const cy = big / 2;
	// 字形归一化坐标（中心 0.5），glyphScale 控制整体缩放
	const g = (v) => big * (0.5 + (v - 0.5) * glyphScale);
	const stroke = big * 0.085 * glyphScale;
	const chevron = [
		[g(0.30), g(0.30), g(0.53), g(0.50)],
		[g(0.53), g(0.50), g(0.30), g(0.70)],
	];
	const bar = { x1: g(0.58), x2: g(0.76), y1: g(0.66), y2: g(0.66) };

	for (let y = 0; y < big; y += 1) {
		for (let x = 0; x < big; x += 1) {
			const px = x + 0.5;
			const py = y + 0.5;
			// 圆角矩形覆盖率
			let inside = 1;
			if (rounded) {
				const qx = Math.max(Math.abs(px - cx) - (big / 2 - radius), 0);
				const qy = Math.max(Math.abs(py - cy) - (big / 2 - radius), 0);
				inside = Math.hypot(qx, qy) <= radius ? 1 : 0;
			}
			if (inside === 0) continue;

			let ink = 0;
			for (const [x1, y1, x2, y2] of chevron) {
				if (distanceToSegment(px, py, x1, y1, x2, y2) <= stroke / 2) ink = 1;
			}
			if (px >= bar.x1 && px <= bar.x2 && Math.abs(py - bar.y1) <= stroke / 2) ink = 1;

			const at = ((y / SS) | 0) * size * 4 + ((x / SS) | 0) * 4;
			const color = ink === 1 ? INK : BRAND;
			acc[at] += color[0];
			acc[at + 1] += color[1];
			acc[at + 2] += color[2];
			acc[at + 3] += 255;
		}
	}

	const samples = SS * SS;
	const out = new Uint8Array(size * size * 4);
	for (let i = 0; i < out.length; i += 4) {
		const a = acc[i + 3] / samples;
		if (a <= 0) continue;
		// 颜色按覆盖样本平均；alpha 单独按覆盖率给（画布外是透明）
		const covered = acc[i + 3] / 255;
		out[i] = Math.round(acc[i] / covered);
		out[i + 1] = Math.round(acc[i + 1] / covered);
		out[i + 2] = Math.round(acc[i + 2] / covered);
		out[i + 3] = Math.round(a);
	}
	return encodePng(size, size, out);
}

mkdirSync(OUT, { recursive: true });
const jobs = [
	['icon-192.png', 192, { rounded: true, glyphScale: 1 }],
	['icon-512.png', 512, { rounded: true, glyphScale: 1 }],
	['icon-maskable-512.png', 512, { rounded: false, glyphScale: 0.78 }],
];
for (const [name, size, options] of jobs) {
	const png = drawIcon(size, options);
	writeFileSync(join(OUT, name), png);
	console.log(`${name}  ${size}x${size}  ${png.length} bytes`);
}

/**
 * 把多张 PNG 打包成 Windows .ico（Vista+ 支持 PNG 载荷），给快捷方式当图标。
 * ICO 的宽高字段只有 1 字节，256 用 0 表示，所以只放 48/128/256。
 */
function encodeIco(entries) {
	const header = Buffer.alloc(6);
	header.writeUInt16LE(0, 0);
	header.writeUInt16LE(1, 2);
	header.writeUInt16LE(entries.length, 4);
	const directory = Buffer.alloc(16 * entries.length);
	let offset = header.length + directory.length;
	entries.forEach((entry, index) => {
		const at = index * 16;
		directory[at] = entry.size >= 256 ? 0 : entry.size;
		directory[at + 1] = entry.size >= 256 ? 0 : entry.size;
		directory[at + 2] = 0;
		directory[at + 3] = 0;
		directory.writeUInt16LE(1, at + 4);
		directory.writeUInt16LE(32, at + 6);
		directory.writeUInt32LE(entry.png.length, at + 8);
		directory.writeUInt32LE(offset, at + 12);
		offset += entry.png.length;
	});
	return Buffer.concat([header, directory, ...entries.map((entry) => entry.png)]);
}

const icoSizes = [48, 128, 256];
const ico = encodeIco(icoSizes.map((size) => ({ size, png: drawIcon(size, { rounded: true, glyphScale: 1 }) })));
writeFileSync(join(OUT, 'dsh.ico'), ico);
console.log(`dsh.ico  ${icoSizes.join('/')}  ${ico.length} bytes`);

