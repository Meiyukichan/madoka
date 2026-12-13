// 诊断：/tabs 里到底有几个 #bar、iframe 请求带的是什么 sec-fetch-dest。
import { createRequire } from 'node:module';

const require = createRequire('D:/project-tools/nodejs/node24/node_global/node_modules/');
const { chromium } = require('playwright');

const browser = await chromium.launch({ channel: 'chrome', headless: true });
const page = await browser.newPage();
const seen = [];
page.on('request', (request) => {
	if (request.url().includes('127.0.0.1:3082/')) {
		seen.push({ url: request.url(), dest: request.headers()['sec-fetch-dest'], mode: request.isNavigationRequest() });
	}
});
await page.goto('http://127.0.0.1:3082/tabs', { waitUntil: 'load' });
await page.waitForTimeout(4000);

const info = await page.evaluate(() => ({
	bars: document.querySelectorAll('#bar').length,
	iframes: [...document.querySelectorAll('iframe')].map((frame) => ({ src: frame.src, hidden: frame.hidden })),
	barHtml: document.getElementById('bar')?.innerHTML.slice(0, 120),
}));

const frames = page.frames().map((frame) => ({
	url: frame.url(),
	bars: undefined,
}));
for (const frame of page.frames()) {
	if (frame === page.mainFrame()) continue;
	try {
		frames.find((item) => item.url === frame.url()).bars = await frame.evaluate(() => document.querySelectorAll('#bar').length);
	} catch (error) {
		frames.find((item) => item.url === frame.url()).bars = 'n/a: ' + error.message.slice(0, 60);
	}
}

console.log(JSON.stringify({ info, frames, requests: seen }, null, 2));
await browser.close();
