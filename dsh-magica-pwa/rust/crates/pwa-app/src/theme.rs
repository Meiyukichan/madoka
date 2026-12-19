// //! Theme: state, persistence, probing, and applying to the title bar/window.
// This file was split out of main.rs (pure move); shared types/constants/static state remain at the crate root.
use crate::*;

pub(crate) fn theme_mode() -> String {
    THEME_MODE
        .get_or_init(|| Mutex::new("dark".to_string()))
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .clone()
}

pub(crate) fn set_theme_mode(mode: &str) {
    let store = THEME_MODE.get_or_init(|| Mutex::new("dark".to_string()));
    let mut guard = store.lock().unwrap_or_else(|error| error.into_inner());
    if guard.as_str() != mode {
        *guard = mode.to_string();
    }
}

/// Current title bar background color (actual value of `--bar`, default dark #16181d /
/// light #ffffff).
/// The "My Downloads" page background must match the title bar, so it is exposed to the page
/// via `barBg` in `/downloads.json`.
pub(crate) fn theme_bar() -> String {
    THEME_BAR
        .get_or_init(|| Mutex::new("#16181d".to_string()))
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .clone()
}

pub(crate) fn set_theme_bar(color: &str) {
    let store = THEME_BAR.get_or_init(|| Mutex::new("#16181d".to_string()));
    let mut guard = store.lock().unwrap_or_else(|error| error.into_inner());
    if guard.as_str() != color {
        *guard = color.to_string();
    }
}

/// Theme persistence: on restart the title bar/placeholder page/new-tab first frame use the
/// previous light/dark mode and background color, avoiding white/black flashes.
pub(crate) fn theme_file() -> PathBuf {
    config_dir().join("theme.json")
}

pub(crate) fn sanitize_css_color(color: &str) -> Option<String> {
    let cleaned: String = color
        .trim()
        .chars()
        .filter(|c| {
            c.is_ascii_alphanumeric()
                || *c == '#'
                || *c == '('
                || *c == ')'
                || *c == ','
                || *c == ' '
                || *c == '.'
                || *c == '%'
        })
        .collect();
    let cleaned = cleaned.trim().to_string();
    if cleaned.is_empty() || cleaned.len() > 40 {
        None
    } else {
        Some(cleaned)
    }
}

pub(crate) fn load_persisted_theme() {
    let Ok(text) = std::fs::read_to_string(theme_file()) else {
        return;
    };
    let mode = json_field(&text, "mode").unwrap_or_default();
    if mode == "light" || mode == "dark" {
        let store = THEME_MODE.get_or_init(|| Mutex::new("dark".to_string()));
        *store.lock().unwrap_or_else(|error| error.into_inner()) = mode;
    }
    if let Some(bar) = json_field(&text, "bar").and_then(|bar| sanitize_css_color(&bar)) {
        set_theme_bar(&bar);
    }
}

pub(crate) fn persist_theme() {
    let payload = format!(
        "{{\"mode\":{},\"bar\":{}}}\n",
        json_string(&theme_mode()),
        json_string(&theme_bar())
    );
    let path = theme_file();
    let tmp = path.with_extension("json.tmp");
    if std::fs::write(&tmp, payload).is_ok() {
        let _ = std::fs::rename(&tmp, &path);
    }
}

