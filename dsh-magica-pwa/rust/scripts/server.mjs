#!/usr/bin/env node
/**
 * dsh-pwa/server.mjs — 给 `dsh web` 套一层 PWA 外壳的反向代理（零依赖）。
 *
 *   node dsh-pwa/server.mjs            # 127.0.0.1:3082 -> 127.0.0.1:3080
 *
 * 它做三件事：
 *   1. 接管 /manifest.webmanifest、/sw.js、/pwa/register-sw.js、/pwa-icons/*
 *      （这些路径由代理自己回答，不落到 dsh 的静态 fallback）；
 *   2. 把 HTML（/ 与 /index.html）取回来，替换掉 dsh 自带的 manifest 链接，
 *      再注入 theme-color / apple-touch-icon / SW 注册脚本；
 *   3. 其余请求（含 WebSocket upgrade）转发到上游，并把 Host / Origin 改写成上游
 *      authority（`PWA_REWRITE_AUTHORITY=1`，默认开）。
 *
 * 为什么要改写 authority：dsh 的会话 cookie 名是 `sha256(host:port)`、签名里也带
 * authority；而浏览器 cookie 不区分端口。所以把 Host 改回 `127.0.0.1:3080` 后，
 * 你在 3080 上已经登录过的那个浏览器 profile，打开 3082 直接就是登录态，不用再登。
 * Origin 只在本代理自己的 origin 上改写，其它来源原样透传，让 dsh 的 Host/Origin
 * 栅栏继续挡住跨站请求。
 *
 * 环境变量：
 *   PWA_PORT       监听端口，默认 3082
 *   PWA_UPSTREAM   上游 origin，默认 http://127.0.0.1:3080
 *   PWA_DISABLE=1  只做转发、不注入（用来做「改前/改后」A/B 对比）
 */
import { createServer, request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { connect as netConnect } from 'node:net';
import { brotliDecompressSync, gunzipSync, inflateSync } from 'node:zlib';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mintSessionCookie } from './mint-cookie.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PWA_PORT ?? 3082);
const UPSTREAM = new URL(process.env.PWA_UPSTREAM ?? 'http://127.0.0.1:3081');
const DISABLE = process.env.PWA_DISABLE === '1';
const REWRITE_AUTHORITY = process.env.PWA_REWRITE_AUTHORITY !== '0';
/** 默认开：代理用本机 dsh 的会话签名密钥给自己签一个浏览器会话，免去 token 登录。 */
const AUTO_LOGIN = process.env.PWA_AUTO_LOGIN !== '0';
const upstreamRequest = UPSTREAM.protocol === 'https:' ? httpsRequest : httpRequest;

/** 图标：路径 -> 文件名，全部由 make-icons.mjs 预生成。 */
const ICON_FILES = new Set(['icon-192.png', 'icon-512.png', 'icon-maskable-512.png']);

/** 本代理自己的 authority 白名单：只有这些 Host 会被转发（挡 DNS rebinding）。 */
const OWN_HOSTS = new Set([`127.0.0.1:${String(PORT)}`, `localhost:${String(PORT)}`, `[::1]:${String(PORT)}`]);
/** 这些 authority 发来的 Origin/Referer 才改写成上游，其它来源保持原样交给 dsh 的栅栏拒绝。 */
const OWN_ORIGIN_HOSTS = OWN_HOSTS;

/**
 * 标签页配置：`label=url,label=url`。多于一个时，PWA 的 start_url 变成 /tabs，
 * 装出来的应用就是一个带标签栏的壳，每个标签是一个独立 origin 的 iframe。
 * 默认只有一个标签，行为等同普通单页应用。
 */
const TABS = (process.env.PWA_TABS ?? '')
	.split(',')
	.map((entry) => entry.trim())
	.filter((entry) => entry.length > 0)
	.map((entry) => {
		const at = entry.indexOf('=');
		if (at === -1) return { label: entry, url: entry.startsWith('/') ? entry : `http://${entry}/` };
		return { label: entry.slice(0, at).trim(), url: entry.slice(at + 1).trim() };
	});
if (TABS.length === 0) TABS.push({ label: 'DSH', url: '/' });

