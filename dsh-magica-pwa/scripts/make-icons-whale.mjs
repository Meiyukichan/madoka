#!/usr/bin/env node
/**
 * make-icons-whale.mjs — 用 dsh 自带的 DeepSeek 鲸鱼 mark 生成 PWA 图标。
 *
 * 需要 Playwright（dev-only 工具）：用 Chrome 把「蓝底圆角 + 白鲸鱼」的合成 SVG
 * 栅格化成 PNG，再打包成 Windows .ico。产物落在 icons/，安装脚本只用产物。
 *
 *   node dsh-pwa/make-icons-whale.mjs
 */
import { createRequire } from 'node:module';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire('D:/project-tools/nodejs/node24/node_global/node_modules/');
const { chromium } = require('playwright');

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = join(HERE, 'icons');

/** 从 dsh 的 favicon.svg 里取出鲸鱼的 path。 */
function whalePath() {
	const svg = readFileSync(join(OUT, 'whale.svg'), 'utf8');
	const match = /<path[^>]*\sd="([^"]+)"/.exec(svg);
	if (match === null) throw new Error('make-icons-whale: no <path d="…"> in icons/whale.svg');
	return match[1];
}

/**
 * 合成一张图标 SVG：底 + 居中的鲸鱼。
 * @param {number} size 输出边长
 * @param {{ rounded: boolean, whaleScale: number }} options
 */
function iconSvg(size, { rounded, whaleScale }) {
	const d = whalePath();
	const radius = rounded ? size * 0.22 : 0;
	const whale = size * whaleScale;
	// 原始 viewBox 是 50x50（鲸鱼主体大致占 1..50）
	const scale = whale / 50;
	const offset = (size - whale) / 2;
	return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">
	<rect x="0" y="0" width="${size}" height="${size}" rx="${radius}" ry="${radius}" fill="#4d6bfe"/>
	<g transform="translate(${offset} ${offset}) scale(${scale})">
		<path d="${d}" fill="#ffffff" fill-rule="nonzero"/>
	</g>
</svg>`;
}

/** 用 Chrome 把 SVG 渲染成 PNG（截取 SVG 自身尺寸）。 */
async function render(page, size, options) {
	const svg = iconSvg(size, options);
	await page.setViewportSize({ width: size, height: size });
	await page.setContent(
		`<style>html,body{margin:0;padding:0;background:transparent}svg{display:block}</style>${svg}`,
		{ waitUntil: 'load' },
	);
	const buffer = await page.screenshot({ omitBackground: true, clip: { x: 0, y: 0, width: size, height: size } });
	return buffer;
}

/** 打包 ICO（PNG 载荷，Vista+）；宽高字段 1 字节，256 用 0 表示。 */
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

const browser = await chromium.launch({ channel: 'chrome', headless: true });
const page = await browser.newPage({ viewport: { width: 512, height: 512 } });

const outputs = [
	['icon-192.png', 192, { rounded: true, whaleScale: 0.72 }],
	['icon-512.png', 512, { rounded: true, whaleScale: 0.72 }],
	['icon-maskable-512.png', 512, { rounded: false, whaleScale: 0.58 }],
];
for (const [name, size, options] of outputs) {
	const png = await render(page, size, options);
	writeFileSync(join(OUT, name), png);
	console.log(`${name}  ${size}x${size}  ${png.length} bytes`);
}

const icoSizes = [48, 128, 256];
const entries = [];
for (const size of icoSizes) {
	entries.push({ size, png: await render(page, size, { rounded: true, whaleScale: 0.72 }) });
}
const ico = encodeIco(entries);
writeFileSync(join(OUT, 'dsh.ico'), ico);
console.log(`dsh.ico  ${icoSizes.join('/')}  ${ico.length} bytes`);

await browser.close();
