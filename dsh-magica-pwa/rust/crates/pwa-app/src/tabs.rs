// //! 页签与 WebView：创建/复用池/挂载、可见性、挂起与内存档位、历史重置、会话恢复/落盘、崩溃恢复。
// 本文件由 main.rs 拆分而来（纯搬移）；共享类型/常量/静态状态仍在 crate 根。
use crate::*;

/// 标签 WebView 的布局矩形（可见区去标题栏）。
pub(crate) fn tab_bounds(state: &Rc<RefCell<Shell>>) -> Rect {
    let shell = state.borrow();
    let scale = shell.window.scale_factor();
    let bar_phys = if shell.bar_phys > 0.0 {
        shell.bar_phys
    } else {
        bar_height() * scale
    };
    let (vx, vy, vw, vh) = visible_area(&shell.window);
    Rect {
        position: Position::Physical(PhysicalPosition::new(vx as i32, (vy + bar_phys) as i32)),
        size: Size::Physical(PhysicalSize::new(
            (vw + 2.0).max(0.0) as u32,
            (vh - bar_phys).max(0.0) as u32,
        )),
    }
}

pub(crate) fn open_tab(state: &Rc<RefCell<Shell>>, url: &str) -> Result<(), Box<dyn std::error::Error>> {
    // Chrome 式：关闭标签时 WebView 留在复用池（隐藏、保留原 tab id），新标签优先复用，
    // 不反复创建/销毁 WebView2（创建期间浏览器进程抖动会拖慢整个窗口）。
    let is_placeholder = url.is_empty();
    let bounds = tab_bounds(state);
    let pooled = state
        .borrow_mut()
        .pool
        .pop()
        .filter(|tab| tab.view.is_some());
    let mut reveal_on_load = false;
    let (id, view) = match pooled {
        Some(mut tab) => {
            let id = tab.id;
            let view = tab.view.take().expect("池中标签必有 WebView");
            // 复用的 WebView 可能处于挂起态：先 Resume 再导航。
            // 真实 URL 在导航完成前保持隐藏（避免露出上一个页签的旧内容）；占位页直接显示。
            let was_suspended = tab.suspended.load(std::sync::atomic::Ordering::SeqCst);
            let _ = view.set_visible(is_placeholder);
            reveal_on_load = !is_placeholder;
            let _ = suspend::resume(&view, &tab.suspended);
            if was_suspended {
                log(&format!("复用池中 WebView 之前处于挂起，已先唤醒（标签 {id}）"));
            }
            let _ = view.set_bounds(bounds);
            let _ = view.zoom(1.0);
            // 主题可能在该 WebView 池里时变过：复用时重新对齐一次背景色（防白闪）。
            let _ = view.set_background_color(theme_rgba());
            mark_history_reset(id);
            if is_placeholder {
                let _ = view.load_url("about:blank");
                show_placeholder(&view);
            } else {
                // 记录 load_url 的失败：WebView2 偶发 Navigate 被拒（E_INVALID_STATE）会让复用页停在旧页面。
                if let Err(error) = view.load_url(url) {
                    log(&format!("复用池 WebView 导航失败（标签 {id}）：{error}"));
                    // 加载失败也要显示（否则新页签一直隐藏）；
                    let _ = view.set_visible(true);
                    reveal_on_load = false;
                }
            }
            log(&format!("复用池中 WebView（标签 {id}）：{}", redact_url(url)));
            (id, view)
        }
        None => {
            let id = {
                let mut shell = state.borrow_mut();
                let id = shell.next_id;
                shell.next_id += 1;
                id
            };
            let view = build_tab_view(state, id, url, bounds)?;
            if is_placeholder {
                show_placeholder(&view);
            }
            (id, view)
        }
    };
    // 新 WebView（或复用的旧 WebView）会在 z 序上盖住标题栏，把它放回去。
    native_frame::raise_child(state.borrow().chrome_hwnd);
    let mut shell = state.borrow_mut();
    // 初始按地址猜一下（3080 的启动标签会立刻为 true），页面加载后以内容上报为准。
    let initial_is_dsh = {
        let base = dsh_url_base(if shell.dsh_url.is_empty() {
            url
        } else {
            &shell.dsh_url
        });
        same_origin(url, &base)
    };
    // 初始标签名用站点名（等网页上报标题后会被替换）。
    let label = if shell.tabs.is_empty() {
        "DSH".to_string()
    } else {
        let host = url
            .split("://")
            .nth(1)
            .and_then(|rest| rest.split(['/', '?']).next())
            .unwrap_or("");
        if host.is_empty() {
            format!("标签 {id}")
        } else {
            host.to_string()
        }
    };
    // 第一个创建的标签就是 home（启动时那个 DSH 主标签）。
    let is_first_tab = shell.tabs.is_empty();
    let has_home = shell.tabs.iter().any(|tab| tab.home);
    let is_dsh = {
        let base = dsh_url_base(if shell.dsh_url.is_empty() {
            url
        } else {
            &shell.dsh_url
        });
        !base.is_empty() && url.starts_with(&base) && base == dsh_url_base(url)
    };
    shell.tabs.push(Tab {
        id,
        label,
        view: Some(view),
        last_active: now_ms(),
        suspended: std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)),
        // home = DSH 同源的那个标签；主标签被关掉后下一个同源 DSH 标签接任。
        home: is_dsh && (is_first_tab || !has_home),
        placeholder: is_placeholder,
        url: url.to_string(),
        discarded: false,
        has_title: false,
        is_dsh: initial_is_dsh,
        low_memory: std::cell::Cell::new(false),
        reveal_on_load,
        zoom: 1.0,
        history: if is_placeholder { Vec::new() } else { vec![url.to_string()] },
        history_index: 0,
        replaying_history: false,
        restore_history_pending: false,
    });
    shell.active = id;
        for tab in &shell.tabs {
            // 复用池页签在新页面加载完成前保持隐藏（reveal_on_load），由 NavigationCompleted 显示。
            if tab.id == id {
                if !tab.reveal_on_load {
                    tab.set_visible(true);
                }
                // 切回前台：之前若被挂起，立刻唤醒（否则切回来是一片空白）。
                resume_tab(tab);
            } else {
                tab.set_visible(false);
            }
            apply_memory_policy(tab, tab.id == id);
    }
    // 新标签也可能把总数顶过上限：这时同样要卸掉最久没看的那个。

    unload_excess_tabs(&mut shell);
    Ok(())
}

/// 「我的下载」页签：全 app 唯一（已存在就激活、关掉历史遗留的重复页签），没有才新建。
pub(crate) fn open_downloads_tab(state: &Rc<RefCell<Shell>>) {
    let target = format!("{}/downloads", shell_origin());
    let existing: Vec<u32> = {
        let shell = state.borrow();
        shell
            .tabs
            .iter()
            .filter(|tab| is_downloads_url(&tab.url))
            .map(|tab| tab.id)
            .collect()
    };
    if let Some((&keep, extras)) = existing.split_first() {
        for id in extras {
            crate::log(&format!("关闭重复的下载页签：{id}"));
            close_tab(state, *id);
        }
        activate_tab(state, keep);
        sync_chrome(state);
        crate::log(&format!("激活已有下载页签：{keep}"));
    } else {
        crate::log(&format!("新标签（我的下载）：{target}"));
        if let Err(error) = open_tab(state, &target) {
            crate::log(&format!("新标签失败：{error}"));
        }
        sync_chrome(state);
    }
}

/// WebView2 在挂起/状态切换/下载过渡期会以 ERROR_INVALID_STATE(0x8007139F) 拒绝设置内存档位：
/// 属于瞬时状态，调用方回退标志等待重试即可，不应当作错误日志。
#[cfg(windows)]
pub(crate) fn is_invalid_state(error: &wry::Error) -> bool {
    matches!(error, wry::Error::WebView2Error(webview2_com::Error::WindowsError(e)) if e.code().0 == 0x8007139Fu32 as i32)
}

