// 标题栏页面的全部脚本。契约：Rust 是状态的唯一持有人，这里只负责画 + 把点击变成 IPC。
//
// IPC 命令名必须与 `crates/pwa-app/src/main.rs` 的 handle_command 完全一致。

// 与 Rust 的 CHROME_SLACK 保持一致：标题栏 WebView 比 #bar 多留 4px 余量，
// 否则高 DPI 下视口短几像素会裁掉 #bar 底部的留白和分隔线。
const CHROME_SLACK = 4;
// 标题栏高度（CSS px）：Rust 从 ~/.dsh/storages/dsh-pwa/settings.json 读后注入此占位符。
const BAR_PX = Number(__BAR_HEIGHT__) > 0 ? Number(__BAR_HEIGHT__) : 32;
document.documentElement.style.setProperty('--bar-h', BAR_PX + 'px');
const BAR_REST_HEIGHT = BAR_PX + CHROME_SLACK;

// 高度自适应：页面按 CSS 像素算需求，乘以 devicePixelRatio 换成**物理像素**再发给 Rust；
// Rust 按物理像素设 WebView 大小。不能把 CSS px 当窗口逻辑像素用：两者在高 DPI 下比例不一致。
let heightNeed = 0;

// 当前所有浮层（菜单 / tooltip / 下载 toast）需要的总高度：取各自底边最大值。
// 多个浮层同时存在时不能被其中一个收起就压回 32px（会裁掉另一个）。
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
// 加号已移除：标签只由 app 打开的链接产生（点击 + 本来就打不开，用户要求去掉）。
const moreButton = document.getElementById('more');
const refreshBtn = document.getElementById('refresh');
const githubBtn = document.getElementById('github');
const menuEl = document.getElementById('menu');
const confirmEl = document.getElementById('confirm');

// 页签字体与圆角随标题栏高度分档（同一组区间，避免小标题栏下圆角叠在一起）：
// 21-25 → 字号 12px / 顶角 4px / 底角 6px；26-30 → 13px / 5px / 8px；31+ → 14px / 6px / 10px。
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

// 首个标签由 Rust 注入到 HTML 里：等 IPC 的 `__sync` 会有一帧空白。
// 占位符没被替换时（直接打开文件调试）也不能让整段脚本抛错。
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
		/* 浏览器里预览时没有壳 */
	}
}

// WebView2 里看不到控制台，把错误送回 Rust 落进 shell.log。
// F12 里出现的错误也送回 shell.log：console.error/warn 本来只留在控制台里。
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

/**
 * Rust 每次标签变化都会调一次。
 * @param {{id:number,label:string}[]} list
 * @param {number} active
 */
