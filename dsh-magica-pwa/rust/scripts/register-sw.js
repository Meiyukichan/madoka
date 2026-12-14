/**
 * dsh-pwa/register-sw.js — 由代理注入到 index.html 的注册脚本。
 * 只做一件事：在 load 之后注册同 scope 的 service worker。
 */
if ('serviceWorker' in navigator) {
	window.addEventListener('load', () => {
		navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch((error) => {
			console.error('[dsh-pwa] service worker registration failed', error);
		});
	});
}
