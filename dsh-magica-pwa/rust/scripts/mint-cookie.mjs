#!/usr/bin/env node
/**
 * mint-cookie.mjs — 自动化验证用：用本机 ~/.dsh 的会话签名密钥签一个合法
 * 浏览器会话 cookie，等价于「用户点开了 dsh web 打印的 ?token=... 链接」。
 *
 * 只在测试脚本里 import，不打印 cookie 值，也不写任何文件。
 */
import { createHash, createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const COOKIE_PREFIX = 'dsh-auth-';

function base64url(buffer) {
	return Buffer.from(buffer).toString('base64url');
}

/**
 * 读出 browser-session 的签名密钥。
 * @returns {Buffer} 32 字节原始密钥
 */
function readSecret() {
	const path = join(homedir(), '.dsh', '.credentials.yaml');
	const text = readFileSync(path, 'utf8');
	const lines = text.split(/\r?\n/);
	let inside = false;
	let secret;
	for (const line of lines) {
		if (/^ {2}client-connection\/browser-session:\s*$/.test(line)) {
			inside = true;
			continue;
		}
		if (!inside) continue;
		if (/^ {2}\S/.test(line)) break;
		const match = /^\s+secret:\s*([A-Za-z0-9_-]+)\s*$/.exec(line);
		if (match) secret = match[1];
	}
	if (secret === undefined) throw new Error('mint-cookie: browser-session secret not found in ~/.dsh/.credentials.yaml');
	return Buffer.from(secret, 'base64url');
}

/**
 * 为一个 http authority（`127.0.0.1:3080` 这种 host:port）签发 cookie。
 * @param {string} authority 上游 host:port，必须和 dsh 校验时看到的一致
 * @param {number} [maxAgeDays] 有效天数
 * @returns {{name: string, value: string}} cookie 名与值
 */
export function mintSessionCookie(authority, maxAgeDays = 29) {
	const secret = readSecret();
	const name = COOKIE_PREFIX + base64url(createHash('sha256').update(authority).digest());
	const issuedAt = Date.now();
	const expiresAt = issuedAt + maxAgeDays * 24 * 60 * 60 * 1000;
	const body = base64url(JSON.stringify({ version: 1, authority, issuedAt, expiresAt }));
	const signature = base64url(createHmac('sha256', secret).update(body).digest());
	return { name, value: `v1.${body}.${signature}` };
}

if (process.argv[1]?.endsWith('mint-cookie.mjs')) {
	const authority = process.argv[2] ?? '127.0.0.1:3080';
	const { name } = mintSessionCookie(authority);
	console.log(`cookie name: ${name}`);
	console.log('cookie value: <minted, not printed>');
}
