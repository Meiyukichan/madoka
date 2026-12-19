// All scripts for the title bar page. Contract: Rust is the sole owner of state; this only draws
// and turns clicks into IPC.
//
// IPC command names must exactly match handle_command in `crates/pwa-app/src/main.rs`.

// Keep in sync with Rust's CHROME_SLACK: the title bar WebView gets 4px extra slack beyond #bar,
// otherwise at high DPI the viewport is a few pixels short and clips #bar's bottom padding and
// separator.
const CHROME_SLACK = 4;
// Title bar height (CSS px): Rust reads it from ~/.dsh/storages/dsh-pwa/settings.json and
// injects this placeholder.
const BAR_PX = Number(__BAR_HEIGHT__) > 0 ? Number(__BAR_HEIGHT__) : 32;
document.documentElement.style.setProperty('--bar-h', BAR_PX + 'px');
const BAR_REST_HEIGHT = BAR_PX + CHROME_SLACK;

// Adaptive height: the page computes its need in CSS pixels, multiplies by devicePixelRatio to
// get **physical pixels** and sends them to Rust;
// Rust sets the WebView size in physical pixels. CSS px cannot be used as window logical px:
// the ratio differs at high DPI.
let heightNeed = 0;

// Total height needed by all current overlays (menu / tooltip / download toast): the max of
// their bottom edges.
// When several overlays exist, collapsing one must not shrink back to 32px (it would clip another).
function currentChromeNeed() {
	const barEl = document.getElementById('bar');
	let need = barEl ? barEl.getBoundingClientRect().bottom : BAR_PX + CHROME_SLACK;
	const menu = document.getElementById('menu');
	if (menu && menu.classList.contains('open')) {
		need = Math.max(need, menu.getBoundingClientRect().bottom + 8 + 28 + 2);
	}
	const tip = document.getElementById('tip');
	if (tip && tip.classList.contains('show')) {
		need = Math.max(need, tip.getBoundingClientRect().bottom + 4 + 14 + 2);
	}
	const toast = document.getElementById('download');
	if (toast && toast.classList.contains('show')) {
		need = Math.max(need, toast.getBoundingClientRect().bottom + 8);
	}
	return need;
}

function ensureHeight(cssNeed) {
	heightNeed = Math.max(1, Math.ceil(cssNeed), Math.ceil(currentChromeNeed()));
	ipc('menu-h:' + Math.ceil(heightNeed * (window.devicePixelRatio || 1)));
}
function reportBar() {
	if (!bar) return;
	ipc('bar-h:' + Math.ceil(bar.getBoundingClientRect().bottom * (window.devicePixelRatio || 1)));
}

const tabsEl = document.getElementById('tabs');
const bar = document.getElementById('bar');
const dragEl = document.getElementById('drag');
// The plus button was removed: tabs are only created by links opened in the app (clicking +
// never worked anyway; removed at user request).
const moreButton = document.getElementById('more');
const refreshBtn = document.getElementById('refresh');
const githubBtn = document.getElementById('github');
const menuEl = document.getElementById('menu');
const confirmEl = document.getElementById('confirm');

// Tab font size and corner radii step with the title bar height (same ranges, avoiding
// overlapping corners in a short title bar):
// 21-25 → font 12px / top radius 4px / bottom radius 6px; 26-30 → 13px / 5px / 8px; 31+ → 14px / 6px / 10px.
function tabMetricsForBar(height) {
	if (height <= 25) return { font: 12, top: 4, curve: 6 };
	if (height <= 30) return { font: 13, top: 5, curve: 8 };
	return { font: 14, top: 6, curve: 10 };
}
function updateTabMetrics() {
	if (!bar) return;
	const height = bar.getBoundingClientRect().height || BAR_PX;
	const metrics = tabMetricsForBar(height);
	const root = document.documentElement.style;
	root.setProperty('--tab-font-size', metrics.font + 'px');
	root.setProperty('--tab-top-radius', metrics.top + 'px');
	root.setProperty('--tab-curve', metrics.curve + 'px');
}
updateTabMetrics();
if (bar && typeof ResizeObserver !== 'undefined') new ResizeObserver(updateTabMetrics).observe(bar);
window.addEventListener('resize', updateTabMetrics);

let TABS = [];
let activeId = 0;
let canBack = false;
let canForward = false;

