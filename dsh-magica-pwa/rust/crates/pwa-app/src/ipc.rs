// //! Title bar IPC and UI action queue: command dispatch, relayout/deferred queue flush, coarse-grained UI work execution.
// This file was split out of main.rs (pure move); shared types/constants/static state remain at the crate root.
use crate::*;

/// Move requests from page/window callbacks into UI_QUEUE: execute in the message-loop hook,
/// then run_ui_work immediately.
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
                        // Browser process exited entirely: all pages in this WebView2 environment
                        // are invalid; only rebuilding the desktop shell can recover.
                        respawn_shell();
                    }
                    guard("recover", || match tab {
                        None => {
                            // Title bar renderer failed: Chrome's browser UI does not depend on the
                            // page renderer; our title bar is a WebView, so we reload the title bar
                            // page ourselves; two failures in quick succession rebuild the desktop shell.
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
                            // Tab renderer failed: reload this tab page like Chrome does.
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

/// After a page/window callback enqueues a UI action, wake the event loop immediately
/// (otherwise actions wait for the next system message, and users see a 0.4–1.2s click delay).
/// PostMessage(WM_NULL) only wakes the message loop; it does not change the UI.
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
    // Creating a WebView (nested message pump) → queue all commands first and process them
    // after creation returns (avoid re-entering WebView2 and deadlocking).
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
        // The page sends the direction after deciding "pressed on the window edge": hand it
        // to tao's system sizing loop.
        // Why not rely on WM_NCHITTEST: measurements show that message does not arrive at
        // edges (always returns HTCLIENT), so the page computes it once and then uses tao's
        // drag_resize_window to start native resizing.
        // The page sends the direction after determining a press on the window edge; here we
        // drive resizing ourselves:
        // the system modal loop does not update the window rectangle while dragging (measured:
        // only on release), so we poll the cursor ourselves.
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
            // Do not hold a RefCell borrow across window calls: minimizing dispatches messages
            // synchronously, and the page may call back into IPC (theme, etc.).
            let window = Arc::clone(&state.borrow().window);
            window.set_minimized(true);
        }
        "max" => {
            let window = Arc::clone(&state.borrow().window);
            window.set_maximized(!window.is_maximized());
            // Windows does not always send Resized for a borderless window: without
            // recomputing ourselves, a bigger window with an old-size WebView leaves black borders.
            let size = window.inner_size();
            relayout(&state, size);
        }
        "close" => {
            let window = Arc::clone(&state.borrow().window);
            native_frame::post_close(&window);
        }
        // Note: `name` has already been split at the first `:`, so commands with arguments
        // must check the prefix on the **argument**, not on name (writing
        // `name.starts_with("theme:")` is never true; learned the hard way).
        "hello" => log(&format!("标签 IPC 自检通过：{argument:?}")),
        // dsh:<tabId>:<0|1>: the page reports "am I dsh web?"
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
            // theme:<tabId>:<dark|light>:<#rrggbb?> (legacy format theme:<mode>:<color> supported).
            // Only the tab that currently owns the theme (the active DSH tab, otherwise home)
            // may change the global theme: tabs that went into
            // the reuse pool still run JS; without filtering, a light pool tab and a dark active
            // tab overwrite each other every second, causing flicker.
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
        // Refresh dropdown: the native menu has three items, because a 32px title bar cannot
        // fit an HTML dropdown.
        // The title bar WebView height follows the dropdown: grow to the menu bottom when open,
        // return to 32px when closed.
        // Otherwise the 32px viewport clips the menu (a WebView cannot draw outside its bounds).
        "bar-h" => {
            // The title bar's **physical-pixel** bottom edge as measured by the page via
            // devicePixelRatio; tab WebViews start there.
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
                    // height is **physical pixels** from the page (CSS px × devicePixelRatio).
                    let phys = height.max(bar_phys);
                    shell.chrome_phys = phys;
                    let chrome_hwnd = shell.chrome_hwnd;
                    // After growing, the title bar must be raised to the front in the same layer:
                    // tab WebViews are created later and would cover the menu.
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
            // title:<tabId>:<page title>: replace the tab name with the page's real title.
            let rest = argument.unwrap_or("");
            if let Some((id_text, title)) = rest.split_once(':') {
                if let Ok(tab_id) = id_text.parse::<u32>() {
                    let trimmed = title.trim();
                    // Note: do not write `if let Some(index) = state.borrow().index_of(..)` —
                    // that temporary borrow lives for the whole if body, and a borrow_mut()
                    // inside panics (RefCell already borrowed; measured).
                    let index = { state.borrow().index_of(tab_id) };
                    if let Some(index) = index {
                        // Re-apply the maximized marker after every navigation: the injected
                        // script resets __noResize to false, so setting it only in WM_SIZE
                        // loses it after navigating while maximized.
                        {
                            let maximized = state.borrow().window.is_maximized();
                            if let Some(tab) = state.borrow().tabs.iter().find(|t| t.id == tab_id) {
                                tab.eval(&format!("window.__noResize = {maximized}"));
                            }
                        }
                        // Empty titles are **not** applied: a discarded tab loads about:blank with
                        // an empty title, which used to fall back to "new tab", overwriting the
                        // real title (users saw a pile of "new tab").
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
                            // Redraw the title bar only when something really changed, avoiding
                            // unnecessary refreshes (flicker).
                            if changed {
                                sync_chrome(state);
                            }
                        }
                    }
                }
            }
        }
        // Links inside the app always open a new tab in the shell (like a normal browser);
        // only "preview in browser" opens externally.
        "open" => {
            let target = argument.unwrap_or_default().to_string();
            if !target.is_empty() {
                crate::log(&format!("新标签（App 内链接）：{target}"));
                // **Do not call open_tab directly in an IPC callback**: it re-enters
                // WebView2's callback to create another WebView, hanging the message loop —
                // the symptom is "the title bar stops responding after clicking GitHub".
                // Always hand it to the event loop.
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
        // Double-click a tab: toggle favorite (the home tab is permanently pinned and does not toggle).
        "favorite" => {
            if let Some(id) = argument_id {
                toggle_favorite(state, id);
            }
        }
        // Chrome style: Ctrl+Tab / Ctrl+Shift+Tab switch tabs (wrapping).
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
            // No argument (title bar menu) → active tab; with argument (F12 in a tab) → specific tab.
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
        // "My Downloads": keep only one downloads tab per app. Already exists → activate it
        // and close any extras;
        // does not exist → create via the async channel (same as open, to avoid creating a
        // WebView inside the IPC callback).
        // Only queue it: dedupe/activate/create all happen in the event loop (UiAction::OpenDownloads).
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
        // Diagnostics reported by the page itself (WebView2 has no console).
        "log" => {
            log(&format!("chrome: {}", argument.unwrap_or("")));
            // After the page script is ready it reports ready: only then does `window.__sync`
            // exist, so the first sync must be sent after that, otherwise the tab list sent
            // before page load completes is lost.
            if argument.unwrap_or("").starts_with("chrome ready") {
                sync_chrome(state);
                // Sync the maximized state after the title bar page reloads (otherwise resize
                // cursors still show on all edges while maximized).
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
                // Restart is handled by the runtime: identify precisely by port/command line,
                // stop as gracefully as possible, then relaunch.
                // Show an inline confirmation first and do not act yet: restart ends other
                // dsh web instances.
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
                        // Zoom is per-tab state; persist immediately on change and restore per
                        // tab after restart.
                        persist_tabs(state);
                    }
                }
            }
        }
        // The catch-all must come last: in Rust, arms after a catch-all are unreachable.
        other => log(&format!("未知命令：{other}")),
    }
}

// ── Download records / progress / title bar notifications ────────────────────
//
// Why we attach `ICoreWebView2_4::add_DownloadStarting` ourselves: wry 0.58's default
// download handling only writes files
// silently to the Downloads folder (SetHandled(true) + default ResultFilePath), with no
// progress and no notification.
// Here we attach an extra event handler: no save dialog, no ResultFilePath change (keep the
// system default download behavior),
// only record the default save path and subscribe to the DownloadOperation's
// BytesReceivedChanged / StateChanged,
// and push progress to the title bar toast and the "My Downloads" page; "Show in folder" uses
// explorer /select.
