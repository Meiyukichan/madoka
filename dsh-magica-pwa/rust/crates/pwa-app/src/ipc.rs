// //! 标题栏 IPC 与 UI 动作队列：命令分发、relayout/延迟队列刷新、粗粒度 UI 工作执行。
// 本文件由 main.rs 拆分而来（纯搬移）；共享类型/常量/静态状态仍在 crate 根。
use crate::*;

/// 把页面/窗口回调送来的请求搬进 UI_QUEUE：在消息循环钩子里执行，随后立刻 run_ui_work。
pub(crate) fn relay_ui_ingress() {
    UI_INGRESS.with(|slot| {
        let borrow = slot.borrow();
        let Some(ingress) = borrow.as_ref() else { return };
        if let Some(rx) = ingress.new_tab.borrow().as_ref() {
            while let Ok(action) = rx.try_recv() {
                UI_QUEUE.with(|queue| queue.borrow_mut().push(action));
            }
        }
        if let Some(rx) = ingress.url.borrow().as_ref() {
            while let Ok(url) = rx.try_recv() {
                UI_QUEUE.with(|queue| queue.borrow_mut().push(UiAction::UrlReady(url)));
            }
        }
    });
}

pub(crate) fn run_ui_work() {
    if UI_BUSY
        .compare_exchange(
            false,
            true,
            std::sync::atomic::Ordering::SeqCst,
            std::sync::atomic::Ordering::SeqCst,
        )
        .is_err()
    {
        return;
    }
    let actions: Vec<UiAction> = UI_QUEUE.with(|queue| std::mem::take(&mut *queue.borrow_mut()));
    let state = UI_STATE.with(|slot| slot.borrow().clone());
    if let Some(state) = state {
        for action in actions {
            match action {
                UiAction::Open(target) => {
                    crate::log(&format!("新标签请求：{}", redact_url(&target)));
                    guard("new-tab", || {
                        if let Err(error) = open_tab(&state, &target) {
                            crate::log(&format!("新标签失败：{error}"));
                        }
                        sync_chrome(&state);
                    });
                }
                UiAction::Activate(id) => {
                    guard("activate-tab", || {
                        activate_tab(&state, id);
                        sync_chrome(&state);
                    });
                }
                UiAction::Close(id) => {
                    crate::log(&format!("关闭标签请求：{id}"));
                    guard("close-tab", || {
                        close_tab(&state, id);
                        sync_chrome(&state);
                        if state.borrow().tabs.is_empty() {
                            std::process::exit(0);
                        }
                    });
                }
                UiAction::OpenDownloads => {
                    guard("open-downloads", || open_downloads_tab(&state));
                }
                UiAction::UrlReady(url) => {
                    guard("url-ready", || {
                        navigate_all_tabs(&state, &url);
                        restore_saved_tabs(&state);
                        sync_chrome(&state);
                    });
                }
                UiAction::Recover { tab, reason, restart } => {
                    crate::log(&format!("WebView2 进程异常（{reason}）：tab={tab:?}"));
                    if restart {
                        // 浏览器进程整体退出：这个 WebView2 环境里所有页面都已失效，只能重建桌面壳。
                        respawn_shell();
                    }
                    guard("recover", || match tab {
                        None => {
                            // 标题栏渲染器异常：Chrome 的浏览器 UI 不依赖页面渲染器；我们的标题栏是 WebView，
                            // 需要自己 reload 标题栏页面；短时间内连续两次失败就重建桌面壳。
                            if titlebar_failed_too_often() {
                                log("标题栏渲染器反复异常 → 重建桌面壳（dsh web 不受影响）");
                                respawn_shell();
                            }
                            log("自动重新加载标题栏（渲染器异常恢复）");
                            if let Some(chrome) = state.borrow().chrome.as_ref() {
                                let _ = chrome.reload();
                            }
                        }
                        Some(id) => {
                            // 标签渲染器异常：像 Chrome 一样重新加载这个标签页。
                            let shell = state.borrow();
                            if let Some(tab) = shell.tabs.iter().find(|t| t.id == id) {
                                log(&format!("自动重新加载标签 {id}（渲染器异常恢复）"));
                                tab.reload_view();
                            }
                        }
                    });
                }
            }
        }
    }
    UI_BUSY.store(false, std::sync::atomic::Ordering::SeqCst);
}