/// 按可见性给 WebView 降档/升档。
///
/// 内存的大头是渲染进程（实测单个 dsh web 页面 private ≈ 172 MB），不是壳本身。
/// 所以后台标签必须降档：WebView2 的 `MemoryUsageLevel::Low` 会主动回收一部分缓存。
pub(crate) fn apply_memory_policy(tab: &Tab, visible: bool) {
    #[cfg(windows)]
    {
        use wry::{MemoryUsageLevel, WebViewExtWindows};
        // 只在档位真的变了才设：每次切标签对所有标签都调一遍会触发重绘（视觉上就是闪）。
    // 挂起中的 WebView 不接受 SetMemoryUsageTargetLevel（E_INVALID_STATE 0x8007139F）；
    // 保持现状，等 Resume 后由激活路径按可见性重设。
    if tab.suspended.load(std::sync::atomic::Ordering::SeqCst) {
        return;
    }
        let want_low = !visible;
        if tab.low_memory.get() == want_low {
            return;
        }
        let previous = tab.low_memory.get();
        tab.low_memory.set(want_low);
        let level = if visible {
            MemoryUsageLevel::Normal
        } else {
            MemoryUsageLevel::Low
        };
        let set = tab
            .view
            .as_ref()
            .map(|view| view.set_memory_usage_level(level))
            .unwrap_or(Ok(()));
        if let Err(error) = set {
            // 瞬时拒绝（挂起/状态切换）不是错误：回退标志，等下次可见性变化再试。
            tab.low_memory.set(previous);
            if !is_invalid_state(&error) {
                log(&format!("设置内存档位失败（tab {}）：{error}", tab.id));
            }
        }
    }
    #[cfg(not(windows))]
    let _ = (tab, visible);
}

pub(crate) fn activate_tab(state: &Rc<RefCell<Shell>>, id: u32) {
    if state.borrow().index_of(id).is_none() {
        return;
    }
    // 被丢弃的标签先重建 WebView（view=None 表示已销毁）。
    ensure_view(state, id);

    let mut shell = state.borrow_mut();
    shell.active = id;
    let now = now_ms();
    for tab in &mut shell.tabs {
        if tab.id == id {
            tab.last_active = now;
            tab.discarded = false;
        }
    }
    for tab in &mut shell.tabs {
        if tab.id == id {
            tab.discarded = false;
        }
    }
    // 先显示目标标签、再隐藏其它标签：反序会露一帧窗口背景（白闪/黑闪）。
    for tab in &shell.tabs {
        if tab.id == id {
            if !tab.reveal_on_load {
                tab.set_visible(true);
            }
                // 后台挂起过的标签切回前台必须立刻 Resume，之后才能重设内存档位。
                resume_tab(tab);
        }
    }
    for tab in &shell.tabs {
        if tab.id != id {
            tab.set_visible(false);
        }
        apply_memory_policy(tab, tab.id == id);
    }
    if let Some(tab) = shell.tabs.iter().find(|tab| tab.id == id) {
        if !tab.reveal_on_load {
            tab.focus_view();
        }
    }
    unload_excess_tabs(&mut shell);
    drop(shell);
    refresh_theme_owner(state);
}

/// 切换标签后让当前主题所属页签立刻上报一次主题（避免等 1.2s 轮询才开始换肤）。
pub(crate) fn refresh_theme_owner(state: &Rc<RefCell<Shell>>) {
    let shell = state.borrow();
    let Some(id) = theme_owner_id(&shell) else {
        return;
    };
    if let Some(tab) = shell.tabs.iter().find(|tab| tab.id == id) {
        tab.eval("window.__reportTheme && window.__reportTheme()");
    }
}

/// 按需重建被丢弃的标签：用同一条构建链新建 WebView，再按当前布局摆好。
pub(crate) fn ensure_view(state: &Rc<RefCell<Shell>>, id: u32) {
    let needs = {
        let shell = state.borrow();
        match shell.tabs.iter().find(|t| t.id == id) {
            Some(tab) => tab.view.is_none(),
            None => false,
        }
    };
    if !needs {
        return;
    }
    let (url, bounds, replay_chain) = {
        let shell = state.borrow();
        let tab = match shell.tabs.iter().find(|t| t.id == id) {
            Some(tab) => tab,
            None => return,
        };
        let scale = shell.window.scale_factor();
        let bar_phys = if shell.bar_phys > 0.0 {
            shell.bar_phys
        } else {
            bar_height() * scale
        };
        let (vx, vy, vw, vh) = visible_area(&shell.window);
        let bounds = Rect {
            position: Position::Physical(PhysicalPosition::new(vx as i32, (vy + bar_phys) as i32)),
            size: Size::Physical(PhysicalSize::new(
                (vw + 2.0).max(0.0) as u32,
                (vh - bar_phys).max(0.0) as u32,
            )),
        };
        // 重启恢复的标签：从历史第一页开始，依次重放到当前位置，重建前进/后退栈。
        if tab.restore_history_pending && tab.history.len() > 1 && tab.history_index > 0 {
            let end = tab.history_index.min(tab.history.len() - 1);
            let chain: Vec<String> = tab.history[..=end].to_vec();
            (chain[0].clone(), bounds, Some(chain))
        } else {
            (tab.url.clone(), bounds, None)
        }
    };
    match build_tab_view(state, id, &url, bounds) {
        Ok(view) => {
            log(&format!("重建被丢弃的标签 {id}：{}", redact_url(&url)));
            // 缩放比是标签级状态：重建 WebView 后重新应用，避免 discard 后回到 100%。
            let zoom = state
                .borrow()
                .tabs
                .iter()
                .find(|t| t.id == id)
                .map(|t| t.zoom)
                .unwrap_or(1.0);
            if zoom != 1.0 {
                let _ = view.zoom(zoom);
            }
            let replaying = replay_chain.is_some();
            if let Some(chain) = replay_chain {
                replay_register(id, chain);
            }
            if let Some(tab) = state.borrow_mut().tabs.iter_mut().find(|t| t.id == id) {
                tab.view = Some(view);
                tab.discarded = false;
                if replaying {
                    tab.replaying_history = true;
                    tab.reveal_on_load = true;
                    tab.restore_history_pending = false;
                } else if tab.restore_history_pending {
                    tab.restore_history_pending = false;
                    tab.replaying_history = false;
                    tab.history = if tab.url.is_empty() {
                        Vec::new()
                    } else {
                        vec![tab.url.clone()]
                    };
                    tab.history_index = 0;
                }
            }
            native_frame::raise_child(state.borrow().chrome_hwnd);
        }
        Err(error) => log(&format!("重建标签 {id} 失败：{error}")),
    }
}

/// 驻留策略（用户要求）：DSH 标签最多 2 个在线（home + 最近用的那个），
/// 外部站点最多 2 个在线；其余一律**真丢弃**——销毁 WebView，内存和渲染进程一起回收。
/// 页签本身保留（标题、url、home 标记都不变），切回时由 ensure_view 重建。
pub(crate) fn unload_excess_tabs(shell: &mut Shell) {
    const MAX_LIVE_DSH: usize = 64;
    const MAX_LIVE_OTHER: usize = 64;
    let active = shell.active;
    loop {
        let live_dsh = shell
            .tabs
            .iter()
            .filter(|t| t.view.is_some() && t.is_dsh)
            .count();
        let live_other = shell
            .tabs
            .iter()
            .filter(|t| t.view.is_some() && !t.is_dsh)
            .count();
        let over_dsh = live_dsh.saturating_sub(MAX_LIVE_DSH);
        let over_other = live_other.saturating_sub(MAX_LIVE_OTHER);
        if over_dsh == 0 && over_other == 0 {
            break;
        }
        // 优先丢弃超额的那一类里最久没用的；home 和当前标签永不丢弃。
        let want_dsh = over_dsh > 0;
        let victim = shell
            .tabs
            .iter()
            .filter(|t| {
                t.view.is_some()
                    && t.has_title
                    && t.id != active
                    && !t.home
                    && ((want_dsh && t.is_dsh) || (!want_dsh && !t.is_dsh))
            })
            .min_by_key(|t| t.last_active)
            .map(|t| t.id);
        let Some(victim) = victim else { break };
        if let Some(index) = shell.index_of(victim) {
            let label = shell.tabs[index].label.clone();
            shell.tabs[index].view = None;
            shell.tabs[index].discarded = true;
            shell.tabs[index].low_memory.set(true);
            // 重建时按历史重放，内存丢弃后切回也保留后退/前进栈。
            shell.tabs[index].restore_history_pending =
                shell.tabs[index].history.len() > 1 && shell.tabs[index].history_index > 0;
            log(&format!("丢弃标签 {}（{label}）以省内存", victim));
        }
    }
}