// The first tab is injected into the HTML by Rust: waiting for IPC `__sync` would leave one
// blank frame.
// If placeholders were not replaced (opening the file directly for debugging), the whole
// script must not throw.
const INITIAL = (() => {
	try {
		return { tabs: __TABS__, active: __ACTIVE__ };
	} catch (e) {
		return { tabs: [], active: 0 };
	}
})();

function ipc(command) {
	try {
		window.ipc.postMessage(command);
	} catch (e) {
		/* No shell when previewing in a browser */
	}
}

// WebView2 has no visible console; send errors back to Rust to land in shell.log.
// Errors seen in F12 are also sent to shell.log: console.error/warn normally stay in the
// console only.
for (const level of ['error', 'warn']) {
	const original = console[level].bind(console);
	console[level] = (...args) => {
		try { ipc('log:[console.' + level + '] ' + args.map(String).join(' ')); } catch (e) {}
		original(...args);
	};
}

window.onerror = (message, source, line) => {
	ipc('log:' + message + ' @' + line);
};

// Pin icon for the home tab (same position/style as the previous pin icon); favorite tabs use a hollow star.
const PIN_SVG = '<svg viewBox="0 0 16 16"><path d="M10.6 1.6a1 1 0 0 1 1.4 0l2.4 2.4a1 1 0 0 1 0 1.4l-1.7 1.7.5 3.3a1 1 0 0 1-.3.9l-.9.9a1 1 0 0 1-1.4 0L8 9.5l-4.2 4.2a.7.7 0 1 1-1-1L7 8.5 4.3 5.8a1 1 0 0 1 0-1.4l.9-.9a1 1 0 0 1 .9-.3l3.3.5 1.2-1.2z"/></svg>';
const STAR_SVG = '<svg class="star" viewBox="0 0 16 16"><path d="M8 1.8l1.85 4.05 4.42.55-3.27 3.02.86 4.36L8 11.5l-3.86 2.28.86-4.36L1.73 6.4l4.42-.55z"/></svg>';

/**
 * Rust calls this after every tab change.
 * @param {{id:number,label:string,home?:boolean,favorite?:boolean}[]} list
 * @param {number} active
 */
window.__sync = (list, active, back, forward) => {
	if (window.__tabTipHide) window.__tabTipHide();
	// Home tab is fixed first (like Edge's pinned tab); the rest sort by id.
	TABS = (list || []).slice().sort((a, b) => (b.home ? 1 : 0) - (a.home ? 1 : 0) || a.id - b.id);
	activeId = active;
	canBack = !!back;
	canForward = !!forward;
	tabsEl.textContent = '';
	for (const tab of TABS) {
		const button = document.createElement('button');
		button.className = tab.home ? 'tab has-pin' : 'tab';
		button.classList.toggle('favorite', !!tab.favorite && !tab.home);
		button.setAttribute('role', 'tab');
		button.setAttribute('aria-selected', String(tab.id === active));
		button.setAttribute('data-favorite', String(!!tab.favorite));
		// Home tab is always pinned; favorited tabs show a hollow star in the equal-width icon
		// slot left of the title. Other tabs keep the slot empty so titles stay centered.
		button.innerHTML =
			'<span class="icon">' + (tab.home ? PIN_SVG : (tab.favorite ? STAR_SVG : '')) + '</span>' +
			'<span class="label"></span>' +
			'<span class="close" aria-label="关闭标签页"><svg viewBox="0 0 8 8"><path d="M1.5 1.5l5 5M6.5 1.5l-5 5"/></svg></span>' +
			'<span class="curve left"></span><span class="curve right"></span>';
		// Label fallback: Rust occasionally sends an empty string (page title not yet
		// arrived); it must not render a blank tab.
		button.querySelector('.label').textContent = tab.label || 'DSH';
		button.addEventListener('click', (event) => {
			if (event.target.closest('.close')) return;
			ipc('activate:' + tab.id);
		});
		// Double-click a tab to toggle favorite (the home tab is permanently pinned and does not toggle).
		button.addEventListener('dblclick', (event) => {
			if (tab.home || (event.target.closest && event.target.closest('.close'))) return;
			event.preventDefault();
			ipc('favorite:' + tab.id);
		});
		// Chrome style: middle-click a tab closes it directly (without triggering
		// auto-scroll/drag).
		button.addEventListener('mousedown', (event) => {
			if (event.button === 1) event.preventDefault();
		});
		button.addEventListener('auxclick', (event) => {
			if (event.button === 1) {
				event.preventDefault();
				ipc('closetab:' + tab.id);
			}
		});
		button.querySelector('.close').addEventListener('click', (event) => {
			event.stopPropagation();
			ipc('closetab:' + tab.id);
		});
		tabsEl.appendChild(button);
	}
};

