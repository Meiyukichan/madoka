
	const tabsEl = document.getElementById('tabs');
	const bar = document.getElementById('bar');
	const dragEl = document.getElementById('drag');
	const moreButton = document.getElementById('more');
	let TABS = [];
	let activeId = 0;
	// 首个标签由 Rust 注入到 HTML 里：IPC 的 `__sync` 要等页面脚本就绪才生效，靠它做首屏
	// 会出现「标题栏先空白一下」的窗口期。
	// 占位符由 Rust 在注入时替换；万一没替换（比如直接打开这个文件调试），
// 也不能让整段脚本在这里抛错把后面全部带走。
const INITIAL = (() => {
	try { return { tabs: __TABS__, active: __ACTIVE__ }; }
	catch (e) { return { tabs: [], active: 0 }; }
})();

	function ipc(command) {
		try { window.ipc.postMessage(command); } catch { /* 浏览器里预览时没有壳 */ }
	}

	// WebView2 里出错时看不到控制台，把错误送回 Rust 落进 shell.log。
	window.onerror = (message, source, line) => { ipc('log:' + message + ' @' + line); };

	/**
	 * Rust 每次标签变化都会调一次：它才是状态的唯一持有人，这里只负责画。
	 * @param {{id:number,label:string}[]} list
	 * @param {number} active
	 */
	window.__sync = (list, active) => {
		TABS = list;
		activeId = active;
		tabsEl.textContent = '';
		for (const tab of list) {
			const button = document.createElement('button');
			button.className = 'tab';
			button.setAttribute('role', 'tab');
			button.setAttribute('aria-selected', String(tab.id === active));
			button.innerHTML = '<span class="label"></span>'
				+ '<span class="close" title="关闭标签页"><svg viewBox="0 0 8 8"><path d="M1.5 1.5l5 5M6.5 1.5l-5 5"/></svg></span>';
			button.querySelector('.label').textContent = tab.label;
			button.addEventListener('click', (event) => {
				if (event.target.closest('.close')) return;
				ipc('activate:' + tab.id);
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
dragEl.addEventListener('dblclick', () => ipc('max'));

// 三个窗口按钮：当前由 HTML 绘制（DWM 原生按钮待 WM_NCCALCSIZE 落地后接管）。
for (const [id, command] of [['min', 'min'], ['max', 'max'], ['close', 'close']]) {
	const el = document.getElementById(id);
	if (el) el.addEventListener('click', () => ipc(command));
}

	document.getElementById('plus').addEventListener('click', () => ipc('new'));



	moreButton.addEventListener('click', () => {
		moreButton.setAttribute('aria-expanded', 'true');
		ipc('menu');
		// 原生菜单是模态的，返回后收起状态。
		setTimeout(() => moreButton.setAttribute('aria-expanded', 'false'), 120);
	});
	document.addEventListener('keydown', (event) => {
		if (!event.ctrlKey || event.altKey || event.metaKey) return;
		const index = Number(event.key) - 1;
		if (Number.isInteger(index) && TABS[index] !== undefined) {
			event.preventDefault();
			ipc('activate:' + TABS[index].id);
		}
	});

	// 主题跟随 DSH：Rust 把从页面读到的明暗推过来，这里只切变量，不重排 DOM。
	window.__setTheme = (mode, background) => {
		const root = document.documentElement;
		root.dataset.theme = mode === 'light' ? 'light' : 'dark';
		// 页面报告了确切底色就用它，标题栏与内容无缝衔接。
		if (background) root.style.setProperty('--bar', background);
		else root.style.removeProperty('--bar');
	};

	// 两个标题栏按钮：GitHub 直接开网页；刷新弹出原生下拉（刷新 / 重启）。
	const githubBtn = document.getElementById('github');
	if (githubBtn) githubBtn.addEventListener('click', () => ipc('open:https://github.com/Meiyukichan/madoka/tree/main'));
	const refreshBtn = document.getElementById('refresh');
	if (refreshBtn) refreshBtn.addEventListener('click', () => ipc('menu-refresh'));

	// 重启确认条：Rust 侧弹菜单选中「重启」后调用它，确认才真的重启。
	const confirmEl = document.getElementById('confirm');
	window.__confirmRestart = (message) => {
		if (!confirmEl) return;
		const text = confirmEl.querySelector('.text');
		if (text && message) text.textContent = message;
		confirmEl.hidden = false;
	};
	window.__hideConfirm = () => { if (confirmEl) confirmEl.hidden = true; };
	if (confirmEl) {
		confirmEl.querySelector('.ok')?.addEventListener('click', () => {
			confirmEl.hidden = true;
			ipc('restart-confirm');
		});
		confirmEl.querySelector('.cancel')?.addEventListener('click', () => {
			confirmEl.hidden = true;
			ipc('restart-cancel');
		});
	}

	// 首屏：定义完 `__sync` 之后立刻画一次，不等 Rust 回推。
	window.__sync(INITIAL.tabs, INITIAL.active);
	ipc('log:chrome ready');