function readAsset(relativePath, required = true) {
	const path = join(HERE, relativePath);
	if (!existsSync(path)) {
		if (required) throw new Error(`dsh-pwa: missing ${path} (先跑 node dsh-pwa/make-icons.mjs)`);
		return undefined;
	}
	return readFileSync(path);
}

const manifestBytes = (() => {
	const manifest = JSON.parse(readAsset('manifest.webmanifest').toString('utf8'));
	// 多标签时让安装出来的应用直接打开标签壳
	if (TABS.length > 1) manifest.start_url = '/tabs';
	return Buffer.from(JSON.stringify(manifest, null, 2), 'utf8');
})();
const swBytes = readAsset('sw.js');
const registerBytes = readAsset('register-sw.js');
const icons = new Map([...ICON_FILES].map((name) => [name, readAsset(join('icons', name))]));

/** 注入到 index.html 的 head 片段。 */
const HEAD_TAGS = [
	'<link rel="manifest" href="/manifest.webmanifest">',
	'<meta name="theme-color" content="#4d6bfe">',
	'<meta name="application-name" content="DSH">',
	'<link rel="apple-touch-icon" href="/pwa-icons/icon-192.png">',
	'<script src="/pwa/register-sw.js"></script>',
].join('');

/**
 * 移除 dsh 自带的 manifest link 并注入 PWA 片段。
 * 位置选在 <head> 之后，保持 <base href="./"> 对上游相对路径仍然有效。
 * @param {string} html
 * @returns {string}
 */
/**
 * 注入到每个被代理的页面：把 `window.open` 和 `target=_blank` 交给标签壳，
 * 让它们变成壳里的新标签，而不是弹一个 Chrome 原生浏览器窗口。
 * 跨 origin 的 iframe 只能靠 postMessage 通报，壳那边按 origin 白名单收。
 */
const OPENER_TAGS = `<script>
(function(){
	var send = function(url){ try { parent.postMessage({ dshPwa: true, type: 'open-tab', url: String(url) }, '*'); } catch (e) {} };
	try {
		var original = window.open;
		window.open = function(url){ if (url) { send(url); return null; } return original.apply(window, arguments); };
	} catch (e) {}
	document.addEventListener('click', function(event){
		var node = event.target;
		while (node && node.nodeType === 1 && node.tagName !== 'A') node = node.parentNode;
		if (!node || node.tagName !== 'A') return;
		if (node.target !== '_blank') return;
		var href = node.href || '';
		if (!/^https?:/.test(href)) return;
		event.preventDefault();
		send(href);
	}, true);
})();
</script>`;

function injectPwa(html) {
	if (DISABLE) return html;
	const stripped = html.replace(/<link[^>]+rel=["']manifest["'][^>]*>/gi, '');
	return stripped.replace(/<head(?:\s[^>]*)?>/i, (open) => `${open}${HEAD_TAGS}${OPENER_TAGS}`);
}

function send(res, status, contentType, body, extraHeaders = {}) {
	if (res.headersSent) return;
	res.writeHead(status, {
		'content-type': contentType,
		'content-length': String(body.length),
		...extraHeaders,
	});
	res.end(body);
}

/**
 * 把上游的响应体解成明文：dsh 的 webServer 可能按 accept-encoding 压缩 index。
 * 重写 HTML 必须先解压，否则会往乱码里拼标签。
 * @param {Buffer} body
 * @param {string | undefined} encoding content-encoding 头
 * @returns {string}
 */
function decodeBody(body, encoding) {
	if (body.length === 0) return '';
	switch ((encoding ?? '').toLowerCase()) {
		case 'gzip':
		case 'x-gzip':
			return gunzipSync(body).toString('utf8');
		case 'deflate':
			return inflateSync(body).toString('utf8');
		case 'br':
			return brotliDecompressSync(body).toString('utf8');
		default:
			return body.toString('utf8');
	}
}

/** 需要剥离的逐跳头。 */
const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'proxy-connection']);

/**
 * 本机自动登录用的会话 cookie：用 ~/.dsh/.credentials.yaml 里的签名密钥，
 * 给上游 authority 签一个浏览器会话。等价于用户点开了 `dsh web` 打印的 ?token= 链接，
 * 但不需要那个每进程随机、只有 stdout 才知道的 token。
 * 失败时返回 undefined，代理照常工作（只是需要手动登录一次）。
 * @returns {{ name: string, value: string } | undefined}
 */
