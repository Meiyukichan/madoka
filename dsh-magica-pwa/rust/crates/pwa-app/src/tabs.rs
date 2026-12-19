// //! Tabs and WebViews: create/reuse pool/mount, visibility, suspend and memory tiers, history reset, session restore/persist, crash recovery.
// This file was split out of main.rs (pure move); shared types/constants/static state remain at the crate root.
use crate::*;

/// Layout rectangle for tab WebViews (visible area minus title bar).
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
    // Chrome style: closing a tab keeps the WebView in the reuse pool (hidden, original tab id
    // kept); new tabs prefer reuse,
    // avoiding repeated create/destroy of WebView2 (browser process churn during creation slows
    // the whole window).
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
            // A reused WebView may be suspended: Resume before navigating.
            // Keep hidden until a real URL finishes navigating (avoid showing the previous tab's
            // old content); placeholder pages show immediately.
            let was_suspended = tab.suspended.load(std::sync::atomic::Ordering::SeqCst);
            let _ = view.set_visible(is_placeholder);
            reveal_on_load = !is_placeholder;
            let _ = suspend::resume(&view, &tab.suspended);
            if was_suspended {
                log(&format!("复用池中 WebView 之前处于挂起，已先唤醒（标签 {id}）"));
            }
            let _ = view.set_bounds(bounds);
            let _ = view.zoom(1.0);
            // The theme may have changed while this WebView was pooled: realign background color
            // on reuse (avoid white flash).
            let _ = view.set_background_color(theme_rgba());
            mark_history_reset(id);
            if is_placeholder {
                let _ = view.load_url("about:blank");
                show_placeholder(&view);
            } else {
                // Record load_url failures: WebView2 occasionally rejects Navigate
                // (E_INVALID_STATE), leaving a reused tab on the old page.
                if let Err(error) = view.load_url(url) {
                    log(&format!("复用池 WebView 导航失败（标签 {id}）：{error}"));
                    // Show even on load failure (otherwise the new tab stays hidden);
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
    // A new (or reused) WebView sits above the title bar in z-order; put it back.
    native_frame::raise_child(state.borrow().chrome_hwnd);
    let mut shell = state.borrow_mut();
    // Initial guess from the address (the 3080 startup tab becomes true immediately); page
    // content reporting wins after load.
    let initial_is_dsh = {
        let base = dsh_url_base(if shell.dsh_url.is_empty() {
            url
        } else {
            &shell.dsh_url
        });
        same_origin(url, &base)
    };
    // Initial tab label uses the site name (replaced once the page reports its title).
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
    // The first created tab is home (the DSH main tab at startup).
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
        // home = the tab same-origin with DSH; after the main tab closes, the next
        // same-origin DSH tab takes over.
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
        favorite: false,
    });
    shell.active = id;
        for tab in &shell.tabs {
            // Pooled tabs stay hidden until the new page finishes loading (reveal_on_load),
            // shown by NavigationCompleted.
            if tab.id == id {
                if !tab.reveal_on_load {
                    tab.set_visible(true);
                }
                // Back to foreground: resume immediately if it was suspended (otherwise it
                // shows blank).
                resume_tab(tab);
            } else {
                tab.set_visible(false);
            }
            apply_memory_policy(tab, tab.id == id);
    }
    // A new tab may push the total over the limit: also unload the least recently viewed one.

    unload_excess_tabs(&mut shell);
    Ok(())
}

/// "My Downloads" tab: one per app (activate if it exists and close legacy duplicates), create
/// only if absent.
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

/// WebView2 rejects memory-tier changes with ERROR_INVALID_STATE(0x8007139F) during
/// suspend/state transitions/download transitions:
/// it is a transient state; callers roll back the flag and retry, so it should not be logged
/// as an error.
#[cfg(windows)]
pub(crate) fn is_invalid_state(error: &wry::Error) -> bool {
    matches!(error, wry::Error::WebView2Error(webview2_com::Error::WindowsError(e)) if e.code().0 == 0x8007139Fu32 as i32)
}

