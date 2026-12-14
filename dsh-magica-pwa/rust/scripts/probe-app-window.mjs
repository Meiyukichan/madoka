// 连到真实的应用窗口，数一下 DOM 里到底有几个 #bar、iframe 指向哪里、是否被 SW 接管。
import { createRequire } from 'node:module';

const require = createRequire('D:/project-tools/nodejs/node24/node_global/node_modules/');
const { chromium } = require('playwright');

const endpoint = process.argv[2] ?? 'http://127.0.0.1:9240';
const browser = await chromium.connectOverCDP(endpoint);
const pages = browser.contexts().flatMap((context) => context.pages());
const page = pages.find((item) => item.url().includes('3082')) ?? pages[0];

const info = await page.evaluate(() => ({
	url: location.href,
	bars: document.querySelectorAll('#bar').length,
	iframes: [...document.querySelectorAll('iframe')].map((frame) => ({ src: frame.src, hidden: frame.hidden })),
	controller: navigator.serviceWorker.controller ? navigator.serviceWorker.controller.scriptURL : null,
	displayMode: matchMedia('(display-mode: window-controls-overlay)').matches ? 'owo' : 'std',
}));

const frames = [];
for (const frame of page.frames()) {
	let bars = null;
	try { bars = await frame.evaluate(() => document.querySelectorAll('#bar').length); } catch (error) { bars = 'n/a'; }
	frames.push({ url: frame.url(), bars });
}

console.log(JSON.stringify({ info, frames }, null, 2));
await browser.close();