function autoSessionCookie() {
	if (!AUTO_LOGIN) return undefined;
	if (cachedAutoCookie !== null) return cachedAutoCookie.value ?? undefined;
	try {
		const cookie = mintSessionCookie(UPSTREAM.host);
		cachedAutoCookie = { value: cookie };
		console.log(`dsh-pwa: auto-login enabled, session signed for ${UPSTREAM.host}`);
	} catch (error) {
		cachedAutoCookie = { value: undefined };
		console.warn(`dsh-pwa: auto-login unavailable (${error instanceof Error ? error.message : String(error)}); falling back to a manual login`);
	}
	return cachedAutoCookie.value;
}
let cachedAutoCookie = null;

/** 把代理自己的会话 cookie 塞进 Cookie 头，并丢掉浏览器里同名的旧 dsh-auth-*。 */
function withAutoCookie(headers) {
	const auto = autoSessionCookie();
	if (auto === undefined) return headers;
	const kept = [];
	const raw = headers.cookie;
	if (typeof raw === 'string') {
		for (const segment of raw.split(';')) {
			const name = segment.split('=')[0]?.trim();
			if (name === undefined || name === '' || name.startsWith('dsh-auth-')) continue;
			kept.push(segment.trim());
		}
	}
	kept.unshift(`${auto.name}=${auto.value}`);
	headers.cookie = kept.join('; ');
	return headers;
}

/**
 * 构造转发头：逐跳头剔除；Host 改写成上游 authority；Origin / Referer 只在
 * 「来源就是本代理自己」时改写，其它来源保持原样交给 dsh 的栅栏去拒绝。
 * @param {import('node:http').IncomingMessage} req
 */
function upstreamHeaders(req) {
	const headers = {};
	for (const [name, value] of Object.entries(req.headers)) {
		if (HOP_BY_HOP.has(name)) continue;
		headers[name] = value;
	}
	headers.host = UPSTREAM.host;
	if (REWRITE_AUTHORITY) {
		const own = OWN_ORIGIN_HOSTS;
		const origin = headers.origin;
		if (typeof origin === 'string') {
			try {
				const parsed = new URL(origin);
				if (own.has(parsed.host)) headers.origin = UPSTREAM.origin;
			} catch {
				delete headers.origin;
			}
		}
		const referer = headers.referer;
		if (typeof referer === 'string') {
			try {
				const parsed = new URL(referer);
				if (own.has(parsed.host)) headers.referer = `${UPSTREAM.origin}${parsed.pathname}${parsed.search}`;
			} catch {
				delete headers.referer;
			}
		}
	}
	return withAutoCookie(headers);
}

/**
 * 转发一个普通请求。index 响应需要整段读出来重写 HTML，其余直接流式管道。
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {{ rewriteHtml?: boolean }} [options]
 */
function proxy(req, res, { rewriteHtml = false } = {}) {
	const upstream = upstreamRequest(
		{
			protocol: UPSTREAM.protocol,
			hostname: UPSTREAM.hostname,
			port: UPSTREAM.port || undefined,
			method: req.method,
			path: req.url,
			headers: upstreamHeaders(req),
		},
		(upstreamRes) => {
			const headers = {};
			for (const [name, value] of Object.entries(upstreamRes.headers)) {
				if (HOP_BY_HOP.has(name) || name === 'content-length') continue;
				headers[name] = value;
			}
			if (!rewriteHtml) {
				res.writeHead(upstreamRes.statusCode ?? 502, headers);
				upstreamRes.pipe(res);
				return;
			}
			const chunks = [];
			upstreamRes.on('data', (chunk) => chunks.push(chunk));
			upstreamRes.on('end', () => {
				const body = Buffer.concat(chunks);
				const type = String(upstreamRes.headers['content-type'] ?? '');
				if ((upstreamRes.statusCode ?? 0) !== 200 || !type.includes('text/html')) {
					res.writeHead(upstreamRes.statusCode ?? 502, { ...headers, 'content-length': String(body.length) });
					res.end(body);
					return;
				}
				// 上游可能 gzip/br 压缩过 index，先解码再改 HTML，并丢掉旧的编码/长度头
				const html = injectPwa(decodeBody(body, upstreamRes.headers['content-encoding']));
				delete headers['content-encoding'];
				send(res, 200, 'text/html; charset=utf-8', Buffer.from(html, 'utf8'), { 'cache-control': 'no-store' });
			});
		},
	);
	upstream.on('error', (error) => {
		if (res.headersSent) {
			res.destroy();
			return;
		}
		send(res, 502, 'text/plain; charset=utf-8', Buffer.from(`dsh-pwa: upstream error: ${error.message}\n`));
	});
	req.pipe(upstream);
}

