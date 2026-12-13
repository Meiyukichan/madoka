#!/usr/bin/env node
/**
 * verify.mjs — 用 Playwright + Chrome DevTools Protocol 实测「这个页面能不能装成 PWA」。
 *
 *   node dsh-pwa/verify.mjs http://127.0.0.1:3082/ [--screenshot out.png]
 *
 * 判定依据全部来自浏览器自己的结论，而不是猜：
 *   Page.getAppManifest        -> 浏览器解析到 / 拒绝的 manifest 及错误
 *   Page.getInstallabilityErrors -> Chrome 判定「不可安装」的全部原因（空数组 = 可安装）
 *   navigator.serviceWorker    -> SW 是否真的注册并激活
 *
 * 认证：dsh web 的会话 cookie 由 ~/.dsh 的密钥签名，这里直接签一个塞进浏览器上下文，
 * 等价于用户点开过 `dsh web` 打印的 ?token= 链接。
 */
import { createRequire } from 'node:module';
import { writeFileSync } from 'node:fs';
import { mintSessionCookie } from './mint-cookie.mjs';

const require = createRequire('D:/project-tools/nodejs/node24/node_global/node_modules/');
const { chromium } = require('playwright');

const target = process.argv[2] ?? 'http://127.0.0.1:3082/';
const shotIndex = process.argv.indexOf('--screenshot');
const shotPath = shotIndex === -1 ? undefined : process.argv[shotIndex + 1];
/** 可选：连到已手工启动的 Chrome（沙箱下 Playwright 起不了浏览器时用这条）。 */
const cdpIndex = process.argv.indexOf('--cdp');
const cdpEndpoint = cdpIndex === -1 ? undefined : process.argv[cdpIndex + 1];
/** cookie 的 authority 必须与被测 URL 的 host 一致（dsh 按 authority 签名）。 */
const authority = new URL(target).host;

const browser =
	cdpEndpoint === undefined
		? await chromium.launch({ channel: 'chrome', headless: true })
		: await chromium.connectOverCDP(cdpEndpoint);
const context =
	cdpEndpoint === undefined
		? await browser.newContext({ viewport: { width: 1280, height: 860 } })
		: (browser.contexts()[0] ?? (await browser.newContext({ viewport: { width: 1280, height: 860 } })));
const { name, value } = mintSessionCookie(authority);
await context.addCookies([
	{ name, value, domain: '127.0.0.1', path: '/', httpOnly: true, secure: false, sameSite: 'Strict' },
]);

const page = await context.newPage();
const consoleErrors = [];
page.on('console', (message) => {
	if (message.type() === 'error') consoleErrors.push(message.text());
});
page.on('pageerror', (error) => consoleErrors.push(`pageerror: ${error.message}`));

const cdp = await context.newCDPSession(page);
await cdp.send('Page.enable');

await page.goto(target, { waitUntil: 'domcontentloaded', timeout: 30_000 });
// 给 SW 安装/激活和 SPA 首屏留时间
await page.waitForTimeout(4000);

const manifest = await cdp.send('Page.getAppManifest').catch((error) => ({ error: String(error) }));
const installability = await cdp.send('Page.getInstallabilityErrors').catch((error) => ({ error: String(error) }));
const registrations = await page
	.evaluate(async () => {
		if (!('serviceWorker' in navigator)) return { supported: false };
		const list = await navigator.serviceWorker.getRegistrations();
		return {
			supported: true,
			controlled: navigator.serviceWorker.controller !== null,
			registrations: list.map((registration) => ({
				scope: registration.scope,
				active: registration.active?.state ?? null,
				scriptURL: registration.active?.scriptURL ?? null,
			})),
		};
	})
	.catch((error) => ({ supported: false, error: String(error) }));

const title = await page.title();
const bodyPreview = (await page.evaluate(() => document.body.innerText)).slice(0, 400).trim();
if (shotPath !== undefined) {
	await page.screenshot({ path: shotPath, fullPage: false });
}

const report = {
	target,
	authority,
	title,
	bodyPreview,
	installabilityErrors: installability.installabilityErrors ?? installability.error ?? null,
	manifest: {
		url: manifest.url ?? null,
		parseErrors: manifest.errors ?? null,
		raw: manifest.data?.slice(0, 800) ?? null,
	},
	serviceWorker: registrations,
	consoleErrors: consoleErrors.slice(0, 10),
};
console.log(JSON.stringify(report, null, 2));

await browser.close();
