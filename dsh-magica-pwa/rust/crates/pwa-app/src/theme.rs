// //! 主题：状态、持久化、探测与标题栏/窗口应用。
// 本文件由 main.rs 拆分而来（纯搬移）；共享类型/常量/静态状态仍在 crate 根。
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

/// 标题栏当前底色（`--bar` 的实际值，默认深色 #16181d / 浅色 #ffffff）；
/// 「我的下载」页背景要与标题栏一致，所以通过 `/downloads.json` 的 `barBg` 提供给页面。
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

/// 主题持久化：重启时标题栏/占位页/新标签首帧直接用上次的明暗与底色，避免白一下黑一下。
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

/// 解析 #rgb / #rrggbb / rgb(r, g, b) 成 wry 要的 RGBA（解析不了返回 None）。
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

/// 当前允许决定标题栏/窗口主题的页签：活动页是 DSH 就用它，否则回退 home 页签
/// （外部站点如 GitHub 没有 DSH 主题标记，不能让它控制标题栏）。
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
    // 回调必须 Send（wry 在 webview 线程上执行），所以不能把 Rc 带进去：
    // 用 channel 把结果送回来，由主线程处理。
    let tx = tx.clone();
    let shell = state.borrow();
    // 主题探测对象：当前标签是 DSH 页面就跟随它，否则回退到 home 标签。
    // 外部站点（如 GitHub）没有 DSH 的主题标记，跟着它会把标题栏带成深色。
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
        // 带上探测对象：结果里的 title 只能写回这个标签，不能写回"当前激活标签"。
        let _ = tx.send((probe_id, result));
    });
}

/// 处理探针结果：更新标签名与主题（只在真的变了时才动）。
pub(crate) fn handle_theme_probe(state: &Rc<RefCell<Shell>>, probe_id: u32, result: &str) {
    // 切换页签后旧页签的异步探测可能才回来；只有当前主题所属页签的结果能生效。
    {
        let shell = state.borrow();
        if theme_owner_id(&shell) != Some(probe_id) {
            return;
        }
    }
    let text = result.trim_matches('"').replace("\\\"", "\"");
    let dark = text.contains("\"dark\":true");
    let color = extract_field(&text, "color");
    // 标题**不在这里处理**：页签名只由网页自己上报的 `title:` IPC 决定，
    // 和正常浏览器一致；这里只负责明暗与底色。
    apply_theme(state, if dark { "dark" } else { "light" }, &color);
}

/// 从 `{"k":"v"}` 里粗取一个字符串字段（只为避免引 JSON 依赖）。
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

/// 把 DSH 的明暗同步到标题栏与窗口边框。
pub(crate) fn apply_theme(state: &Rc<RefCell<Shell>>, mode: &str, color: &str) {
    // 轮询每 1.2 秒一次：没变就直接返回（否则日志和 IPC 都会被刷屏）。
    {
        // 边缘缩放探针：页面比父窗口更能拿到真实鼠标事件。

        let mut shell = state.borrow_mut();
        let key = format!("{mode}|{color}");
        if shell.applied_theme.as_deref() == Some(key.as_str()) {
            return;
        }
        shell.applied_theme = Some(key);
    }
    let mode_norm = if mode == "light" { "light" } else { "dark" };
    // 标题栏底色：页面报告的 meta theme-color；没给就按模式用默认值（与 chrome.html 的 --bar 一致）。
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
      // WebView2 的默认背景色跟主题走：页面重载/未绘制前露出的是主题底色而不是白色。
      #[cfg(windows)]
      {
          let rgba = theme_rgba();
        // 标题栏 WebView 是透明的（菜单/tooltip 增高时下方要透出页面），不能设不透明底色；
        // 只给标签页（整屏显示内容）设主题底色，避免加载前白闪。
          for tab in &shell.tabs {
              if let Some(view) = tab.view.as_ref() {
                  let _ = view.set_background_color(rgba);
              }
          }
      }
    if let Some(chrome) = shell.chrome.as_ref() {
        // 颜色必须转义成 JS 字符串字面量；拿不到就只切模式（CSS 变量兜底）。
        let _ = chrome.evaluate_script(&format!(
            "window.__setTheme && window.__setTheme('{mode}', '{safe_color}')"
        ));
    }
    // 「我的下载」页签也要马上跟着换肤（轮询 `/downloads.json` 也能兜底，但切换应有即时反馈）。
    for tab in &shell.tabs {
        if tab.url.starts_with(&shell_origin()) && tab.url.contains("/downloads") {
            tab.eval(&format!(
                "window.__theme && window.__theme('{mode_norm}', '{bar_bg}')"
            ));
        }
    }
    native_frame::set_dark(&shell.window, mode == "dark");
    // 兜底：不依赖标题栏页面自己的脚本，直接改根元素上的 data-theme。
    // 页面脚本损坏时 __setTheme 不会执行，只靠它切换会让标题栏一直停在深色。
    if let Some(chrome) = shell.chrome.as_ref() {
        let script = format!(
            "document.documentElement.dataset.theme = \"{mode}\"; document.documentElement.style.colorScheme = \"{mode}\";"
        );
        let _ = chrome.evaluate_script(&script);
    }
    // 客户区外围那圈由背景刷填充，颜色必须跟着主题，否则浅色下会露黑边（这不是边框，是窗口底色）。
    native_frame::set_background(&shell.window, &bar_bg);
}