/** 探一下上游是不是真的 dsh web（用公开的 manifest 端点，不需要登录）。 */
function upstreamHealth() {
	return new Promise((resolve) => {
		const probe = upstreamRequest(
			{
				protocol: UPSTREAM.protocol,
				hostname: UPSTREAM.hostname,
				port: UPSTREAM.port || undefined,
				method: 'GET',
				path: '/manifest.webmanifest',
				headers: { host: UPSTREAM.host },
			},
			(response) => {
				response.resume();
				resolve((response.statusCode ?? 0) === 200);
			},
		);
		probe.setTimeout(1500, () => {
			probe.destroy();
			resolve(false);
		});
		probe.on('error', () => resolve(false));
		probe.end();
	});
}

/**
 * 标签壳：一个 PWA 窗口里放多个 tab，每个 tab 是一个 iframe。
 *
 * 为什么是 iframe 而不是原生标签栏：`chrome --app=` 和已安装的 PWA 都没有标签栏，
 * 而不同端口的 dsh 实例是不同 origin，浏览器也没有「跨 origin 多标签 PWA」这种能力。
 * 所以壳自己画标签栏，用 iframe 装各个实例。
 *
 * 限制（写清楚免得踩坑）：iframe 里是独立文档，壳无法读写它；快捷键要点了那个
 * iframe 才生效；每个 tab 后面是一个真实实例，内存照算。
 * @param {{ label: string, url: string }[]} tabs
 * @returns {string}
 */