// Only these blank elements start a window drag; otherwise clicking tabs/buttons would be
// treated as dragging.
function draggable(target) {
	return target === dragEl || target === bar || target === tabsEl;
}
bar.addEventListener('mousedown', (event) => {
	if (event.button !== 0 || !draggable(event.target)) return;
	ipc('drag');
});
	for (const el of [dragEl, bar, tabsEl]) {
		el.addEventListener('dblclick', (event) => {
			if (event.target.closest && event.target.closest('button')) return;
			ipc('max');
		});
	}

// Three window buttons: clicks are actually taken over by native_frame's WM_NCHITTEST
// (HTMIN/HTMAX/HTCLOSE);
// the bindings here are only a fallback (e.g. still clickable if hot-zone detection changes).
for (const [id, command] of [['min', 'min'], ['max', 'max'], ['close', 'close']]) {
	const el = document.getElementById(id);
	if (el) el.addEventListener('click', () => ipc(command));
}

// Maximize/restore icon and tooltip: Rust syncs on window state change and when the title bar
// page is ready.
window.__setMaximized = function (maximized) {
	const btn = document.getElementById('max');
	if (!btn) return;
	const on = !!maximized;
	btn.setAttribute('data-maximized', on ? 'true' : 'false');
	btn.setAttribute('data-tip', on ? '还原' : '最大化');
};


if (githubBtn) {
	githubBtn.addEventListener('click', () => ipc('open:https://github.com/Meiyukichan/madoka/tree/main'));
}

document.addEventListener('keydown', (event) => {
	if (!event.ctrlKey || event.altKey || event.metaKey) return;
	// Chrome style: Ctrl+T new tab, Ctrl+W close current tab, Ctrl+Tab / Ctrl+Shift+Tab switch tabs.
	if (!event.shiftKey && (event.key === 't' || event.key === 'T')) { event.preventDefault(); ipc('new'); return; }
	if (!event.shiftKey && (event.key === 'w' || event.key === 'W')) {
		event.preventDefault();
		if (activeId) ipc('closetab:' + activeId);
		return;
	}
	if (event.key === 'Tab') { event.preventDefault(); ipc(event.shiftKey ? 'tab-prev' : 'tab-next'); return; }
	const index = Number(event.key) - 1;
	if (Number.isInteger(index) && TABS[index] !== undefined) {
		event.preventDefault();
		ipc('activate:' + TABS[index].id);
	}
});

document.addEventListener('keydown', (event) => {
  if (!event.altKey || event.ctrlKey || event.metaKey) return;
  if (event.key === 'ArrowLeft') { event.preventDefault(); ipc('back'); return; }
  if (event.key === 'ArrowRight') { event.preventDefault(); ipc('forward'); return; }
});

// ── Dropdown menu (DSH style, HTML-drawn) ───────────────────────────────────
//
// The title bar WebView is only 32px tall, so a menu below it would be clipped: on open use
// `menu-h` to tell Rust
// to temporarily grow the WebView to the menu bottom; shrink back to 32px on close.
const MENU_ITEMS = {
	refresh: [
		{ label: '刷新当前页面', cmd: 'reload' },
		{ label: '全部重新加载', cmd: 'reload-all' },
		{ sep: true },
		{ label: '重启 dsh web', cmd: 'restart-confirm' },
	],
	more: [
		{ label: '后退', cmd: 'back' },
		{ label: '前进', cmd: 'forward' },
		{ sep: true },
		{ label: '刷新当前页面', cmd: 'reload' },
		{ label: '全部重新加载', cmd: 'reload-all' },
		{ label: '重启 dsh web', cmd: 'restart-confirm' },
		{ sep: true },
		{ label: '在浏览器中预览', disabled: true },
		{ label: 'GitHub 仓库', cmd: 'open:https://github.com/Meiyukichan/madoka/tree/main' },
		{ label: '我的下载', cmd: 'open-downloads' },
		{ label: '开发者工具', cmd: 'devtools' },
	],
};
let menuOpen = false;

