#!/usr/bin/env node
/**
 * cookies.mjs — 打印一个已运行 Chrome 里 127.0.0.1 的 cookie 名（不打印值）。
 *   node dsh-pwa/cookies.mjs http://127.0.0.1:9228
 */
import { createRequire } from 'node:module';

const require = createRequire('D:/project-tools/nodejs/node24/node_global/node_modules/');
const { chromium } = require('playwright');

const browser = await chromium.connectOverCDP(process.argv[2] ?? 'http://127.0.0.1:9228');
const session = await browser.contexts()[0].newCDPSession(await browser.contexts()[0].newPage());
const { cookies } = await session.send('Network.getAllCookies');
console.log(
	JSON.stringify(
		cookies
			.filter((cookie) => cookie.domain.includes('127.0.0.1'))
			.map((cookie) => ({ name: cookie.name.slice(0, 22) + '…', domain: cookie.domain, path: cookie.path, expires: cookie.expires, session: cookie.session })),
		null,
		2,
	),
);
await browser.close();