pub(crate) fn close_tab(state: &Rc<RefCell<Shell>>, id: u32) {
    let mut shell = state.borrow_mut();
    let Some(index) = shell.index_of(id) else {
        return;
    };
    // 像 Chrome 一样：**只有关掉最后一个标签才退出 app**。
    // 之前关掉 DSH 主标签会直接 exit，即使旁边还开着 GitHub / 我的下载，很反直觉。
    // 主标签关掉而还有别的标签时，把 home 身份交给下一个 DSH 标签（页面里的鲸鱼图标/免丢弃）。
    let was_home = shell.tabs[index].home;
    // 记下关闭的 URL，Ctrl+Shift+T 可以重新打开（最多 10 个）。
    let closed_url = shell.tabs[index].url.clone();
    if !closed_url.is_empty() && closed_url != "about:blank" {
        if let Ok(mut stack) = CLOSED_TABS.lock() {
            stack.push(closed_url);
            if stack.len() > 10 {
                stack.remove(0);
            }
        }
    }
    let removed = shell.tabs.remove(index);
    cancel_history_replay(removed.id);
    removed.set_visible(false);
    // Chrome 式复用：关闭的标签不销毁 WebView，留在池里（隐藏），新标签优先复用；
    // 这样不再反复创建/销毁 WebView2（创建期间浏览器进程抖动会拖慢整个窗口）。
    if removed.view.is_some() {
        if shell.pool.len() >= 4 {
            shell.pool.remove(0);
        }
        shell.pool.push(removed);
    }
    if was_home {
        if let Some(next_home) = shell.tabs.iter_mut().find(|tab| tab.is_dsh) {
            next_home.home = true;
            let next_id = next_home.id;
            crate::log(&format!("DSH 主标签已关闭，标签 {next_id} 接任 home"));
        }
    }
    if shell.tabs.is_empty() {
        shell.active = 0;
        return;
    }
    if shell.active == id {
        // 和 Chrome 一样选右边那个（被关的是最后一个就选左边）。
        let next = shell.tabs[index.min(shell.tabs.len() - 1)].id;
        shell.active = next;
        for tab in &shell.tabs {
            tab.set_visible(tab.id == next);
        }
    }
    drop(shell);
    // 关闭的页签进了复用池仍在跑 JS（会继续上报主题）；立刻让新活动页签上报一次，
    // 避免短时间内沿用被关页签的主题。
    refresh_theme_owner(state);
}

/// 把标签表推给标题栏页面（它只负责画，状态一直在 Rust 这边）。
/// 活动标签的 WebView 历史状态（能否后退/前进），用于标题栏菜单项的启用状态。
pub(crate) fn active_history_state(state: &Rc<RefCell<Shell>>) -> (bool, bool) {
    #[cfg(windows)]
    {
        use wry::WebViewExtWindows;
        let shell = state.borrow();
        let Some(tab) = shell.tabs.iter().find(|tab| tab.id == shell.active) else {
            return (false, false);
        };
        let Some(view) = tab.view.as_ref() else {
            return (false, false);
        };
        let core = view.webview();
        let mut back = windows_core::BOOL(0);
        let mut forward = windows_core::BOOL(0);
        let back_ok = unsafe { core.CanGoBack(&mut back) }.is_ok() && back.as_bool();
        let forward_ok = unsafe { core.CanGoForward(&mut forward) }.is_ok() && forward.as_bool();
        (back_ok, forward_ok)
    }
    #[cfg(not(windows))]
    {
        let _ = state;
        (false, false)
    }
}

pub(crate) fn sync_chrome(state: &Rc<RefCell<Shell>>) {
    let shell = state.borrow();
    let Some(chrome) = shell.chrome.as_ref() else {
        return;
    };
    let list = shell
        .tabs
        .iter()
        .map(|tab| {
            format!(
                "{{\"id\":{},\"label\":{},\"home\":{}}}",
                tab.id,
                json_string(&tab.label),
                tab.home
            )
        })
        .collect::<Vec<_>>()
        .join(",");
    log(&format!("sync 标签表: {list} active={}", shell.active));
    let (can_back, can_forward) = active_history_state(state);
    let script = format!(
        "window.__sync([{list}], {}, {can_back}, {can_forward});",
        shell.active
    );
    let _ = chrome.evaluate_script(&script);
    persist_tabs(state);
}

// ── 会话恢复（Chrome 式）──────────────────────────────────────────────────
//
// 把「非 home 标签的 URL + 当前激活位置」加密写进 tabs.json；重启时恢复成**懒加载标签**
// （不建 WebView，点开才加载），既像 Chrome 一样接续会话，又不会拖慢启动/爆内存。

pub(crate) fn flush_deferred_commands(state: &Rc<RefCell<Shell>>) {
    let items = match DEFERRED_COMMANDS.lock() {
        Ok(mut queue) => std::mem::take(&mut *queue),
        Err(_) => return,
    };
    for raw in items {
        handle_command(state, &raw);
    }
}

pub(crate) fn flush_pending_relayout(state: &Rc<RefCell<Shell>>) {
    if IN_WEBVIEW_CREATE.load(std::sync::atomic::Ordering::SeqCst) {
        return;
    }
    if PENDING_RELAYOUT.swap(false, std::sync::atomic::Ordering::SeqCst) {
        let size = { state.borrow().window.inner_size() };
        relayout(state, size);
    }
}

pub(crate) fn tabs_file() -> PathBuf {
    config_dir().join("tabs.json")
}

/// tabs.json 里同一页签多条历史 URL 之间的分隔符（URL 不会出现该符号）。
const HISTORY_SEP: char = '\u{241F}';
/// 单标签保留的历史上限，避免 tabs.json 与重放成本无限增长。
const HISTORY_MAX: usize = 50;

/// 把一个导航目标并入标签历史；前进/后退命中相邻项时只移动下标。
/// 返回历史是否变化（用于决定是否落盘）。
pub(crate) fn push_history(history: &mut Vec<String>, index: &mut usize, target: &str) -> bool {
    if target.is_empty() || target == "about:blank" {
        return false;
    }
    if history.is_empty() {
        history.push(target.to_string());
        *index = 0;
        return true;
    }
    let idx = (*index).min(history.len() - 1);
    *index = idx;
    if history[idx] == target {
        return false;
    }
    if idx > 0 && history[idx - 1] == target {
        *index = idx - 1;
        return true;
    }
    if idx + 1 < history.len() && history[idx + 1] == target {
        *index = idx + 1;
        return true;
    }
    history.truncate(idx + 1);
    history.push(target.to_string());
    *index = history.len() - 1;
    if history.len() > HISTORY_MAX {
        let overflow = history.len() - HISTORY_MAX;
        history.drain(0..overflow);
        *index = index.saturating_sub(overflow);
    }
    true
}