/// 页面/窗口回调里排进 UI 队列后，把事件循环立刻叫醒（否则动作要等下一次系统消息才被处理，
/// 用户会看到 0.4~1.2s 的点击延迟）。PostMessage(WM_NULL) 只是唤醒消息循环，不改变界面。
#[cfg(windows)]
pub(crate) fn wake_event_loop(state: &Rc<RefCell<Shell>>) {
    use tao::platform::windows::WindowExtWindows;
    use windows_sys::Win32::UI::WindowsAndMessaging::{PostMessageW, WM_NULL};
    let hwnd = state.borrow().window.hwnd() as isize as *mut core::ffi::c_void;
    unsafe {
        let _ = PostMessageW(hwnd, WM_NULL, 0, 0);
    }
}

#[cfg(not(windows))]
pub(crate) fn wake_event_loop(_state: &Rc<RefCell<Shell>>) {}

pub(crate) fn handle_command(state: &Rc<RefCell<Shell>>, raw: &str) {
    // 正在创建 WebView（嵌套泵消息）→ 所有命令先排队，创建返回后再处理（避免重入 WebView2 死锁）。
    if IN_WEBVIEW_CREATE.load(std::sync::atomic::Ordering::SeqCst) {
        if let Ok(mut queue) = DEFERRED_COMMANDS.lock() {
            if queue.len() < 256 {
                queue.push(raw.to_string());
            }
        }
        return;
    }
    let command = raw.trim();
    let (name, argument) = match command.split_once(':') {
        Some((head, tail)) => (head, Some(tail)),
        None => (command, None),
    };
    let argument_id = argument.and_then(|value| value.parse::<u32>().ok());

    match name {
        // 页面判定「按在窗口边缘」后发来方向：交给 tao 走系统 sizing 循环。
        // 为什么不靠 WM_NCHITTEST：实测边缘处该消息收不到（返回恒为 HTCLIENT），
        // 所以由页面自己算一次，再借 tao 的 drag_resize_window 启动原生缩放。
        // 页面判定贴在窗口边缘按下后发来方向，这里自己驱动缩放：
        // 系统模态循环在拖拽中不更新窗口矩形（实测松手才变），只能自己轮询光标。
        "resize" => {
            let direction = argument.unwrap_or_default().to_string();
            crate::log(&format!("resize 命令: {direction}"));
            let window = Arc::clone(&state.borrow().window);
            native_frame::begin_manual_resize(&window, &direction);
        }
        "drag" => {
            let window = Arc::clone(&state.borrow().window);
            let _ = window.drag_window();
        }
        "min" => {
            // 不跨窗口调用持有 RefCell borrow：最小化期间会同步派发消息，页面可能正好回 IPC（主题等）。
            let window = Arc::clone(&state.borrow().window);
            window.set_minimized(true);
        }
        "max" => {
            let window = Arc::clone(&state.borrow().window);
            window.set_maximized(!window.is_maximized());
            // 无边框窗口在 Windows 上不一定补发 Resized：不自己重算一次，
            // 就会出现「窗口变大了、WebView 还是旧尺寸」的黑边。
            let size = window.inner_size();
            relayout(&state, size);
        }
        "close" => {
            let window = Arc::clone(&state.borrow().window);
            native_frame::post_close(&window);
        }
        // 注意：这里 `name` 已经被 `:` 切过第一段，所以带参命令要在**参数**上判断前缀，
        // 不能判断 name（写成 `name.starts_with("theme:")` 永远不成立，实测踩过）。
        "hello" => log(&format!("标签 IPC 自检通过：{argument:?}")),
        // dsh:<tabId>:<0|1>：页面自己报告「我是不是 dsh web」。
        "dsh" => {
            let rest = argument.unwrap_or("");
            if let Some((id_text, flag)) = rest.split_once(':') {
                if let Ok(tab_id) = id_text.parse::<u32>() {
                    let is_dsh = flag.trim() == "1";
                    let changed = {
                        let mut shell = state.borrow_mut();
                        match shell.tabs.iter_mut().find(|tab| tab.id == tab_id) {
                            Some(tab) => {
                                if tab.is_dsh != is_dsh {
                                    tab.is_dsh = is_dsh;
                                    true
                                } else {
                                    false
                                }
                            }
                            None => false,
                        }
                    };
                    if changed {
                        crate::log(&format!(
                            "内容上报 tab {tab_id}: dsh={is_dsh}（{}）",
                            if changed { "变化" } else { "未变" }
                        ));
                    }
                }
            }
        }
        "theme" => {
            // theme:<tabId>:<dark|light>:<#rrggbb?>（旧格式 theme:<mode>:<color> 兼容）。
            // 只允许当前主题所属页签（活动 DSH 页签，否则 home）改全局主题：关闭后进入
            // 复用池的页签仍在跑 JS，未过滤时浅色池页签会和深色活动页签每秒互相覆盖，导致闪烁。
            let rest = argument.unwrap_or("");
            let (scope, rest) = match rest.split_once(':') {
                Some((id_text, tail)) => match id_text.parse::<u32>() {
                    Ok(id) => (Some(id), tail),
                    Err(_) => (None, rest),
                },
                None => (None, rest),
            };
            if let Some(tab_id) = scope {
                let owner = {
                    let shell = state.borrow();
                    theme_owner_id(&shell)
                };
                if owner != Some(tab_id) {
                    return;
                }
            }
            let (mode, color) = rest.split_once(':').unwrap_or((rest, ""));
            apply_theme(state, mode, color);
        }
        // 刷新下拉：原生菜单里放三项，避免 32px 标题栏塞不下 HTML 下拉。
        // 标题栏 WebView 的高度随下拉菜单伸缩：开着时增高到菜单底部，关掉时回到 32px。
        // 不这么做的话，32px 的可视区会把菜单裁掉（WebView 不能画到边界外）。
        "bar-h" => {
            // 页面按 devicePixelRatio 量出的标题栏底边**物理像素**；标签 WebView 从它开始。
            if let Some(value) = argument {
                if let Ok(phys) = value.parse::<f64>() {
                    if phys > 0.0 {
                        let changed = {
                            let mut shell = state.borrow_mut();
                            let changed = (shell.bar_phys - phys).abs() > 0.01;
                            if changed {
                                shell.bar_phys = phys;
                            }
                            changed
                        };
                        if changed {
                            let size = state.borrow().window.inner_size();
                            relayout(state, size);
                        }
                    }
                }
            }
        }
        "menu-h" => {
            if let Some(value) = argument {
                if let Ok(height) = value.parse::<f64>() {
                    let mut shell = state.borrow_mut();
                    let scale = shell.window.scale_factor();
                    let (vx, vy, vw, _) = visible_area(&shell.window);
                    let bar_phys = if shell.bar_phys > 0.0 {
                        shell.bar_phys
                    } else {
                        bar_height() * scale
                    };
                    // height 是页面发来的**物理像素**（CSS px × devicePixelRatio）。
                    let phys = height.max(bar_phys);
                    shell.chrome_phys = phys;
                    let chrome_hwnd = shell.chrome_hwnd;
                    // 增高后必须把标题栏提到同层最前：标签 WebView 在它之后创建，会盖住菜单。
                    native_frame::raise_child(chrome_hwnd);
                    if let Some(chrome) = shell.chrome.as_ref() {
                        let _ = chrome.set_bounds(Rect {
                            position: Position::Physical(PhysicalPosition::new(vx as i32, vy as i32)),
                            size: Size::Physical(PhysicalSize::new(
                                (vw + 2.0).max(0.0) as u32,
                                phys as u32,
                            )),
                        });
                    }
                }
            }
        }
        "menu-refresh" => {
            let window = Arc::clone(&state.borrow().window);
            match popup_refresh_menu(&window) {
                1 => handle_command(state, "reload"),
                2 => handle_command(state, "reload-all"),
                3 => ask_restart_confirmation(state),
                _ => {}
            }
        }
        "restart-confirm" => restart_dsh_web(state),
        "restart-cancel" => log("重启已取消"),
        "title" => {
            // title:<tabId>:<页面标题>：把标签名换成页面真实标题。
            let rest = argument.unwrap_or("");
            if let Some((id_text, title)) = rest.split_once(':') {
                if let Ok(tab_id) = id_text.parse::<u32>() {
                    let trimmed = title.trim();
                    // 注意：不能写成 `if let Some(index) = state.borrow().index_of(..)`——
                    // 那个临时借用会活到整个 if 体，里面再 borrow_mut() 直接 panic
                    // （RefCell already borrowed，实测）。
                    let index = { state.borrow().index_of(tab_id) };
                    if let Some(index) = index {
                        // 每次导航后补一次最大化标记：注入脚本会把 __noResize 重置为 false，
                        // 只在 WM_SIZE 里设的话，最大化之后再导航就失效了。
                        {
                            let maximized = state.borrow().window.is_maximized();
                            if let Some(tab) = state.borrow().tabs.iter().find(|t| t.id == tab_id) {
                                tab.eval(&format!("window.__noResize = {maximized}"));
                            }
                        }
                        // 空标题**不覆盖**：被卸载的标签加载 about:blank，标题是空串，
                        // 以前会兜底成「新标签」，把真实标题冲掉（用户看到一堆"新标签"）。
                        let next = trimmed.chars().take(60).collect::<String>();
                        if !next.is_empty() {
                            let changed = {
                                let mut shell = state.borrow_mut();
                                let tab = &mut shell.tabs[index];
                                if tab.label != next {
                                    tab.label = next;
                                    tab.has_title = true;
                                    true
                                } else {
                                    false
                                }
                            };
                            // 只有真的变了才重绘标题栏，避免无谓刷新（闪）。
                            if changed {
                                sync_chrome(state);
                            }
                        }
                    }
                }
            }
        }
        // App 内的链接一律在壳里开新标签页（像正常浏览器那样）；只有「在浏览器中预览」才外开。
        "open" => {
            let target = argument.unwrap_or_default().to_string();
            if !target.is_empty() {
                crate::log(&format!("新标签（App 内链接）：{target}"));
                // **不能在 IPC 回调里直接 open_tab**：那会在 WebView2 的回调里重入再建
                // 一个 WebView，把消息循环卡死 —— 现象就是「点了 GitHub 之后标题栏全不响应」。
                // 统一丢给事件循环处理。
                let queued = match state.borrow().new_tab_tx.as_ref() {
                    Some(tx) => tx.send(UiAction::Open(target)).is_ok(),
                    None => false,
                };
                if !queued {
                    crate::log("新标签通道不可用");
                }
            }
        }
        "open-browser" => {
            let target = {
                let shell = state.borrow();
                if shell.dsh_url.is_empty() {
                    format!("http://127.0.0.1:{}/", dsh_port())
                } else {
                    shell.dsh_url.clone()
                }
            };
            open_url(&target);
        }
        "open-external" => open_url(argument.unwrap_or_default()),
        "new" => {
            let url = state.borrow().dsh_url.clone();
            let queued = match state.borrow().new_tab_tx.as_ref() {
                Some(tx) => tx.send(UiAction::Open(url)).is_ok(),
                None => false,
            };
            if !queued {
                crate::log("新标签通道不可用");
            }
        }
        "activate" => {
            if let Some(id) = argument_id {
                let queued = match state.borrow().new_tab_tx.as_ref() {
                    Some(tx) => tx.send(UiAction::Activate(id)).is_ok(),
                    None => false,
                };
                if !queued {
                    crate::log("切换标签通道不可用");
                }
            }
        }
        "closetab" => {
            crate::log(&format!(
                "closetab 请求 id={:?} 当前 {} 个",
                argument_id,
                state.borrow().tabs.len()
            ));
            if let Some(id) = argument_id {
                let queued = match state.borrow().new_tab_tx.as_ref() {
                    Some(tx) => tx.send(UiAction::Close(id)).is_ok(),
                    None => false,
                };
                if !queued {
                    crate::log("关闭标签通道不可用");
                }
            }
        }
        // Chrome 风格：Ctrl+Tab / Ctrl+Shift+Tab 切换标签（循环）。
        "tab-next" | "tab-prev" => {
            let step: i32 = if name == "tab-next" { 1 } else { -1 };
            let next = {
                let shell = state.borrow();
                let len = shell.tabs.len();
                if len == 0 {
                    None
                } else {
                    let pos = shell
                        .tabs
                        .iter()
                        .position(|tab| tab.id == shell.active)
                        .unwrap_or(0) as i32;
                    let index = (pos + step).rem_euclid(len as i32) as usize;
                    Some(shell.tabs[index].id)
                }
            };
            if let Some(id) = next {
                let queued = match state.borrow().new_tab_tx.as_ref() {
                    Some(tx) => tx.send(UiAction::Activate(id)).is_ok(),
                    None => false,
                };
                if !queued {
                    crate::log("切换标签通道不可用");
                }
            }
        }        "reload" => {
            let shell = state.borrow();
            if let Some(tab) = shell.tabs.iter().find(|tab| tab.id == shell.active) {
                tab.reload_view();
            }
        }
        "reload-all" => {
            for tab in &state.borrow().tabs {
                tab.reload_view();
            }
        }
        "back" | "forward" => {
            navigate_history(state, name == "back");
        }
        "devtools" => {
            // 无参（标题栏菜单）→ 当前活动标签；带参（标签页里的 F12）→ 指定标签。
            let id = argument_id.unwrap_or_else(|| state.borrow().active);
            let found = {
                let shell = state.borrow();
                match shell.tabs.iter().find(|tab| tab.id == id) {
                    Some(tab) => match tab.view.as_ref() {
                        Some(view) => {
                            view.open_devtools();
                            true
                        }
                        None => false,
                    },
                    None => false,
                }
            };
            log(&format!(
                "devtools: tab {id} {}",
                if found { "打开" } else { "没有可打开的 WebView" }
            ));
        }
        // 「我的下载」：全 app 只保留一个下载页签。已存在 → 激活它并关掉多余的；
        // 不存在 → 通过异步通道新建（和 open 一样，避免在 IPC 回调里直接建 WebView）。
        // 只排队：查重/激活/新建都在事件循环里做（UiAction::OpenDownloads）。
        "open-downloads" => {
            let queued = match state.borrow().new_tab_tx.as_ref() {
                Some(tx) => tx.send(UiAction::OpenDownloads).is_ok(),
                None => false,
            };
            if !queued {
                crate::log("新标签通道不可用");
            }
        }
        "downloads-reveal" => {
            if let Some(id) = argument_id {
                reveal_download(id);
            }
        }
        "downloads-open" => {
            if let Some(id) = argument_id {
                open_download(id);
            }
        }
        "downloads-cancel" => {
            if let Some(id) = argument_id {
                cancel_download(id);
            }
        }
        "open-downloads-folder" => {
            open_folder(&downloads_dir());
        }
        // 页面自己报上来的诊断（WebView2 里没有控制台）。
        "log" => {
            log(&format!("chrome: {}", argument.unwrap_or("")));
            // 页面脚本就绪后会报一句 ready：此刻 `window.__sync` 才存在，第一次同步要在
            // 这之后补一次，否则标签表在页面加载完成前发出就被丢掉了。
            if argument.unwrap_or("").starts_with("chrome ready") {
                sync_chrome(state);
                // 标题栏页面重载后同步最大化状态（否则最大化时四边仍会显示拉伸光标）。
                let shell = state.borrow();
                if let Some(chrome) = shell.chrome.as_ref() {
                    let maximized = shell.window.is_maximized();
                    let _ = chrome.evaluate_script(&format!(
                        "window.__noResize = {maximized}; window.__setMaximized && window.__setMaximized({maximized})"
                    ));
                }
            }
        }
        "menu" => {
            let window = Arc::clone(&state.borrow().window);
            match popup_menu(&window) {
                1 => handle_command(state, "reload"),
                2 => handle_command(state, "reload-all"),
                // 重启交给运行时：先按端口/命令行精确识别，再尽量优雅地停，最后重新拉起。
                // 先弹内联确认条，不直接动手：重启会结束其它 dsh web 实例。
                3 => ask_restart_confirmation(state),
                4 => {
                    let url = state.borrow().dsh_url.clone();
                    open_url(&url);
                }
                5 => open_url(GITHUB_URL),
                6 => handle_command(state, "devtools"),
                _ => {}
            }
        }
        "zoom" => {
            let rest = argument.unwrap_or("");
            if let Some((id_text, delta_text)) = rest.split_once(':') {
                if let (Ok(tab_id), Ok(delta)) = (id_text.parse::<u32>(), delta_text.parse::<i32>()) {
                    let mut next = None;
                    {
                        let mut shell = state.borrow_mut();
                        if let Some(tab) = shell.tabs.iter_mut().find(|t| t.id == tab_id) {
                            tab.zoom = if delta == 0 {
                                1.0
                            } else {
                                (tab.zoom + delta as f64 * 0.1).clamp(0.5, 3.0)
                            };
                            if let Some(view) = tab.view.as_ref() {
                                let _ = view.zoom(tab.zoom);
                            }
                            next = Some(tab.zoom);
                        }
                    }
                    if let Some(zoom) = next {
                        let shell = state.borrow();
                        if let Some(chrome) = shell.chrome.as_ref() {
                            let pct = (zoom * 100.0).round() as i32;
                            let _ = chrome.evaluate_script(&format!(
                                "window.__showZoom && window.__showZoom({pct})"
                            ));
                        }
                        drop(shell);
                        // 缩放是标签级状态，改了立刻落盘；重启后按页签恢复。
                        persist_tabs(state);
                    }
                }
            }
        }
        // 兜底必须放在最后：Rust 里 catch-all 之后的臂不可达。
        other => log(&format!("未知命令：{other}")),
    }
}

// ── 下载记录 / 进度 / 标题栏提示 ────────────────────────────────────────────
//
// 为什么自己接 `ICoreWebView2_4::add_DownloadStarting`：wry 0.58 的默认下载处理只把文件
// 静默落到「下载」目录（SetHandled(true) + 默认 ResultFilePath），没有进度也没有提示。
// 这里额外挂一个事件处理器：不弹保存对话框、不改 ResultFilePath（保持系统默认下载行为），
// 只记录默认落盘路径并订阅 DownloadOperation 的 BytesReceivedChanged / StateChanged，
// 把进度推给标题栏 toast 与「我的下载」页；「在文件夹中查看」用 explorer /select。