window.__sync = (list, active, back, forward) => {
	if (window.__tabTipHide) window.__tabTipHide();
	// Home 页签固定在第一位（像 Edge 的固定标签页），其余按 id 排。
	TABS = (list || []).slice().sort((a, b) => (b.home ? 1 : 0) - (a.home ? 1 : 0) || a.id - b.id);
	activeId = active;
	canBack = !!back;
	canForward = !!forward;
	tabsEl.textContent = '';
	for (const tab of TABS) {
		const button = document.createElement('button');
		button.className = tab.home ? 'tab has-pin' : 'tab';
		button.setAttribute('role', 'tab');
		button.setAttribute('aria-selected', String(tab.id === active));
		// Home 页签带鲸鱼图标；其它页签保留同宽空槽，标题才能稳定居中。
		button.innerHTML =
			'<span class="icon">' + (tab.home ? '<svg viewBox="0 0 16 16"><path d="M10.6 1.6a1 1 0 0 1 1.4 0l2.4 2.4a1 1 0 0 1 0 1.4l-1.7 1.7.5 3.3a1 1 0 0 1-.3.9l-.9.9a1 1 0 0 1-1.4 0L8 9.5l-4.2 4.2a.7.7 0 1 1-1-1L7 8.5 4.3 5.8a1 1 0 0 1 0-1.4l.9-.9a1 1 0 0 1 .9-.3l3.3.5 1.2-1.2z"/></svg>' : '') + '</span>' +
			'<span class="label"></span>' +
			'<span class="close" aria-label="关闭标签页"><svg viewBox="0 0 8 8"><path d="M1.5 1.5l5 5M6.5 1.5l-5 5"/></svg></span>' +
			'<span class="curve left"></span><span class="curve right"></span>';
		// label 兜底：Rust 那边偶尔会给空串（页面标题还没到），不能让它渲染成空白标签。
		button.querySelector('.label').textContent = tab.label || 'DSH';
		button.addEventListener('click', (event) => {
			if (event.target.closest('.close')) return;
			ipc('activate:' + tab.id);
		});
		// Chrome 风格：中键点标签直接关闭（不触发自动滚动/拖拽）。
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

// 只在这几个空白元素上触发拖窗，否则点标签/按钮会被当成拖动。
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

// 三个窗口按钮：点击实际由 native_frame 的 WM_NCHITTEST（HTMIN/HTMAX/HTCLOSE）接管，
// 这里保留绑定只是兜底（比如热区判定被改动时仍能点）。
for (const [id, command] of [['min', 'min'], ['max', 'max'], ['close', 'close']]) {
	const el = document.getElementById(id);
	if (el) el.addEventListener('click', () => ipc(command));
}

// 最大化/还原图标与 tooltip：Rust 在窗口状态变化、以及标题栏页面 ready 时同步。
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
	// Chrome 风格：Ctrl+T 新标签、Ctrl+W 关当前标签、Ctrl+Tab / Ctrl+Shift+Tab 切换标签。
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

// ── 下拉菜单（DSH 风格，HTML 自绘）──────────────────────────────────────────
//
// 标题栏 WebView 只有 32px 高，菜单位于其下会被裁掉：打开时用 `menu-h` 通知 Rust
// 把 WebView 临时增高到菜单底部，关闭时缩回 32px。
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
	// 打开菜单前先收掉 tooltip，否则两者会在同一块区域叠加（用户反馈过）。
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
		// 禁用项外观与普通项完全一致，只是不绑点击（用户要求：保持不变，只是点不动）。
		row.className = item.sep ? 'mi sep' : 'mi';
		if (!item.sep) {
			row.textContent = item.label;
			// disabled 的项外观与普通项完全一致，只是不绑 click —— 点了没有任何反应。
			// 加个 class 只给自测识别（没有对应 CSS，不影响外观）。
			// 后退/前进按活动页签的真实历史启用（WebView2 CanGoBack/CanGoForward，由 Rust 同步）。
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
	// 先加 .open 再量底边，否则量到 0；阴影是 0 8px 28px → 底部再留 8+28+2。
	const need = Math.ceil(menuEl.getBoundingClientRect().bottom + 8 + 28 + 2);
	ipc('log:menu-h ' + need);
	ensureHeight(need);
}

// 暴露给宿主：自测/宿主脚本按名字打开菜单（闭包里的函数全局看不到）。
window.__openMenu = openMenu;
window.__closeMenu = closeMenu;

// 刷新按钮：单击展开下拉；连续点击两下（第二次 click detail>=2）直接刷新当前页。
// 第一次点击仍会先弹出菜单，第二下立即收起菜单并执行 reload，不会误触标题栏双击最大化。
if (refreshBtn) refreshBtn.addEventListener('click', (event) => {
	if (event.detail >= 2) {
		if (menuOpen) closeMenu();
		ipc('reload');
		return;
	}
	openMenu('refresh');
});
if (moreButton) moreButton.addEventListener('click', () => openMenu('more'));

// 鼠标移出整个标题栏（进入页面）时关掉菜单。
document.addEventListener('mouseleave', () => { if (menuOpen) closeMenu(); });

// 鼠标移出整个标题栏（进入页面）时关掉菜单。
document.addEventListener('mouseleave', () => { if (menuOpen) closeMenu(); });

// 点菜单以外的地方关闭。注意：**不要**在 window 上挂 blur 关闭 ——
// 打开菜单会增高 WebView，增高本身会触发 blur，菜单会被自己立刻关掉（实测）。
document.addEventListener('mousedown', (event) => {
	if (!menuOpen) return;
	if (menuEl.contains(event.target)) return;
	if (event.target.closest && event.target.closest('#more, #refresh')) return;
	closeMenu();
});

// 探针：确认鼠标事件是否真的进到页面（capture 阶段，不受任何 UI 逻辑影响）。
for (const kind of ['mousedown', 'mouseup', 'click']) {
	document.addEventListener(kind, (event) => {
		const t = event.target;
		ipc('log:ev ' + kind + ' ' + (t && (t.id || t.tagName)) + ' @' + event.clientX + ',' + event.clientY);
	}, true);
}

// ── 主题 ───────────────────────────────────────────────────────────────────
window.__setTheme = (mode, background) => {
	const root = document.documentElement;
	root.dataset.theme = mode === 'light' ? 'light' : 'dark';
	// body 上有模板注入的内联 --bar（优先级高于 html 上的继承值），所以必须写到 body 上，
	// 否则切换明暗主题后标题栏底色仍停留在启动时的旧颜色。
	if (background) {
		document.body.style.setProperty('--bar', background);
		root.style.removeProperty('--bar');
	} else {
		document.body.style.removeProperty('--bar');
		root.style.removeProperty('--bar');
	}
};

// ── 重启确认条 ─────────────────────────────────────────────────────────────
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

// 首屏：定义完 `__sync` 之后立刻画一次，不等 Rust 回推。
window.__sync(INITIAL.tabs, INITIAL.active);
ipc('log:chrome ready');

// 边缘缩放/拉伸光标由 Rust 注入的 EDGE_JS 统一处理（标题栏只负责窗口上/左/右边缘，
// 标签页负责左/右/下边缘，并用顶层透明覆盖层承载光标）。这里不能保留旧的按视口四边
// 判定：标题栏视口底边会被误认为窗口下边缘，光标状态也会与统一逻辑互相覆盖。

// ── 自绘 tooltip（替代系统 title）─────────────────────────────────────────────
// 系统 title 的字体/圆角/阴影跟 DSH 完全不搭；这里用同一个 data-tip 属性自绘。
// 标题栏 WebView 只有 32px 高，提示条画在下方会被裁掉 —— 悬停时临时增高到 64px。
(function () {
	const tip = document.getElementById('tip');
	if (!tip) return;
	let hideTimer = 0;
	let grown = false;
	// 按下按钮后（菜单/操作已触发）不再弹提示，直到鼠标离开再重置。
	let suppressed = false;

	function showTipText(anchor, text) {
		// 菜单开着的时候不弹 tooltip：tooltip 会把 WebView 高度设成 72，
		// 正在显示的菜单（需要 145）会被裁成只剩第一行（用户反馈过）。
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
		// 放在锚点**左侧**，避免盖住被悬停的按钮（盖住会让 hover 抖动）；
		// 左边放不下就放到右侧；超长标题再夹回窗口内。
		let left = box.left - width - 6;
		if (left < 6) left = box.right + 6;
		left = Math.max(6, Math.min(left, window.innerWidth - width - 6));
		tip.style.left = left + 'px';
		// 按提示条**真实底边 + 阴影**要高度：阴影 0 4px 14px，再多 2px 余量。
		ensureHeight(tip.getBoundingClientRect().bottom + 4 + 14 + 2);
	}
	function showTip(anchor) {
		showTipText(anchor, anchor.getAttribute('data-tip'));
	}

	// 供菜单/命令调用：立即收起提示，并在本次悬停内不再弹出。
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

	for (const el of document.querySelectorAll('[data-tip]')) {
		el.addEventListener('mouseenter', () => {
			// 进入另一个按钮就恢复提示（否则点过一次后，整次悬停都不再显示）。
			suppressed = false;
			hideTimer = setTimeout(() => showTip(el), 300);
		});
		el.addEventListener('mouseleave', () => {
			suppressed = false;
			clearTimeout(hideTimer);
			hideTip();
		});
	}

	function hideTabTip() {
		clearTimeout(hideTimer);
		hideTip();
	}
	window.__tabTipHide = hideTabTip;
	// 页签标题被截断时，悬停显示完整标题；关闭小 × 悬停显示「关闭标签页」。
	// 两者与刷新按钮共用同一个 #tip（样式一致），不使用原生 title。
	if (tabsEl) {
		const schedule = (fn) => {
			if (menuOpen) return;
			suppressed = false;
			clearTimeout(hideTimer);
			hideTimer = setTimeout(fn, 300);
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

// 标签过多时（宽度不够）支持滚轮横向滚动，否则被裁掉的标签点不到。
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
// ── 新建标签：＋ → 地址输入框 → 回车加载 ─────────────────────────────────────
(function () {
	const plus = document.getElementById('plus');
	const input = document.getElementById('address');
	const drag = document.getElementById('drag');
	if (!plus || !input) return;

	function normalize(text) {
		let value = (text || '').trim();
		if (!value) return '';
		if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(value)) return value;      // 已有协议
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

// ── 缩放百分比提示（Ctrl+滚轮 / Ctrl+± / Ctrl+0 时由 Rust 调用）───────────────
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

// ── 下载提示（toast，由 Rust 调 window.__download）────────────────────────────
// 画在标题栏下方：显示时临时撑高 chrome WebView（ensureHeight），几秒后收回。
// 进行中的下载只在开始时弹一次（避免长时间挡住页面顶部），后续进度更新文字与进度条；
// 完成 / 失败时再弹一次，6 秒后自动消失。完整进度在「我的下载」页里看。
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
		// 收回增高前重新量一次：菜单 / tooltip 还开着的话不能压到它们。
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

	// 点 toast（进行中 / 已完成都行）→ 打开「我的下载」页并收起提示。
	el.addEventListener('click', () => {
		ipc('open-downloads');
		hide();
	});
})();

// 启动时把 #bar 的物理底边报给 Rust（标签 WebView 从这里开始），并按需校准标题栏高度。
if (bar) { ensureHeight(bar.getBoundingClientRect().bottom); reportBar(); window.addEventListener('resize', reportBar); }