pub(crate) fn parse_number_array(json: &str, key: &str) -> Vec<f64> {
    let needle = format!("\"{key}\":[");
    let Some((_, rest)) = json.split_once(&needle) else {
        return Vec::new();
    };
    let Some(end) = rest.find(']') else {
        return Vec::new();
    };
    rest[..end]
        .split(',')
        .filter_map(|part| part.trim().parse::<f64>().ok())
        .collect()
}

pub(crate) fn parse_number_field(json: &str, key: &str) -> Option<f64> {
    let needle = format!("\"{key}\":");
    let (_, rest) = json.split_once(&needle)?;
    let digits: String = rest
        .chars()
        .take_while(|c| c.is_ascii_digit() || matches!(c, '.' | '-' | '+' | 'e' | 'E'))
        .collect();
    digits.parse::<f64>().ok()
}

pub(crate) fn parse_string_array(json: &str, key: &str) -> Vec<String> {
    let mut out = Vec::new();
    let needle = format!("\"{key}\":[");
    let Some((_, mut rest)) = json.split_once(&needle) else {
        return out;
    };
    loop {
        rest = rest.trim_start();
        if rest.starts_with(']') {
            break;
        }
        let Some(start) = rest.find('"') else { break };
        if rest[..start].contains(']') {
            break;
        }
        rest = &rest[start + 1..];
        let mut value = String::new();
        let mut escaped = false;
        let mut consumed = rest.len();
        for (idx, ch) in rest.char_indices() {
            if escaped {
                match ch {
                    '"' => value.push('"'),
                    '\\' => value.push('\\'),
                    'n' => value.push('\n'),
                    'r' => value.push('\r'),
                    't' => value.push('\t'),
                    other => {
                        value.push('\\');
                        value.push(other);
                    }
                }
                escaped = false;
            } else if ch == '\\' {
                escaped = true;
            } else if ch == '"' {
                consumed = idx + 1;
                break;
            } else {
                value.push(ch);
            }
        }
        out.push(value);
        rest = &rest[consumed..];
        if rest.trim_start().starts_with(']') {
            break;
        }
    }
    out
}

pub(crate) fn tabs_snapshot(state: &Rc<RefCell<Shell>>) -> String {
    let shell = state.borrow();
    let mut list = Vec::new();
    let mut labels = Vec::new();
    let mut zooms = Vec::new();
    let mut histories = Vec::new();
    let mut history_indexes = Vec::new();
    for tab in &shell.tabs {
        if tab.home || tab.url.is_empty() || tab.url == "about:blank" {
            continue;
        }
        list.push(json_string(&tab.url));
        labels.push(json_string(&tab.label));
        zooms.push(format!("{}", tab.zoom.clamp(0.5, 3.0)));
        let history = if tab.history.is_empty() {
            vec![tab.url.clone()]
        } else {
            tab.history.clone()
        };
        let index = tab.history_index.min(history.len().saturating_sub(1));
        let encoded = history.join(&HISTORY_SEP.to_string());
        histories.push(json_string(&encoded));
        history_indexes.push(index.to_string());
    }
    let active = shell
        .tabs
        .iter()
        .position(|tab| tab.id == shell.active)
        .unwrap_or(0);
    let home_zoom = shell
        .tabs
        .iter()
        .find(|tab| tab.home)
        .map(|tab| tab.zoom.clamp(0.5, 3.0))
        .unwrap_or(1.0);
    format!(
        "{{\"active\":{active},\"tabs\":[{}],\"labels\":[{}],\"zooms\":[{}],\"histories\":[{}],\"historyIndexes\":[{}],\"homeZoom\":{home_zoom}}}",
        list.join(","),
        labels.join(","),
        zooms.join(","),
        histories.join(","),
        history_indexes.join(",")
    )
}

pub(crate) fn persist_tabs(state: &Rc<RefCell<Shell>>) {
    if !SESSION_RESTORED.load(std::sync::atomic::Ordering::SeqCst) {
        return;
    }
    static LAST: std::sync::Mutex<Option<String>> = std::sync::Mutex::new(None);
    let snapshot = tabs_snapshot(state);
    {
        let Ok(mut last) = LAST.lock() else { return };
        if last.as_deref() == Some(snapshot.as_str()) {
            return;
        }
        *last = Some(snapshot.clone());
    }
    let Some(enc) = encrypt_secret(&snapshot) else { return };
    let payload = format!("{{\"tabsEnc\":\"{enc}\"}}\n");
    let path = tabs_file();
    let tmp = path.with_extension("json.tmp");
    if std::fs::write(&tmp, payload).is_ok() {
        let _ = std::fs::rename(&tmp, &path);
    }
}

/// 地址就绪后调用一次：把上次会话里的其他标签恢复成「懒加载标签」。
pub(crate) fn restore_saved_tabs(state: &Rc<RefCell<Shell>>) {
    SESSION_RESTORED.store(true, std::sync::atomic::Ordering::SeqCst);
    let Ok(text) = std::fs::read_to_string(tabs_file()) else {
        return;
    };
    let Some(enc) = json_field(&text, "tabsEnc") else {
        return;
    };
    let Some(json) = decrypt_secret(&enc) else {
        return;
    };
    let active = json
        .split("\"active\":")
        .nth(1)
        .and_then(|rest| {
            let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
            digits.parse::<usize>().ok()
        })
        .unwrap_or(0);
    let urls = parse_string_array(&json, "tabs");
    if urls.is_empty() {
        return;
    }
    let labels = parse_string_array(&json, "labels");
    let zooms = parse_number_array(&json, "zooms");
    let histories = parse_string_array(&json, "histories");
    let history_indexes = parse_number_array(&json, "historyIndexes");
    let home_zoom = parse_number_field(&json, "homeZoom").unwrap_or(1.0).clamp(0.5, 3.0);
    let (restored, active_id) = {
        let mut shell = state.borrow_mut();
        // 只在「刚启动、只有一个主标签」时恢复，避免运行中误恢复。
        if shell.tabs.len() != 1 {
            return;
        }
        let dsh_url_now = shell.dsh_url.clone();
        let normalize = |u: &str| -> String {
            // 壳端口每次启动由系统分配（旧版本固定 3084）：恢复时把保存的「我的下载」页
            // 重新指向当前壳 origin；DSH 自己的同路径页面不动。
            if looks_like_downloads_url(u) && !same_origin(u, &dsh_url_now) {
                format!("{}/downloads", shell_origin())
            } else {
                u.to_string()
            }
        };
        if let Some(home) = shell.tabs.first_mut() {
            home.zoom = home_zoom;
            if home_zoom != 1.0 {
                if let Some(view) = home.view.as_ref() {
                    let _ = view.zoom(home_zoom);
                }
            }
        }
        let mut count = 0usize;
        for (i, raw_url) in urls.iter().enumerate() {
            let url = normalize(raw_url);
            // 「我的下载」只保留一个。
            if is_downloads_url(&url) && shell.tabs.iter().any(|tab| is_downloads_url(&tab.url)) {
                continue;
            }
            let id = shell.next_id;
            shell.next_id += 1;
            let fallback_label = url
                .split("://")
                .nth(1)
                .and_then(|rest| rest.split(['/', '?']).next())
                .filter(|host| !host.is_empty())
                .unwrap_or("标签")
                .to_string();
            // 优先沿用上次实际页面标题（懒加载页签在真正打开前也能显示正确标题）。
            let label = labels
                .get(i)
                .map(|value| value.trim())
                .filter(|value| !value.is_empty())
                .map(|value| value.to_string())
                .unwrap_or(fallback_label);
            let base = dsh_url_base(&shell.dsh_url);
            let is_dsh = !base.is_empty() && url.starts_with(&base) && base == dsh_url_base(&url);
            let mut history: Vec<String> = histories
                .get(i)
                .map(|encoded| {
                    encoded
                        .split(HISTORY_SEP)
                        .filter(|part| !part.is_empty())
                        .map(|part| normalize(part))
                        .collect()
                })
                .unwrap_or_default();
            if history.is_empty() {
                history.push(url.clone());
            }
            let mut index = history_indexes
                .get(i)
                .map(|value| (*value).max(0.0) as usize)
                .unwrap_or(history.len().saturating_sub(1));
            if index >= history.len() || history.get(index) != Some(&url) {
                // 历史与当前 URL 对不上（旧格式/页面改写了 URL）就只恢复当前页，避免错位导航。
                history = vec![url.clone()];
                index = 0;
            }
            let restore_history_pending = history.len() > 1 && index > 0;
            shell.tabs.push(Tab {
                id,
                label,
                view: None,
                last_active: now_ms(),
                suspended: std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)),
                home: false,
                placeholder: false,
                url: url.clone(),
                discarded: true,
                has_title: false,
                is_dsh,
                low_memory: std::cell::Cell::new(true),
                reveal_on_load: false,
                zoom: zooms.get(i).copied().unwrap_or(1.0).clamp(0.5, 3.0),
                history,
                history_index: index,
                replaying_history: false,
                restore_history_pending,
            });
            count += 1;
        }
        if count == 0 {
            return;
        }
        let target = if active > 0 && active < shell.tabs.len() {
            shell.tabs[active].id
        } else {
            shell.tabs[0].id
        };
        shell.active = target;
        log(&format!("已恢复上次的 {count} 个标签（懒加载）"));
        (count, target)
    };
    if restored == 0 {
        return;
    }
    sync_chrome(state);
    activate_tab(state, active_id);
}


