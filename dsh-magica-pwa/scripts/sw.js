/**
 * dsh-pwa service worker.
 *
 * 目标只有两个：
 *   1) 让浏览器判定「可安装」（需要同 scope 下注册一个带 fetch 处理器的 SW）；
 *   2) 断网时至少能打开应用外壳（index + 图标 + 已访问过的静态资源）。
 *
 * 明确不碰 dsh 的动态面：/api、/remote、/plugins、/hmr 这些请求一律直接过网，
 * 因为它们是实时 RPC / 客户端插件 bundle / SSE，缓存住只会得到坏数据。
 */
const VERSION = 'v2';
const SHELL_CACHE = `dsh-shell-${VERSION}`;
const ASSET_CACHE = `dsh-assets-${VERSION}`;

// 不要把 '/' 或 '/tabs' 放进缓存：'/tabs' 是标签壳，'/' 是 dsh 应用本身，
// 而壳里的 iframe 也会请求 '/' —— 一旦把壳缓存到 '/'，iframe 就会被喂回壳（多层标签条）。
const SHELL = ['/manifest.webmanifest', '/pwa/offline.html', '/pwa-icons/icon-192.png', '/pwa-icons/icon-512.png'];

/** 永远不该进缓存的前缀（RPC、SSE、插件 bundle、文件下载）。 */
const NEVER_CACHE = ['/api/', '/remote', '/plugins/', '/hmr', '/connect', '/files', '/download'];

function isNeverCache(url) {
	return NEVER_CACHE.some((prefix) => url.pathname === prefix || url.pathname.startsWith(prefix));
}

self.addEventListener('install', (event) => {
	event.waitUntil(
		(async () => {
			const cache = await caches.open(SHELL_CACHE);
			// 单个资源失败不该让整次安装失败（例如未登录时 / 返回 401）
			await Promise.all(
				SHELL.map(async (url) => {
					try {
						const response = await fetch(url, { credentials: 'same-origin' });
						if (response.ok) await cache.put(url, response);
					} catch {
						/* 忽略：离线外壳不完整也比安装失败好 */
					}
				}),
			);
			await self.skipWaiting();
		})(),
	);
});

self.addEventListener('activate', (event) => {
	event.waitUntil(
		(async () => {
			const keep = new Set([SHELL_CACHE, ASSET_CACHE]);
			for (const key of await caches.keys()) {
				if (!keep.has(key)) await caches.delete(key);
			}
			await self.clients.claim();
		})(),
	);
});

self.addEventListener('fetch', (event) => {
	const request = event.request;
	if (request.method !== 'GET') return;

	let url;
	try {
		url = new URL(request.url);
	} catch {
		return;
	}
	if (url.origin !== self.location.origin) return;
	if (isNeverCache(url)) return;

	// 导航：一律走网络。shell 和 dsh 应用都是动态的，缓存住会把 iframe 喂成壳。
	if (request.mode === 'navigate') {
		event.respondWith(
			(async () => {
				try {
					return await fetch(request);
				} catch (error) {
					const offline = await caches.match('/pwa/offline.html');
					if (offline !== undefined) return offline;
					throw error;
				}
			})(),
		);
		return;
	}

	// 静态资源：stale-while-revalidate（带 hash 的 bundle、字体、图标、wasm）
	if (/\.(?:js|mjs|css|woff2?|svg|png|jpg|jpeg|gif|webp|avif|ico|json|wasm|map)$/i.test(url.pathname)) {
		event.respondWith(
			(async () => {
				const cache = await caches.open(ASSET_CACHE);
				const cached = await cache.match(request);
				const network = fetch(request)
					.then((response) => {
						if (response.ok) void cache.put(request, response.clone());
						return response;
					})
					.catch(() => undefined);
				return cached ?? (await network) ?? Response.error();
			})(),
		);
	}
});