function renderTabShell(tabs) {
	const payload = JSON.stringify(tabs).replaceAll('<', '\\u003c');
	return `<!doctype html>
<html lang="zh-CN"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="theme-color" content="#1b1d21">
<link rel="manifest" href="/manifest.webmanifest">
<link rel="icon" href="/pwa-icons/icon-192.png">
<link rel="apple-touch-icon" href="/pwa-icons/icon-192.png">
<title>DSH</title>
<style>
	:root { color-scheme: dark; --bg:#0f1115; --bar:#1b1d21; --fg:#e8eaed; --dim:#9aa0a6; --chip:#32363d; --hover:rgba(255,255,255,.06); }
	* { box-sizing: border-box; }
	html, body { height: 100%; margin: 0; background: var(--bg); color: var(--fg); font: 12.5px/1.4 system-ui, -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif; overflow: hidden; }
	body { display: flex; flex-direction: column; }
	#bar {
		display: flex; align-items: center; gap: 3px;
		height: env(titlebar-area-height, 36px);
		padding: 0 8px 0 calc(env(titlebar-area-x, 8px) + 4px);
		background: var(--bar);
		-webkit-app-region: drag;
		flex: 0 0 auto;
		overflow: hidden;
	}
	.tab {
		-webkit-app-region: no-drag;
		display: flex; align-items: center; gap: 6px;
		height: 26px; padding: 0 4px 0 7px;
		border: 0; border-radius: 6px;
		background: transparent; color: var(--dim);
		font: inherit; cursor: default; max-width: 220px;
	}
	.tab:hover { background: var(--hover); color: var(--fg); }
	.tab[aria-selected="true"] { background: var(--chip); color: var(--fg); }
	.tab .icon { display: grid; place-items: center; width: 15px; height: 15px; flex: 0 0 auto; }
	.tab .icon img { width: 15px; height: 15px; border-radius: 3px; display: block; }
	.tab .icon svg { width: 13px; height: 13px; fill: none; stroke: currentColor; stroke-width: 1.2; opacity: .8; }
	.tab .label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; padding-right: 2px; }
	.tab .close {
		display: grid; place-items: center;
		width: 17px; height: 17px; border-radius: 4px;
		opacity: 0; color: var(--dim); flex: 0 0 auto;
	}
	.tab:hover .close, .tab[aria-selected="true"] .close { opacity: .7; }
	.tab .close:hover { background: rgba(255,255,255,.16); opacity: 1; color: var(--fg); }
	.tab .close svg { width: 8px; height: 8px; stroke: currentColor; stroke-width: 1.4; fill: none; }
	#empty { padding: 24px; color: var(--dim); }
	#plus {
		-webkit-app-region: no-drag;
		display: grid; place-items: center;
		width: 22px; height: 22px; border-radius: 5px;
		border: 0; background: transparent; color: var(--dim);
		cursor: default; flex: 0 0 auto; margin-left: 2px;
	}
	#plus:hover { background: var(--hover); color: var(--fg); }
	#plus svg { width: 10px; height: 10px; stroke: currentColor; stroke-width: 1.4; fill: none; }
	#panes { position: relative; flex: 1 1 auto; min-height: 0; }
	#panes iframe { position: absolute; inset: 0; width: 100%; height: 100%; border: 0; background: var(--bg); }
	#panes iframe[hidden] { display: none; }
</style>
</head><body>
<header id="bar" role="tablist"></header>
<main id="panes"><p id="empty">正在加载…</p></main>
<script>
	const TABS = ${payload};
	const bar = document.getElementById('bar');
	const panes = document.getElementById('panes');
	const empty = document.getElementById('empty');
	const frames = new Map();
	const buttons = new Map();
	const stored = (() => { try { return localStorage.getItem('dsh-tabs-active'); } catch { return null; } })();
	let active = TABS.some((tab) => tab.label === stored) ? stored : (TABS[0] && TABS[0].label);

	const whale = '/pwa-icons/icon-192.png';
	const folderIcon = '<svg viewBox="0 0 16 16"><path d="M2 4.5h4l1.2 1.5H14v6.5H2z"/></svg>';

	function mount(tab) {
		if (frames.has(tab.label)) return frames.get(tab.label);
		const frame = document.createElement('iframe');
		frame.title = tab.label;
		// ?embed=1 让代理知道这是壳里的 iframe，别把它重定向到 /tabs
		frame.src = tab.url + (tab.url.includes('?') ? '&' : '?') + 'embed=1';
		frame.allow = 'clipboard-read; clipboard-write; microphone; camera; fullscreen';
		frame.hidden = true;
		panes.appendChild(frame);
		frames.set(tab.label, frame);
		return frame;
	}

	function activate(label) {
		active = label;
		for (const [name, button] of buttons) button.setAttribute('aria-selected', String(name === label));
		for (const [name, frame] of frames) frame.hidden = name !== label;
		const tab = TABS.find((item) => item.label === label);
		if (tab === undefined) return;
		mount(tab).hidden = false;
		empty.hidden = true;
		try { localStorage.setItem('dsh-tabs-active', label); } catch {}
		document.title = 'DSH - ' + label
			+ (matchMedia('(display-mode: window-controls-overlay)').matches ? ' [owo]' : ' [std]')
			+ (navigator.serviceWorker.controller ? ' [sw]' : ' [nosw]');
	}

	function closeTab(label) {
		const button = buttons.get(label);
		const frame = frames.get(label);
		if (button) { button.remove(); buttons.delete(label); }
		if (frame) { frame.remove(); frames.delete(label); }
		const index = TABS.findIndex((tab) => tab.label === label);
		if (index >= 0) TABS.splice(index, 1);
		if (buttons.size === 0) { empty.hidden = false; document.title = 'DSH'; return; }
		if (active === label) activate(buttons.keys().next().value);
	}

	const plusButton = document.createElement('button');
	plusButton.id = 'plus';
	plusButton.title = '新建标签';
	plusButton.setAttribute('aria-label', '新建标签');
	plusButton.innerHTML = '<svg viewBox="0 0 10 10"><path d="M5 2v6M2 5h6"/></svg>';
	plusButton.addEventListener('click', () => addTab(location.origin + '/', true));
	bar.appendChild(plusButton);

	function makeTab(tab) {
		const button = document.createElement('button');
		button.className = 'tab';
		button.dataset.label = tab.label;
		button.setAttribute('role', 'tab');
		button.innerHTML = '<span class="icon"></span><span class="label"></span><span class="close" title="关闭标签页"><svg viewBox="0 0 8 8"><path d="M1.5 1.5l5 5M6.5 1.5l-5 5"/></svg></span>';
		const iconHost = button.querySelector('.icon');
		if (tab.label === TABS[0].label) {
			const image = document.createElement('img');
			image.src = whale;
			image.alt = '';
			iconHost.appendChild(image);
		} else {
			iconHost.innerHTML = folderIcon;
		}
		button.querySelector('.label').textContent = tab.label;
		button.addEventListener('click', (event) => {
			if (event.target.closest('.close')) return;
			activate(tab.label);
		});
		button.querySelector('.close').addEventListener('click', (event) => {
			event.stopPropagation();
			closeTab(tab.label);
		});
		bar.insertBefore(button, plusButton);
		buttons.set(tab.label, button);
		return button;
	}

	// 壳里动态新增标签：只接受本机回环地址，外部站点不适合塞 iframe
	function addTab(url, force) {
		let parsed;
		try { parsed = new URL(url, location.href); } catch { return; }
		if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return;
		if (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') return;
		const existing = TABS.find((tab) => tab.url === parsed.href);
		if (existing && !force) { activate(existing.label); return; }
		const base = parsed.port || parsed.pathname.replace(/^\/|\/$/g, '') || 'new';
		let label = base;
		let suffix = 2;
		while (buttons.has(label)) { label = base + ' (' + suffix + ')'; suffix += 1; }
		const tab = { label, url: parsed.href };
		TABS.push(tab);
		makeTab(tab);
		activate(label);
	}

	// 被代理的页面里 window.open / target=_blank 会 postMessage 过来
	addEventListener('message', (event) => {
		const data = event.data;
		if (!data || data.dshPwa !== true || data.type !== 'open-tab') return;
		if (typeof data.url !== 'string') return;
		addTab(data.url);
	});

	for (const tab of TABS) makeTab(tab);

	addEventListener('keydown', (event) => {
		if (!event.ctrlKey || event.altKey || event.metaKey) return;
		const index = Number(event.key) - 1;
		const tab = TABS[index];
		if (Number.isInteger(index) && tab !== undefined) {
			event.preventDefault();
			activate(tab.label);
		}
	});

	if (active) activate(active);
</script>
</body></html>`;
}