// ── 标题栏命令 ─────────────────────────────────────────────────────────────

/// 活动标签后退/前进（⋯ 菜单、Alt+←/→、鼠标侧键都走这里）。
pub(crate) fn navigate_history(state: &Rc<RefCell<Shell>>, back: bool) {
    #[cfg(windows)]
    {
        use wry::WebViewExtWindows;
        let label = if back { "后退" } else { "前进" };
        {
            let shell = state.borrow();
            let Some(tab) = shell.tabs.iter().find(|tab| tab.id == shell.active) else {
                return;
            };
            let Some(view) = tab.view.as_ref() else {
                return;
            };
            let core = view.webview();
            let mut possible = windows_core::BOOL(0);
            let checked = unsafe {
                if back {
                    core.CanGoBack(&mut possible)
                } else {
                    core.CanGoForward(&mut possible)
                }
            };
            if checked.is_err() || !possible.as_bool() {
                log(&format!("历史导航：{label}不可用（tab {}）", tab.id));
                return;
            }
            let result = unsafe { if back { core.GoBack() } else { core.GoForward() } };
            match result {
                Ok(()) => log(&format!("历史导航：{label}（tab {}）", tab.id)),
                Err(error) => log(&format!("历史导航失败（tab {}）：{error}", tab.id)),
            }
        }
        // 历史状态可能变了（菜单灰显/可点）：立即同步一次，导航事件后还会再同步。
        sync_chrome(state);
    }
    #[cfg(not(windows))]
    {
        let _ = (state, back);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn push_history_tracks_back_forward_and_truncates_forward() {
        let mut history = Vec::new();
        let mut index = 0usize;
        assert!(push_history(&mut history, &mut index, "https://a"));
        assert!(push_history(&mut history, &mut index, "https://b"));
        assert!(push_history(&mut history, &mut index, "https://c"));
        assert_eq!((history.len(), index), (3, 2));
        // 后退到 b、再到 a；重复/刷新不新增。
        assert!(push_history(&mut history, &mut index, "https://b"));
        assert_eq!((history.len(), index), (3, 1));
        assert!(push_history(&mut history, &mut index, "https://a"));
        assert_eq!((history.len(), index), (3, 0));
        assert!(!push_history(&mut history, &mut index, "https://a"));
        // 从 a 打开新页会截断 b/c 的前进历史。
        assert!(push_history(&mut history, &mut index, "https://d"));
        assert_eq!(history, vec!["https://a", "https://d"]);
        assert_eq!(index, 1);
        // 旧的前进项已丢弃，再访问 b 会作为新导航记录。
        assert!(push_history(&mut history, &mut index, "https://b"));
        assert_eq!(history, vec!["https://a", "https://d", "https://b"]);
        assert_eq!(index, 2);
    }

    #[test]
    fn push_history_caps_length() {
        let mut history = Vec::new();
        let mut index = 0usize;
        for n in 0..(HISTORY_MAX + 10) {
            let url = format!("https://e/{n}");
            assert!(push_history(&mut history, &mut index, &url));
        }
        assert_eq!(history.len(), HISTORY_MAX);
        assert_eq!(index, HISTORY_MAX - 1);
        assert_eq!(history.first().map(String::as_str), Some("https://e/10"));
        assert_eq!(history.last().map(String::as_str), Some(format!("https://e/{}", HISTORY_MAX + 9).as_str()));
    }

    #[test]
    fn parses_zoom_and_history_arrays() {
        let json = "{\"tabs\":[\"https://a\",\"https://b\"],\"zooms\":[1,1.2],\"histories\":[\"https://a\",\"https://b\"],\"historyIndexes\":[0,1],\"homeZoom\":1.1}";
        assert_eq!(parse_number_array(json, "zooms"), vec![1.0, 1.2]);
        assert_eq!(parse_number_array(json, "historyIndexes"), vec![0.0, 1.0]);
        assert_eq!(parse_number_field(json, "homeZoom"), Some(1.1));
        assert_eq!(parse_string_array(json, "tabs"), vec!["https://a", "https://b"]);

        // 标题里的引号/反斜杠转义要正确还原；空数组不能被后续字段误解析。
        let escaped = "{\"labels\":[\"A \\\"quoted\\\" title\",\"C:\\\\path\\\\page\"],\"tabs\":[]}";
        assert_eq!(
            parse_string_array(escaped, "labels"),
            vec!["A \"quoted\" title", "C:\\path\\page"]
        );
        assert!(parse_string_array(escaped, "tabs").is_empty());
    }
}

/// 注册 WebView2 ProcessFailed（标准能力，等价于 Chrome 的 render-process-gone 处理）：
/// 渲染进程崩溃/无响应时写日志，并排进 UI 队列自动恢复；浏览器进程退出时重建桌面壳。
#[cfg(windows)]
pub(crate) fn install_process_failed_handler(state: &Rc<RefCell<Shell>>, view: &WebView, tab_id: Option<u32>) {
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        COREWEBVIEW2_PROCESS_FAILED_KIND, COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED,
        COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED,
        COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_UNRESPONSIVE,
    };
    use webview2_com::ProcessFailedEventHandler;
    use wry::WebViewExtWindows;
    let core = view.webview();
    let callback_state = Rc::clone(state);
    let handler = ProcessFailedEventHandler::create(Box::new(move |_sender, args| {
        let Some(args) = args else {
            return Ok(());
        };
        let mut kind = COREWEBVIEW2_PROCESS_FAILED_KIND(0);
        let _ = unsafe { args.ProcessFailedKind(&mut kind) };
        let (reason, recover, restart) = if kind == COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_UNRESPONSIVE {
            ("渲染进程无响应", true, false)
        } else if kind == COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED {
            ("渲染进程退出", true, false)
        } else if kind == COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED {
            ("浏览器进程退出", false, true)
        } else {
            ("其他进程异常", false, false)
        };
        log(&format!("ProcessFailed：{reason}（kind={} tab={tab_id:?}）", kind.0));
        if !recover && !restart {
            return Ok(());
        }
        guard("process-failed", || {
            if let Some(tx) = callback_state.borrow().new_tab_tx.as_ref() {
                let _ = tx.send(UiAction::Recover { tab: tab_id, reason, restart });
            }
        });
        Ok(())
    }));
    let mut token = 0i64;
    match unsafe { core.add_ProcessFailed(&handler, &mut token) } {
        Ok(()) => log(if tab_id.is_some() {
            "进程失败监听已注册（标签 WebView）"
        } else {
            "进程失败监听已注册（标题栏）"
        }),
        Err(error) => log(&format!("add_ProcessFailed 失败：{error}")),
    }
}

