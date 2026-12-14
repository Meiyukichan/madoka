/**
 * 只发一张页面的静态服务器（不是代理）。
 *
 * 它只做一件事：在 /tabs 返回一个标签壳 HTML。所有 dsh 流量都不经过它——
 * 壳里的 iframe 直接指向 dsh 自己的端口，因此：
 *   - iframe 文档的 origin 就是 dsh 的 origin，API 请求同源，Host/Origin 栅栏直接通过；
 *   - dsh 的会话 cookie 是 host-only + SameSite=Strict，而 SameSite 的 "site"
 *     不区分端口，所以父页面在别的端口时 iframe 依然能带上 cookie。
 *
 * 环境变量：
 *   SHELL_PORT    监听端口（默认 3082）
 *   SHELL_TABS    `label=url,label=url`（默认 `DSH=http://127.0.0.1:3081/`）
 */
import { createServer } from 'node:http';
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.SHELL_PORT ?? 3082);

function parseTabs(spec) {
	const tabs = spec
		.split(',')
		.map((entry) => entry.trim())
		.filter(Boolean)
		.map((entry) => {
			const at = entry.indexOf('=');
			if (at === -1) return { label: entry, url: entry };
			return { label: entry.slice(0, at).trim(), url: entry.slice(at + 1).trim() };
		});
	return tabs.length > 0 ? tabs : [{ label: 'DSH', url: 'http://127.0.0.1:3081/' }];
}

const TABS = parseTabs(process.env.SHELL_TABS ?? 'DSH=http://127.0.0.1:3081/');

function renderShell(tabs) {
	const payload = JSON.stringify(tabs).replaceAll('<', '\\u003c');
	return `<!doctype html>
<html lang="zh-CN"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="theme-color" content="#1b1d21">
<link rel="manifest" href="/manifest.webmanifest">
<link rel="icon" href="/icons/icon-192.png">
<title>DSH</title>
<style>
	:root { color-scheme: dark; --bg:#0f1115; --bar:#1b1d21; --fg:#e8eaed; --dim:#9aa0a6; --chip:#32363d; --hover:rgba(255,255,255,.06); }
	* { box-sizing: border-box; }
	html, body { height: 100%; margin: 0; background: var(--bg); color: var(--fg); font: 12.5px/1.4 system-ui, -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif; overflow: hidden; }
	body { display: flex; flex-direction: column; }
	#bar { display: flex; align-items: center; gap: 3px; height: 36px; padding: 0 8px; background: var(--bar); -webkit-app-region: drag; flex: 0 0 auto; overflow: hidden; }
	.tab { -webkit-app-region: no-drag; display: flex; align-items: center; gap: 6px; height: 26px; padding: 0 4px 0 7px; border: 0; border-radius: 6px; background: transparent; color: var(--dim); font: inherit; cursor: default; max-width: 220px; }
	.tab:hover { background: var(--hover); color: var(--fg); }
	.tab[aria-selected="true"] { background: var(--chip); color: var(--fg); }
	.tab .icon { display: grid; place-items: center; width: 15px; height: 15px; flex: 0 0 auto; }
	.tab .icon svg { width: 13px; height: 13px; fill: none; stroke: currentColor; stroke-width: 1.2; opacity: .8; }
	.tab .label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
	.tab .close { display: grid; place-items: center; width: 17px; height: 17px; border-radius: 4px; opacity: 0; color: var(--dim); flex: 0 0 auto; }
	.tab:hover .close, .tab[aria-selected="true"] .close { opacity: .7; }
	.tab .close:hover { background: rgba(255,255,255,.16); opacity: 1; color: var(--fg); }
	.tab .close svg { width: 8px; height: 8px; stroke: currentColor; stroke-width: 1.4; fill: none; }
	#plus { -webkit-app-region: no-drag; display: grid; place-items: center; width: 22px; height: 22px; border-radius: 5px; border: 0; background: transparent; color: var(--dim); cursor: default; flex: 0 0 auto; margin-left: 2px; }
	#plus:hover { background: var(--hover); color: var(--fg); }
	#plus svg { width: 10px; height: 10px; stroke: currentColor; stroke-width: 1.4; fill: none; }
	#panes { position: relative; flex: 1 1 auto; min-height: 0; }
	#panes iframe { position: absolute; inset: 0; width: 100%; height: 100%; border: 0; background: var(--bg); }
	#panes iframe[hidden] { display: none; }
	#empty { padding: 24px; color: var(--dim); }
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
	let active = TABS[0] && TABS[0].label;

	const folderIcon = '<svg viewBox="0 0 16 16"><path d="M2 4.5h4l1.2 1.5H14v6.5H2z"/></svg>';

	function mount(tab) {
		if (frames.has(tab.label)) return frames.get(tab.label);
		const frame = document.createElement('iframe');
		frame.title = tab.label;
		frame.src = tab.url;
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
		document.title = 'DSH - ' + label + (matchMedia('(display-mode: window-controls-overlay)').matches ? ' [owo]' : ' [std]');
	}

	const plusButton = document.createElement('button');
	plusButton.id = 'plus';
	plusButton.title = '新建标签';
	plusButton.innerHTML = '<svg viewBox="0 0 10 10"><path d="M5 2v6M2 5h6"/></svg>';
	plusButton.addEventListener('click', () => addTab(TABS.length > 0 ? TABS[0].url : 'about:blank'));
	bar.appendChild(plusButton);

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

	function makeTab(tab) {
		const button = document.createElement('button');
		button.className = 'tab';
		button.dataset.label = tab.label;
		button.setAttribute('role', 'tab');
		button.innerHTML = '<span class="icon">' + folderIcon + '</span><span class="label"></span>'
			+ '<span class="close" title="关闭标签页"><svg viewBox="0 0 8 8"><path d="M1.5 1.5l5 5M6.5 1.5l-5 5"/></svg></span>';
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
	}

	function addTab(url) {
		let parsed;
		try { parsed = new URL(url, location.href); } catch { return; }
		if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return;
		const base = parsed.port || 'new';
		let label = base;
		let suffix = 2;
		while (buttons.has(label)) { label = base + ' (' + suffix + ')'; suffix += 1; }
		const tab = { label, url: parsed.href };
		TABS.push(tab);
		makeTab(tab);
		activate(label);
	}

	for (const tab of TABS) makeTab(tab);
	addEventListener('keydown', (event) => {
		if (!event.ctrlKey || event.altKey || event.metaKey) return;
		const index = Number(event.key) - 1;
		const tab = TABS[index];
		if (Number.isInteger(index) && tab !== undefined) { event.preventDefault(); activate(tab.label); }
	});
	if (active) activate(active);
</script>
</body></html>`;
}