const server = createServer(async (req, res) => {
	const url = new URL(req.url ?? '/', 'http://proxy.invalid');
	const path = url.pathname;

	// 只服务本机 origin 的请求：否则一条被 DNS rebinding 指过来的请求也会被
	// 改写 Host 而绕过 dsh 的 Host/Origin 栅栏，拿到自动登录的会话。
	const host = String(req.headers.host ?? '').toLowerCase();
	if (!OWN_HOSTS.has(host)) {
		send(res, 403, 'text/plain; charset=utf-8', Buffer.from('dsh-pwa: unexpected Host header\n'));
		return;
	}
	if (path === '/pwa/health') {
		const upstreamOk = await upstreamHealth();
		const body = Buffer.from(
			JSON.stringify({
				service: 'dsh-pwa',
				ok: true,
				port: PORT,
				upstream: UPSTREAM.origin,
				upstreamOk,
				rewriteAuthority: REWRITE_AUTHORITY,
				tabs: TABS.length,
				startUrl: TABS.length > 1 ? '/tabs' : '/',
			}),
		);
		send(res, upstreamOk ? 200 : 503, 'application/json; charset=utf-8', body, { 'cache-control': 'no-store' });
		return;
	}
	if (path === '/manifest.webmanifest') {
		send(res, 200, 'application/manifest+json; charset=utf-8', manifestBytes, { 'cache-control': 'no-cache' });
		return;
	}
	if (path === '/sw.js') {
		send(res, 200, 'text/javascript; charset=utf-8', swBytes, { 'cache-control': 'no-store' });
		return;
	}
	if (path === '/pwa/register-sw.js') {
		send(res, 200, 'text/javascript; charset=utf-8', registerBytes, { 'cache-control': 'no-store' });
		return;
	}
	if (path.startsWith('/pwa-icons/')) {
		const name = path.slice('/pwa-icons/'.length);
		const icon = icons.get(name);
		if (icon === undefined) {
			send(res, 404, 'text/plain; charset=utf-8', Buffer.from('not found\n'));
			return;
		}
		send(res, 200, 'image/png', icon, { 'cache-control': 'public, max-age=86400' });
		return;
	}
	if (path === '/favicon.ico') {
		// 浏览器无条件要这个；不处理的话每个页面都留一条 404。
		const icon = icons.get('icon-192.png');
		if (icon !== undefined) {
			send(res, 200, 'image/png', icon, { 'cache-control': 'public, max-age=86400' });
			return;
		}
	}
	// 已安装 PWA 的 start_url 是安装那一刻固化的（当时可能还是 '/'）。多标签模式下
	// 把顶层导航拉去 /tabs；壳里的 iframe 用 ?embed=1 标记自己，不会被重定向。
	if (TABS.length > 1 && (path === '/' || path === '/index.html') && !url.searchParams.has('embed')) {
		res.writeHead(302, { location: '/tabs', 'cache-control': 'no-store' });
		res.end();
		return;
	}

	if (path === '/pwa/offline.html') {
		const offline = '<!doctype html><meta charset="utf-8"><title>DSH 离线</title>'
			+ '<style>html,body{height:100%;margin:0;background:#0f1115;color:#8b93a7;'
			+ 'font:13px/1.6 system-ui,"Microsoft YaHei",sans-serif;display:grid;place-items:center}</style>'
			+ '<main><h1 style="color:#e6e8ee;font-size:15px">DSH 已离线</h1>'
			+ '<p>本机 dsh web 没在跑，或者浏览器连不上 3082。</p>'
			+ '<p>双击桌面上的 DSH (PWA) 快捷方式可以重新拉起。</p></main>';
		send(res, 200, 'text/html; charset=utf-8', Buffer.from(offline, 'utf8'), { 'cache-control': 'no-cache' });
		return;
	}
	if (path === '/tabs') {
		send(res, 200, 'text/html; charset=utf-8', Buffer.from(renderTabShell(TABS), 'utf8'), { 'cache-control': 'no-store' });
		return;
	}
	proxy(req, res, { rewriteHtml: path === '/' || path === '/index.html' });
});

