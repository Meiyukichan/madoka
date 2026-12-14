// 验证：壳里点 + 号、以及被代理页面 window.open 会不会变成壳内的新标签。
import { createRequire } from 'node:module';

const require = createRequire('D:/project-tools/nodejs/node24/node_global/node_modules/');
const { chromium } = require('playwright');

const target = process.argv[2] ?? 'http://127.0.0.1:3082/tabs';
const shot = process.argv[3] ?? '.tmp/live-tabs.png';

const browser = await chromium.launch({ channel: 'chrome', headless: false, args: ['--window-size=1400,900'] });
const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
const errors = [];
page.on('console', (message) => { if (message.type() === 'error') errors.push(message.text()); });
await page.goto(target, { waitUntil: 'load' });
await page.waitForTimeout(3500);

const labels = () => page.$$eval('#bar .tab', (nodes) => nodes.map((node) => node.dataset.label));
const before = await labels();

// 1) 被代理页面里调用 window.open -> 应该多出一个标签，而不是弹出浏览器窗口
const frame = page.frames().find((item) => item !== page.mainFrame() && item.url().includes('3082'));
let opened = 'no frame';
if (frame) {
	opened = await frame.evaluate(() => {
		try { window.open('http://localhost:3082/'); return 'called'; } catch (error) { return 'threw: ' + error.message; }
	});
}
await page.waitForTimeout(2500);
const afterOpen = await labels();

// 2) 点 + 号
await page.click('#plus').catch(() => {});
await page.waitForTimeout(1800);
const afterPlus = await labels();

const pages = browser.contexts()[0].pages().length;
await page.screenshot({ path: shot });
console.log(JSON.stringify({ before, opened, afterOpen, afterPlus, browserPages: pages, errors }, null, 2));
await browser.close();