/// Parse #rgb / #rrggbb / rgb(r, g, b) into RGBA for wry (returns None if unparseable).
pub(crate) fn parse_css_color(text: &str) -> Option<(u8, u8, u8)> {
    let text = text.trim();
    if let Some(hex) = text.strip_prefix('#') {
        if hex.len() == 6 {
            let r = u8::from_str_radix(&hex[0..2], 16).ok()?;
            let g = u8::from_str_radix(&hex[2..4], 16).ok()?;
            let b = u8::from_str_radix(&hex[4..6], 16).ok()?;
            return Some((r, g, b));
        }
        if hex.len() == 3 {
            let r = u8::from_str_radix(&hex[0..1], 16).ok()? * 17;
            let g = u8::from_str_radix(&hex[1..2], 16).ok()? * 17;
            let b = u8::from_str_radix(&hex[2..3], 16).ok()? * 17;
            return Some((r, g, b));
        }
        return None;
    }
    let inner = text.strip_prefix("rgb(")?.strip_suffix(')')?.trim();
    let parts: Vec<&str> = inner.split(',').map(|part| part.trim()).collect();
    if parts.len() < 3 {
        return None;
    }
    Some((
        parts[0].parse::<f32>().ok()?.round().clamp(0.0, 255.0) as u8,
        parts[1].parse::<f32>().ok()?.round().clamp(0.0, 255.0) as u8,
        parts[2].parse::<f32>().ok()?.round().clamp(0.0, 255.0) as u8,
    ))
}

pub(crate) fn theme_rgba() -> (u8, u8, u8, u8) {
    let dark = theme_mode() == "dark";
    let (r, g, b) = parse_css_color(&theme_bar())
        .unwrap_or(if dark { (22, 24, 29) } else { (255, 255, 255) });
    (r, g, b, 255)
}

/// The tab currently allowed to decide the title bar/window theme: use the active tab if
/// it is DSH, otherwise fall back to the home tab
/// (external sites such as GitHub have no DSH theme marker and must not control the title bar).
pub(crate) fn theme_owner_id(shell: &Shell) -> Option<u32> {
    match shell.tabs.iter().find(|tab| tab.id == shell.active) {
        Some(tab) if tab.is_dsh => Some(tab.id),
        _ => shell
            .tabs
            .iter()
            .find(|tab| tab.home)
            .map(|tab| tab.id)
            .or_else(|| shell.tabs.iter().find(|tab| tab.id == shell.active).map(|tab| tab.id)),
    }
}

pub(crate) fn poll_theme(state: &Rc<RefCell<Shell>>, tx: &std::sync::mpsc::Sender<(u32, String)>) {
    // The callback must be Send (wry runs it on the webview thread), so we cannot capture
    // Rc: send the result back over a channel and let the main thread handle it.
    let tx = tx.clone();
    let shell = state.borrow();
    // Theme probe target: follow the current tab if it is a DSH page, otherwise fall back
    // to the home tab.
    // External sites (e.g. GitHub) have no DSH theme marker; following one would turn the
    // title bar dark.
    let Some(probe_id) = theme_owner_id(&shell) else {
        return;
    };
    let Some(tab) = shell.tabs.iter().find(|tab| tab.id == probe_id) else {
        return;
    };
    let Some(view) = tab.view.as_ref() else {
        return;
    };
    let _ = view.evaluate_script_with_callback(THEME_PROBE, move |result| {
        // Include the probe target: the title in the result may only be written back to
        // this tab, not to the "currently active tab".
        let _ = tx.send((probe_id, result));
    });
}

/// Handle a probe result: update the tab title and theme (only act when something actually changed).
pub(crate) fn handle_theme_probe(state: &Rc<RefCell<Shell>>, probe_id: u32, result: &str) {
    // After switching tabs, an async probe from the old tab may arrive late; only the
    // result from the tab that currently owns the theme may take effect.
    {
        let shell = state.borrow();
        if theme_owner_id(&shell) != Some(probe_id) {
            return;
        }
    }
    let text = result.trim_matches('"').replace("\\\"", "\"");
    // 占位页/加载中页面还没有 DSH 主题标记或 theme-color：返回未知，保持当前持久化主题。
    if !text.contains("\"dsh\":true") {
        return;
    }
    let dark = text.contains("\"dark\":true");
    let color = extract_field(&text, "color");
    if color.is_empty() {
        return;
    }
    // The title is **not** handled here: tab names are decided solely by the page's own
    // `title:` IPC, as in a normal browser; this only handles light/dark and the background color.
    apply_theme(state, if dark { "dark" } else { "light" }, &color);
}