/// Downgrade/upgrade WebViews by visibility.
///
/// Memory is dominated by renderer processes (measured: one dsh web page private ≈ 172 MB),
/// not the shell itself.
/// So background tabs must be downgraded: WebView2's `MemoryUsageLevel::Low` actively reclaims
/// some caches.
pub(crate) fn apply_memory_policy(tab: &Tab, visible: bool) {
    #[cfg(windows)]
    {
        use wry::{MemoryUsageLevel, WebViewExtWindows};
        // Only set when the tier really changed: calling it on every tab for every tab switch
        // triggers repaints (visible as flicker).
    // A suspended WebView rejects SetMemoryUsageTargetLevel (E_INVALID_STATE 0x8007139F);
    // keep the status quo and let the activation path reset by visibility after Resume.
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
            // A transient rejection (suspend/state transition) is not an error: roll back the
            // flag and retry on the next visibility change.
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
    // If a tab was discarded, rebuild its WebView first (view=None means destroyed).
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
    // Show the target tab before hiding others: the reverse order reveals one frame of window
    // background (white/black flash).
    for tab in &shell.tabs {
        if tab.id == id {
            if !tab.reveal_on_load {
                tab.set_visible(true);
            }
                // A tab that was suspended in the background must Resume immediately when
                // returning to the foreground, before memory tiers are reset.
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

/// After switching tabs, make the theme-owning tab report theme immediately (avoid waiting
/// 1.2s polling before reskinning).
pub(crate) fn refresh_theme_owner(state: &Rc<RefCell<Shell>>) {
    let shell = state.borrow();
    let Some(id) = theme_owner_id(&shell) else {
        return;
    };
    if let Some(tab) = shell.tabs.iter().find(|tab| tab.id == id) {
        tab.eval("window.__reportTheme && window.__reportTheme()");
    }
}

/// Rebuild a discarded tab on demand: create a WebView via the same build chain and place it in
/// the current layout.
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
        // Tabs restored after restart: start from the first history page, replay up to the
        // current position, rebuilding the back/forward stack.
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
            // Zoom is per-tab state: reapply after rebuilding the WebView so a discarded tab
            // does not return to 100%.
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

/// Residency policy (user request): at most 2 live DSH tabs (home + most recently used),
/// at most 2 live external sites; all others are **truly discarded** — WebView destroyed,
/// memory and renderer process reclaimed together.
/// The tab itself is kept (title, url, home flag unchanged); ensure_view rebuilds it on switch back.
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
        // Prefer discarding the least recently used tab in the over-limit category; home and
        // the active tab are never discarded.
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
            // Replay history when rebuilding, so the back/forward stack survives memory
            // discard.
            shell.tabs[index].restore_history_pending =
                shell.tabs[index].history.len() > 1 && shell.tabs[index].history_index > 0;
            log(&format!("丢弃标签 {}（{label}）以省内存", victim));
        }
    }
}

fn favorite_from_tab(tab: &Tab) -> FavoriteTab {
    let history = if tab.history.is_empty() {
        vec![tab.url.clone()]
    } else {
        tab.history.clone()
    };
    let history_index = tab.history_index.min(history.len().saturating_sub(1));
    FavoriteTab {
        url: tab.url.clone(),
        label: tab.label.clone(),
        zoom: tab.zoom.clamp(0.5, 3.0),
        history,
        history_index,
    }
}

/// Double-click a tab to toggle favorite; the home tab is permanently pinned and always
/// present, and does not participate in favorite toggling.
pub(crate) fn toggle_favorite(state: &Rc<RefCell<Shell>>, id: u32) {
    let (favorite, url, label) = {
        let mut shell = state.borrow_mut();
        let Some(tab) = shell.tabs.iter_mut().find(|tab| tab.id == id) else {
            return;
        };
        if tab.home {
            return;
        }
        tab.favorite = !tab.favorite;
        (tab.favorite, tab.url.clone(), tab.label.clone())
    };
    {
        let mut shell = state.borrow_mut();
        // An old "closed favorite" entry with the same URL yields to the current state;
        // closing a favorited tab registers it again.
        shell.favorites.retain(|f| f.url != url);
    }
    log(&format!(
        "{}页签：{label}",
        if favorite { "收藏" } else { "取消收藏" }
    ));
    sync_chrome(state);
}

pub(crate) fn close_tab(state: &Rc<RefCell<Shell>>, id: u32) {
    let mut shell = state.borrow_mut();
    let Some(index) = shell.index_of(id) else {
        return;
    };
    // Like Chrome: **only closing the last tab exits the app**.
    // Previously closing the DSH main tab exited directly even with GitHub / My Downloads open
    // beside it, very counterintuitive.
    // When the main tab closes while other tabs remain, pass home to the next DSH tab
    // (whale icon / never-discard in the page).
    let was_home = shell.tabs[index].home;
    // Record the closed URL so Ctrl+Shift+T can reopen it (at most 10).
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
    // A favorited tab stays in the favorites list even after closing, and reopens on next start.
    if removed.favorite && !removed.home && !removed.url.is_empty() && removed.url != "about:blank" {
        let entry = favorite_from_tab(&removed);
        shell.favorites.retain(|f| f.url != entry.url);
        shell.favorites.push(entry);
    }
    removed.set_visible(false);
    // Chrome-style reuse: closing a tab does not destroy its WebView; it stays in the pool
    // (hidden), and new tabs prefer reuse;
    // this avoids repeated WebView2 create/destroy (browser process churn during creation slows
    // the whole window).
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
        // Like Chrome, choose the one on the right (if the closed tab was last, choose the left).
        let next = shell.tabs[index.min(shell.tabs.len() - 1)].id;
        shell.active = next;
        for tab in &shell.tabs {
            tab.set_visible(tab.id == next);
        }
    }
    drop(shell);
    // A closed tab in the reuse pool still runs JS (and keeps reporting theme); immediately ask
    // the new active tab to report,
    // to avoid briefly keeping the closed tab's theme.
    refresh_theme_owner(state);
}

