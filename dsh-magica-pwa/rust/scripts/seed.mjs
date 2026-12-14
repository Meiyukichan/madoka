#!/usr/bin/env node
/**
 * seed.mjs — 往一个 Chrome user-data-dir 里种一个 dsh 会话 cookie，然后退出。
 * 用于「--app 窗口」实测：让应用窗口打开时已经带登录态。
 *
 *   node dsh-pwa/seed.mjs <user-data-dir> <authority>
 */
import { createRequire } from 'node:module';
import { mkdirSync } from 'node:fs';
import { mintSessionCookie } from './mint-cookie.mjs';

const require = createRequire('D:/project-tools/nodejs/node24/node_global/node_modules/');
const { chromium } = require('playwright');

const userDataDir = process.argv[2];
const authority = process.argv[3] ?? '127.0.0.1:3082';
if (userDataDir === undefined) {
	console.error('usage: node dsh-pwa/seed.mjs <user-data-dir> [authority]');
	process.exit(1);
}
mkdirSync(userDataDir, { recursive: true });

const { name, value } = mintSessionCookie(authority);
const context = await chromium.launchPersistentContext(userDataDir, {
	channel: 'chrome',
	headless: true,
	args: ['--no-first-run', '--no-default-browser-check'],
});
await context.addCookies([
	{ name, value, domain: '127.0.0.1', path: '/', httpOnly: true, secure: false, sameSite: 'Strict' },
]);
await context.close();
console.log(`seeded cookie for ${authority} into ${userDataDir}`);