function closeMenu() {
	if (!menuOpen) return;
	menuOpen = false;
	menuEl.classList.remove('open');
	menuEl.textContent = '';
	if (moreButton) moreButton.setAttribute('aria-expanded', 'false');
	if (bar) { ensureHeight(bar.getBoundingClientRect().bottom); reportBar(); window.addEventListener('resize', reportBar); }
}

function openMenu(kind) {
	// Collapse the tooltip before opening the menu, otherwise the two overlap in the same area
	// (user-reported).
	if (window.__suppressTip) window.__suppressTip();
	ipc('log:menu-open ' + kind + ' el=' + (!!menuEl));
	const items = MENU_ITEMS[kind];
	if (!menuEl || !items) return;
	if (menuOpen) {
		closeMenu();
		return;
	}
	menuEl.textContent = '';
	for (const item of items) {
		const row = document.createElement('div');
		// Disabled items look exactly like normal items, just without a click handler (user
		// request: keep appearance, just not clickable).
		row.className = item.sep ? 'mi sep' : 'mi';
		if (!item.sep) {
			row.textContent = item.label;
			// Disabled items look exactly like normal items, just without a click handler —
			// clicking does nothing.
			// Add a class only for self-test detection (no CSS, no visual effect).
			// Back/forward are enabled based on the active tab's real history (WebView2
			// CanGoBack/CanGoForward, synced by Rust).
			const disabled = !!item.disabled || (item.cmd === 'back' && !canBack) || (item.cmd === 'forward' && !canForward);
			if (disabled) row.classList.add('disabled');
			if (!disabled) {
				row.addEventListener('click', () => {
					closeMenu();
					ipc(item.cmd);
				});
			}
		}
		menuEl.appendChild(row);
	}
	menuEl.classList.add('open');
	menuOpen = true;
	if (moreButton) moreButton.setAttribute('aria-expanded', String(kind === 'more'));
	// Add .open before measuring the bottom edge, otherwise it measures 0; shadow is
	// 0 8px 28px → reserve another 8+28+2 at the bottom.
	const need = Math.ceil(menuEl.getBoundingClientRect().bottom + 8 + 28 + 2);
	ipc('log:menu-h ' + need);
	ensureHeight(need);
}

// Exposed to the host: self-tests/host scripts open menus by name (functions in the closure
// are not globally visible).
window.__openMenu = openMenu;
window.__closeMenu = closeMenu;

// Refresh button: single click opens the dropdown; two quick clicks (second click detail>=2)
// refresh the current page directly.
// The first click still opens the menu, the second immediately closes it and reloads, without
// triggering title-bar double-click maximize.
if (refreshBtn) refreshBtn.addEventListener('click', (event) => {
	if (event.detail >= 2) {
		if (menuOpen) closeMenu();
		ipc('reload');
		return;
	}
	openMenu('refresh');
});
if (moreButton) moreButton.addEventListener('click', () => openMenu('more'));

// Close the menu when the mouse leaves the whole title bar (enters the page).
document.addEventListener('mouseleave', () => { if (menuOpen) closeMenu(); });

// Close the menu when the mouse leaves the whole title bar (enters the page).
document.addEventListener('mouseleave', () => { if (menuOpen) closeMenu(); });

// Close when clicking outside the menu. Note: do **not** attach blur on window to close —
// opening the menu grows the WebView, and growing itself triggers blur, so the menu would
// close itself immediately (measured).
document.addEventListener('mousedown', (event) => {
	if (!menuOpen) return;
	if (menuEl.contains(event.target)) return;
	if (event.target.closest && event.target.closest('#more, #refresh')) return;
	closeMenu();
});

// Probe: confirm mouse events actually reach the page (capture phase, unaffected by any UI logic).
for (const kind of ['mousedown', 'mouseup', 'click']) {
	document.addEventListener(kind, (event) => {
		const t = event.target;
		ipc('log:ev ' + kind + ' ' + (t && (t.id || t.tagName)) + ' @' + event.clientX + ',' + event.clientY);
	}, true);
}

// ── Theme ───────────────────────────────────────────────────────────────────
window.__setTheme = (mode, background) => {
	const root = document.documentElement;
	root.dataset.theme = mode === 'light' ? 'light' : 'dark';
	// body has the template-injected inline --bar (higher priority than the inherited value
	// on html), so it must be set on body,
	// otherwise after toggling theme the title bar background stays at the old startup color.
	if (background) {
		document.body.style.setProperty('--bar', background);
		root.style.removeProperty('--bar');
	} else {
		document.body.style.removeProperty('--bar');
		root.style.removeProperty('--bar');
	}
};