/// Push the tab list to the title bar page (it only draws; state always lives in Rust).
/// The active tab's WebView history state (can go back/forward), used to enable title bar menu items.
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
                "{{\"id\":{},\"label\":{},\"home\":{},\"favorite\":{}}}",
                tab.id,
                json_string(&tab.label),
                tab.home,
                tab.favorite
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

// ── Session restore (Chrome style) ─────────────────────────────────────────
//
// Encrypt "non-home tab URLs + current active position" into tabs.json; on restart restore as
// **lazy tabs**
// (no WebView until clicked), matching Chrome's session continuity without slowing startup or
// blowing up memory.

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

/// Separator between multiple history URLs of the same tab in tabs.json (URLs cannot contain
/// this symbol).
const HISTORY_SEP: char = '\u{241F}';
/// Per-tab history cap, preventing unbounded tabs.json and replay cost.
const HISTORY_MAX: usize = 50;

/// Merge a navigation target into tab history; moving to an adjacent entry via back/forward
/// only moves the index.
/// Returns whether history changed (used to decide whether to persist).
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

fn push_favorite_entry(
    entry: &FavoriteTab,
    urls: &mut Vec<String>,
    labels: &mut Vec<String>,
    zooms: &mut Vec<String>,
    histories: &mut Vec<String>,
    indexes: &mut Vec<String>,
    seen: &mut Vec<String>,
) {
    if entry.url.is_empty() || entry.url == "about:blank" || seen.iter().any(|u| u == &entry.url) {
        return;
    }
    let history = if entry.history.is_empty() {
        vec![entry.url.clone()]
    } else {
        entry.history.clone()
    };
    let index = entry.history_index.min(history.len().saturating_sub(1));
    urls.push(json_string(&entry.url));
    labels.push(json_string(&entry.label));
    zooms.push(format!("{}", entry.zoom.clamp(0.5, 3.0)));
    histories.push(json_string(&history.join(&HISTORY_SEP.to_string())));
    indexes.push(index.to_string());
    seen.push(entry.url.clone());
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
    // Favorites list: currently open favorite tabs + closed favorite entries (deduped by URL,
    // open ones win).
    let mut fav_urls = Vec::new();
    let mut fav_labels = Vec::new();
    let mut fav_zooms = Vec::new();
    let mut fav_histories = Vec::new();
    let mut fav_indexes = Vec::new();
    let mut fav_seen = Vec::new();
    for tab in &shell.tabs {
        if tab.home || !tab.favorite {
            continue;
        }
        push_favorite_entry(
            &favorite_from_tab(tab),
            &mut fav_urls,
            &mut fav_labels,
            &mut fav_zooms,
            &mut fav_histories,
            &mut fav_indexes,
            &mut fav_seen,
        );
    }
    for entry in &shell.favorites {
        push_favorite_entry(
            entry,
            &mut fav_urls,
            &mut fav_labels,
            &mut fav_zooms,
            &mut fav_histories,
            &mut fav_indexes,
            &mut fav_seen,
        );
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
        "{{\"active\":{active},\"tabs\":[{}],\"labels\":[{}],\"zooms\":[{}],\"histories\":[{}],\"historyIndexes\":[{}],\"homeZoom\":{home_zoom},\"favoriteTabs\":[{}],\"favoriteLabels\":[{}],\"favoriteZooms\":[{}],\"favoriteHistories\":[{}],\"favoriteHistoryIndexes\":[{}]}}",
        list.join(","),
        labels.join(","),
        zooms.join(","),
        histories.join(","),
        history_indexes.join(","),
        fav_urls.join(","),
        fav_labels.join(","),
        fav_zooms.join(","),
        fav_histories.join(","),
        fav_indexes.join(",")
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

/// Called once when the address is ready: restore other tabs from the last session as "lazy tabs".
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
    let labels = parse_string_array(&json, "labels");
    let zooms = parse_number_array(&json, "zooms");
    let histories = parse_string_array(&json, "histories");
    let history_indexes = parse_number_array(&json, "historyIndexes");
    let home_zoom = parse_number_field(&json, "homeZoom").unwrap_or(1.0).clamp(0.5, 3.0);
    let fav_urls = parse_string_array(&json, "favoriteTabs");
    let fav_labels = parse_string_array(&json, "favoriteLabels");
    let fav_zooms = parse_number_array(&json, "favoriteZooms");
    let fav_histories = parse_string_array(&json, "favoriteHistories");
    let fav_indexes = parse_number_array(&json, "favoriteHistoryIndexes");
    if urls.is_empty() && fav_urls.is_empty() {
        return;
    }
    let (restored, active_id) = {
        let mut shell = state.borrow_mut();
        // Only restore when "just started, with only the main tab", to avoid accidental restore
        // while running.
        if shell.tabs.len() != 1 {
            return;
        }
        let dsh_url_now = shell.dsh_url.clone();
        let normalize = |u: &str| -> String {
            // The shell port is assigned by the system on each launch (older versions used 3084):
            // on restore, point a saved "My Downloads" page
            // back at the current shell origin; DSH's own page at the same path is untouched.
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
        let host_fallback = |url: &str| -> String {
            url.split("://")
                .nth(1)
                .and_then(|rest| rest.split(['/', '?']).next())
                .filter(|host| !host.is_empty())
                .unwrap_or("标签")
                .to_string()
        };
        // Parse the favorites list first (including closed favorite tabs); open tabs are also
        // marked favorite by URL.
        let mut favorite_entries: Vec<FavoriteTab> = Vec::new();
        for (i, raw_url) in fav_urls.iter().enumerate() {
            let url = normalize(raw_url);
            if url.is_empty() || url == "about:blank" || favorite_entries.iter().any(|f| f.url == url) {
                continue;
            }
            let mut history: Vec<String> = fav_histories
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
            let mut index = fav_indexes
                .get(i)
                .map(|value| (*value).max(0.0) as usize)
                .unwrap_or(history.len().saturating_sub(1));
            if index >= history.len() || history.get(index) != Some(&url) {
                history = vec![url.clone()];
                index = 0;
            }
            let label = fav_labels
                .get(i)
                .map(|value| value.trim())
                .filter(|value| !value.is_empty())
                .map(|value| value.to_string())
                .unwrap_or_else(|| host_fallback(&url));
            favorite_entries.push(FavoriteTab {
                url,
                label,
                zoom: fav_zooms.get(i).copied().unwrap_or(1.0).clamp(0.5, 3.0),
                history,
                history_index: index,
            });
        }
        let mut count = 0usize;
        for (i, raw_url) in urls.iter().enumerate() {
            let url = normalize(raw_url);
            // Keep only one "My Downloads".
            if is_downloads_url(&url) && shell.tabs.iter().any(|tab| is_downloads_url(&tab.url)) {
                continue;
            }
            let id = shell.next_id;
            shell.next_id += 1;
            let fallback_label = host_fallback(&url);
            // Prefer the last actual page title (lazy tabs can show the correct title before
            // really opening).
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
                // History does not match the current URL (old format / page rewrote the URL):
                // restore only the current page, avoiding misaligned navigation.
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
                favorite: favorite_entries.iter().any(|f| f.url == url),
            });
            count += 1;
        }
        // Closed favorite tabs also reopen automatically (skip URLs already present among the
        // session tabs above).
        let mut favorite_added = 0usize;
        for fav in &favorite_entries {
            if shell.tabs.iter().any(|tab| tab.url == fav.url) {
                continue;
            }
            if is_downloads_url(&fav.url) && shell.tabs.iter().any(|tab| is_downloads_url(&tab.url)) {
                continue;
            }
            let id = shell.next_id;
            shell.next_id += 1;
            let base = dsh_url_base(&shell.dsh_url);
            let is_dsh = !base.is_empty() && fav.url.starts_with(&base) && base == dsh_url_base(&fav.url);
            let restore_history_pending = fav.history.len() > 1 && fav.history_index > 0;
            shell.tabs.push(Tab {
                id,
                label: fav.label.clone(),
                view: None,
                last_active: now_ms(),
                suspended: std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)),
                home: false,
                placeholder: false,
                url: fav.url.clone(),
                discarded: true,
                has_title: false,
                is_dsh,
                low_memory: std::cell::Cell::new(true),
                reveal_on_load: false,
                zoom: fav.zoom,
                history: fav.history.clone(),
                history_index: fav.history_index,
                replaying_history: false,
                restore_history_pending,
                favorite: true,
            });
            favorite_added += 1;
        }
        if count == 0 && favorite_added == 0 {
            return;
        }
        let target = if active > 0 && active < shell.tabs.len() {
            shell.tabs[active].id
        } else {
            shell.tabs[0].id
        };
        shell.active = target;
        if count > 0 {
            log(&format!("已恢复上次的 {count} 个标签（懒加载）"));
        }
        if favorite_added > 0 {
            log(&format!("已恢复收藏的 {favorite_added} 个页签（懒加载）"));
        }
        (count + favorite_added, target)
    };
    if restored == 0 {
        return;
    }
    sync_chrome(state);
    activate_tab(state, active_id);
}