#[cfg(not(windows))]
pub(crate) fn install_process_failed_handler(_state: &Rc<RefCell<Shell>>, _view: &WebView, _tab_id: Option<u32>) {}

pub(crate) fn mark_history_reset(tab_id: u32) {
    if let Ok(mut pending) = PENDING_HISTORY_RESET.lock() {
        if !pending.contains(&tab_id) {
            pending.push(tab_id);
        }
    }
}

pub(crate) fn take_history_reset(tab_id: u32) -> bool {
    if let Ok(mut pending) = PENDING_HISTORY_RESET.lock() {
        if let Some(index) = pending.iter().position(|id| *id == tab_id) {
            pending.remove(index);
            return true;
        }
    }
    false
}

struct HistoryReplay {
    queue: std::collections::VecDeque<String>,
    history: Vec<String>,
    index: usize,
}

enum ReplayStep {
    NotReplaying,
    Next(String),
    Finished(Vec<String>, usize),
}

static HISTORY_REPLAYS: std::sync::Mutex<Vec<(u32, HistoryReplay)>> =
    std::sync::Mutex::new(Vec::new());

fn replay_register(tab_id: u32, chain: Vec<String>) {
    if chain.len() < 2 {
        return;
    }
    let queue = chain[1..].iter().cloned().collect();
    let entry = HistoryReplay {
        queue,
        index: chain.len() - 1,
        history: chain,
    };
    if let Ok(mut list) = HISTORY_REPLAYS.lock() {
        list.retain(|(id, _)| *id != tab_id);
        list.push((tab_id, entry));
    }
}

fn replay_step(tab_id: u32) -> ReplayStep {
    let Ok(mut list) = HISTORY_REPLAYS.lock() else {
        return ReplayStep::NotReplaying;
    };
    let Some(pos) = list.iter().position(|(id, _)| *id == tab_id) else {
        return ReplayStep::NotReplaying;
    };
    if let Some(next) = list[pos].1.queue.pop_front() {
        return ReplayStep::Next(next);
    }
    let (_, entry) = list.remove(pos);
    ReplayStep::Finished(entry.history, entry.index)
}

fn cancel_history_replay(tab_id: u32) -> Option<(Vec<String>, usize)> {
    let Ok(mut list) = HISTORY_REPLAYS.lock() else {
        return None;
    };
    let pos = list.iter().position(|(id, _)| *id == tab_id)?;
    let (_, entry) = list.remove(pos);
    Some((entry.history, entry.index))
}

/// 历史重放结束：写回最终 URL / 历史位置，重新应用缩放，并显示活动标签。
fn finish_history_replay(
    state: &Rc<RefCell<Shell>>,
    tab_id: u32,
    history: Vec<String>,
    index: usize,
) {
    let final_url = history
        .get(index)
        .cloned()
        .or_else(|| history.last().cloned())
        .unwrap_or_default();
    let count = history.len();
    {
        let mut shell = state.borrow_mut();
        let active = shell.active;
        if let Some(tab) = shell.tabs.iter_mut().find(|t| t.id == tab_id) {
            tab.url = final_url.clone();
            tab.history = history;
            tab.history_index = index;
            tab.replaying_history = false;
            tab.restore_history_pending = false;
            tab.reveal_on_load = false;
            if let Some(view) = tab.view.as_ref() {
                let _ = view.zoom(tab.zoom);
                if tab.id == active {
                    let _ = view.set_visible(true);
                    tab.focus_view();
                }
            }
        }
    }
    log(&format!(
        "已恢复标签历史（tab {tab_id}）：{count} 条，位于第 {} 条",
        index + 1
    ));
    sync_chrome(state);
}

/// 复用池里的 WebView 会保留上一个页签的导航历史：新页签载入首帧后清空历史
/// （Chrome 新标签没有「后退到已关闭页签」），用 CDP 的 Page.resetNavigationHistory。
#[cfg(windows)]
pub(crate) fn install_history_reset_handler(state: &Rc<RefCell<Shell>>, view: &WebView, tab_id: u32) {
    use webview2_com::CallDevToolsProtocolMethodCompletedHandler;
    use webview2_com::NavigationCompletedEventHandler;
    use wry::WebViewExtWindows;
    let core = view.webview();
    let reveal_state = Rc::clone(state);
    let callback_state = Rc::clone(state);
    let handler = NavigationCompletedEventHandler::create(Box::new(move |sender, _args| {
        // 恢复的页签历史：逐条重放中间页；最后一条完成后再收尾并显示。
        match replay_step(tab_id) {
            ReplayStep::Next(next) => {
                if let Some(webview) = sender {
                    let uri = windows_core::HSTRING::from(next);
                    if let Err(error) = unsafe { webview.Navigate(&uri) } {
                        log(&format!("恢复历史导航失败（tab {tab_id}）：{error}"));
                        if let Some((history, index)) = cancel_history_replay(tab_id) {
                            finish_history_replay(&callback_state, tab_id, history, index);
                        }
                    }
                }
                return Ok(());
            }
            ReplayStep::Finished(history, index) => {
                finish_history_replay(&callback_state, tab_id, history, index);
                return Ok(());
            }
            ReplayStep::NotReplaying => {}
        }
        // 复用池页签：新页面加载完成后才显示（加载期间保持隐藏，避免露出旧页签内容）。
        if let Ok(mut shell) = reveal_state.try_borrow_mut() {
            let active = shell.active;
            if let Some(tab) = shell.tabs.iter_mut().find(|t| t.id == tab_id) {
                if tab.reveal_on_load {
                    tab.reveal_on_load = false;
                        log(&format!("复用页签首帧完成，延迟显示（标签 {tab_id}）"));
                    if tab.id == active {
                        if let Some(view) = tab.view.as_ref() {
                            let _ = view.set_visible(true);
                        }
                    }
                }
            }
        }
        if !take_history_reset(tab_id) {
            return Ok(());
        }
        let Some(webview) = sender else {
            return Ok(());
        };
        let method = windows_core::HSTRING::from("Page.resetNavigationHistory");
        let params = windows_core::HSTRING::from("{}");
        let sync_state = Rc::clone(&callback_state);
        let completed = CallDevToolsProtocolMethodCompletedHandler::create(Box::new(move |_, _| {
            log(&format!("已清空复用页签的历史（tab {tab_id}）"));
            sync_chrome(&sync_state);
            Ok(())
        }));
        if let Err(error) = unsafe { webview.CallDevToolsProtocolMethod(&method, &params, &completed) } {
            log(&format!("清空页签历史失败（tab {tab_id}）：{error}"));
        }
        Ok(())
    }));
    let mut token = 0i64;
    match unsafe { core.add_NavigationCompleted(&handler, &mut token) } {
        Ok(()) => log("导航完成监听已注册（标签 WebView）"),
        Err(error) => log(&format!("add_NavigationCompleted 失败：{error}")),
    }
}

#[cfg(not(windows))]
pub(crate) fn install_history_reset_handler(_state: &Rc<RefCell<Shell>>, _view: &WebView, _tab_id: u32) {}