// ── Restart confirmation bar ────────────────────────────────────────────────
window.__confirmRestart = (message) => {
	if (!confirmEl) return;
	const text = confirmEl.querySelector('.text');
	if (text && message) text.textContent = message;
	confirmEl.hidden = false;
};
window.__hideConfirm = () => {
	if (confirmEl) confirmEl.hidden = true;
};
if (confirmEl) {
	const ok = confirmEl.querySelector('.ok');
	const cancel = confirmEl.querySelector('.cancel');
	if (ok) ok.addEventListener('click', () => {
		confirmEl.hidden = true;
		ipc('restart-confirm');
	});
	if (cancel) cancel.addEventListener('click', () => {
		confirmEl.hidden = true;
		ipc('restart-cancel');
	});
}

// First paint: draw once right after defining `__sync`, without waiting for Rust to push.
window.__sync(INITIAL.tabs, INITIAL.active);
ipc('log:chrome ready');

// Edge resize/stretch cursors are handled uniformly by Rust-injected EDGE_JS (the title bar
// handles only the top/left/right edges of the window,
// tabs handle left/right/bottom edges, with a top-level transparent overlay carrying the
// cursor). Do not keep the old four-viewport-edge
// decision here: the title bar viewport's bottom edge would be mistaken for the window's
// bottom edge, and cursor states would overwrite the unified logic.

// ── Self-drawn tooltip (replaces system title) ──────────────────────────────
// System title's font/radius/shadow do not match DSH at all; draw it here with the same
// data-tip attribute.
// The title bar WebView is only 32px tall, so a tooltip below would be clipped — grow
// temporarily to 64px on hover.
(function () {
	const tip = document.getElementById('tip');
	if (!tip) return;
	let hideTimer = 0;
	let grown = false;
	// After pressing a button (menu/action triggered), do not show tips until the mouse leaves
	// and resets.
	let suppressed = false;
	// 悬浮提示需要停留更久才出现，避免“想点击按钮/页签时先弹出提示”与点击动作同时发生。
	const TIP_DELAY = 600;

	function showTipText(anchor, text) {
		// Do not show the tooltip while a menu is open: the tooltip would set the WebView
		// height to 72,
		// clipping the showing menu (needs 145) down to its first row (user-reported).
		if (menuOpen) return;
		if (suppressed) return;
		if (!text) return;
		clearTimeout(hideTimer);
		tip.textContent = text;
		tip.classList.add('show');
		if (!grown) {
			grown = true;
		}
		const box = anchor.getBoundingClientRect();
		const width = tip.getBoundingClientRect().width;
		// Place it to the **left** of the anchor to avoid covering the hovered button (covering
		// causes hover jitter);
		// if it does not fit on the left, put it on the right; clamp overly long titles back
		// inside the window.
		let left = box.left - width - 6;
		if (left < 6) left = box.right + 6;
		left = Math.max(6, Math.min(left, window.innerWidth - width - 6));
		tip.style.left = left + 'px';
		// Request height based on the tooltip's **real bottom edge + shadow**: shadow
		// 0 4px 14px, plus 2px extra.
		ensureHeight(tip.getBoundingClientRect().bottom + 4 + 14 + 2);
	}
	function showTip(anchor) {
		showTipText(anchor, anchor.getAttribute('data-tip'));
	}

	// Used by menu/commands: hide the tip immediately and keep it hidden for this hover.
	function suppressTip() {
		suppressed = true;
		clearTimeout(hideTimer);
		hideTip();
	}
	window.__suppressTip = suppressTip;

	function hideTip() {
		tip.classList.remove('show');
		if (grown) {
			grown = false;
			if (bar) { ensureHeight(bar.getBoundingClientRect().bottom); reportBar(); window.addEventListener('resize', reportBar); }
		}
	}

	// 按下/点击按钮后立刻收起并抑制本次悬浮提示，避免点击动作与 tip 叠加。
	const cancelTipForClick = () => {
		suppressed = true;
		clearTimeout(hideTimer);
		hideTip();
	};

	for (const el of document.querySelectorAll('[data-tip]')) {
		el.addEventListener('mouseenter', () => {
			// Entering another button restores tips (otherwise after one click, the whole
			// hover shows none).
			suppressed = false;
			hideTimer = setTimeout(() => showTip(el), TIP_DELAY);
		});
		el.addEventListener('mouseleave', () => {
			suppressed = false;
			clearTimeout(hideTimer);
			hideTip();
		});
		el.addEventListener('mousedown', cancelTipForClick);
		el.addEventListener('click', cancelTipForClick);
	}

	function hideTabTip() {
		clearTimeout(hideTimer);
		hideTip();
	}
	window.__tabTipHide = hideTabTip;
	// When a tab title is truncated, show the full title on hover; hovering the small × shows
	// "Close tab".
	// Both share #tip with the refresh button (same style) and do not use the native title.
	if (tabsEl) {
		const schedule = (fn) => {
			if (menuOpen) return;
			suppressed = false;
			clearTimeout(hideTimer);
			hideTimer = setTimeout(fn, TIP_DELAY);
		};
		tabsEl.addEventListener('mouseover', (event) => {
			const closeEl = event.target.closest && event.target.closest('.close');
			if (closeEl) {
				if (event.relatedTarget && closeEl.contains(event.relatedTarget)) return;
				hideTabTip();
				schedule(() => showTipText(closeEl, '关闭标签页'));
				return;
			}
			const tabEl = event.target.closest && event.target.closest('.tab');
			if (!tabEl) return;
			const fromClose = !!(event.relatedTarget && event.relatedTarget.closest && event.relatedTarget.closest('.close'));
			if (event.relatedTarget && tabEl.contains(event.relatedTarget) && !fromClose) return;
			hideTabTip();
			const label = tabEl.querySelector('.label');
			const text = label ? label.textContent : '';
			schedule(() => {
				const current = tabEl.querySelector('.label');
				if (current && current.scrollWidth > current.clientWidth + 1) showTipText(tabEl, text);
			});
		});
		tabsEl.addEventListener('mouseout', (event) => {
			const closeEl = event.target.closest && event.target.closest('.close');
			if (closeEl) {
				if (event.relatedTarget && closeEl.contains(event.relatedTarget)) return;
				hideTabTip();
				return;
			}
			const tabEl = event.target.closest && event.target.closest('.tab');
			if (!tabEl) return;
			if (event.relatedTarget && tabEl.contains(event.relatedTarget)) return;
			hideTabTip();
		});
		tabsEl.addEventListener('mousedown', () => hideTabTip(), true);
	}
})();