/// Roughly extract a string field from `{"k":"v"}` (only to avoid a JSON dependency).
pub(crate) fn extract_field(json: &str, key: &str) -> String {
    let needle = format!("\"{key}\":\"");
    match json.find(&needle) {
        Some(at) => {
            let rest = &json[at + needle.len()..];
            match rest.find('"') {
                Some(end) => rest[..end].to_string(),
                None => String::new(),
            }
        }
        None => String::new(),
    }
}

/// Sync DSH light/dark mode to the title bar and window border.
pub(crate) fn apply_theme(state: &Rc<RefCell<Shell>>, mode: &str, color: &str) {
    // Polls every 1.2 seconds: return immediately if unchanged (otherwise logs and IPC get spammed).
    {
        // Edge-resize probe: the page can see real mouse events better than the parent window.

        let mut shell = state.borrow_mut();
        let key = format!("{mode}|{color}");
        if shell.applied_theme.as_deref() == Some(key.as_str()) {
            return;
        }
        shell.applied_theme = Some(key);
    }
    let mode_norm = if mode == "light" { "light" } else { "dark" };
    // Title bar background: the meta theme-color reported by the page; if absent, use the
    // default for the mode (matches `--bar` in chrome.html).
    let safe_color: String = color
        .chars()
        .filter(|c| {
            c.is_ascii_alphanumeric()
                || *c == '#'
                || *c == '('
                || *c == ')'
                || *c == ','
                || *c == ' '
                || *c == '.'
                || *c == '%'
        })
        .collect();
    let bar_bg = if safe_color.is_empty() {
        if mode_norm == "dark" {
            "#16181d".to_string()
        } else {
            "#ffffff".to_string()
        }
    } else {
        safe_color.clone()
    };
    set_theme_mode(mode_norm);
    set_theme_bar(&bar_bg);
      persist_theme();
    log(&format!("主题同步：{mode} {color}"));
    let shell = state.borrow();
      // WebView2's default background follows the theme: before a page reloads or paints,
      // the theme background shows instead of white.
      #[cfg(windows)]
      {
          let rgba = theme_rgba();
        // The title bar WebView is transparent (the page must show through when a menu/tooltip
        // grows it), so it must not get an opaque background; set the theme background only on
        // tabs (full-screen content) to avoid a white flash before load.
          for tab in &shell.tabs {
              if let Some(view) = tab.view.as_ref() {
                  let _ = view.set_background_color(rgba);
              }
          }
      }
    if let Some(chrome) = shell.chrome.as_ref() {
        // The color must be escaped as a JS string literal; if unavailable, switch only the
        // mode (CSS variables as fallback).
        let _ = chrome.evaluate_script(&format!(
            "window.__setTheme && window.__setTheme('{mode}', '{safe_color}')"
        ));
    }
    // The "My Downloads" tab must also switch immediately (polling `/downloads.json` is a
    // fallback, but switching should give instant feedback).
    for tab in &shell.tabs {
        if tab.url.starts_with(&shell_origin()) && tab.url.contains("/downloads") {
            tab.eval(&format!(
                "window.__theme && window.__theme('{mode_norm}', '{bar_bg}')"
            ));
        }
    }
    native_frame::set_dark(&shell.window, mode == "dark");
    // Fallback: do not rely on the title bar page's own script; set data-theme on the root
    // element directly.
    // If the page script is broken, __setTheme does not run, and relying on it would leave
    // the title bar stuck in dark mode.
    if let Some(chrome) = shell.chrome.as_ref() {
        let script = format!(
            "document.documentElement.dataset.theme = \"{mode}\"; document.documentElement.style.colorScheme = \"{mode}\";"
        );
        let _ = chrome.evaluate_script(&script);
    }
    // The ring around the client area is filled by the background brush and must follow the
    // theme; otherwise light mode shows a dark edge (this is the window background, not a border).
    native_frame::set_background(&shell.window, &bar_bg);
}