/// 地址就绪后导航所有占位标签，并记下地址供「新建标签」复用。
/// 后台标签省内存（方案 B）：非活动标签空闲 120s 后挂起，切回时立刻唤醒。
///
/// 为什么不用销毁重建：重建会丢滚动位置与输入框内容，还要等整页重载；
/// `TrySuspend` 是 WebView2 官方给的路子，挂起后渲染进程内存大幅回收。
pub(crate) fn apply_suspend_policy(state: &Rc<RefCell<Shell>>) {
    const IDLE_BEFORE_SUSPEND_MS: u64 = 120_000;

    // 最小化期间不挂起后台标签：恢复时集中 Resume 一批 WebView 容易把合成器拖死。
    let minimized = state.borrow().window.is_minimized();
    if minimized {
        return;
    }

    let shell = state.borrow();
    let now = now_ms();
    let active = shell.active;
    for (_index, tab) in shell.tabs.iter().enumerate() {
        // `active` 是标签 id，不是下标——这里按 id 比较。
        if tab.id == active {
            // 前台标签必须保持运行：若挂起标志还在（含异步挂起刚完成的情况），立刻唤醒。
            if tab.suspended.load(std::sync::atomic::Ordering::SeqCst) {
                resume_tab(tab);
            }
            continue;
        }
        // **DSH 页签不挂起**：它上面挂着 WebSocket，挂起会断线，切回来就变成
        // 「重新连接」（用户报过）。其他站点没有长连接，可以放心挂起。
        if tab.is_dsh {
            continue;
        }
        if now.saturating_sub(tab.last_active) >= IDLE_BEFORE_SUSPEND_MS {
            if let Some(view) = tab.view.as_ref() {
                if suspend::suspend(view, &tab.suspended) {
                    log(&format!("后台挂起提交：{}（tab {}）", tab.label, tab.id));
                }
            }
        }
    }
}

/// 切到某个标签时唤醒它。
pub(crate) fn resume_tab(tab: &Tab) {
    if let Some(view) = tab.view.as_ref() {
        let was = tab.suspended.load(std::sync::atomic::Ordering::SeqCst);
        let ok = suspend::resume(view, &tab.suspended);
        if ok && was {
            log(&format!("后台唤醒：{}（tab {}）", tab.label, tab.id));
        }
    }
}

pub(crate) fn navigate_all_tabs(state: &Rc<RefCell<Shell>>, url: &str) {
    log(&format!("dsh web 就绪：{}", redact_url(&url)));
    let mut shell = state.borrow_mut();
    shell.dsh_url = url.to_string();
    // 只导航**占位**标签：启动就绪前用户可能已经打开了别的站点，
    // 无差别 load_url 会把那些标签也带回 dsh web（实测过）。
    let mut has_home = shell.tabs.iter().any(|t| t.home);
    for tab in &mut shell.tabs {
        if !tab.placeholder {
            continue;
        }
        tab.placeholder = false;
        log(&format!(
            "navigate_all_tabs: 导航标签 {} 到 dsh web",
            tab.id
        ));
            mark_history_reset(tab.id);
        tab.load(url);
        // 无 --url 启动时首个标签是空的，它就是 DSH 主标签：补 home 标记。
        if !has_home {
            tab.home = true;
            has_home = true;
        }
        tab.url = url.to_string();
        tab.history = vec![url.to_string()];
        tab.history_index = 0;
        tab.replaying_history = false;
        tab.restore_history_pending = false;
    }
}

/// 载入等待页：窗口已经出来了，但 dsh web 还在准备。
pub(crate) fn show_placeholder(view: &WebView) {
    let dark = theme_mode() == "dark";
    let bg = if dark {
        theme_bar()
    } else {
        "#ffffff".to_string()
    };
    let fg = if dark { "#9aa0a6" } else { "#5f6774" };
    let script = format!(
        "document.documentElement.style.background='{bg}';document.body.style.margin='0';document.body.innerHTML = '<div style=\"margin:0;height:100vh;display:grid;place-items:center;background:{bg};color:{fg};font:13px system-ui\">正在启动 dsh web…</div>';"
    );
    let _ = view.evaluate_script(&script);
}

