#!/usr/bin/env node
/**
 * probe.mjs — 连到一个已在跑的 Chrome，打印页面的 url/title/正文片段。
 *   node dsh-pwa/probe.mjs http://127.0.0.1:9226
 */
import { createRequire } from 'node:module';
import { mintSessionCookie } from './mint-cookie.mjs';

const require = createRequire('D:/project-tools/nodejs/node24/node_global/node_modules/');
const { chromium } = require('playwright');

const endpoint = process.argv[2] ?? 'http://127.0.0.1:9226';
/** 传第三个参数（如 127.0.0.1:3082）就先种一个会话 cookie 再刷新。 */
const authority = process.argv[3];
const browser = await chromium.connectOverCDP(endpoint);
const pages = browser.contexts().flatMap((context) => context.pages());
if (authority !== undefined) {
	const { name, value } = mintSessionCookie(authority);
	await browser.contexts()[0].addCookies([
		{ name, value, domain: '127.0.0.1', path: '/', httpOnly: true, secure: false, sameSite: 'Strict' },
	]);
}
for (const page of pages) {
	if (authority !== undefined) {
		await page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
	}
	await page.waitForTimeout(3000);
	const text = await page.evaluate(() => document.body?.innerText ?? '').catch(() => '(unreadable)');
	console.log(
		JSON.stringify({
			url: page.url(),
			title: await page.title().catch(() => ''),
			bodyHead: text.replaceAll('\n', ' | ').slice(0, 200),
			bodyLength: text.length,
		}),
	);
}
await browser.close();