// When there are many tabs (not enough width), support horizontal wheel scrolling, otherwise
// clipped tabs cannot be clicked.
(function () {
	const el = document.getElementById('tabs');
	if (!el) return;
	el.addEventListener('wheel', (event) => {
		if (el.scrollWidth <= el.clientWidth) return;
		event.preventDefault();
		el.scrollLeft += event.deltaY !== 0 ? event.deltaY : event.deltaX;
	}, { passive: false });
	window.__tabsWheel = true;
})();
// ── New tab: ＋ → address input → Enter to load ─────────────────────────────
(function () {
	const plus = document.getElementById('plus');
	const input = document.getElementById('address');
	const drag = document.getElementById('drag');
	if (!plus || !input) return;

	function normalize(text) {
		let value = (text || '').trim();
		if (!value) return '';
		if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(value)) return value;      // already has a scheme
		if (/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/.test(value)) return 'http://' + value;
		return 'https://' + value;
	}

	function show() {
		if (window.__suppressTip) window.__suppressTip();
		input.hidden = false;
		input.value = '';
		input.focus();
	}

	function hide() {
		input.hidden = true;
		input.value = '';
	}

	function submit() {
		const url = normalize(input.value);
		if (url) ipc('open:' + url);
		hide();
	}

	plus.addEventListener('click', () => { input.hidden ? show() : hide(); });
	input.addEventListener('keydown', (event) => {
		if (event.key === 'Enter') { event.preventDefault(); submit(); }
		else if (event.key === 'Escape') { event.preventDefault(); hide(); }
	});
	input.addEventListener('blur', () => { if (!input.hidden) hide(); });
	window.__openAddressBar = show;
	window.__submitAddressBar = submit;
})();

// ── Zoom percentage tip (called by Rust on Ctrl+wheel / Ctrl+± / Ctrl+0) ─────
(function () {
	const el = document.getElementById('zoomtip');
	if (!el) return;
	let timer = 0;
	window.__showZoom = function (pct) {
		el.textContent = pct + '%';
		el.classList.add('show');
		clearTimeout(timer);
		timer = setTimeout(() => el.classList.remove('show'), 1200);
	};
})();

