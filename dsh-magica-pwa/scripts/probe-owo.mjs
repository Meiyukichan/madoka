// 检查 window-controls-overlay 在 `--app` 窗口里到底生效没有。
import { createRequire } from 'node:module';

const require = createRequire('D:/project-tools/nodejs/node24/node_global/node_modules/');
const { chromium } = require('playwright');

const endpoint = process.argv[2] ?? 'http://127.0.0.1:9231';
const browser = await chromium.connectOverCDP(endpoint);
const contexts = browser.contexts();
const pages = contexts.flatMap((context) => context.pages());
const page = pages.find((item) => item.url().includes('/tabs')) ?? pages[0];
await page.waitForTimeout(1500);
const info = await page.evaluate(() => {
	const bar = document.getElementById('bar');
	return {
		url: location.href,
		title: document.title,
		owoAttribute: document.documentElement.dataset.owo ?? '(unset)',
		hasApi: typeof navigator.windowControlsOverlay !== 'undefined',
		visible: navigator.windowControlsOverlay ? navigator.windowControlsOverlay.visible : null,
		displayModeOverlay: matchMedia('(display-mode: window-controls-overlay)').matches,
		displayModeStandalone: matchMedia('(display-mode: standalone)').matches,
		barHeight: bar ? getComputedStyle(bar).height : null,
		titlebarAreaHeight: getComputedStyle(document.documentElement).getPropertyValue('--x'),
	};
});
console.log(JSON.stringify(info, null, 2));
await browser.close();