const shellBytes = Buffer.from(renderShell(TABS), 'utf8');

/**
 * 壳自己的 manifest。装成 PWA 后 display_override 让 Chrome 把标题栏交给页面，
 * 标签条就能落进标题栏那一行（右侧仍是系统的窗口按钮）。
 */
const manifestBytes = Buffer.from(
	JSON.stringify(
		{
			id: '/',
			name: 'DSH',
			short_name: 'DSH',
			description: 'DeepSeek Harness app shell',
			lang: 'zh-CN',
			start_url: '/tabs',
			scope: '/',
			display: 'standalone',
			display_override: ['window-controls-overlay'],
			orientation: 'any',
			background_color: '#0f1115',
			theme_color: '#1b1d21',
			icons: [
				{ src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
				{ src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
				{ src: '/icons/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
			],
		},
		null,
		2,
	),
	'utf8',
);

const server = createServer((req, res) => {
	const url = new URL(req.url ?? '/', 'http://shell.invalid');

	if (url.pathname === '/manifest.webmanifest') {
		res.writeHead(200, { 'content-type': 'application/manifest+json; charset=utf-8', 'cache-control': 'no-cache', 'content-length': String(manifestBytes.length) });
		res.end(manifestBytes);
		return;
	}

	if (url.pathname === '/tabs' || url.pathname === '/') {
		res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'content-length': String(shellBytes.length) });
		res.end(shellBytes);
		return;
	}

	if (url.pathname.startsWith('/icons/')) {
		const file = join(HERE, 'icons', url.pathname.slice('/icons/'.length));
		if (existsSync(file)) {
			res.writeHead(200, { 'content-type': file.endsWith('.ico') ? 'image/x-icon' : 'image/png', 'cache-control': 'public, max-age=86400' });
			res.end(readFileSync(file));
			return;
		}
	}

	res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
	res.end('not found\n');
});

server.listen(PORT, '127.0.0.1', () => {
	console.log(`dsh-shell: static tab page on http://127.0.0.1:${PORT}/tabs (${TABS.length} tab(s), no proxying)`);
	for (const tab of TABS) console.log(`  ${tab.label} -> ${tab.url}`);
});