// ── Title bar commands ──────────────────────────────────────────────────────

/// Active tab back/forward (⋯ menu, Alt+←/→, mouse side buttons all go here).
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
        // History state may have changed (menu disabled/enabled): sync immediately; it syncs
        // again after navigation events.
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
        // Back to b, then a; repeats/refreshes do not add entries.
        assert!(push_history(&mut history, &mut index, "https://b"));
        assert_eq!((history.len(), index), (3, 1));
        assert!(push_history(&mut history, &mut index, "https://a"));
        assert_eq!((history.len(), index), (3, 0));
        assert!(!push_history(&mut history, &mut index, "https://a"));
        // Opening a new page from a truncates b/c's forward history.
        assert!(push_history(&mut history, &mut index, "https://d"));
        assert_eq!(history, vec!["https://a", "https://d"]);
        assert_eq!(index, 1);
        // Old forward entry was discarded; visiting b again records it as a new navigation.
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

        // Quotes/backslashes in titles must be unescaped correctly; empty arrays must not
        // mis-parse later fields.
        let escaped = "{\"labels\":[\"A \\\"quoted\\\" title\",\"C:\\\\path\\\\page\"],\"tabs\":[]}";
        assert_eq!(
            parse_string_array(escaped, "labels"),
            vec!["A \"quoted\" title", "C:\\path\\page"]
        );
        assert!(parse_string_array(escaped, "tabs").is_empty());
    }
}