/// 建一个标签 WebView。open_tab 与「重建被丢弃的标签」共用同一条构建链。
pub(crate) fn build_tab_view(
    state: &Rc<RefCell<Shell>>,
    id: u32,
    url: &str,
    bounds: Rect,
) -> Result<WebView, Box<dyn std::error::Error>> {
    let window = Arc::clone(&state.borrow().window);
    // 每个标签都要有自己的 IPC handler：只有标题栏那个装了的话，
    // 标签页 post 的 title/theme 消息会没有去处（实测主题一直不同步）。
    let ipc_state = Rc::clone(state);
    let nw_state = Rc::clone(state);
    // 新窗口请求（target=_blank / window.open）：拒绝弹原生窗口，转成壳里的新标签页。
    let is_placeholder = url.is_empty();
    // 新标签首帧是透明的：在页面画出来之前会透出**下面那个标签**（看起来像"先显示了 dsh web"）。
    // 给一个不透明的主题底色，过渡期就是纯色而不是别人的页面。
      // 首帧底色用当前（或上次持久化）的主题底色：刷新/新标签不会白一下黑一下。
      let backdrop: wry::RGBA = theme_rgba();
    let _create_guard = CreateGuard::new();
    log(&format!("WebView 创建开始：id={id} url={}", redact_url(url)));
    let view = {
        #[cfg(windows)]
        {
            use wry::WebViewBuilderExtWindows;
            let builder = WebViewBuilder::new();
            match state.borrow().webview_env.clone() {
                Some(env) => builder.with_environment(env),
                None => builder,
            }
        }
        #[cfg(not(windows))]
        {
            WebViewBuilder::new()
        }
    }
        .with_background_color(backdrop)
        // release 下 wry 默认关闭 devtools（SetAreDevToolsEnabled(false)）；「开发者工具」
        // 菜单项与 F12 都依赖它，所以显式打开。
        .with_devtools(true)
        // 占位页：地址还没解析出来时先给一句提示，避免一片空白。
        .with_url(if is_placeholder { "about:blank" } else { url })
    .with_navigation_handler({
        let nav_state = Rc::clone(state);
        move |target: String| {
            log(&format!("导航：{}", redact_url(&target)));
            // 页内导航（含 window.open 后代对 location 的赋值）后同步标签 URL：
            // 会话恢复、下载页判断都依赖 tab.url 准确。
            let mut changed = false;
            if !target.is_empty() && target != "about:blank" {
                if let Ok(mut shell) = nav_state.try_borrow_mut() {
                    if let Some(tab) = shell.tabs.iter_mut().find(|t| t.id == id) {
                        if tab.url != target {
                            tab.url = target.clone();
                            changed = !tab.replaying_history;
                        }
                        if !tab.replaying_history && push_history(&mut tab.history, &mut tab.history_index, &target) {
                            changed = true;
                        }
                    }
                }
            }
            if changed {
                persist_tabs(&nav_state);
            }
            true
        }
    })
        .with_ipc_handler(move |request: wry::http::Request<String>| {
            guard("ipc", || handle_command(&ipc_state, request.body()));
            wake_event_loop(&ipc_state);
        })
    .with_new_window_req_handler(move |target, _features| {
        // 壳里每个页签都必须由壳自己创建（一个 WebView）：无法把一个由脚本 window.open('', '_blank')
        // 占位的空白窗口代理原样交回页面。所以按浏览器“弹窗被拦截后转成标签页”的语义处理：
        // - about:blank / 空目标的占位弹窗：不建页签、直接拒绝（页面拿不到窗口会走兜底
        //   window.open(真实地址)，这样最终只会出现一个真实页签，不会多出空白幽灵页签）；
        // - 有真实目标的弹窗（window.open(url) / target=_blank）：由壳开成一个页签。
        let target = target.trim().to_string();
        if target.is_empty() || target == "about:blank" {
            return wry::NewWindowResponse::Deny;
        }
        guard("new-window", || {
            if let Some(tx) = nw_state.borrow().new_tab_tx.as_ref() {
                let _ = tx.send(UiAction::Open(target.clone()));
            }
            wake_event_loop(&nw_state);
        });
        wry::NewWindowResponse::Deny
    })
        .with_bounds(bounds)
        // 标题跟页面走，不写死：普通浏览器标签也是这么来的。
        // 页面自己的 `<script>` 在 WebView2 里不一定执行，所以用宿主注入的初始化脚本：
        // 盯 `<title>` 回推标签名，盯主题属性回推明暗。
        .with_initialization_script(&format!(
            r#"(function () {{
  const post = (text) => {{ try {{ window.ipc.postMessage(text); }} catch (e) {{}} }};
  // 自检：脚本一跑就先报个到，用来判断注入是否生效（不依赖 DOM）。
  post('hello:'.concat('{id}'));
        // Chrome 风格历史导航：Alt+←/→ 与鼠标侧键（wry 关闭了 WebView2 自带加速键，需要自己接）。
        window.addEventListener('keydown', function (event) {{
            if (!event.altKey || event.ctrlKey || event.metaKey) return;
            if (event.key === 'ArrowLeft') {{ event.preventDefault(); post('back'); }}
            else if (event.key === 'ArrowRight') {{ event.preventDefault(); post('forward'); }}
        }}, true);
        window.addEventListener('mouseup', function (event) {{
            if (event.button === 3) {{ event.preventDefault(); post('back'); }}
            else if (event.button === 4) {{ event.preventDefault(); post('forward'); }}
        }}, true);
  const sendTitle = () => {{ post('title:{id}:' + (document.title || '')); }};

  // DSH 把主题写在三处：body[data-ds-dark-theme] 是明暗本身，
  // html[data-ds-theme-source] 是 light/dark/system，meta[theme-color] 是实际底色。
  //
  // **只在 DSH 页面里上报**：外部站点（GitHub 等）也有 meta[theme-color]，
  // 让它们参与会瞬间把标题栏刷成别的颜色（黑/白闪）。判断方法：本页面同源才算 DSH。
  const readTheme = () => {{
    const dark = document.body ? document.body.hasAttribute('data-ds-dark-theme') : false;
    const meta = document.querySelector('meta[name="theme-color"]');
    const color = meta ? (meta.getAttribute('content') || '') : '';
    // 只有具备 DSH 主题标记的页面才上报（外部站点没有 data-ds-dark-theme，
    // 但可能有 meta[theme-color]，所以要求两者至少有一个 DSH 特征）。
    // 判定「是不是 dsh web」只看**页面自己的标记**，不看端口：
    //   1) html[data-ds-theme-source]：DSH 的主题引导脚本在 DOMContentLoaded 前就会写上
    //      （源码 apps/desktop/src/preload-theme.ts 有说明），浅色深色都在；
    //   2) body[data-ds-dark-theme]：深色时存在；
    //   3) window.__ModuleLoader__：DSH 客户端模块加载器，任何 dsh web 页面都有。
    // 三者满足任意一个即认为是 dsh web —— 3082 端口的 dsh web 同样命中，GitHub 不会命中。
    const isDsh = !!(
      document.documentElement.hasAttribute('data-ds-theme-source') ||
      (document.body && document.body.hasAttribute('data-ds-dark-theme')) ||
      (typeof window.__ModuleLoader__ === 'object' && window.__ModuleLoader__ !== null)
    );
    // **内容级判定**：只有真的 dsh web 才有这些标记（3082 端口的 dsh web 也有，
    // 而 3080 上如果换成别的东西就没有）。结果上报给 Rust，用于驻留/挂起策略。
    if (window.__dshReported !== isDsh) {{
      window.__dshReported = isDsh;
      post('dsh:{id}:' + (isDsh ? '1' : '0'));
    }}
    if (!isDsh) return;
    post('theme:{id}:' + (dark ? 'dark' : 'light') + ':' + color);
  }};
  // 供 Rust 在切换标签后立刻请求一次主题上报（不用等 1.2s 轮询）。
  window.__reportTheme = readTheme;
  const watchTheme = () => {{
    readTheme();
    if (document.body) {{
      new MutationObserver(readTheme).observe(document.body, {{ attributes: true, attributeFilter: ['data-ds-dark-theme'] }});
    }}
    new MutationObserver(readTheme).observe(document.documentElement, {{ attributes: true, attributeFilter: ['data-ds-theme-source'] }});
    new MutationObserver(readTheme).observe(document.head, {{ childList: true, subtree: true }});
    try {{
      matchMedia('(prefers-color-scheme: dark)').addEventListener('change', readTheme);
    }} catch (e) {{}}
  }};

  const start = () => {{
    sendTitle();
    const node = document.querySelector('head > title');
    if (node) new MutationObserver(sendTitle).observe(node, {{ childList: true, characterData: true, subtree: true }});
    else setTimeout(sendTitle, 300);
    watchTheme();
  }};
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
  // 浏览器式缩放：Ctrl+滚轮 / Ctrl+= / Ctrl+- / Ctrl+0，由 Rust 侧记缩放比并刷新标题栏百分比。
  // 走 window 捕获阶段：DSH 页面自己的 keydown/wheel 处理可能 stopPropagation，
  // 冒泡阶段的监听会被拦掉（Ctrl+± 偶发不生效）。
  window.addEventListener('wheel', (e) => {{
    if (!e.ctrlKey) return;
    e.preventDefault();
    post('zoom:{id}:' + (e.deltaY < 0 ? 1 : -1));
  }}, {{ passive: false, capture: true }});
  window.addEventListener('keydown', (e) => {{
    if (!e.ctrlKey || e.altKey) return;
    if (e.key === '=' || e.key === '+') {{ e.preventDefault(); post('zoom:{id}:1'); }}
    else if (e.key === '-') {{ e.preventDefault(); post('zoom:{id}:-1'); }}
    else if (e.key === '0') {{ e.preventDefault(); post('zoom:{id}:0'); }}
  }}, true);
  // F12 打开 DevTools（capture 阶段先拿到，输入框里也能生效）。
  document.addEventListener('keydown', (e) => {{
    if (e.key !== 'F12') return;
    e.preventDefault();
    e.stopPropagation();
    post('devtools:{id}');
  }}, true);
  // Chrome 风格快捷键：Ctrl+T 新标签 / Ctrl+W 关当前标签 / Ctrl+Tab（Shift 反向）切换标签。
  document.addEventListener('keydown', (e) => {{
    if (!e.ctrlKey || e.altKey || e.metaKey) return;
    const k = e.key;
    if (!e.shiftKey && (k === 't' || k === 'T')) {{ e.preventDefault(); post('new'); }}
    else if (!e.shiftKey && (k === 'w' || k === 'W')) {{ e.preventDefault(); post('closetab:{id}'); }}
    else if (k === 'Tab') {{ e.preventDefault(); post(e.shiftKey ? 'tab-prev' : 'tab-next'); }}
  }}, true);

  // 初始化脚本执行时 window.ipc 可能还没挂上，前 10 秒补几次（幂等，服务端只取最后值）。
  let tries = 0;
  const retry = setInterval(() => {{
    if (++tries > 5) {{ clearInterval(retry); return; }}
    sendTitle(); readTheme();
  }}, 2000);
}})();"#
        ))
        // 边缘缩放探针：每次导航都会重新注入（evaluate_script 在导航前执行会丢）。
        .with_initialization_script("window.__dshEdgeKind = 'tab';")
        .with_initialization_script(EDGE_JS)
        .build_as_child(window.as_ref())?;
      log(&format!("WebView 创建完成：id={id}"));
      drop(_create_guard);
      flush_deferred_commands(state);
      flush_pending_relayout(state);
    // 下载：保存对话框 + 进度事件（每个标签单独注册，挂在这个 WebView 上）。
    install_download_handler(state, &view);
    install_process_failed_handler(state, &view, Some(id));
    install_history_reset_handler(state, &view, id);
    Ok(view)
}
