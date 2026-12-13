// 打开标签壳，逐个点标签，确认每个 iframe 真的渲染了对应实例，并截图。
import { createRequire } from 'node:module';

const require = createRequire('D:/project-tools/nodejs/node24/node_global/node_modules/');
const { chromium } = require('playwright');

const target = process.argv[2] ?? 'http://127.0.0.1:3082/tabs';
const shot = process.argv[3] ?? '.tmp\\tabs.png';

const browser = await chromium.launch({ channel: 'chrome', headless: false, args: ['--window-size=1440,920'] });
const page = await browser.newPage({ viewport: { width: 1440, height: 920 } });
const errors = [];
page.on('console', (message) => { if (message.type() === 'error') errors.push(message.text()); });
page.on('requestfailed', (request) => errors.push(`failed ${request.url()}`));
page.on('response', (response) => { if (response.status() >= 400) errors.push(`${response.status()} ${response.url()}`); });

await page.goto(target, { waitUntil: 'load', timeout: 30000 });
await page.waitForTimeout(3000);

const labels = await page.$$eval('#bar .tab', (nodes) => nodes.map((node) => node.dataset.label));
const report = [];
for (const label of labels) {
	await page.click(`#bar .tab[data-label="${label}"]`);
	await page.waitForTimeout(3500);
	const handle = await page.$(`#panes iframe[title="${label}"]`);
	const frame = handle ? await handle.contentFrame() : null;
	let body = '';
	try {
		body = frame ? await frame.evaluate(() => document.body.innerText.slice(0, 90)) : 'no frame';
	} catch (error) {
		body = `evaluate failed: ${error.message}`;
	}
	const hidden = await page.$eval(`#panes iframe[title="${label}"]`, (node) => node.hidden);
	report.push({ label, url: frame?.url(), hidden, body });
}

// 逐个截图前再点回第一个标签，保证主截图展示的是正常状态
await page.click(`#bar .tab[data-label="${labels[0]}"]`);
await page.waitForTimeout(1200);
await page.screenshot({ path: shot });
await page.click(`#bar .tab[data-label="${labels[labels.length - 1]}"]`);
await page.waitForTimeout(1200);
await page.screenshot({ path: shot.replace('.png', '-last.png') });

console.log(JSON.stringify({ labels, report, errors }, null, 2));
await browser.close();