// ── Download toast (Rust calls window.__download) ───────────────────────────
// Drawn below the title bar: grows the chrome WebView temporarily while shown
// (ensureHeight), shrinks back after a few seconds.
// An in-progress download pops only once at start (to avoid covering the page top for long);
// later progress updates update text and the progress bar;
// completed / failed pops again and auto-hides after 6 seconds. Full progress is on the
// "My Downloads" page.
(function () {
	const el = document.getElementById('download');
	if (!el) return;
	const mainEl = el.querySelector('.download-main');
	const subEl = el.querySelector('.download-sub');
	const barEl = el.querySelector('.download-bar');
	const fillEl = barEl ? barEl.querySelector('i') : null;
	const iconEl = el.querySelector('.dl-icon');
	const ICONS = {
		running: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3.5v11m0 0l-4-4m4 4l4-4M5 17.5v1.5a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-1.5"/></svg>',
		completed: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12.5l4.2 4.2L19 6.8"/></svg>',
		failed: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 7l10 10M17 7L7 17"/></svg>',
	};
	let hideTimer = 0;
	let runningShown = false;

	function formatBytes(bytes) {
		const n = Number(bytes) || 0;
		if (n < 1024) return n + ' B';
		if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
		if (n < 1024 * 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + ' MB';
		return (n / 1024 / 1024 / 1024).toFixed(2) + ' GB';
	}

	function hide() {
		if (hideTimer) { clearTimeout(hideTimer); hideTimer = 0; }
		el.classList.remove('show');
		// Re-measure before shrinking: if a menu / tooltip is still open, do not squeeze them.
		ensureHeight(currentChromeNeed());
	}

	function setIcon(state) {
		if (iconEl) iconEl.innerHTML = ICONS[state] || ICONS.running;
	}

	window.__download = function (info) {
		if (!info || !info.id) { runningShown = false; hide(); return; }
		const name = info.name || '下载';
		const state = info.state || 'running';
		const total = Number(info.total) || 0;
		const received = Number(info.received) || 0;
		if (state === 'running') {
			let progressText = '';
			if (total > 0) {
				const pct = Math.max(0, Math.min(100, Math.floor((received / total) * 100)));
				progressText = pct + '%';
				if (fillEl) fillEl.style.width = pct + '%';
				if (barEl) barEl.classList.remove('indeterminate');
			} else {
				progressText = received > 0 ? '已下载 ' + formatBytes(received) : '';
				if (barEl) barEl.classList.add('indeterminate');
			}
			el.classList.add('running');
			setIcon('running');
			if (mainEl) mainEl.textContent = '正在下载：' + name;
			if (subEl) {
				subEl.textContent = (progressText ? progressText + ' · ' : '') +
					'点击 更多 - 我的下载 查看进度';
			}
			if (!runningShown) {
				runningShown = true;
				el.classList.add('show');
				ensureHeight(currentChromeNeed());
				if (hideTimer) clearTimeout(hideTimer);
				hideTimer = setTimeout(hide, 5000);
			}
			return;
		}
		runningShown = false;
		el.classList.remove('running');
		let main = '';
		let sub = '';
		if (state === 'completed') {
			main = '已下载：' + name;
			sub = info.path || '已保存到默认下载目录';
			setIcon('completed');
		} else if (info.interruptReason === 26) {
			main = '已取消：' + name;
			sub = '下载已取消';
			setIcon('failed');
		} else if (info.interruptReason === 27) {
			main = '下载中断：' + name;
			sub = '应用退出，尚未完成';
			setIcon('failed');
		} else {
			main = '下载失败：' + name;
			sub = info.error || '下载被中断';
			setIcon('failed');
		}
		if (mainEl) mainEl.textContent = main;
		if (subEl) subEl.textContent = sub;
		if (hideTimer) { clearTimeout(hideTimer); hideTimer = 0; }
		el.classList.add('show');
		ensureHeight(currentChromeNeed());
		hideTimer = setTimeout(hide, 6000);
	};

	// Clicking the toast (running or completed) → open the "My Downloads" page and hide the tip.
	el.addEventListener('click', () => {
		ipc('open-downloads');
		hide();
	});
})();

// At startup report #bar's physical bottom edge to Rust (tab WebViews start there), and
// calibrate the title bar height as needed.
if (bar) { ensureHeight(bar.getBoundingClientRect().bottom); reportBar(); window.addEventListener('resize', reportBar); }