/// Register WebView2 ProcessFailed (standard capability, equivalent to Chrome's
/// render-process-gone handling):
/// log when the renderer crashes/hangs and queue auto-recovery; rebuild the desktop shell when
/// the browser process exits.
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

/// End of history replay: write back the final URL / history position, reapply zoom, and show
/// the active tab.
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

/// A WebView in the reuse pool keeps the previous tab's navigation history: clear history after
/// the new tab's first frame loads
/// (Chrome's new tab has no "back to a closed tab"), using CDP Page.resetNavigationHistory.
#[cfg(windows)]
pub(crate) fn install_history_reset_handler(state: &Rc<RefCell<Shell>>, view: &WebView, tab_id: u32) {
    use webview2_com::CallDevToolsProtocolMethodCompletedHandler;
    use webview2_com::NavigationCompletedEventHandler;
    use wry::WebViewExtWindows;
    let core = view.webview();
    let reveal_state = Rc::clone(state);
    let callback_state = Rc::clone(state);
    let handler = NavigationCompletedEventHandler::create(Box::new(move |sender, _args| {
        // Restored tab history: replay intermediate pages one by one; finish and show after the
        // last one completes.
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
        // Pooled tabs: show only after the new page finishes loading (stay hidden during load,
        // avoiding old tab content).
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

/// Navigate all placeholder tabs once the address is ready, and record the address for "new tab" reuse.
/// Background tabs save memory (approach B): inactive tabs suspend after 120s idle, resume
/// immediately on switch back.
///
/// Why not destroy and recreate: that loses scroll position and input contents and waits for a
/// full reload;
/// `TrySuspend` is the official WebView2 route, and renderer memory is largely reclaimed after suspend.
pub(crate) fn apply_suspend_policy(state: &Rc<RefCell<Shell>>) {
    const IDLE_BEFORE_SUSPEND_MS: u64 = 120_000;

    // Do not suspend background tabs while minimized: resuming a batch of WebViews together on
    // restore can stall the compositor.
    let minimized = state.borrow().window.is_minimized();
    if minimized {
        return;
    }

    let shell = state.borrow();
    let now = now_ms();
    let active = shell.active;
    for (_index, tab) in shell.tabs.iter().enumerate() {
        // `active` is a tab id, not an index — compare by id here.
        if tab.id == active {
            // The foreground tab must stay running: if the suspend flag is still set (including
            // when an async suspend just finished), resume immediately.
            if tab.suspended.load(std::sync::atomic::Ordering::SeqCst) {
                resume_tab(tab);
            }
            continue;
        }
        // **DSH tabs are not suspended**: they hold a WebSocket, which drops on suspend, and
        // switching back becomes
        // "reconnect" (user-reported). Other sites have no long connections, so suspending them
        // is safe.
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

/// Wake the tab when switching to it.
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
    // Navigate only **placeholder** tabs: the user may have opened other sites before startup
    // is ready,
    // and an indiscriminate load_url would drag those tabs back to dsh web too (measured).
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
        // Without --url the first tab starts empty and is the DSH main tab: set the home flag.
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

/// 启动/重启遮罩模板：同主题底色 + 淡入 + 旋转指示器，旧页签/新壳占位页共用同一视觉，
/// 避免关闭 dsh web 过程中的白闪、报错页或卡住的静态文字。
const OVERLAY_TEMPLATE: &str = r#"(function(){
  var id='__ID__';
  var old=document.getElementById(id); if(old) old.remove();
  var oldStyle=document.getElementById(id+'-style'); if(oldStyle) oldStyle.remove();
  var style=document.createElement('style');
  style.id=id+'-style';
  style.textContent='#'+id+'{position:fixed;inset:0;z-index:2147483647;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:14px;background:__BG__;color:__FG__;font:13px system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif;opacity:0;animation:dsh-veil-fade .18s ease-out forwards;pointer-events:all}#'+id+' .dsh-veil-spin{width:22px;height:22px;border-radius:50%;border:2px solid __DIM__;border-top-color:__FG__;animation:dsh-veil-spin .75s linear infinite}@keyframes dsh-veil-fade{to{opacity:1}}@keyframes dsh-veil-spin{to{transform:rotate(360deg)}}';
  (document.head||document.documentElement).appendChild(style);
  var d=document.createElement('div'); d.id=id;
  d.innerHTML='<div class="dsh-veil-spin"></div><div>__TEXT__</div>';
  document.documentElement.appendChild(d);
})();"#;

fn theme_veil_colors() -> (String, String, String) {
    let dark = theme_mode() == "dark";
    let bg = sanitize_css_color(&theme_bar()).unwrap_or_else(|| {
        if dark {
            "#16181d".to_string()
        } else {
            "#ffffff".to_string()
        }
    });
    let fg = if dark { "#eceff4" } else { "#2b3445" }.to_string();
    let dim = if dark {
        "rgba(255,255,255,.18)"
    } else {
        "rgba(38,49,72,.16)"
    }
    .to_string();
    (bg, fg, dim)
}

fn overlay_script(id: &str, text: &str) -> String {
    let (bg, fg, dim) = theme_veil_colors();
    OVERLAY_TEMPLATE
        .replace("__ID__", id)
        .replace("__BG__", &bg)
        .replace("__FG__", &fg)
        .replace("__DIM__", &dim)
        .replace("__TEXT__", text)
}

/// 重启 dsh web 时盖在旧页签上的遮罩（后台结束进程期间，窗口仍可流畅动画）。
pub(crate) fn restart_veil_script() -> String {
    overlay_script("dsh-restart-veil", "正在重启 dsh web…")
}

/// Loading placeholder page: the window is up, but dsh web is still preparing.
pub(crate) fn show_placeholder(view: &WebView) {
    let (bg, _fg, _dim) = theme_veil_colors();
    let script = format!(
        "document.documentElement.style.background='{bg}';document.body.style.margin='0';document.body.innerHTML='';{}",
        overlay_script("dsh-start-veil", "正在启动 dsh web…")
    );
    let _ = view.evaluate_script(&script);
}

/// Create a tab WebView. open_tab and "rebuild discarded tab" share the same build chain.
pub(crate) fn build_tab_view(
    state: &Rc<RefCell<Shell>>,
    id: u32,
    url: &str,
    bounds: Rect,
) -> Result<WebView, Box<dyn std::error::Error>> {
    let window = Arc::clone(&state.borrow().window);
    // Every tab needs its own IPC handler: if only the title bar has one,
    // title/theme messages posted by tabs would have nowhere to go (measured: theme never synced).
    let ipc_state = Rc::clone(state);
    let nw_state = Rc::clone(state);
    // New-window requests (target=_blank / window.open): refuse native windows and turn them
    // into tabs in the shell.
    let is_placeholder = url.is_empty();
    // The new tab's first frame is transparent: before the page paints it shows **the tab
    // underneath** (looks like "dsh web already showing").
    // Give it an opaque theme background so the transition is solid color instead of someone
    // else's page.
      // First-frame background uses the current (or last persisted) theme background:
      // refresh/new tab do not flash white/black.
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
        // In release, wry disables devtools by default (SetAreDevToolsEnabled(false));
        // the "Developer Tools"
        // menu item and F12 depend on it, so enable it explicitly.
        .with_devtools(true)
        // Placeholder page: show a hint while the address is unresolved, avoiding a blank screen.
        .with_url(if is_placeholder { "about:blank" } else { url })
    .with_navigation_handler({
        let nav_state = Rc::clone(state);
        move |target: String| {
            log(&format!("导航：{}", redact_url(&target)));
            // After in-page navigation (including location assignments by window.open
            // descendants), sync the tab URL:
            // session restore and downloads-page detection depend on accurate tab.url.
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
        // Every tab in the shell must be created by the shell itself (one WebView): a script
        // window.open('', '_blank')
        // placeholder cannot hand back a proxy blank window. So follow the browser semantics of
        // "blocked popup becomes a tab":
        // - about:blank / empty-target placeholder popups: do not create a tab, deny directly
        //   (the page gets no window and falls back to
        //   window.open(real address), so in the end only one real tab appears, no extra blank
        //   ghost tab);
        // - popups with a real target (window.open(url) / target=_blank): the shell opens them as
        //   a tab.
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
        // Title follows the page, not hardcoded: that is how normal browser tabs work too.
        // The page's own `<script>` may not run in WebView2, so use host-injected initialization
        // scripts:
        // watch `<title>` to report the tab name, watch theme attributes to report light/dark.
        .with_initialization_script(&format!(
            r#"(function () {{
  const post = (text) => {{ try {{ window.ipc.postMessage(text); }} catch (e) {{}} }};
  // Self-check: report in as soon as the script runs, to tell whether injection worked (no DOM
  // dependency).
  post('hello:'.concat('{id}'));
        // Chrome-style history navigation: Alt+←/→ and mouse side buttons (wry disables
        // WebView2's built-in accelerators, so hook them ourselves).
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

  // DSH writes the theme in three places: body[data-ds-dark-theme] is the light/dark flag
  // itself,
  // html[data-ds-theme-source] is light/dark/system, meta[theme-color] is the actual background.
  //
  // **Only report in DSH pages**: external sites (GitHub etc.) also have meta[theme-color];
  // letting them participate instantly repaints the title bar another color (black/white flash).
  // Detection: same origin as this page means DSH.
  const readTheme = () => {{
    const source = document.documentElement.getAttribute('data-ds-theme-source');
    const bodyDark = !!(document.body && document.body.hasAttribute('data-ds-dark-theme'));
    const meta = document.querySelector('meta[name="theme-color"]');
    const color = meta ? (meta.getAttribute('content') || '') : '';
    // Only pages with DSH theme markers report (external sites have no data-ds-dark-theme,
    // but may have meta[theme-color], so require at least one DSH feature).
    // To decide "is this dsh web", look only at **the page's own markers**, not the port:
    //   1) html[data-ds-theme-source]: DSH's theme bootstrap script writes it before
    //      DOMContentLoaded
    //      (explained in source apps/desktop/src/preload-theme.ts); present in both light and
    //      dark;
    //   2) body[data-ds-dark-theme]: present in dark mode;
    //   3) window.__ModuleLoader__: DSH client module loader, present on any dsh web page.
    // Any one of the three means dsh web — dsh web on port 3082 matches too; GitHub does not.
    const isDsh = !!(
      source !== null ||
      bodyDark ||
      (typeof window.__ModuleLoader__ === 'object' && window.__ModuleLoader__ !== null)
    );
    // **Content-level detection**: only real dsh web has these markers (dsh web on 3082 too,
    // while 3080 has none if it is something else). Report the result to Rust for
    // residency/suspend policy.
    if (window.__dshReported !== isDsh) {{
      window.__dshReported = isDsh;
      post('dsh:{id}:' + (isDsh ? '1' : '0'));
    }}
    // 主题引导尚未落下（只有 ModuleLoader / body 还没就绪）或 theme-color 还没出现时，
    // 先不上报：此时多半是占位页/加载中页面，误判为浅色会造成“先白后灰”。
    if (!isDsh || (source === null && !bodyDark) || !color) return;
    const dark = bodyDark
      || source === 'dark'
      || (source === 'system' && window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
    post('theme:{id}:' + (dark ? 'dark' : 'light') + ':' + color);
  }};
  // Lets Rust request a theme report immediately after switching tabs (without waiting for
  // 1.2s polling).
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
  // Browser-style zoom: Ctrl+wheel / Ctrl+= / Ctrl+- / Ctrl+0; Rust records the zoom ratio and
  // refreshes the title bar percentage.
  // Use window capture phase: the DSH page's own keydown/wheel handlers may stopPropagation,
  // blocking bubble-phase listeners (Ctrl+± occasionally does not work).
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
  // F12 opens DevTools (captured first in capture phase, works even inside input fields).
  document.addEventListener('keydown', (e) => {{
    if (e.key !== 'F12') return;
    e.preventDefault();
    e.stopPropagation();
    post('devtools:{id}');
  }}, true);
  // Chrome-style shortcuts: Ctrl+T new tab / Ctrl+W close current tab / Ctrl+Tab (Shift
  // reverses) switch tabs.
  document.addEventListener('keydown', (e) => {{
    if (!e.ctrlKey || e.altKey || e.metaKey) return;
    const k = e.key;
    if (!e.shiftKey && (k === 't' || k === 'T')) {{ e.preventDefault(); post('new'); }}
    else if (!e.shiftKey && (k === 'w' || k === 'W')) {{ e.preventDefault(); post('closetab:{id}'); }}
    else if (k === 'Tab') {{ e.preventDefault(); post(e.shiftKey ? 'tab-prev' : 'tab-next'); }}
  }}, true);

  // window.ipc may not be attached yet when the initialization script runs; retry a few times
  // in the first 10 seconds (idempotent, the server only takes the last value).
  let tries = 0;
  const retry = setInterval(() => {{
    if (++tries > 5) {{ clearInterval(retry); return; }}
    sendTitle(); readTheme();
  }}, 2000);
}})();"#
        ))
        // Edge-resize probe: re-injected on every navigation (evaluate_script before navigation
        // would be lost).
        .with_initialization_script("window.__dshEdgeKind = 'tab';")
        .with_initialization_script(EDGE_JS)
        .build_as_child(window.as_ref())?;
      log(&format!("WebView 创建完成：id={id}"));
      drop(_create_guard);
      flush_deferred_commands(state);
      flush_pending_relayout(state);
    // Downloads: save dialog + progress events (registered separately per tab, attached to
    // this WebView).
    install_download_handler(state, &view);
    install_process_failed_handler(state, &view, Some(id));
    install_history_reset_handler(state, &view, id);
    Ok(view)
}