// WebSocket / 其它 Upgrade：透传字节，但 authority 按同样规则改写。
server.on('upgrade', (req, socket, head) => {
	const upstream = netConnect(UPSTREAM.port || 80, UPSTREAM.hostname, () => {
		const own = OWN_ORIGIN_HOSTS;
		const lines = [`${req.method} ${req.url} HTTP/1.1`];
		const auto = autoSessionCookie();
		const cookieParts = [];
		if (auto !== undefined) cookieParts.push(`${auto.name}=${auto.value}`);
		for (const [name, value] of Object.entries(req.headers)) {
			if (name === 'host') continue;
			if (name === 'cookie') continue;
			let text = Array.isArray(value) ? value.join(', ') : String(value);
			if (REWRITE_AUTHORITY && (name === 'origin' || name === 'referer')) {
				try {
					const parsed = new URL(text);
					if (own.has(parsed.host)) text = name === 'origin' ? UPSTREAM.origin : `${UPSTREAM.origin}${parsed.pathname}${parsed.search}`;
				} catch {
					continue;
				}
			}
			lines.push(`${name}: ${text}`);
		}
		const browserCookie = req.headers.cookie;
		if (typeof browserCookie === 'string') {
			for (const segment of browserCookie.split(';')) {
				const cookieName = segment.split('=')[0]?.trim();
				if (cookieName === undefined || cookieName === '' || cookieName.startsWith('dsh-auth-')) continue;
				cookieParts.push(segment.trim());
			}
		}
		if (cookieParts.length > 0) lines.push(`cookie: ${cookieParts.join('; ')}`);
		lines.push(`host: ${UPSTREAM.host}`);
		upstream.write(`${lines.join('\r\n')}\r\n\r\n`);
		if (head !== undefined && head.length > 0) upstream.write(head);
		upstream.pipe(socket);
		socket.pipe(upstream);
	});
	upstream.on('error', () => socket.destroy());
	socket.on('error', () => upstream.destroy());
});

server.listen(PORT, '127.0.0.1', () => {
	const mode = DISABLE ? 'passthrough (PWA_DISABLE=1)' : 'pwa';
	console.log(`dsh-pwa proxy [${mode}] http://127.0.0.1:${PORT} -> ${UPSTREAM.origin}`);
});
