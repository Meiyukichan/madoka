#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
// Win32 FFI 集中在这几个 unsafe fn 里；Rust 2024 的 unsafe_op_in_unsafe_fn lint 要求每个调用
// 再包一层 unsafe 块，这里统一豁免（unsafe 边界已在函数签名上）。
#![allow(unsafe_op_in_unsafe_fn)]

//! DSH 桌面壳（Rust）。
//!
//! 结构就是浏览器自己的结构，只是把「内容」换成 dsh web：
//!
//! ```text
//! 窗口（无边框）
//! ├─ chrome   WebView：38px 高的标题栏（鲸鱼 / 标签 / ⋯ / 窗口按钮），内联 HTML
//! └─ tab×N    WebView：每个标签一个独立 WebView，直接加载 http://127.0.0.1:3080
//! ```
//!
//! 为什么每个标签一个 WebView，而不是一个页面套 iframe：iframe 是**嵌套浏览上下文**，
//! 焦点、剪贴板、快捷键、`SameSite` cookie 都要为「父页面不是它自己」付出代价（老壳就是
//! 为了 cookie 才在 3084 起一个同 site 的父页）。每标签一个 WebView 之后，每个页面都是
//! 顶层文档，cookie 天然成立，也不需要那个静态服务。
//!
//! 壳只做两件额外的事：启动 `dsh web`（拿 `?token=` 换一次会话 cookie），以及画那条标题栏。

use std::cell::RefCell;
use std::io::BufRead;
use std::net::{Ipv4Addr, SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::rc::Rc;
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use tao::dpi::{LogicalPosition, LogicalSize, PhysicalPosition, PhysicalSize};
use tao::event::{Event, WindowEvent};
use tao::event_loop::{ControlFlow, EventLoopBuilder};
use tao::platform::windows::EventLoopBuilderExtWindows;
mod native_frame;
mod suspend;

use tao::window::{Window, WindowBuilder};
use wry::dpi::{Position, Size};
use wry::{Rect, WebView, WebViewBuilder};

/// `dsh web` 的端口：正式环境直接用 3080。
const DSH_PORT: u16 = 3080;
/// 壳自己的页面端口：只发标题栏那张 HTML 和图标，不转发任何数据。
///
/// 为什么不用 `with_html`：WebView2 把 `NavigateToString` 的文档当无来源文档，页面里的内联
/// 脚本在这个环境下不执行（同一份 HTML 在 Chromium 里正常）。走一次 loopback HTTP 就正常。
const SHELL_PORT: u16 = 3084;
/// 标题栏高度（逻辑像素）的默认值。
const BAR_HEIGHT: f64 = 32.0;
/// 启动时从 `~/.dsh/storages/dsh-pwa/settings.json` 读到的配置（缺省用默认值）。
struct Settings {
    bar_height: f64,
    /// `dsh web` 的端口（默认 3080）；也接受 launchCommand 里的 --port。
    port: u16,
    /// 自定义 logo（浅色/深色主题各一张）的绝对路径；都没有 = 用内置鲸鱼 SVG。
    logo_light: Option<String>,
    logo_dark: Option<String>,
    /// 拉起 dsh web 的命令（默认 `dsh web --port 3080 --no-open`）。
    launch_command: Option<String>,
}

fn settings() -> &'static Settings {
    static VALUE: std::sync::OnceLock<Settings> = std::sync::OnceLock::new();
    VALUE.get_or_init(load_settings)
}

fn settings_path() -> Option<std::path::PathBuf> {
    let home = std::env::var("USERPROFILE").ok()?;
    Some(
        std::path::PathBuf::from(home)
            .join(".dsh")
            .join("storages")
            .join("dsh-pwa")
            .join("settings.json"),
    )
}

/// 在 JSON 文本里找到 `"key":` 后面的值起始位置（键名大小写不敏感）。
fn json_value_start(text: &str, keys: &[&str]) -> Option<usize> {
    let lower = text.to_ascii_lowercase();
    for key in keys {
        let needle = format!("\"{}\"", key.to_ascii_lowercase());
        let mut from = 0;
        while let Some(pos) = lower[from..].find(&needle) {
            let after = from + pos + needle.len();
            let trimmed = text[after..].trim_start();
            if let Some(after_colon) = trimmed.strip_prefix(':') {
                let value = after_colon.trim_start();
                return Some(text.len() - value.len());
            }
            from = after;
        }
    }
    None
}

fn json_number(text: &str, keys: &[&str]) -> Option<f64> {
    let at = json_value_start(text, keys)?;
    let rest = &text[at..];
    let end = rest
        .find(|c: char| !(c.is_ascii_digit() || c == '.' || c == '-'))
        .unwrap_or(rest.len());
    rest[..end].parse::<f64>().ok()
}

fn json_text(text: &str, keys: &[&str]) -> Option<String> {
    let at = json_value_start(text, keys)?;
    let rest = text[at..].strip_prefix('"')?;
    let mut out = String::new();
    let mut chars = rest.chars();
    while let Some(c) = chars.next() {
        match c {
            '"' => return Some(out),
            '\\' => match chars.next() {
                Some('n') => out.push('\n'),
                Some('t') => out.push('\t'),
                Some('r') => out.push('\r'),
                Some(other) => out.push(other),
                None => break,
            },
            other => out.push(other),
        }
    }
    None
}

/// 取 `"key": { ... }` 的对象文本（含花括号）。
fn json_object<'a>(text: &'a str, keys: &[&str]) -> Option<&'a str> {
    let at = json_value_start(text, keys)?;
    let src = &text[at..];
    if !src.starts_with('{') {
        return None;
    }
    let mut depth = 0i32;
    let mut in_string = false;
    let mut escaped = false;
    for (i, c) in src.char_indices() {
        if in_string {
            if escaped {
                escaped = false;
            } else if c == '\\' {
                escaped = true;
            } else if c == '"' {
                in_string = false;
            }
            continue;
        }
        match c {
            '"' => in_string = true,
            '{' => depth += 1,
            '}' => {
                depth -= 1;
                if depth == 0 {
                    return Some(&src[..i + 1]);
                }
            }
            _ => {}
        }
    }
    None
}

fn load_settings() -> Settings {
    let mut settings = Settings {
        bar_height: BAR_HEIGHT,
        port: DSH_PORT,
        logo_light: None,
        logo_dark: None,
        launch_command: None,
    };
    let Some(path) = settings_path() else {
        return settings;
    };
    let Ok(text) = std::fs::read_to_string(&path) else {
        return settings;
    };
    if let Some(v) = json_number(&text, &["port", "dshPort", "dsh_port"]) {
        if (1.0..=65535.0).contains(&v) {
            settings.port = v as u16;
        } else {
            log(&format!("端口 {v} 无效，用默认 {DSH_PORT}"));
        }
    }
    if let Some(v) = json_number(&text, &["barHeight", "bar_height"]) {
        if (22.0..=64.0).contains(&v) {
            settings.bar_height = v;
        } else {
            log(&format!("标题栏高度 {v} 超出范围 [22, 64]，用默认 {BAR_HEIGHT}"));
        }
    }
    // logo：字符串 = 深浅共用一张；对象 { "light": ..., "dark": ... } = 按主题分别取。
    if let Some(obj) = json_object(&text, &["logo"]) {
        let clean = |v: Option<String>| {
            v.map(|s| s.trim().to_string()).filter(|s| !s.is_empty())
        };
        settings.logo_light = clean(json_text(obj, &["light"]));
        settings.logo_dark = clean(json_text(obj, &["dark"]));
    } else if let Some(single) = json_text(&text, &["logo"])
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
    {
        settings.logo_light = Some(single.clone());
        settings.logo_dark = Some(single);
    }
    settings.launch_command =
        json_text(&text, &["launchCommand", "launch_command", "command", "startupCommand"])
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
    // 端口：settings 里的 port / dshPort；没写就从 launchCommand 的 --port 取。
    if json_value_start(&text, &["port", "dshPort", "dsh_port"]).is_none() {
        if let Some(cmd) = &settings.launch_command {
            if let Some(pos) = cmd.find("--port") {
                let rest = cmd[pos + 6..].trim_start();
                let end = rest
                    .find(|c: char| !c.is_ascii_digit())
                    .unwrap_or(rest.len());
                if let Ok(v) = rest[..end].parse::<u16>() {
                    if v > 0 {
                        settings.port = v;
                    }
                }
            }
        }
    }
    log(&format!(
        "配置：{}（barHeight={} port={} logoLight={:?} logoDark={:?} launchCommand={:?}）",
        path.display(),
        settings.bar_height,
        settings.port,
        settings.logo_light,
        settings.logo_dark,
        settings.launch_command
    ));
    settings
}

fn bar_height() -> f64 {
    settings().bar_height
}

/// dsh web 端口（可配置，默认 3080）。
fn dsh_port() -> u16 {
    settings().port
}
/// 标题栏 WebView 比 `#bar` 多出来的余量（逻辑像素）。
///
/// 高 DPI 下 WebView 的 CSS 视口会比设定的逻辑高度短几像素，裁掉的正好是标题栏
/// 最下面的 4px 呼吸区和 1px 分隔线。多给 4px，WebView 下部是透明的，页面照常透出。
const CHROME_SLACK: f64 = 4.0;
/// 本进程是不是被「重启 dsh web」拉起来的（用来跳过对刚被我们杀掉的旧地址的验证）。
static RESTARTED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
/// 等 `dsh web` 打印「带 token 的地址」的上限。窗口早就画出来了，等多久都不影响体验。
const TOKEN_WAIT: Duration = Duration::from_secs(180);

/// 把 SVG 变成可放进 CSS 的 data URI（百分号编码，不引入 base64 依赖）。
fn svg_data_uri(svg: &str) -> String {
    let mut out = String::with_capacity(svg.len() + 64);
    out.push_str("data:image/svg+xml;utf8,");
    for ch in svg.chars() {
        match ch {
            '<' => out.push_str("%3C"),
            '>' => out.push_str("%3E"),
            '#' => out.push_str("%23"),
            '"' => out.push_str("%22"),
            '%' => out.push_str("%25"),
            '\n' | '\r' => out.push(' '),
            _ => out.push(ch),
        }
    }
    out
}

/// 二进制文件 → data URI（百分号编码，不引入 base64 依赖）。
fn bytes_data_uri(mime: &str, bytes: &[u8]) -> String {
    let mut out = format!("data:{mime},");
    for &b in bytes {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.' | b'_' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

/// 读一张配置的 logo 图片 → data URI。读不到返回 None（该主题回退内置鲸鱼）。
fn read_logo_file(raw: &str) -> Option<String> {
    let raw = raw.trim();
    if raw.is_empty() {
        return None;
    }
    let path = std::path::PathBuf::from(raw);
    let bytes = match std::fs::read(&path) {
        Ok(bytes) => bytes,
        Err(error) => {
            log(&format!("logo 读取失败 {}：{error}", path.display()));
            return None;
        }
    };
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let mime = match ext.as_str() {
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "ico" => "image/x-icon",
        "bmp" => "image/bmp",
        _ => "image/png",
    };
    log(&format!(
        "使用配置的 logo：{}（{mime}，{} 字节）",
        path.display(),
        bytes.len()
    ));
    Some(bytes_data_uri(mime, &bytes))
}

/// 解析配置的 logo → (浅色主题 URI, 深色主题 URI, 是否自定义)。
/// 没配 → 两张都用内置鲸鱼 SVG（mask 模式）；只配一张 → 两个主题共用。
fn configured_logo_uris() -> (String, String, bool) {
    let builtin = svg_data_uri(WHALE_SVG);
    let light = settings().logo_light.as_deref().and_then(read_logo_file);
    let dark = settings().logo_dark.as_deref().and_then(read_logo_file);
    match (light, dark) {
        (None, None) => (builtin.clone(), builtin, false),
        (Some(l), None) => (l.clone(), l, true),
        (None, Some(d)) => (d.clone(), d, true),
        (Some(l), Some(d)) => (l, d, true),
    }
}

const CHROME_HTML: &str = include_str!("../../../assets/chrome.html");
const CHROME_JS: &str = include_str!("../../../assets/chrome.js");
const DOWNLOADS_HTML: &str = include_str!("../../../assets/downloads.html");
const WHALE_SVG: &str = include_str!("../../../icons/whale.svg");

/// 注入到每个标签页的边缘缩放探针。
///
/// 为什么要发到页面里：无边框窗口最外几像素既不属于 WebView、父窗口又收不到
/// `WM_NCHITTEST`（实测恒为 HTCLIENT），只有页面能可靠拿到真实鼠标事件。
/// 页面判断「贴着视口边缘按下」后发 `resize:<方向>`，由 Rust 调 tao 走系统缩放。
/// 饱和自测脚本：按顺序触发标题栏与菜单里的**每一个**按钮。
///
/// 为什么要用 DOM 而不是合成鼠标：合成坐标依赖窗口位置与像素对齐，很不稳；
/// `element.click()` 走的是同一套事件处理器，覆盖的是真正的业务路径。
/// 每步都通过 ipc 打点，最后由 shell.log 断言。
const SATURATE_JS: &str = r#"
(function () {
  var steps = [];
  function log(name, ok) { try { window.ipc.postMessage('log:[saturate] ' + name + ' ' + (ok ? 'ok' : 'FAIL')); } catch (e) {} }
  function q(sel) { return document.querySelector(sel); }
  function click(sel) { var el = q(sel); if (!el) { return false; } el.click(); return true; }

  steps.push(function () {
    log('01 refresh.click', click('#refresh'));
    setTimeout(function () {
      log('02 refresh 菜单项数=3', document.querySelectorAll('#menu .mi:not(.sep)').length === 3);
      var items = document.querySelectorAll('#menu .mi');
      log('03 点第一项(刷新当前页)', !!items[0]);
      if (items[0]) items[0].click();
      setTimeout(function () {
        log('04 menu 已关闭', !q('#menu').classList.contains('open'));
        log('05 more.click', click('#more'));
        setTimeout(function () {
          var all = document.querySelectorAll('#menu .mi:not(.sep)');
          log('06 more 项数=7', all.length === 7);
          var disabled = document.querySelectorAll('#menu .mi.disabled').length;
          log('07 禁用项=1（仅「在浏览器中预览」）', disabled === 1);
          log('08 开发者工具可用', (function () {
            var el = all[all.length - 1];
            return !!el && el.textContent === '开发者工具' && !el.classList.contains('disabled');
          })());
          if (q('#more')) q('#more').click();
          setTimeout(function () {
            log('09 关闭 more 菜单', !q('#menu').classList.contains('open'));
            var beforeTabs = document.querySelectorAll('#tabs .tab').length; log('10 github.click', click('#github'));
            setTimeout(function () {
              var tabs = document.querySelectorAll('#tabs .tab');
              log('11 标签数>=2', tabs.length >= 2);
              if (tabs.length >= 2) {
                var close = tabs[tabs.length - 1].querySelector('.close');
                log('12 点第二个标签的关闭', !!close);
                if (close) close.click();
              }
              setTimeout(function () {
                log('13 标签数回到原值', document.querySelectorAll('#tabs .tab').length === beforeTabs);
                log('14 悬停 tooltip 出现', (function () {
                  var el = q('#refresh');
                  el.dispatchEvent(new MouseEvent('mouseenter', { bubbles: false }));
                  return true;
                })());
                setTimeout(function () {
                  log('15 tooltip 已显示', q('#tip').classList.contains('show'));
                  log('16 点按钮时 tooltip 收起', (function () { click('#more'); return true; })());
                  setTimeout(function () {
                    log('17 tooltip 已隐藏', !q('#tip').classList.contains('show'));
                    if (q('#more')) q('#more').click();
                    log('18 全部完成', true);
                  }, 400);
                }, 600);
              }, 1500);
            }, 4000);
          }, 500);
        }, 600);
      }, 900);
    }, 600);
  });

  var i = 0;
  (function run() {
    if (i >= steps.length) return;
    steps[i++]();
    setTimeout(run, 200);
  })();
})();
"#;

const EDGE_JS: &str = r#"(function () {
  if (window.__dshEdgeResize) return;
  window.__dshEdgeResize = true;
  var EDGE = 2;
  // 最大化时由 Rust 置为 true：最大化后不可缩放，四边不该出现拉伸光标。
  window.__noResize = false;
  var CURSORS = {
    left: 'ew-resize', right: 'ew-resize',
    top: 'ns-resize', bottom: 'ns-resize',
    'top-left': 'nwse-resize', 'bottom-right': 'nwse-resize',
    'top-right': 'nesw-resize', 'bottom-left': 'nesw-resize'
  };
  function dirAt(x, y) {
    // 最大化 / 全屏时不可缩放：直接不判定边缘（否则四边都会出现拉伸光标）。
    if (window.__noResize) { document.documentElement.style.cursor = ''; return; }
    var w = window.innerWidth, h = window.innerHeight;
    var l = x <= EDGE, r = x >= w - EDGE, t = y <= EDGE, b = y >= h - EDGE;
    if (t && l) return 'top-left';
    if (t && r) return 'top-right';
    if (b && l) return 'bottom-left';
    if (b && r) return 'bottom-right';
    if (l) return 'left';
    if (r) return 'right';
    if (t) return 'top';
    if (b) return 'bottom';
    return '';
  }
  function send(text) { try { window.ipc.postMessage(text); } catch (e) {} }
  // 标签页里的 F12 报错也回传（只报 error/warn，避免刷屏）。
  ['error', 'warn'].forEach(function (level) {
    var original = console[level].bind(console);
    console[level] = function () {
      try { send('log:[tab console.' + level + '] ' + Array.prototype.join.call(arguments, ' ')); } catch (e) {}
      original.apply(null, arguments);
    };
  });
  document.addEventListener('mousedown', function (e) {
    if (e.button !== 0) return;
    var d = dirAt(e.clientX, e.clientY);
    if (!d) return;
    e.preventDefault();
    e.stopPropagation();
    send('resize:' + d);
  }, true);
  document.addEventListener('mousemove', function (e) {
    var d = dirAt(e.clientX, e.clientY);
    document.documentElement.style.cursor = CURSORS[d] || '';
  }, true);
})();"#;

fn main() -> Result<(), Box<dyn std::error::Error>> {
    // 崩溃诊断：release 配置 panic = "abort"，任何 panic 会直接终止进程且不留痕迹。
    // 先写下 panic 位置、消息与回溯，方便从 shell.log 里定位（钩子本身不得再 panic）。
    std::panic::set_hook(Box::new(|info| {
        let location = info
            .location()
            .map(|l| format!("{}:{}:{}", l.file(), l.line(), l.column()))
            .unwrap_or_else(|| "<unknown>".to_string());
        let message = if let Some(text) = info.payload().downcast_ref::<&str>() {
            (*text).to_string()
        } else if let Some(text) = info.payload().downcast_ref::<String>() {
            text.clone()
        } else {
            "<non-string panic>".to_string()
        };
        let backtrace = std::backtrace::Backtrace::force_capture();
        crate::log(&format!("PANIC at {location}: {message}\n{backtrace}"));
    }));
    migrate_layout();
    migrate_plaintext_secrets();
    load_persisted_theme();
    log(&format!("==== dsh-magica-pwa 启动 v{} pid={} ====", env!("CARGO_PKG_VERSION"), std::process::id()));
    log(&format!("数据目录：{}", user_data_dir().display()));
    log(&format!("配置目录：{}", config_dir().display()));
    log(&format!("日志目录：{}", logs_dir().display()));
    log(&format!("主题：{} 标题栏底色：{}", theme_mode(), theme_bar()));
    // WebView2 初始默认背景色必须在创建任何 WebView 之前设置，否则加载前会白闪。
    {
        let (r, g, b, _) = theme_rgba();
        let hex = format!("#{r:02x}{g:02x}{b:02x}");
        unsafe {
            std::env::set_var("WEBVIEW2_DEFAULT_BACKGROUND_COLOR", hex);
        }
    }
    // 运行期文件（token 缓存、dsh-web.log、进程记录）必须落在**真的能写**的地方：
    // `%LOCALAPPDATA%` 在受限令牌/沙箱下会 EACCES，exe 所在目录几乎总是可写，所以做探测后回退。
    let dir = writable_dir();
    // 启动就读回下载记录（上次退出时还在进行中的会被标成已中断），并立刻回写一次。
    let _ = downloads_store();
    if let Err(error) = persist_downloads() {
        log(&format!("初始化下载记录文件失败：{error}"));
    }
    // 单实例：已有实例在跑 → 把它的窗口提到前台然后退出（避免 profile 被锁报 0x800700AA）。
    // --new-window：跳过单实例检查，占一个独立 profile 目录（WebView2 不允许跨进程共用 profile）。
    let new_window = std::env::args().any(|arg| arg == "--new-window");
    register_jump_list();
    if !new_window && already_running() {
        focus_existing_window();
        return Ok(());
    }
    if let Some(u) = std::env::args()
        .skip(1)
        .collect::<Vec<_>>()
        .windows(2)
        .find(|w| w[0] == "--url")
        .map(|w| w[1].clone())
    {
        if let Some(t) = token_from_url(&u) {
            save_cached_token(&token_file(), &t);
            crate::log("已缓存 --url 里的 token");
        }
    }
    // profile 放 %LOCALAPPDATA%\dsh-magica-pwa\WebView2，用环境变量指过去
    // （wry 的 WebContext 在本组合下会 0x8000FFFF，环境变量实测有效）。
    {
        let profile = if new_window {
            // 新窗口：优先复用「当前没被占用」的 WebView2-N（2、3、…）。
            // 用共享模式 0 打开 instance.lock 来判定占用：能独占打开 = 空闲。
            let base = local_profile_root();
            let mut chosen = None;
            for n in 2..64 {
                let cand = base.with_file_name(format!("WebView2-{n}"));
                let _ = std::fs::create_dir_all(&cand);
                let lock_path = cand.join("instance.lock");
                let opened = {
                    use std::os::windows::fs::OpenOptionsExt;
                    std::fs::OpenOptions::new()
                        .create(true)
                        .read(true)
                        .write(true)
                        .share_mode(0)
                        .open(&lock_path)
                };
                if let Ok(file) = opened {
                    // 独占成功：这个 profile 空闲。把句柄泄漏到进程结束，保持占用。
                    std::mem::forget(file);
                    chosen = Some(cand);
                    break;
                }
            }
            chosen.unwrap_or_else(local_profile_root)
        } else {
            local_profile_root()
        };
        let _ = std::fs::create_dir_all(&profile);
        unsafe { std::env::set_var("WEBVIEW2_USER_DATA_FOLDER", &profile) };
    }
    std::fs::create_dir_all(&dir).ok();
    log(&format!("运行期目录：{}", dir.display()));

    let no_tabs = std::env::args().any(|arg| arg == "--no-tabs");
    // 诊断用：--tabs N 一次开 N 个标签，用来实测多标签内存。
    // 诊断用：--url <地址> 直接指定标签打开的地址（验证主题/标题链路时不必依赖 dsh web）。
    let url_override: Option<String> = std::env::args()
        .position(|arg| arg == "--url")
        .and_then(|index| std::env::args().nth(index + 1));

    let tabs_arg: usize = std::env::args()
        .position(|arg| arg == "--tabs")
        .and_then(|index| std::env::args().nth(index + 1))
        .and_then(|value| value.parse().ok())
        .unwrap_or(1);

    // ── 1. 规划 dsh web 的地址：**这里绝不等** ─────────────────────────────
    //
    // 启动速度的关键：窗口必须立刻开出来，`dsh web` 的准备放后台线程。
    // 之前把「等端口 + 抓 token」放在建窗口之前，冷启动要等十几秒才见到窗口。
    //
    //   ① `--url` 指定了地址 → 立即可用
    //   ② 否则先给占位页，后台线程按「3080 复用 → 没有就自己起」解析，
    //      完成后通过 channel 把地址送回主线程，由主线程导航标签。
    // 快速路径：上次登记的地址若验签通过，就在建窗口前同步取到它。
    // 这样复用已有 dsh web 时不会先闪一下「正在启动 dsh web…」。
    // 重启后的新壳不再验证旧地址（刚杀掉的 dsh web 的地址必然失效，验证要白等 HTTP 超时）。
    let restarted = std::env::var_os("DSH_PWA_RESTARTED").is_some();
    if restarted {
        // 记到进程内静态量（env 要马上清掉，别让以后拉起的子进程/新窗口继承；
        // 解析线程稍后要读这个状态，所以不能用 env）。
        RESTARTED.store(true, std::sync::atomic::Ordering::SeqCst);
        unsafe {
            std::env::remove_var("DSH_PWA_RESTARTED");
        }
    }
    let url_override = url_override.or_else(|| {
        if restarted {
            None
        } else {
            read_recorded_url().filter(|u| url_authenticated(u))
        }
    });

    let (dsh_url, url_rx) = match url_override.clone() {
        Some(explicit) => (explicit, None),
        None => (String::new(), Some(start_dsh_loader(dir.clone()))),
    };
    // ── 2. 开窗口 ──────────────────────────────────────────────────────────
    let mut event_loop_builder: EventLoopBuilder<()> = EventLoopBuilder::new();
    event_loop_builder.with_msg_hook(|_msg| {
        relay_ui_ingress();
        run_ui_work();
        false
    });
    let event_loop = event_loop_builder.build();
    let window = Arc::new(
        WindowBuilder::new()
            .with_title("DSH")
            .with_decorations(false)
            .with_inner_size(LogicalSize::new(1280.0, 820.0))
            .with_min_inner_size(LogicalSize::new(720.0, 480.0))
            .build(&event_loop)?,
    );

    // 原生窗口按钮 + 边缘缩放 + Snap Layouts：交给 DWM，不自己画。

    // 边缘缩放：无边框窗口默认没有可拖拽的边框，手动补 WS_THICKFRAME 让系统提供。
    native_frame::enable_resize_border(&window);
    native_frame::install(&window);
    // 启动瞬间就把窗口底色设成上次的主题色：第一帧不会露默认白底/黑底（边框保持无，不跟随主题）。
    native_frame::set_background(&window, &theme_bar());

    let state = Rc::new(RefCell::new(Shell {
        window: Arc::clone(&window),
        dsh_url: dsh_url.clone(),
        chrome: None,
        chrome_hwnd: 0,
        new_tab_tx: None,
        tabs: Vec::new(),
        active: 0,
        next_id: 1,
        applied_theme: None,
        bar_phys: 0.0,
        chrome_phys: 0.0,
        pool: Vec::new(),
        webview_env: None,
    }));

    // 新标签请求通道：标签页里的 target=_blank / window.open 会从这里回来。
    let (new_tab_tx, new_tab_rx) = std::sync::mpsc::channel::<UiAction>();
    state.borrow_mut().new_tab_tx = Some(new_tab_tx);
    UI_STATE.with(|slot| {
        *slot.borrow_mut() = Some(Rc::clone(&state));
    });

    // ── 3. 标题栏 WebView ───────────────────────────────────────────────────
    let size = window.inner_size();
    let scale = window.scale_factor();
    let (width, _height) = logical_size(size, scale);

    // 首个标签的 id 固定为 1，直接写进 HTML：标题栏不必等 IPC 才有内容。
    let (logo_light, logo_dark, logo_custom) = configured_logo_uris();
    let initial = CHROME_HTML
        .replace("__LOGO_URI_LIGHT__", &logo_light)
        .replace("__LOGO_URI_DARK__", &logo_dark)
        .replace(
            "__LOGO_CLASS__",
            if logo_custom { " class=\"custom\"" } else { "" },
        )
        .replace("__TABS__", "[{\"id\":1,\"label\":\"DSH\"}]")
        .replace("__ACTIVE__", "1")
          .replace("__THEME__", &theme_mode())
          .replace("__BAR_BG__", &theme_bar())
        .replace("__BAR_HEIGHT__", &bar_height().to_string());
    let ipc_state = Rc::clone(&state);
    // 标题栏页面走 loopback HTTP；页面里的 JS 改由**初始化脚本**注入。
    //
    // 为什么要绕这一下：在这套 WebView2 + wry 组合里，页面自己的 `<script>`（内联与外链都试过）
    // 能被取到、语法也合法，却不执行；而宿主通过 `add_script_to_execute_on_document_created`
    // 注入的脚本执行正常（`window.ipc` 就是这么来的）。所以标题栏脚本走同一条路。
    let page_url = serve_shell_pages(initial)?;
    // JS 改成注入后，占位符要在 JS 上再替换一次（HTML 里那份替换与它无关）。
    let boot_js = CHROME_JS
        .replace("__TABS__", "[{\"id\":1,\"label\":\"DSH\"}]")
        .replace("__ACTIVE__", "1")
        .replace("__BAR_HEIGHT__", &bar_height().to_string());
    // 注入时机不一定是「loading 中」：DOM 已就绪时 DOMContentLoaded 不会再触发，
    // 那个回调就永远不跑 —— 表现为标题栏所有按钮失效、IPC 一条都收不到（实测）。
    let boot = format!(
        "(function(){{var run=function(){{{boot_js}}};if(document.readyState==='loading'){{document.addEventListener('DOMContentLoaded',run);}}else{{run();}}}})();"
    );
    let chrome = WebViewBuilder::new()
        // 透明背景：菜单打开时这个 WebView 会临时变高，菜单之外的区域要透出页面。
        .with_transparent(true)
        .with_url(&page_url)
        .with_initialization_script(&boot)
        .with_bounds(Rect {
            position: Position::Logical(LogicalPosition::new(0.0, 0.0)),
            size: Size::Logical(LogicalSize::new(width, bar_height() + CHROME_SLACK)),
        })
        .with_ipc_handler(move |request: wry::http::Request<String>| {
            guard("ipc", || handle_command(&ipc_state, request.body()));
            wake_event_loop(&ipc_state);
        })
        .build_as_child(window.as_ref())?;
    // 标题栏页面固定 100% 缩放：profile 里若残留过 zoom，CSS px 与窗口逻辑 px 的比例
    // 就会偏（实测约 1.14 倍），菜单/提示条的高度换算跟着全错。
    let _ = chrome.zoom(1.0);
    // 所有标签共享同一个 WebView2 环境（≈ Chrome 的共享浏览器进程）：
    // wry 默认给每个 WebView 新建一个环境，频繁开关标签会反复起停 msedgewebview2，
    // 实测偶尔卡死在 CreateCoreWebView2Controller。共享环境后创建更快、更省内存。
    #[cfg(windows)]
    let shared_environment = {
        use wry::WebViewExtWindows;
        Some(chrome.environment())
    };
    #[cfg(not(windows))]
    let shared_environment: Option<()> = None;
    // 记下标题栏 WebView 的 HWND：菜单增高后要把它提到同层最前，否则被标签 WebView 盖住。
    let chrome_hwnd = find_chrome_hwnd(window.as_ref());
    {
        let mut shell = state.borrow_mut();
        shell.chrome = Some(chrome);
        shell.webview_env = shared_environment;
        shell.chrome_hwnd = chrome_hwnd;
    }
    if let Some(chrome) = state.borrow().chrome.as_ref() {
        install_process_failed_handler(&state, chrome, None);
    }

    // ── 4. 第一个标签 ──────────────────────────────────────────────────────
    // `--no-tabs` 显式开关（不再用环境变量：环境残留会让标签静默消失）。
    if !no_tabs {
        for _ in 0..tabs_arg.max(1) {
            open_tab(&state, &dsh_url)?;
        }
        // 建完立刻推一次：标题栏的初始内容是 HTML 里的占位，必须以真实列表为准。
        sync_chrome(&state);
        // 按最新窗口尺寸重排一次：open_tab 里的初始边界铺满整个客户区，
        // 那 1px 的边缘热区就归 WebView 了，系统显示不出缩放光标、也拖不动边缘。
        relayout(&state, window.inner_size());
        // 直接给了 --url（无后台解析）时也要恢复上次会话；后台解析路径在 url_rx 处调用。
        if url_rx.is_none() {
            restore_saved_tabs(&state);
        }
    UI_INGRESS.with(|slot| {
        *slot.borrow_mut() = Some(UiIngress {
            new_tab: Rc::new(RefCell::new(Some(new_tab_rx))),
            url: Rc::new(RefCell::new(url_rx)),
        });
    });
    }

    // 边缘按下 → 交给 tao 走系统缩放。方向码是 HT* 常量，这里映射成 ResizeDirection。
    {
        let resize_window = Arc::clone(&window);
        native_frame::set_resize_hook(Rc::new(move |code: i32| {
            use tao::window::ResizeDirection;
            let direction = match code {
                10 => ResizeDirection::West,
                11 => ResizeDirection::East,
                12 => ResizeDirection::North,
                13 => ResizeDirection::NorthWest,
                14 => ResizeDirection::NorthEast,
                15 => ResizeDirection::South,
                16 => ResizeDirection::SouthWest,
                17 => ResizeDirection::SouthEast,
                _ => return,
            };
            let _ = resize_window.drag_resize_window(direction);
        }));
    }

    // 把 relayout 注册进窗口子类过程：拖动缩放时（模态循环内）也能实时重排 WebView。
    {
        let hook_state = Rc::clone(&state);
        native_frame::set_relayout_hook(Rc::new(move || {
            // 先取尺寸，借用立刻结束；relayout 内部会再 borrow。
            if IN_WEBVIEW_CREATE.load(std::sync::atomic::Ordering::SeqCst) {
                PENDING_RELAYOUT.store(true, std::sync::atomic::Ordering::SeqCst);
                return;
            }
            let size = { hook_state.borrow().window.inner_size() };
            relayout(&hook_state, size);
        }));
    }

    // 启动即让窗口拿到焦点，避免第一次点击只用于激活。
    window.set_focus();

    log("窗口已打开");
    // 一次性探针：页面加载完再问它 DOM 的真实状态（IPC 可能完全没通，这里走 evaluate 绕开）。
    let probe_state = Rc::clone(&state);
    let probed = std::cell::Cell::new(false);
    let deadline = std::time::Instant::now() + Duration::from_millis(2500);
    // 主题轮询：不依赖页面主动 post（实测页面侧观察器不稳定），每 1.2 秒直接问一次 DOM。
    let theme_state = Rc::clone(&state);
    let next_theme_poll =
        std::cell::Cell::new(std::time::Instant::now() + Duration::from_millis(1200));
    // 探针结果经 channel 回到主线程（回调要求 Send，不能直接捕获 Rc）。
    let (theme_tx, theme_rx) = std::sync::mpsc::channel::<(u32, String)>();

    event_loop.run(move |event, _, control_flow| {
        // 创建 WebView 期间（with_msg_hook 内）嵌套消息泵派发的事件会重入这里：直接忽略。
        if UI_BUSY.load(std::sync::atomic::Ordering::SeqCst) {
            return;
        }
        if !probed.get() {
            *control_flow = ControlFlow::WaitUntil(deadline);
            if std::time::Instant::now() >= deadline {
                probed.set(true);
                let shell = probe_state.borrow();
                if let Some(chrome) = shell.chrome.as_ref() {
                    let script = "JSON.stringify({ipc:typeof window.ipc,sync:typeof window.__sync,ran:window.__ran||0,done:window.__done||0,\
                        probe:!!document.getElementById('probe'),tabs:document.querySelectorAll('.tab').length,\
                        bodyLen:document.body?document.body.innerHTML.length:-1,\
                        scripts:document.scripts.length,\
                        firstLen:document.scripts[0]?document.scripts[0].text.length:-1,\
                        firstType:document.scripts[0]?document.scripts[0].type:'',\
                        ns:document.scripts[0]?document.scripts[0].namespaceURI:'',\
                        parent:document.scripts[0]&&document.scripts[0].parentElement?document.scripts[0].parentElement.tagName:'',\
                        ready:document.readyState})";
                    let _ = chrome.evaluate_script_with_callback(script, |result| {
                        log(&format!("dom probe: {result}"));
                    });
                }
            }
        } else {
            // 主题轮询：到点就问一次可见标签的 DOM（不依赖页面 post）。
            if std::time::Instant::now() >= next_theme_poll.get() {
                next_theme_poll.set(std::time::Instant::now() + Duration::from_millis(1200));
                poll_theme(&theme_state, &theme_tx);
            }
              // 自测（DSH_PWA_SELFTEST=<menu|more>）：启动 6 秒自动打开下拉，13 秒自动关闭。
              // 用于没有可靠鼠标注入时，验证「菜单渲染 / 增高 / 关闭缩回」三段。
              if let Ok(kind) = std::env::var("DSH_PWA_SELFTEST") {
                  if !kind.is_empty() {
                      static START: std::sync::OnceLock<std::time::Instant> = std::sync::OnceLock::new();
                      static OPENED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
                      static CLOSED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
                      let start = START.get_or_init(std::time::Instant::now);
                      let elapsed = start.elapsed().as_secs();
                      if !OPENED.load(std::sync::atomic::Ordering::SeqCst) && elapsed >= 6 {
                          OPENED.store(true, std::sync::atomic::Ordering::SeqCst);
                          if let Some(chrome) = theme_state.borrow().chrome.as_ref() {
                              // kind=tab：模拟「点 GitHub」，走完整的 open: 命令链路。
                              // kind=cookie：用不带 token 的裸地址开标签，检验会话 cookie 是否共享。
                              // kind=many：连开 11 个外部标签（场景测试用）。
                              // kind=address：验证「＋ → 输入地址 → 回车」链路。
                              let script = if kind == "address" {
                                  String::from(concat!(
                                      "(function(){window.__openAddressBar && window.__openAddressBar();",
                                      "var el=document.getElementById('address');",
                                      "el.value='example.com';",
                                      "el.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}));})();"
                                  ))
                              } else if kind == "many" {
                                  String::from(concat!(
                                      "(function(){var urls=['https://example.com/','https://example.org/','https://example.net/',",
                                      "'https://www.iana.org/','https://httpbin.org/','https://jsonplaceholder.typicode.com/',",
                                      "'https://www.wikipedia.org/','https://www.mozilla.org/','https://www.python.org/',",
                                      "'https://www.rust-lang.org/','https://www.debian.org/'];",
                                      "var i=0;(function next(){if(i>=urls.length)return;",
                                      "window.ipc.postMessage('open:'+urls[i++]);setTimeout(next,900);})();})();"
                                  ))
                              } else if kind == "saturate" {
                                  // 饱和自测：脚本化点击所有按钮（DOM 路径，覆盖真实处理器）
                                  String::from(SATURATE_JS)
                              } else if kind == "cookie" {
                                  format!("window.ipc.postMessage('open:http://127.0.0.1:{}/')", dsh_port())
                              } else if kind == "tab" {
                                  String::from("window.ipc.postMessage('open:https://github.com/Meiyukichan/madoka/tree/main')")
                              } else {
                                  format!("window.__openMenu && window.__openMenu('{}')", kind)
                              };
                              let _ = chrome.evaluate_script(&script);
                              log(&format!("自测：openMenu('{}')", kind));
                          }
                      }
                      // 第三阶段：9 秒时点第一项（刷新当前页面），验证菜单项真的会执行。
                      static ACTION: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
                      if !ACTION.load(std::sync::atomic::Ordering::SeqCst) && elapsed >= 9 {
                          ACTION.store(true, std::sync::atomic::Ordering::SeqCst);
                          if let Some(chrome) = theme_state.borrow().chrome.as_ref() {
                              let _ = chrome.evaluate_script("document.querySelector('#menu .mi')?.click()");
                              log("自测：已点击菜单第一项");
                          }
                      }
                      if !CLOSED.load(std::sync::atomic::Ordering::SeqCst) && elapsed >= 13 {
                          CLOSED.store(true, std::sync::atomic::Ordering::SeqCst);
                          if let Some(chrome) = theme_state.borrow().chrome.as_ref() {
                              let _ = chrome.evaluate_script("window.__closeMenu && window.__closeMenu()");
                              log("自测：closeMenu()");
                          }
                      }
                  }
              }
              apply_suspend_policy(&theme_state);
            poll_cancelled_downloads(&theme_state);
            while let Ok(probe) = theme_rx.try_recv() {
                handle_theme_probe(&theme_state, probe.0, &probe.1);
            }
            *control_flow = ControlFlow::WaitUntil(next_theme_poll.get());
        }
        match event {
            Event::WindowEvent { event: WindowEvent::CloseRequested, .. } => {
                log("窗口关闭请求 → 退出");
                *control_flow = ControlFlow::Exit;
            }
            Event::WindowEvent { event: WindowEvent::Resized(size), .. } => {
                // 最小化期间保持 WebView 尺寸不动（恢复时无需整体放大）。
                let minimized = state.borrow().window.is_minimized();
                if minimized {
                    log("窗口最小化：跳过重排（保持 WebView 原尺寸）");
                } else {
                    relayout(&state, size);
                }
            }
            _ => {}
        }
    });
}

// ── 壳状态 ─────────────────────────────────────────────────────────────────

/// 从 WebView 回调（IPC）里排进事件循环的动作。
///
/// **创建/重建/销毁 WebView 只能在事件循环里做**：在 WebView2 的 IPC 回调里直接做会让
/// 消息循环重入卡死 —— 现象是「点一下之后整个标题栏/标签都点不动、也关不掉」。
enum UiAction {
    /// 新标签打开 URL（来自 open: / target=_blank / 打开我的下载时的重定向）。
    Open(String),
    /// 切到某个标签（必要时重建被丢弃的 WebView）。
    Activate(u32),
    /// 关闭某个标签。
    Close(u32),
    /// 「我的下载」：已有则激活（并关掉多余重复），没有则新建。
    OpenDownloads,
    /// 后台线程解析出了 dsh web 地址（来自 url_rx）。
    UrlReady(String),
    /// WebView2 ProcessFailed：渲染进程异常后自动恢复（reload 对应 WebView，必要时重建桌面壳）。
    Recover { tab: Option<u32>, reason: &'static str, restart: bool },
}

// ── 事件循环外执行 UI 工作（Chrome 式：UI 回调不阻塞在引擎创建上）─────────────────
//
// wry 创建 WebView2 是同步等待（wait_with_pump 泵消息）。若在 tao 的事件回调里调用，
// 嵌套泵消息会把事件重入正被占用的回调（旧版 panic → abort 0xc0000409；panic 被吞后
// event_handler 丢失 → 假死）。所以事件回调只把意图放进 UI_QUEUE 并唤醒事件循环，
// 真正创建/销毁/导航统一在窗口消息循环钩子（with_msg_hook）里执行 —— 那时 tao 的事件
// 处理器空闲且可用；期间重入的事件回调由 UI_BUSY 守卫直接忽略。
thread_local! {
    static UI_QUEUE: RefCell<Vec<UiAction>> = RefCell::new(Vec::new());
    static UI_STATE: RefCell<Option<Rc<RefCell<Shell>>>> = RefCell::new(None);
}
static UI_BUSY: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

struct UiIngress {
    new_tab: Rc<RefCell<Option<std::sync::mpsc::Receiver<UiAction>>>>,
    url: Rc<RefCell<Option<std::sync::mpsc::Receiver<String>>>>,
}
thread_local! {
    static UI_INGRESS: RefCell<Option<UiIngress>> = RefCell::new(None);
}

/// 把页面/窗口回调送来的请求搬进 UI_QUEUE：在消息循环钩子里执行，随后立刻 run_ui_work。
fn relay_ui_ingress() {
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


fn run_ui_work() {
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
struct Tab {
    id: u32,
    label: String,
    /// 被丢弃（discard）时为 None：WebView 已销毁，切回时按 url 重建。
    view: Option<WebView>,
    /// 最近一次被激活的时刻（毫秒），给 LRU 卸载与挂起策略共用。
    last_active: u64,
    /// 是否已提交过挂起请求（后台标签省内存，方案 B）。
    suspended: std::sync::Arc<std::sync::atomic::AtomicBool>,
    /// 这个标签是不是「启动时那个 DSH 主标签」——关掉它等于退出整个 app。
    home: bool,
    /// 是否还是占位标签（还没被导航到 dsh web）。启动就绪时只导航这些。
    placeholder: bool,
    /// 这个标签打开的地址（用来判断它是不是 DSH 页面）。
    url: String,
    /// 内容是否已被丢弃（view=None，切回时重建）。
    discarded: bool,
    /// 是否已经拿到页面真实标题：没标题的标签先不丢弃，否则页签名只剩站点域名。
    has_title: bool,
    /// 这个页签**实际加载的是不是 dsh web**（由页面内容上报，不靠端口猜）。
    is_dsh: bool,
    /// 上一次设过的内存档位（true=Low）。避免每次切标签都重设触发重绘。
    low_memory: std::cell::Cell<bool>,
    /// 页面缩放比例（1.0 = 100%）。由 Ctrl+滚轮 / Ctrl+± / Ctrl+0 调整。
    zoom: f64,
}

struct Shell {
    window: Arc<Window>,
    dsh_url: String,
    chrome: Option<WebView>,
    /// 标题栏 WebView 的 HWND（菜单增高后要提到同层最前）。
    chrome_hwnd: isize,
    /// 标签页里点开新窗口时，把 URL 送回主线程建标签（新窗口请求是异步回调）。
    new_tab_tx: Option<std::sync::mpsc::Sender<UiAction>>,
    tabs: Vec<Tab>,
    /// Chrome 式复用池：关闭标签后保留的隐藏 WebView（保留原 tab id，注入脚本绑定仍然有效）。
    pool: Vec<Tab>,
    active: u32,
    next_id: u32,
    /// 上一次应用过的主题（mode|color），用来跳过重复应用。
    applied_theme: Option<String>,
    /// 标题栏底边的**物理像素**（页面用 devicePixelRatio 量出来上报）；0 = 未知。
    /// 标签 WebView 的顶边就是它：既不退回到逻辑像素，也不和标题栏重叠。
    bar_phys: f64,
    /// 标题栏 WebView 当前的物理高度（菜单/提示打开时更高）；0 = 用 bar_phys。
    chrome_phys: f64,
    /// 所有标签共享的 WebView2 环境（≈ Chrome 的共享浏览器进程）；None = 退回每标签新建环境。
    #[cfg(windows)]
    webview_env: Option<webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2Environment>,
    #[cfg(not(windows))]
    webview_env: Option<()>,
}

impl Shell {
    fn index_of(&self, id: u32) -> Option<usize> {
        self.tabs.iter().position(|tab| tab.id == id)
    }
}

// ── 标签管理 ───────────────────────────────────────────────────────────────

impl Tab {
    /// 显示/隐藏。被丢弃（view=None）时什么都不做。
    fn set_visible(&self, visible: bool) {
        if let Some(view) = self.view.as_ref() {
            let _ = view.set_visible(visible);
        }
    }

    /// 载入地址。被丢弃时不做事（重建时才用）。
    fn load(&self, url: &str) {
        if let Some(view) = self.view.as_ref() {
            let _ = view.load_url(url);
        }
    }

    fn reload_view(&self) {
        if let Some(view) = self.view.as_ref() {
            let _ = view.reload();
        }
    }

    fn set_bounds(&self, bounds: Rect) {
        if let Some(view) = self.view.as_ref() {
            let _ = view.set_bounds(bounds);
        }
    }

    fn focus_view(&self) {
        if let Some(view) = self.view.as_ref() {
            let _ = view.focus();
        }
    }

    fn eval(&self, script: &str) {
        if let Some(view) = self.view.as_ref() {
            let _ = view.evaluate_script(script);
        }
    }
}

/// 标签 WebView 的布局矩形（可见区去标题栏）。
fn tab_bounds(state: &Rc<RefCell<Shell>>) -> Rect {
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

fn open_tab(state: &Rc<RefCell<Shell>>, url: &str) -> Result<(), Box<dyn std::error::Error>> {
    // Chrome 式：关闭标签时 WebView 留在复用池（隐藏、保留原 tab id），新标签优先复用，
    // 不反复创建/销毁 WebView2（创建期间浏览器进程抖动会拖慢整个窗口）。
    let is_placeholder = url.is_empty();
    let bounds = tab_bounds(state);
    let pooled = state
        .borrow_mut()
        .pool
        .pop()
        .filter(|tab| tab.view.is_some());
    let (id, view) = match pooled {
        Some(mut tab) => {
            let id = tab.id;
            let view = tab.view.take().expect("池中标签必有 WebView");
            // 复用的 WebView 可能还处于隐藏/挂起态：隐藏态下 WebView2 会以
            // E_INVALID_STATE 拒绝 Navigate（实测复用池页停在旧页面）。先显示，再 Resume，再导航。
            let was_suspended = tab.suspended.load(std::sync::atomic::Ordering::SeqCst);
            let _ = view.set_visible(true);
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
        zoom: 1.0,
    });
    shell.active = id;
    for tab in &shell.tabs {
        tab.set_visible(tab.id == id);
        // 切回前台：之前若被挂起，立刻唤醒（否则切回来是一片空白）。
        if tab.id == id {
            resume_tab(tab);
        }
        apply_memory_policy(tab, tab.id == id);
    }
    // 新标签也可能把总数顶过上限：这时同样要卸掉最久没看的那个。

    unload_excess_tabs(&mut shell);
    Ok(())
}


/// 「我的下载」页签：全 app 唯一（已存在就激活、关掉历史遗留的重复页签），没有才新建。
fn open_downloads_tab(state: &Rc<RefCell<Shell>>) {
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
/// 毫秒时间戳（LRU 用）。
fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|value| value.as_millis() as u64)
        .unwrap_or(0)
}

/// WebView2 在挂起/状态切换/下载过渡期会以 ERROR_INVALID_STATE(0x8007139F) 拒绝设置内存档位：
/// 属于瞬时状态，调用方回退标志等待重试即可，不应当作错误日志。
#[cfg(windows)]
fn is_invalid_state(error: &wry::Error) -> bool {
    matches!(error, wry::Error::WebView2Error(webview2_com::Error::WindowsError(e)) if e.code().0 == 0x8007139Fu32 as i32)
}


/// 按可见性给 WebView 降档/升档。
///
/// 内存的大头是渲染进程（实测单个 dsh web 页面 private ≈ 172 MB），不是壳本身。
/// 所以后台标签必须降档：WebView2 的 `MemoryUsageLevel::Low` 会主动回收一部分缓存。
fn apply_memory_policy(tab: &Tab, visible: bool) {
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

fn activate_tab(state: &Rc<RefCell<Shell>>, id: u32) {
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
            tab.set_visible(true);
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
        tab.focus_view();
    }
    unload_excess_tabs(&mut shell);
}

/// 按需重建被丢弃的标签：用同一条构建链新建 WebView，再按当前布局摆好。
fn ensure_view(state: &Rc<RefCell<Shell>>, id: u32) {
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
    let (url, bounds) = {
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
        (tab.url.clone(), bounds)
    };    match build_tab_view(state, id, &url, bounds) {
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
            if let Some(tab) = state.borrow_mut().tabs.iter_mut().find(|t| t.id == id) {
                tab.view = Some(view);
                tab.discarded = false;
            }
            native_frame::raise_child(state.borrow().chrome_hwnd);
        }
        Err(error) => log(&format!("重建标签 {id} 失败：{error}")),
    }
}

/// 驻留策略（用户要求）：DSH 标签最多 2 个在线（home + 最近用的那个），
/// 外部站点最多 2 个在线；其余一律**真丢弃**——销毁 WebView，内存和渲染进程一起回收。
/// 页签本身保留（标题、url、home 标记都不变），切回时由 ensure_view 重建。
fn unload_excess_tabs(shell: &mut Shell) {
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
            log(&format!("丢弃标签 {}（{label}）以省内存", victim));
        }
    }
}

fn close_tab(state: &Rc<RefCell<Shell>>, id: u32) {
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
}

/// 找「高度小于阈值」的子 WebView（标题栏那一条）。
///
/// 标签 WebView 是整块客户区高度，标题栏只有 32px（菜单展开时会到 ~145），
/// 用高度区分即可，不必依赖创建顺序。
#[cfg(windows)]
/// 找标题栏的 WebView：所有 WRY_WEBVIEW 子窗口里**最矮**的那个。
///
/// 不依赖 DPI 或魔法阈值：32 逻辑像素在 200% 缩放下是 64 物理像素，旧实现用
/// 「高度 ≤ 60」过滤，在 200% 缩放下一个都匹配不到，于是返回 60 这个哨兵值，
/// raise_child 静默失败 → 增高出来的菜单/tooltip 被标签 WebView 盖住。
fn find_chrome_hwnd(window: &tao::window::Window) -> isize {
    use tao::platform::windows::WindowExtWindows;
    use windows_sys::Win32::Foundation::RECT;
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        EnumChildWindows, GetClassNameW, GetWindowRect,
    };

    struct Ctx {
        best_hwnd: isize,
        best_height: i32,
    }

    unsafe extern "system" fn callback(hwnd: *mut core::ffi::c_void, param: isize) -> i32 {
        let ctx = &mut *(param as *mut Ctx);
        let mut class = [0u16; 64];
        let len = GetClassNameW(hwnd, class.as_mut_ptr(), class.len() as i32);
        let name = String::from_utf16_lossy(&class[..len.max(0) as usize]);
        if name == "WRY_WEBVIEW" {
            let mut rect = RECT {
                left: 0,
                top: 0,
                right: 0,
                bottom: 0,
            };
            if GetWindowRect(hwnd, &mut rect) != 0 {
                let height = rect.bottom - rect.top;
                if ctx.best_hwnd == 0 || height < ctx.best_height {
                    ctx.best_hwnd = hwnd as isize;
                    ctx.best_height = height;
                }
            }
        }
        1
    }

    let mut ctx = Ctx {
        best_hwnd: 0,
        best_height: i32::MAX,
    };
    let hwnd = window.hwnd() as isize as *mut core::ffi::c_void;
    unsafe {
        EnumChildWindows(hwnd, Some(callback), &mut ctx as *mut Ctx as isize);
    }
    ctx.best_hwnd
}

#[cfg(not(windows))]
fn find_chrome_hwnd(_window: &tao::window::Window) -> isize {
    0
}

#[cfg(not(windows))]
fn find_child_hwnd(_window: &tao::window::Window, _max_height: i32) -> isize {
    0
}

/// 窗口里**真正可见**的客户区（物理像素，相对客户区左上角）：(x, y, w, h)。
///
/// 最大化时无边框窗口会向工作区外扩一圈（各边约 8px，具体随 DWM/DPI 变）。
/// 直接按客户区铺 WebView 会让底部落到任务栏下面，用「8px 魔法数 + scale」补偿在不同
/// 机器/DPI 下都不稳。这里直接取「客户区屏幕矩形 ∩ 监视器工作区」，与 DWM 外扩多少无关，
/// 也不受 DPI 缩放、任务栏方位（底/左/右/自动隐藏）影响。非最大化时就是整块客户区。
#[cfg(windows)]
fn visible_area(window: &tao::window::Window) -> (f64, f64, f64, f64) {
    use tao::platform::windows::WindowExtWindows;
    use windows_sys::Win32::Foundation::{POINT, RECT};
            use windows_sys::Win32::Graphics::Gdi::{ClientToScreen, GetMonitorInfoW, MonitorFromWindow, MONITORINFO, MONITOR_DEFAULTTONEAREST};
        use windows_sys::Win32::UI::WindowsAndMessaging::GetClientRect;
    unsafe {
        let hwnd = window.hwnd() as isize as *mut core::ffi::c_void;
        let mut cr = RECT { left: 0, top: 0, right: 0, bottom: 0 };
        if GetClientRect(hwnd, &mut cr) == 0 {
            return (0.0, 0.0, 0.0, 0.0);
        }
        let (cw, ch) = ((cr.right - cr.left) as f64, (cr.bottom - cr.top) as f64);
        if !window.is_maximized() {
            return (0.0, 0.0, cw, ch);
        }
        let mut origin = POINT { x: 0, y: 0 };
        ClientToScreen(hwnd, &mut origin);
        let mut info: MONITORINFO = std::mem::zeroed();
        info.cbSize = std::mem::size_of::<MONITORINFO>() as u32;
        let monitor = MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST);
        if monitor.is_null() || GetMonitorInfoW(monitor, &mut info) == 0 {
            return (0.0, 0.0, cw, ch);
        }
        let work = info.rcWork;
        let left = work.left.max(origin.x);
        let top = work.top.max(origin.y);
        let right = work.right.min(origin.x + cr.right);
        let bottom = work.bottom.min(origin.y + cr.bottom);
        (
            (left - origin.x) as f64,
            (top - origin.y) as f64,
            (right - left).max(0) as f64,
            (bottom - top).max(0) as f64,
        )
    }
}

#[cfg(not(windows))]
fn visible_area(window: &tao::window::Window) -> (f64, f64, f64, f64) {
    let (w, h) = native_frame::client_size(window);
    (0.0, 0.0, w as f64, h as f64)
}
fn relayout(state: &Rc<RefCell<Shell>>, size: PhysicalSize<u32>) {
    // 最小化时 Windows 会发一个极小的客户区尺寸；不能把 WebView 跟着缩小 ——
    // Chrome 最小化时也不重排内容；否则恢复时要把一批 WebView（含挂起的）同步放大，
    // 渲染器/合成器容易卡死。最小化期间保持原尺寸，恢复时尺寸不变、无需重排。
    let minimized = state.borrow().window.is_minimized();
    if minimized {
        return;
    }

    // 最大化/还原切换时同步给页面：最大化后四边不该出现拉伸光标。
    {
        static LAST_MAXIMIZED: std::sync::atomic::AtomicBool =
            std::sync::atomic::AtomicBool::new(false);
        let maximized = state.borrow().window.is_maximized();
        if LAST_MAXIMIZED.swap(maximized, std::sync::atomic::Ordering::SeqCst) != maximized {
            let script = format!("window.__noResize = {maximized}");
            let shell = state.borrow();
            if let Some(chrome) = shell.chrome.as_ref() {
                let _ = chrome.evaluate_script(&script);
            }
            for tab in &shell.tabs {
                tab.eval(&script);
            }
        }
    }
    let shell = state.borrow();
    let scale = shell.window.scale_factor();
    let _ = size;
    // 实际可见区域（物理像素，相对客户区原点）：最大化时 = 客户区 ∩ 监视器工作区。
    let (vx, vy, vw, vh) = visible_area(&shell.window);
    // 布局全部用**物理像素**：标题栏物理底边由页面按 devicePixelRatio 量好上报（bar_phys），
    // 标签 WebView 的顶边 == 这个物理值。纵使 CSS px / 窗口逻辑 px / 物理 px 比例不一致，
    // 标题栏也不会被裁，也不会多出一段透明区域盖住页面、抢走点击。
    let bar_phys = if shell.bar_phys > 0.0 {
        shell.bar_phys
    } else {
        bar_height() * scale
    };
    let chrome_phys = if shell.chrome_phys > 0.0 {
        shell.chrome_phys.max(bar_phys)
    } else {
        bar_phys
    };
    let body_phys = (vh - bar_phys).max(0.0);
    log(&format!(
        "relayout: 可见 x={vx} y={vy} {vw}x{vh} dpi={scale} bar_phys={bar_phys} chrome_phys={chrome_phys} body={body_phys}"
    ));
    // 宽度多给 2px：WebView 子窗口与可见区差 1px 时那 1px 会露出窗口背景（浅色就是白边）。
    let inner_width = (vw + 2.0).max(0.0);
    if let Some(chrome) = shell.chrome.as_ref() {
        let _ = chrome.set_bounds(Rect {
            position: Position::Physical(PhysicalPosition::new(vx as i32, vy as i32)),
            size: Size::Physical(PhysicalSize::new(
                inner_width as u32,
                chrome_phys as u32,
            )),
        });
    }
    for tab in &shell.tabs {
        tab.set_bounds(Rect {
            position: Position::Physical(PhysicalPosition::new(
                vx as i32,
                (vy + bar_phys) as i32,
            )),
            size: Size::Physical(PhysicalSize::new(
                inner_width as u32,
                body_phys as u32,
            )),
        });
    }
    // 标签 WebView 比标题栏晚创建，z 序天然更高；取整差 1px 就可能压住标题栏的下边线。
    // 每次布局都把标题栏提回最前，页面永远盖不住它。
    native_frame::raise_child(shell.chrome_hwnd);
}
/// 把标签表推给标题栏页面（它只负责画，状态一直在 Rust 这边）。
/// 活动标签的 WebView 历史状态（能否后退/前进），用于标题栏菜单项的启用状态。
fn active_history_state(state: &Rc<RefCell<Shell>>) -> (bool, bool) {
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


fn sync_chrome(state: &Rc<RefCell<Shell>>) {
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

static SESSION_RESTORED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
/// 正在创建 WebView2（build_as_child 会阻塞并嵌套泵消息）的标记。
/// 这期间必须跳过 relayout（set_bounds 重入 WebView2 会死锁——压力测试实测卡死）。
pub(crate) static IN_WEBVIEW_CREATE: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
static PENDING_RELAYOUT: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// 正在创建的 WebView 起点时刻（毫秒）；0 = 没有在创建。看门狗用它检测 wry 创建卡死。

struct CreateGuard;
impl CreateGuard {
    fn new() -> Self {
        IN_WEBVIEW_CREATE.store(true, std::sync::atomic::Ordering::SeqCst);
        CreateGuard
    }
}
impl Drop for CreateGuard {
    fn drop(&mut self) {
        IN_WEBVIEW_CREATE.store(false, std::sync::atomic::Ordering::SeqCst);
    }
}

/// WebView 创建期间到达的 IPC 命令：创建时 wry 会嵌套泵消息，这时重入调用 WebView2 API
/// （reload/evaluate_script/window 操作等）可能死锁；先暂存，等 build_as_child 返回后再处理。
static DEFERRED_COMMANDS: std::sync::Mutex<Vec<String>> = std::sync::Mutex::new(Vec::new());

fn flush_deferred_commands(state: &Rc<RefCell<Shell>>) {
    let items = match DEFERRED_COMMANDS.lock() {
        Ok(mut queue) => std::mem::take(&mut *queue),
        Err(_) => return,
    };
    for raw in items {
        handle_command(state, &raw);
    }
}

fn flush_pending_relayout(state: &Rc<RefCell<Shell>>) {
    if IN_WEBVIEW_CREATE.load(std::sync::atomic::Ordering::SeqCst) {
        return;
    }
    if PENDING_RELAYOUT.swap(false, std::sync::atomic::Ordering::SeqCst) {
        let size = { state.borrow().window.inner_size() };
        relayout(state, size);
    }
}


static CLOSED_TABS: std::sync::Mutex<Vec<String>> = std::sync::Mutex::new(Vec::new());

fn tabs_file() -> PathBuf {
    config_dir().join("tabs.json")
}

fn parse_string_array(json: &str, key: &str) -> Vec<String> {
    let mut out = Vec::new();
    let needle = format!("\"{key}\":[");
    let Some((_, mut rest)) = json.split_once(&needle) else {
        return out;
    };
    loop {
        let Some(start) = rest.find('"') else { break };
        rest = &rest[start + 1..];
        let Some(end) = rest.find('"') else { break };
        out.push(rest[..end].to_string());
        rest = &rest[end + 1..];
        if rest.trim_start().starts_with(']') {
            break;
        }
    }
    out
}

fn tabs_snapshot(state: &Rc<RefCell<Shell>>) -> String {
    let shell = state.borrow();
    let mut list = Vec::new();
    for tab in &shell.tabs {
        if tab.home || tab.url.is_empty() || tab.url == "about:blank" {
            continue;
        }
        list.push(json_string(&tab.url));
    }
    let active = shell
        .tabs
        .iter()
        .position(|tab| tab.id == shell.active)
        .unwrap_or(0);
    format!("{{\"active\":{active},\"tabs\":[{}]}}", list.join(","))
}

fn persist_tabs(state: &Rc<RefCell<Shell>>) {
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
fn restore_saved_tabs(state: &Rc<RefCell<Shell>>) {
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
    let (restored, active_id) = {
        let mut shell = state.borrow_mut();
        // 只在「刚启动、只有一个主标签」时恢复，避免运行中误恢复。
        if shell.tabs.len() != 1 {
            return;
        }
        let mut count = 0usize;
        for url in &urls {
            // 「我的下载」只保留一个。
            if is_downloads_url(url) && shell.tabs.iter().any(|tab| is_downloads_url(&tab.url)) {
                continue;
            }
            let id = shell.next_id;
            shell.next_id += 1;
            let label = url
                .split("://")
                .nth(1)
            .and_then(|rest| rest.split(['/', '?']).next())
                .filter(|host| !host.is_empty())
                .unwrap_or("标签")
                .to_string();
            let base = dsh_url_base(&shell.dsh_url);
            let is_dsh = !base.is_empty() && url.starts_with(&base) && base == dsh_url_base(url);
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
                zoom: 1.0,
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

/// 页面/窗口回调里排进 UI 队列后，把事件循环立刻叫醒（否则动作要等下一次系统消息才被处理，
/// 用户会看到 0.4~1.2s 的点击延迟）。PostMessage(WM_NULL) 只是唤醒消息循环，不改变界面。
#[cfg(windows)]
fn wake_event_loop(state: &Rc<RefCell<Shell>>) {
    use tao::platform::windows::WindowExtWindows;
    use windows_sys::Win32::UI::WindowsAndMessaging::{PostMessageW, WM_NULL};
    let hwnd = state.borrow().window.hwnd() as isize as *mut core::ffi::c_void;
    unsafe {
        let _ = PostMessageW(hwnd, WM_NULL, 0, 0);
    }
}

#[cfg(not(windows))]
fn wake_event_loop(_state: &Rc<RefCell<Shell>>) {}


/// 活动标签后退/前进（⋯ 菜单、Alt+←/→、鼠标侧键都走这里）。
fn navigate_history(state: &Rc<RefCell<Shell>>, back: bool) {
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


fn handle_command(state: &Rc<RefCell<Shell>>, raw: &str) {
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
            // theme:<dark|light>:<#rrggbb?>
            let rest = argument.unwrap_or("");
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

#[derive(Clone)]
struct DownloadRecord {
    id: u32,
    /// 保存后的文件名（选路径后取文件名；未选前是建议名）。
    name: String,
    /// 最终保存路径（ResultFilePath）。
    path: String,
    url: String,
    /// TotalBytesToReceive；-1 = 未知（没有 Content-Length）。
    total: i64,
    received: i64,
    /// running | completed | interrupted
    state: &'static str,
    interrupt_reason: i32,
    started_at: u64,
    finished_at: u64,
}

struct DownloadsStore {
    next_id: u32,
    items: Vec<DownloadRecord>,
}

fn downloads_store() -> &'static Mutex<DownloadsStore> {
    static STORE: std::sync::OnceLock<Mutex<DownloadsStore>> = std::sync::OnceLock::new();
    STORE.get_or_init(|| {
        let mut store = DownloadsStore {
            next_id: 1,
            items: Vec::new(),
        };
        load_downloads_into(&mut store);
        Mutex::new(store)
    })
}

/// 拿下载记录表的锁；某个线程 panic 过也不让整张表跟着失效。
fn downloads_lock() -> std::sync::MutexGuard<'static, DownloadsStore> {
    downloads_store().lock().unwrap_or_else(|error| error.into_inner())
}

/// 下载记录的落盘路径：`~/.dsh/storages/dsh-pwa/downloads.json`（与 settings 同目录），
/// 不可写时退回 `%LOCALAPPDATA%\dsh-magica-pwa\downloads.json`。
fn downloads_store_path() -> PathBuf {
    data_dir().join("downloads.json")
}

fn write_downloads_atomic(path: &PathBuf, text: &str) -> std::io::Result<()> {
    // 先写临时文件再改名：避免进程在写一半时退出把记录文件写坏。
    let temp = path.with_extension("json.tmp");
    std::fs::write(&temp, text)?;
    std::fs::rename(&temp, path)?;
    Ok(())
}

/// 持久化文件内容：`{"nextId": N, "downloads": [最新在前...]}`（最多 200 条）。
fn downloads_file_json(store: &DownloadsStore) -> String {
    let mut records: Vec<&DownloadRecord> = store.items.iter().collect();
    records.sort_by(|a, b| {
        b.started_at
            .cmp(&a.started_at)
            .then_with(|| b.id.cmp(&a.id))
    });
    let mut out = format!("{{\"nextId\":{},\"downloads\":[", store.next_id);
    for (index, record) in records.iter().take(200).enumerate() {
        if index > 0 {
            out.push(',');
        }
        out.push_str(&download_record_json(record));
    }
    out.push_str("]}\n");
    out
}

fn persist_downloads() -> std::io::Result<()> {
    let text = {
        let store = downloads_lock();
        downloads_file_json(&store)
    };
    let path = downloads_store_path();
    match write_downloads_atomic(&path, &text) {
        Ok(()) => Ok(()),
        Err(error) => {
            let fallback = data_dir().join("downloads.json");
            if fallback != path {
                write_downloads_atomic(&fallback, &text)?;
                log(&format!("下载记录已改写到回退路径：{}", fallback.display()));
                Ok(())
            } else {
                Err(error)
            }
        }
    }
}

/// 进度更新很密集：进度最多每 500ms 落盘一次，状态变化（开始/完成/失败）强制落盘。
fn maybe_persist_downloads(force: bool) {
    static LAST: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let now = now_ms();
    if !force {
        let last = LAST.load(std::sync::atomic::Ordering::Relaxed);
        if now.saturating_sub(last) < 500 {
            return;
        }
    }
    LAST.store(now, std::sync::atomic::Ordering::Relaxed);
    if let Err(error) = persist_downloads() {
        log(&format!("写下载记录失败：{error}"));
    }
}

/// 从磁盘读回下载记录。上次退出时还是 running 的按「已中断（应用退出）」处理。
fn load_downloads_into(store: &mut DownloadsStore) {
    let (path, text) = {
        let primary = downloads_store_path();
        let mut found = std::fs::read_to_string(&primary).ok().map(|text| (primary.clone(), text));
        if found.is_none() {
            let fallback = data_dir().join("downloads.json");
            if fallback != primary {
                found = std::fs::read_to_string(&fallback)
                    .ok()
                    .map(|text| (fallback, text));
            }
        }
        match found {
            Some(value) => value,
            None => return,
        }
    };
    log(&format!("读回下载记录：{}", path.display()));
    let mut changed = false;
    if let Some(next) = json_i64(&text, &["nextId"]) {
        store.next_id = next.max(1) as u32;
    }
    for object in json_objects_in_array(&text, "downloads") {
        let Some(id) = json_i64(object, &["id"]) else {
            continue;
        };
        let raw_state = json_text(object, &["state"]).unwrap_or_default();
        let mut reason = json_i64(object, &["interruptReason"]).unwrap_or(0) as i32;
        let mut finished_at = json_i64(object, &["finishedAt"]).unwrap_or(0).max(0) as u64;
        let state: &'static str = match raw_state.as_str() {
            "completed" => "completed",
            "interrupted" => "interrupted",
            // 上次退出时还在进行中的：重启后标记为中断（原因 27 = 应用退出）。
            _ => {
                changed = true;
                reason = 27;
                if finished_at == 0 {
                    finished_at = now_ms();
                }
                "interrupted"
            }
        };
        let started_at = json_i64(object, &["startedAt"]).unwrap_or(0) as u64;
        store.items.push(DownloadRecord {
            id: id.max(1) as u32,
            name: json_text(object, &["name"]).unwrap_or_else(|| "下载".to_string()),
            path: json_text(object, &["path"]).unwrap_or_default(),
            url: json_text(object, &["url"]).unwrap_or_default(),
            total: json_i64(object, &["total"]).unwrap_or(-1),
            received: json_i64(object, &["received"]).unwrap_or(0),
            state,
            interrupt_reason: reason,
            started_at: started_at.max(1),
            finished_at,
        });
    }
    let max_id = store.items.iter().map(|record| record.id).max().unwrap_or(0);
    store.next_id = store.next_id.max(max_id + 1);
    store.items.sort_by(|a, b| {
        b.started_at
            .cmp(&a.started_at)
            .then_with(|| b.id.cmp(&a.id))
    });
    store.items.truncate(200);
    if changed {
        log("下载记录：上次未完成的下载已标记为中断");
    }
}

/// 读 `"key": [ {...}, {...} ]` 里的每个对象文本。
fn json_objects_in_array<'a>(text: &'a str, key: &str) -> Vec<&'a str> {
    let mut out = Vec::new();
    let Some(at) = json_value_start(text, &[key]) else {
        return out;
    };
    let src = &text[at..];
    if !src.starts_with('[') {
        return out;
    }
    let mut depth = 0i32;
    let mut in_string = false;
    let mut escaped = false;
    let mut start: Option<usize> = None;
    for (index, ch) in src.char_indices() {
        if in_string {
            if escaped {
                escaped = false;
            } else if ch == '\\' {
                escaped = true;
            } else if ch == '"' {
                in_string = false;
            }
            continue;
        }
        match ch {
            '"' => in_string = true,
            '{' => {
                if depth == 0 {
                    start = Some(index);
                }
                depth += 1;
            }
            '}' => {
                depth -= 1;
                if depth == 0 {
                    if let Some(begin) = start {
                        out.push(&src[begin..=index]);
                    }
                    start = None;
                }
            }
            ']' if depth == 0 => break,
            _ => {}
        }
    }
    out
}

fn json_i64(text: &str, keys: &[&str]) -> Option<i64> {
    let at = json_value_start(text, keys)?;
    let rest = &text[at..];
    let end = rest
        .find(|c: char| !(c.is_ascii_digit() || c == '-'))
        .unwrap_or(rest.len());
    rest[..end].parse::<i64>().ok()
}

/// 超上限（200 条）时丢弃最旧的记录；不会丢掉正在进行的下载。
fn trim_downloads(store: &mut DownloadsStore) {
    while store.items.len() > 200 {
        let victim = store
            .items
            .iter()
            .enumerate()
            .filter(|(_, record)| record.state != "running")
            .min_by_key(|(_, record)| record.started_at)
            .map(|(index, _)| index)
            .or_else(|| {
                store
                    .items
                    .iter()
                    .enumerate()
                    .min_by_key(|(_, record)| record.started_at)
                    .map(|(index, _)| index)
            });
        match victim {
            Some(index) => {
                store.items.remove(index);
            }
            None => break,
        }
    }
}

fn download_begin(url: &str, name: &str, path: &str) -> u32 {
    let id = {
        let mut store = downloads_lock();
        let id = store.next_id;
        store.next_id += 1;
        store.items.push(DownloadRecord {
            id,
            name: name.to_string(),
            path: path.to_string(),
            url: url.to_string(),
            total: -1,
            received: 0,
            state: "running",
            interrupt_reason: 0,
            started_at: now_ms(),
            finished_at: 0,
        });
        trim_downloads(&mut store);
        id
    };
    maybe_persist_downloads(true);
    id
}

fn download_snapshot(id: u32) -> Option<DownloadRecord> {
    let store = downloads_lock();
    store.items.iter().find(|item| item.id == id).cloned()
}

fn update_download(
    id: u32,
    update: impl FnOnce(&mut DownloadRecord),
) -> Option<DownloadRecord> {
    let mut store = downloads_lock();
    let item = store.items.iter_mut().find(|item| item.id == id)?;
    update(item);
    Some(item.clone())
}

/// 下载中断原因码 → 给用户看的中文说明（对应 COREWEBVIEW2_DOWNLOAD_INTERRUPT_REASON）。
fn interrupt_reason_text(code: i32) -> &'static str {
    match code {
        0 => "",
        1 => "文件写入失败",
        2 => "没有写入权限",
        3 => "磁盘空间不足",
        4 => "文件名过长",
        5 => "文件过大",
        6 | 8 | 9 => "被安全策略拦截",
        7 => "文件暂时不可写",
        10 => "下载内容被截断",
        11 => "文件校验失败",
        12 => "网络错误",
        13 => "网络超时",
        14 => "网络断开",
        15 => "服务器不可用",
        16 => "请求无效",
        17 => "服务器错误",
        18 => "服务器不支持分段下载",
        19 => "服务器响应内容异常",
        20 => "服务器要求身份验证",
        21 => "证书有问题",
        22 => "服务器拒绝访问",
        23 => "服务器响应异常",
        24 => "内容长度不匹配",
        25 => "跨域重定向被拒绝",
        26 => "已取消下载",
        27 => "应用退出",
        28 => "下载已暂停",
        29 => "下载进程崩溃",
        _ => "下载中断",
    }
}

/// 一条下载记录 → JSON（`/downloads.json` 与标题栏浮层共用同一套字段）。
fn download_record_json(record: &DownloadRecord) -> String {
    let error = if record.state == "interrupted" {
        let text = interrupt_reason_text(record.interrupt_reason);
        if text.is_empty() { "下载中断".to_string() } else { text.to_string() }
    } else {
        String::new()
    };
    format!(
        "{{\"id\":{},\"name\":{},\"path\":{},\"url\":{},\"total\":{},\"received\":{},\"state\":{},\"interruptReason\":{},\"error\":{},\"startedAt\":{},\"finishedAt\":{}}}",
        record.id,
        json_string(&record.name),
        json_string(&record.path),
        json_string(&record.url),
        record.total,
        record.received,
        json_string(record.state),
        record.interrupt_reason,
        json_string(&error),
        record.started_at,
        record.finished_at,
    )
}

fn downloads_json() -> String {
    let store = downloads_lock();
    let mut records: Vec<&DownloadRecord> = store.items.iter().collect();
    records.sort_by(|a, b| {
        b.started_at
            .cmp(&a.started_at)
            .then_with(|| b.id.cmp(&a.id))
    });
    let mut out = String::from("{\"downloads\":[");
    for (index, record) in records.iter().take(200).enumerate() {
        if index > 0 {
            out.push(',');
        }
        out.push_str(&download_record_json(record));
    }
    out.push_str("],\"theme\":");
    out.push_str(&json_string(&theme_mode()));
    out.push_str(",\"barBg\":");
    out.push_str(&json_string(&theme_bar()));
    out.push('}');
    out
}

/// 当前标题栏主题（`downloads` 页据此切深浅色；默认按 chrome 页的深色）。
/// 状态必须是模块级共享的：读写函数各自写 `static` 会各持一份，永远读不到更新。
static THEME_MODE: std::sync::OnceLock<Mutex<String>> = std::sync::OnceLock::new();
static THEME_BAR: std::sync::OnceLock<Mutex<String>> = std::sync::OnceLock::new();

fn theme_mode() -> String {
    THEME_MODE
        .get_or_init(|| Mutex::new("dark".to_string()))
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .clone()
}

fn set_theme_mode(mode: &str) {
    let store = THEME_MODE.get_or_init(|| Mutex::new("dark".to_string()));
    let mut guard = store.lock().unwrap_or_else(|error| error.into_inner());
    if guard.as_str() != mode {
        *guard = mode.to_string();
    }
}

/// 标题栏当前底色（`--bar` 的实际值，默认深色 #16181d / 浅色 #ffffff）；
/// 「我的下载」页背景要与标题栏一致，所以通过 `/downloads.json` 的 `barBg` 提供给页面。
fn theme_bar() -> String {
    THEME_BAR
        .get_or_init(|| Mutex::new("#16181d".to_string()))
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .clone()
}

fn set_theme_bar(color: &str) {
    let store = THEME_BAR.get_or_init(|| Mutex::new("#16181d".to_string()));
    let mut guard = store.lock().unwrap_or_else(|error| error.into_inner());
    if guard.as_str() != color {
        *guard = color.to_string();
    }
}

/// 主题持久化：重启时标题栏/占位页/新标签首帧直接用上次的明暗与底色，避免白一下黑一下。
fn theme_file() -> PathBuf {
    config_dir().join("theme.json")
}

fn sanitize_css_color(color: &str) -> Option<String> {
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

fn load_persisted_theme() {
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

fn persist_theme() {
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
fn parse_css_color(text: &str) -> Option<(u8, u8, u8)> {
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

fn theme_rgba() -> (u8, u8, u8, u8) {
    let dark = theme_mode() == "dark";
    let (r, g, b) = parse_css_color(&theme_bar())
        .unwrap_or(if dark { (22, 24, 29) } else { (255, 255, 255) });
    (r, g, b, 255)
}

fn push_download_overlay(state: &Rc<RefCell<Shell>>, record: &DownloadRecord) {
    let shell = state.borrow();
    if let Some(chrome) = shell.chrome.as_ref() {
        let payload = download_record_json(record);
        let _ = chrome.evaluate_script(&format!(
            "window.__download && window.__download({payload})"
        ));
    }
}

/// 取路径最后一段（文件名）。同时接受 `\` 与 `/`。
fn file_name_of(path: &str) -> String {
    path.rsplit(['\\', '/'])
        .next()
        .unwrap_or("")
        .trim()
        .to_string()
}

/// 「下载」目录：优先系统 Known Folder（可能被重定向），退回 `%USERPROFILE%\Downloads`。
fn downloads_dir() -> String {
    #[cfg(windows)]
    unsafe {
        use windows_sys::Win32::System::Com::CoTaskMemFree;
        use windows_sys::Win32::UI::Shell::{
            FOLDERID_Downloads, KF_FLAG_DEFAULT, SHGetKnownFolderPath,
        };
        let mut raw: windows_sys::core::PWSTR = std::ptr::null_mut();
        let hr = SHGetKnownFolderPath(
            &FOLDERID_Downloads,
            KF_FLAG_DEFAULT as u32,
            std::ptr::null_mut(),
            &mut raw,
        );
        if hr == 0 && !raw.is_null() {
            let mut len = 0usize;
            while *raw.add(len) != 0 {
                len += 1;
            }
            let text = String::from_utf16_lossy(std::slice::from_raw_parts(raw, len));
            CoTaskMemFree(raw as *const core::ffi::c_void);
            if !text.is_empty() {
                return text;
            }
        }
    }
    if let Ok(home) = std::env::var("USERPROFILE") {
        if !home.is_empty() {
            return std::path::PathBuf::from(home)
                .join("Downloads")
                .display()
                .to_string();
        }
    }
    String::new()
}

/// 用 explorer 打开目录 / 在目录中选中文件。
fn open_folder(path: &str) {
    if path.is_empty() {
        return;
    }
    #[cfg(windows)]
    {
        let _ = Command::new("explorer").arg(path).spawn();
    }
    #[cfg(not(windows))]
    let _ = path;
}

/// 下载页 / 标题栏浮层的「在文件夹中查看」：按记录 id 找到路径并让 explorer 选中它。
fn reveal_download(id: u32) {
    let Some(record) = download_snapshot(id) else {
        log(&format!("downloads-reveal: 找不到下载记录 {id}"));
        return;
    };
    log(&format!("downloads-reveal: id={id} path={}", record.path));
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        if record.path.is_empty() {
            open_folder(&downloads_dir());
            return;
        }
        let path = std::path::Path::new(&record.path);
        if path.exists() {
            let _ = Command::new("explorer")
                .raw_arg(format!("/select,\"{}\"", path.display()))
                .spawn();
        } else if let Some(parent) = path.parent() {
            if !parent.as_os_str().is_empty() && parent.exists() {
                open_folder(&parent.to_string_lossy());
            } else {
                open_folder(&downloads_dir());
            }
        } else {
            open_folder(&downloads_dir());
        }
    }
    #[cfg(not(windows))]
    let _ = record;
}

/// 用系统默认程序打开已完成的下载文件。
fn open_download(id: u32) {
    let Some(record) = download_snapshot(id) else {
        log(&format!("downloads-open: 找不到下载记录 {id}"));
        return;
    };
    if record.state != "completed" {
        log(&format!("downloads-open: 下载未完成，忽略（id={id}）"));
        return;
    }
    log(&format!("downloads-open: id={id} path={}", record.path));
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::UI::Shell::ShellExecuteW;
        if record.path.is_empty() {
            log("downloads-open: 路径为空，忽略");
            return;
        }
        if !std::path::Path::new(&record.path).exists() {
            log(&format!("downloads-open: 文件已不存在：{}", record.path));
            reveal_download(id);
            return;
        }
        let verb: Vec<u16> = "open\0".encode_utf16().collect();
        let file: Vec<u16> = std::ffi::OsStr::new(&record.path)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        // ShellExecuteW 返回值 ≤32 表示失败；比 cmd /C start 更稳（含空格/括号/中文的路径）。
        let result = unsafe {
            ShellExecuteW(
                std::ptr::null_mut(),
                verb.as_ptr(),
                file.as_ptr(),
                std::ptr::null(),
                std::ptr::null(),
                1,
            )
        } as isize;
        if result <= 32 {
            log(&format!(
                "downloads-open: ShellExecuteW 失败（返回 {result}），改用资源管理器查看"
            ));
            reveal_download(id);
        } else {
            log(&format!("downloads-open: ShellExecuteW 成功（返回 {result}）"));
        }
    }
    #[cfg(not(windows))]
    let _ = record;
}

// 下载操作与事件处理器的常驻容器。COM 在 add_* 时会自己 AddRef，但这里再保一份，
// 避免它被提前释放；下载结束（completed/interrupted）后移除。只在主线程访问
// （事件回调在 UI 线程派发），所以用线程本地表，不需要 Send。
#[cfg(windows)]
thread_local! {
    static DOWNLOAD_OBJECTS: RefCell<std::collections::HashMap<u32, Vec<Box<dyn std::any::Any>>>> =
        RefCell::new(std::collections::HashMap::new());
    // 取消下载需要拿到 DownloadOperation 本体（Any 表里取不到具体类型）。
    static DOWNLOAD_OPERATIONS: RefCell<
        std::collections::HashMap<
            u32,
            webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2DownloadOperation,
        >,
    > = RefCell::new(std::collections::HashMap::new());
static CANCEL_RETRIES: RefCell<Vec<(u32, std::time::Instant, u8)>> = RefCell::new(Vec::new());
}

#[cfg(windows)]
fn keep_download_object(id: u32, object: Box<dyn std::any::Any>) {
    DOWNLOAD_OBJECTS.with(|map| {
        map.borrow_mut().entry(id).or_default().push(object);
    });
}

#[cfg(windows)]
fn release_download_objects(id: u32) {
    DOWNLOAD_OBJECTS.with(|map| {
        map.borrow_mut().remove(&id);
    });
    DOWNLOAD_OPERATIONS.with(|map| {
        map.borrow_mut().remove(&id);
    });
}

/// 「取消下载」：调用 DownloadOperation::Cancel，状态会变成 interrupted（原因码 26）。
fn cancel_download(id: u32) {
    #[cfg(windows)]
    {
        let operation = DOWNLOAD_OPERATIONS
            .with(|map| map.borrow().get(&id).cloned());
        match operation {
            Some(operation) => {
                log(&format!("downloads-cancel: id={id}"));
            if let Err(error) = unsafe { operation.Cancel() } {
                log(&format!("取消下载失败（id={id}）：{error}"));
            } else {
                // WebView2 偶发 Cancel() 成功但 StateChanged 不来：登记兜底轮询。
                schedule_cancel_retry(id);
            }
            }
            None => log(&format!("downloads-cancel: 没有进行中的下载 {id}")),
        }
    }
    #[cfg(not(windows))]
    let _ = id;
}

/// 登记一个取消下载的兜底检查（见 poll_cancelled_downloads）。
#[cfg(windows)]
fn schedule_cancel_retry(id: u32) {
    CANCEL_RETRIES.with(|slot| {
        let mut list = slot.borrow_mut();
        let next = std::time::Instant::now() + std::time::Duration::from_millis(350);
        if let Some(item) = list.iter_mut().find(|item| item.0 == id) {
            item.1 = next;
            item.2 = 1;
        } else {
            list.push((id, next, 1));
        }
    });
}

/// 取消下载的兜底轮询：WebView2 偶发 Cancel() 返回成功但 StateChanged 不推送
/// （实测连续测试里约 1/5 概率卡在 running）。事件循环每 1.2s 检查：
/// 状态已结束就主动刷新记录；仍在进行就再发一次 Cancel，最多 4 次。
#[cfg(windows)]
fn poll_cancelled_downloads(state: &Rc<RefCell<Shell>>) {
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        COREWEBVIEW2_DOWNLOAD_STATE, COREWEBVIEW2_DOWNLOAD_STATE_COMPLETED,
        COREWEBVIEW2_DOWNLOAD_STATE_INTERRUPTED,
    };
    let due: Vec<u32> = CANCEL_RETRIES.with(|slot| {
        let list = slot.borrow();
        let now = std::time::Instant::now();
        list.iter().filter(|item| now >= item.1).map(|item| item.0).collect()
    });
    for id in due {
        let Some(operation) = DOWNLOAD_OPERATIONS.with(|map| map.borrow().get(&id).cloned()) else {
            CANCEL_RETRIES.with(|slot| slot.borrow_mut().retain(|item| item.0 != id));
            continue;
        };
        let mut download_state = COREWEBVIEW2_DOWNLOAD_STATE::default();
        let _ = unsafe { operation.State(&mut download_state) };
        if download_state == COREWEBVIEW2_DOWNLOAD_STATE_COMPLETED
            || download_state == COREWEBVIEW2_DOWNLOAD_STATE_INTERRUPTED
        {
            refresh_download(state, id, &operation);
            CANCEL_RETRIES.with(|slot| slot.borrow_mut().retain(|item| item.0 != id));
            continue;
        }
        let retried = CANCEL_RETRIES.with(|slot| {
            let mut list = slot.borrow_mut();
            let Some(item) = list.iter_mut().find(|item| item.0 == id) else {
                return false;
            };
            if item.2 >= 4 {
                log(&format!("取消下载重试 4 次仍未中断（id={id}）"));
                return false;
            }
            let _ = unsafe { operation.Cancel() };
            item.2 += 1;
            item.1 = std::time::Instant::now() + std::time::Duration::from_millis(350);
            true
        });
        if !retried {
            CANCEL_RETRIES.with(|slot| slot.borrow_mut().retain(|item| item.0 != id));
        }
    }
}

#[cfg(not(windows))]
fn poll_cancelled_downloads(_state: &Rc<RefCell<Shell>>) {}


/// 从 DownloadOperation 读当前状态并写回记录 + 通知标题栏。
#[cfg(windows)]
fn refresh_download(
    state: &Rc<RefCell<Shell>>,
    id: u32,
    operation: &webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2DownloadOperation,
) {
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        COREWEBVIEW2_DOWNLOAD_STATE_COMPLETED, COREWEBVIEW2_DOWNLOAD_STATE_INTERRUPTED,
    };
    let mut total: i64 = -1;
    let _ = unsafe { operation.TotalBytesToReceive(&mut total) };
    let mut received: i64 = 0;
    let _ = unsafe { operation.BytesReceived(&mut received) };
    let mut download_state =
        webview2_com::Microsoft::Web::WebView2::Win32::COREWEBVIEW2_DOWNLOAD_STATE::default();
    let _ = unsafe { operation.State(&mut download_state) };
    let mut reason = webview2_com::Microsoft::Web::WebView2::Win32::COREWEBVIEW2_DOWNLOAD_INTERRUPT_REASON::default();
    let _ = unsafe { operation.InterruptReason(&mut reason) };
    let mut path_ptr = windows_core::PWSTR::null();
    let path = if unsafe { operation.ResultFilePath(&mut path_ptr) }.is_ok() {
        webview2_com::take_pwstr(path_ptr)
    } else {
        String::new()
    };
    let next_state = if download_state == COREWEBVIEW2_DOWNLOAD_STATE_COMPLETED {
        "completed"
    } else if download_state == COREWEBVIEW2_DOWNLOAD_STATE_INTERRUPTED {
        "interrupted"
    } else {
        "running"
    };
    let finished = next_state != "running";
    let record = update_download(id, |item| {
        item.total = total;
        item.received = received;
        item.state = next_state;
        item.interrupt_reason = reason.0;
        if !path.is_empty() {
            item.path = path;
        }
        if finished && item.finished_at == 0 {
            item.finished_at = now_ms();
        }
    });
    maybe_persist_downloads(finished);
    if let Some(record) = record {
        push_download_overlay(state, &record);
        if finished {
            let outcome = if record.state == "completed" {
                "完成"
            } else if record.interrupt_reason == 26 {
                "取消"
            } else {
                "失败"
            };
            log(&format!(
                "下载{outcome}：id={} {} -> {}（收到 {}/{} 字节）",
                record.id,
                record.name,
                record.path,
                record.received,
                record.total,
            ));
            release_download_objects(id);
        }
    }
}

/// 订阅某个下载操作的进度/状态变化事件，并保留对象引用。
#[cfg(windows)]
fn register_download_events(
    state: &Rc<RefCell<Shell>>,
    id: u32,
    operation: &webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2DownloadOperation,
) {
    use webview2_com::{BytesReceivedChangedEventHandler, StateChangedEventHandler};
    let bytes_state = Rc::clone(state);
    let bytes_handler = BytesReceivedChangedEventHandler::create(Box::new(move |op, _| {
        if let Some(op) = op {
            refresh_download(&bytes_state, id, &op);
        }
        Ok(())
    }));
    let state_state = Rc::clone(state);
    let state_handler = StateChangedEventHandler::create(Box::new(move |op, _| {
        if let Some(op) = op {
            refresh_download(&state_state, id, &op);
        }
        Ok(())
    }));
    let mut bytes_token = 0i64;
    let mut state_token = 0i64;
    if let Err(error) = unsafe { operation.add_BytesReceivedChanged(&bytes_handler, &mut bytes_token) }
    {
        log(&format!("add_BytesReceivedChanged 失败：{error}"));
    }
    if let Err(error) = unsafe { operation.add_StateChanged(&state_handler, &mut state_token) } {
        log(&format!("add_StateChanged 失败：{error}"));
    }
    keep_download_object(id, Box::new(operation.clone()));
    keep_download_object(id, Box::new(bytes_handler));
    keep_download_object(id, Box::new(state_handler));
    DOWNLOAD_OPERATIONS.with(|map| {
        map.borrow_mut().insert(id, operation.clone());
    });
}

/// 处理一次 DownloadStarting（不弹对话框、不改保存路径）：记录默认落盘路径、订阅进度事件。
///
/// wry 0.58 默认就注册了一个 DownloadStarting 处理器，把 ResultFilePath 设为 WebView2 给出的
/// 默认路径（Downloads）并 SetHandled(true)，所以默认下载 UI 本来就不会出现。这里不碰
/// ResultFilePath，只额外挂进度监听 + 通知标题栏 toast。
#[cfg(windows)]
fn handle_download_starting(
    state: &Rc<RefCell<Shell>>,
    args: webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2DownloadStartingEventArgs,
) {
    use windows_core::PWSTR;
    // 隐藏 WebView2 默认下载 UI：Handled=true 只影响默认下载浮窗，不改保存路径、不取消下载。
    // 不设 ResultFilePath（保持默认保存到 Downloads），不设 Cancel。
    match unsafe { args.SetHandled(true) } {
        Ok(()) => log("DownloadStarting: 默认下载 UI 已隐藏（Handled=true）"),
        Err(error) => log(&format!("DownloadStarting SetHandled 失败：{error}")),
    }
    let mut path_ptr = PWSTR::null();
    let default_path = if unsafe { args.ResultFilePath(&mut path_ptr) }.is_ok() {
        webview2_com::take_pwstr(path_ptr)
    } else {
        String::new()
    };
    let operation = unsafe { args.DownloadOperation() };
    let url = match &operation {
        Ok(op) => {
            let mut uri_ptr = PWSTR::null();
            if unsafe { op.Uri(&mut uri_ptr) }.is_ok() {
                webview2_com::take_pwstr(uri_ptr)
            } else {
                String::new()
            }
        }
        Err(_) => String::new(),
    };
    let mut name = file_name_of(&default_path);
    if name.is_empty() {
        name = "download".to_string();
    }
    log(&format!("下载请求：{name}（默认路径 {default_path}）"));
    let id = download_begin(&url, &name, &default_path);
    match operation {
        Ok(op) => register_download_events(state, id, &op),
        Err(error) => log(&format!("取 DownloadOperation 失败（无进度）：{error}")),
    }
    if let Some(record) = download_snapshot(id) {
        push_download_overlay(state, &record);
    }
}

/// 给标签 WebView 挂上自己的 DownloadStarting 事件（用 WebView2 原生接口，wry 0.58 的
/// with_download_started_handler 拿不到进度，而且默认处理器静默落盘）。
#[cfg(windows)]
fn install_download_handler(state: &Rc<RefCell<Shell>>, view: &WebView) {
    use webview2_com::DownloadStartingEventHandler;
    use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2_4;
    use wry::WebViewExtWindows;
    use windows_core::Interface;
    let core = view.webview();
    let webview4: ICoreWebView2_4 = match core.cast() {
        Ok(webview) => webview,
        Err(error) => {
            log(&format!("下载处理注册失败（cast ICoreWebView2_4）：{error}"));
            return;
        }
    };
    let callback_state = Rc::clone(state);
    let handler = DownloadStartingEventHandler::create(Box::new(move |_sender, args| {
        let Some(args) = args else {
            return Ok(());
        };
        guard("download-starting", || handle_download_starting(&callback_state, args));
        Ok(())
    }));
    let mut token = 0i64;
    match unsafe { webview4.add_DownloadStarting(&handler, &mut token) } {
        Ok(()) => log("下载监听已注册（标签 WebView）"),
        Err(error) => log(&format!("add_DownloadStarting 失败：{error}")),
    }
}

#[cfg(not(windows))]
fn install_download_handler(_state: &Rc<RefCell<Shell>>, _view: &WebView) {}

/// 注册 WebView2 ProcessFailed（标准能力，等价于 Chrome 的 render-process-gone 处理）：
/// 渲染进程崩溃/无响应时写日志，并排进 UI 队列自动恢复；浏览器进程退出时重建桌面壳。
#[cfg(windows)]
fn install_process_failed_handler(state: &Rc<RefCell<Shell>>, view: &WebView, tab_id: Option<u32>) {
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
fn install_process_failed_handler(_state: &Rc<RefCell<Shell>>, _view: &WebView, _tab_id: Option<u32>) {}

/// 复用池/占位页签刚载入新页面后需要清空历史的标签 id（在 NavigationCompleted 时处理）。
static PENDING_HISTORY_RESET: std::sync::Mutex<Vec<u32>> = std::sync::Mutex::new(Vec::new());

fn mark_history_reset(tab_id: u32) {
    if let Ok(mut pending) = PENDING_HISTORY_RESET.lock() {
        if !pending.contains(&tab_id) {
            pending.push(tab_id);
        }
    }
}

fn take_history_reset(tab_id: u32) -> bool {
    if let Ok(mut pending) = PENDING_HISTORY_RESET.lock() {
        if let Some(index) = pending.iter().position(|id| *id == tab_id) {
            pending.remove(index);
            return true;
        }
    }
    false
}

/// 复用池里的 WebView 会保留上一个页签的导航历史：新页签载入首帧后清空历史
/// （Chrome 新标签没有「后退到已关闭页签」），用 CDP 的 Page.resetNavigationHistory。
#[cfg(windows)]
fn install_history_reset_handler(state: &Rc<RefCell<Shell>>, view: &WebView, tab_id: u32) {
    use webview2_com::CallDevToolsProtocolMethodCompletedHandler;
    use webview2_com::NavigationCompletedEventHandler;
    use wry::WebViewExtWindows;
    let core = view.webview();
    let callback_state = Rc::clone(state);
    let handler = NavigationCompletedEventHandler::create(Box::new(move |sender, _args| {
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
fn install_history_reset_handler(_state: &Rc<RefCell<Shell>>, _view: &WebView, _tab_id: u32) {}


/// 「⋯」的原生弹出菜单。
///
/// 标题栏 WebView 只有 38px 高，HTML 下拉菜单会被这块区域裁掉；原生菜单画在窗口之外，
/// 用系统默认程序打开 URL（浏览器）。
///
/// 走 `explorer.exe` 而不是 `ShellExecuteW`：壳有可能以**管理员身份**运行（从提权终端启动时），
/// 而 Edge/Chrome 的既有实例是普通权限；提权进程把 URL 交给非提权浏览器会被 Windows 拒绝，
/// 弹出「Edge 未响应，因为现有实例正在以提升的权限运行」。交给 explorer 代理就回到用户会话。
/// 找一个已安装的 Chromium 系浏览器：优先 Chrome，其次 Edge。
///
/// 只看常见安装路径，读注册表会更"全"但依赖更多 API；这两个位置覆盖了绝大多数安装。
fn browser_exe() -> Option<std::path::PathBuf> {
    use std::path::PathBuf;

    let mut roots: Vec<PathBuf> = Vec::new();
    for key in ["ProgramFiles", "ProgramFiles(x86)", "LocalAppData"] {
        if let Some(base) = std::env::var_os(key) {
            roots.push(PathBuf::from(base));
        }
    }

    for root in &roots {
        let chrome = root
            .join("Google")
            .join("Chrome")
            .join("Application")
            .join("chrome.exe");
        if chrome.is_file() {
            return Some(chrome);
        }
    }
    for root in &roots {
        let edge = root
            .join("Microsoft")
            .join("Edge")
            .join("Application")
            .join("msedge.exe");
        if edge.is_file() {
            return Some(edge);
        }
    }
    None
}

fn open_url(url: &str) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        use std::process::Command;

        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        match browser_exe() {
            Some(browser) => {
                // 直接起浏览器进程：Chrome 优先，没装才退 Edge。
                let name = browser
                    .file_name()
                    .map(|n| n.to_string_lossy().to_string())
                    .unwrap_or_default();
                let launched = Command::new(&browser)
                    .arg(url)
                    .creation_flags(CREATE_NO_WINDOW)
                    .spawn();
                match launched {
                    Ok(_) => log(&format!("已用 {name} 打开：{url}")),
                    Err(error) => log(&format!("启动 {name} 失败：{error}（{url}）")),
                }
            }
            None => {
                // 一个都没装：交给 explorer 按默认关联打开。
                let launched = Command::new("explorer.exe")
                    .arg(url)
                    .creation_flags(CREATE_NO_WINDOW)
                    .spawn();
                match launched {
                    Ok(_) => log(&format!("未找到 Chrome/Edge，交给默认程序打开：{url}")),
                    Err(error) => log(&format!("打开浏览器失败：{error}（{url}）")),
                }
            }
        }
    }
    #[cfg(not(windows))]
    let _ = url;
}

/// 天然不受限，而且以后加条目只是多一行 `AppendMenuW`。
///
/// @returns 选中的命令 id；点空白关闭时返回 0。
#[cfg(windows)]
fn popup_menu(window: &Window) -> u32 {
    popup_menu_with(
        window,
        &[
            (1u32, "刷新当前页面\tF5"),
            (2, "全部重新加载"),
            (3, "重启 dsh web"),
            (4, "在浏览器中预览"),
            (5, "GitHub 仓库"),
            (6, "开发者工具"),
        ],
    )
}

#[cfg(windows)]
fn popup_menu_with(window: &Window, items: &[(u32, &str)]) -> u32 {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use tao::platform::windows::WindowExtWindows;
    use windows_sys::Win32::Foundation::POINT;
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        AppendMenuW, CreatePopupMenu, DestroyMenu, GetCursorPos, MF_SEPARATOR, MF_STRING,
        PostMessageW, SetForegroundWindow, TPM_LEFTALIGN, TPM_RETURNCMD, TPM_TOPALIGN,
        TrackPopupMenuEx, WM_NULL,
    };

    fn wide(text: &str) -> Vec<u16> {
        OsStr::new(text)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect()
    }

    let hwnd = window.hwnd() as _;
    unsafe {
        let menu = CreatePopupMenu();
        if menu.is_null() {
            return 0;
        }
        // 分隔线由调用方决定的条目顺序来定：在第 4 条与第 6 条之前各插一条。
        for (index, (id, label)) in items.iter().enumerate() {
            if items.len() > 4 && (index == 3 || index == 5) {
                let _ = AppendMenuW(menu, MF_SEPARATOR, 0, std::ptr::null());
            }
            let text = wide(label);
            let _ = AppendMenuW(menu, MF_STRING, *id as usize, text.as_ptr());
        }
        let mut point = POINT { x: 0, y: 0 };
        let _ = GetCursorPos(&mut point);
        // 弹菜单前先把窗口拉到前台，否则点外面不会消失。
        let _ = SetForegroundWindow(hwnd);
        let command = TrackPopupMenuEx(
            menu,
            TPM_RETURNCMD | TPM_LEFTALIGN | TPM_TOPALIGN,
            point.x,
            point.y,
            hwnd,
            std::ptr::null(),
        );
        let _ = PostMessageW(hwnd, WM_NULL, 0, 0);
        let _ = DestroyMenu(menu);
        command as u32
    }
}

#[cfg(not(windows))]
fn popup_menu(_window: &Window) -> u32 {
    0
}

// ── 标题栏页面的 loopback 服务 ─────────────────────────────────────────────

/// 测试用慢速下载的 reader：每吐 256KB 才 sleep 150ms（仅 `/__slow_download_test` 使用）。
/// 注意不能每次 `read` 都 sleep：tiny_http 可能用很小的缓冲区调用 read，会把 4MB 拖到几分钟。
struct SlowDownloadReader {
    remaining: usize,
    since_sleep: usize,
}

impl std::io::Read for SlowDownloadReader {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        if self.remaining == 0 {
            return Ok(0);
        }
        let count = buf.len().min(self.remaining).min(256 * 1024);
        buf[..count].fill(0x61);
        self.remaining -= count;
        self.since_sleep += count;
        if self.since_sleep >= 256 * 1024 {
            self.since_sleep = 0;
            thread::sleep(Duration::from_millis(150));
        }
        Ok(count)
    }
}

/// 壳页面服务实际使用的 origin（端口被占时 `serve_shell_pages` 会自动+1，所以动态记录）。
static SHELL_ORIGIN: std::sync::OnceLock<String> = std::sync::OnceLock::new();

fn shell_origin() -> String {
    SHELL_ORIGIN
        .get()
        .cloned()
        .unwrap_or_else(|| format!("http://127.0.0.1:{SHELL_PORT}"))
}

/// 是不是壳自己的「我的下载」页（`http://127.0.0.1:<shell_port>/downloads`）。
fn is_downloads_url(url: &str) -> bool {
    let origin = shell_origin();
    if !url.starts_with(&origin) {
        return false;
    }
    let path = url[origin.len()..]
        .split(['?', '#'])
        .next()
        .unwrap_or("");
    path.trim_end_matches('/') == "/downloads"
}

/// 只发壳自己的静态页：标题栏 HTML/JS、鲸鱼图标、下载页（/downloads + /downloads.json）。
/// 端口被占时自动换一个空闲端口。
fn serve_shell_pages(page: String) -> Result<String, Box<dyn std::error::Error>> {
    let mut port = SHELL_PORT;
    let server = loop {
        match tiny_http::Server::http(SocketAddr::from((Ipv4Addr::LOCALHOST, port))) {
            Ok(server) => break server,
            Err(error) => {
                if port >= SHELL_PORT + 20 {
                    return Err(format!("壳页面端口全都起不来（最后 {port}: {error}）").into());
                }
                port += 1;
            }
        }
    };

    let whale = WHALE_SVG.to_string();
    let script = CHROME_JS.to_string();
    thread::spawn(move || {
        for request in server.incoming_requests() {
            let path = request.url().split('?').next().unwrap_or("/").to_string();
            // 测试钩子：设了 DSH_PWA_TEST_SLOW_DOWNLOAD 才提供 4MB 慢速下载，用来验证进度条/百分比。
            if path == "/__slow_download_test"
                && std::env::var_os("DSH_PWA_TEST_SLOW_DOWNLOAD").is_some()
            {
                let total = 4 * 1024 * 1024usize;
                let mut headers = Vec::new();
                if let Ok(header) = tiny_http::Header::from_bytes(
                    &b"Content-Type"[..],
                    &b"application/octet-stream"[..],
                ) {
                    headers.push(header);
                }
                if let Ok(header) = tiny_http::Header::from_bytes(
                    &b"Content-Disposition"[..],
                    &b"attachment; filename=\"dsh-pwa slow (test).txt\""[..],
                ) {
                    headers.push(header);
                }
                let response = tiny_http::Response::new(
                    tiny_http::StatusCode(200),
                    headers,
                    SlowDownloadReader {
                        remaining: total,
                        since_sleep: 0,
                    },
                    Some(total),
                    None,
                )
                // tiny_http 默认对 ≥32KB 的响应改用 chunked；测试要验证「已知总大小 → 百分比」，
                // 所以强制按 Content-Length 发。
                .with_chunked_threshold(usize::MAX);
                // 慢下载会占住服务线程；放到独立线程里，免得 /downloads.json 轮询被它堵住。
                thread::spawn(move || {
                    let _ = request.respond(response);
                });
                continue;
            }
            let (body, kind, status) = match path.as_str() {
                "/chrome" | "/" => (page.clone(), "text/html; charset=utf-8", 200),
                "/chrome.js" => (script.clone(), "application/javascript; charset=utf-8", 200),
                "/whale.svg" => (whale.clone(), "image/svg+xml", 200),
                "/downloads" => (
                    DOWNLOADS_HTML
                        .replace("__THEME__", &theme_mode())
                        .replace("__BAR_BG__", &theme_bar()),
                    "text/html; charset=utf-8",
                    200,
                ),
                "/downloads.json" => (
                    downloads_json(),
                    "application/json; charset=utf-8",
                    200,
                ),
                _ => ("not found".to_string(), "text/plain; charset=utf-8", 404),
            };
            let header = tiny_http::Header::from_bytes(&b"Content-Type"[..], kind.as_bytes())
                .expect("静态头合法");
            let response = tiny_http::Response::from_string(body)
                .with_status_code(status)
                .with_header(header);
            let _ = request.respond(response);
        }
    });

    let _ = SHELL_ORIGIN.set(format!("http://127.0.0.1:{port}"));
    log(&format!("标题栏页面：http://127.0.0.1:{port}/chrome"));
    Ok(format!("http://127.0.0.1:{port}/chrome"))
}

// ── dsh web ────────────────────────────────────────────────────────────────

fn logical_size(size: PhysicalSize<u32>, scale: f64) -> (f64, f64) {
    let safe_scale = if scale > 0.0 { scale } else { 1.0 };
    (
        size.width as f64 / safe_scale,
        size.height as f64 / safe_scale,
    )
}

/// 仓库地址（⋯ 菜单里的「GitHub 仓库」）。
const GITHUB_URL: &str = "https://github.com/Meiyukichan/madoka";

/// 壳自己的状态目录：优先 `~/.dsh/storages/pwa`，不可写时退回 `%LOCALAPPDATA%\dsh-pwa`。
///
/// 两个都要试的原因：某些环境（受限令牌、沙箱、策略）会拒绝对 `~/.dsh` 的写入，
/// 而进程记录只是运行时辅助数据，不该因为写不了它就让 dsh web 起不来。
fn state_dir() -> Option<PathBuf> {
    if let Some(x) = std::env::var_os("DSH_PWA_STATE_DIR") {
        let d = PathBuf::from(x);
        if std::fs::create_dir_all(&d).is_ok() {
            return Some(d);
        }
    }
    Some(config_dir())
}

/// 记录「我们拉起的那个 dsh web」：pid、端口、带 token 的地址。
///
/// **存 url 是关键**：DSH 的 token 每进程随机生成，`token.json` 只对同一个进程有效。
/// 下次启动若这个实例还活着、token 仍有效，就直接打开它，不必再 spawn 一次。
fn record_runtime(pid: u32, url: &str) {
    let Some(dir) = state_dir() else { return };
    let port = port_from_url(url);
    let started = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|value| value.as_millis())
        .unwrap_or(0);
    // url 带 token：加密后写 urlEnc（DPAPI），不落明文。
    let Some(url_enc) = encrypt_secret(url) else {
        log("runtime.json：地址加密失败，未写进程记录");
        return;
    };
    let record = format!(
        "{{\"pid\":{pid},\"port\":{port},\"urlEnc\":\"{url_enc}\",\"startedAt\":{started},\"cmd\":\"dsh web --port {port} --no-open\"}}\n"
    );
    if let Err(error) = std::fs::write(dir.join("runtime.json"), record) {
        log(&format!("写进程记录失败：{error}"));
    } else {
        log(&format!(
            "dsh web 已登记：pid={pid} port={port} url={}",
            redact_url(url)
        ));
    }
}

/// 读回上次登记的 url（没有就 None）。
fn read_recorded_url() -> Option<String> {
    let dir = state_dir()?;
    let text = std::fs::read_to_string(dir.join("runtime.json")).ok()?;
    if let Some(enc) = json_field(&text, "urlEnc") {
        return decrypt_secret(&enc).filter(|url| !url.is_empty());
    }
    // 旧格式兼容（明文 url）；下次记录时会迁移成 urlEnc。
    let url = json_field(&text, "url")?;
    if url.is_empty() {
        None
    } else {
        Some(url)
    }
}

/// 用一次最小 HTTP 请求确认「这个带 token 的地址真的能进」。
///
/// 只看端口不够：端口在也可能是别的实例，或 token 已随进程重启失效。
fn url_authenticated(url: &str) -> bool {
    use std::io::{Read, Write};
    let Some(rest) = url.strip_prefix("http://") else {
        return false;
    };
    let (authority, path) = match rest.find('/') {
        Some(at) => (&rest[..at], &rest[at..]),
        None => (rest, "/"),
    };
    let Ok(addr) = authority.parse::<SocketAddr>() else {
        return false;
    };
    let Ok(mut stream) = TcpStream::connect_timeout(&addr, Duration::from_millis(600)) else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(Duration::from_millis(1200)));
    let _ = write!(stream, "GET {path} HTTP/1.0\r\nHost: {authority}\r\n\r\n");
    let mut body = String::new();
    let _ = stream.take(64 * 1024).read_to_string(&mut body);
    // 能进时返回应用 HTML；进不去时 DSH 会回一句 authentication required。
    !body.is_empty()
        && !body
            .to_ascii_lowercase()
            .contains("authentication required")
}

/// 主动问一次可见标签的 DOM，读出明暗与底色。
///
/// 为什么不靠页面 post：页面侧的观察器在真实 DSH 页面上是否触发不可控，
/// 而 `evaluate_script` 是同步问一次、结果确定。
/// 取 DSH 地址的「协议://主机:端口」部分，用来判断某个标签是不是 DSH 页面。
/// 判断地址是否属于某个 origin（scheme://host:port）。
///
/// 只作**初始猜测**用：真正判定「是不是 dsh web」靠页面内容上报（见 dsh:<id>:<0|1>），
/// 因为 3082 端口上也可能是 dsh web，而 3080 也可能是别的东西。
fn same_origin(url: &str, base: &str) -> bool {
    if base.is_empty() || !url.starts_with(base) {
        return false;
    }
    match url[base.len()..].chars().next() {
        None => true,
        Some(c) => c == '/' || c == '?' || c == '#',
    }
}
fn dsh_url_base(url: &str) -> String {
    match url.find("://") {
        Some(scheme_end) => {
            let rest = &url[scheme_end + 3..];
            let host_end = rest.find('/').unwrap_or(rest.len());
            format!("{}{}", &url[..scheme_end + 3], &rest[..host_end])
        }
        None => String::new(),
    }
}

fn poll_theme(state: &Rc<RefCell<Shell>>, tx: &std::sync::mpsc::Sender<(u32, String)>) {
    // 回调必须 Send（wry 在 webview 线程上执行），所以不能把 Rc 带进去：
    // 用 channel 把结果送回来，由主线程处理。
    let tx = tx.clone();
    let shell = state.borrow();
    // 主题探测对象：当前标签是 DSH 页面就跟随它，否则回退到 home 标签。
    // 外部站点（如 GitHub）没有 DSH 的主题标记，跟着它会把标题栏带成深色。
    let is_dsh_tab = |tab: &Tab| tab.is_dsh;
    let probe_id = match shell.tabs.iter().find(|tab| tab.id == shell.active) {
        Some(tab) if is_dsh_tab(tab) => tab.id,
        _ => shell
            .tabs
            .iter()
            .find(|tab| tab.home)
            .map(|tab| tab.id)
            .unwrap_or(shell.active),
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

/// 一次性读出「明暗 + 底色 + 标题」；用 JSON 回传，避免多次往返。
const THEME_PROBE: &str = "JSON.stringify({dark: !!(document.body && document.body.hasAttribute('data-ds-dark-theme')), color: (document.querySelector('meta[name=\"theme-color\"]') || {getAttribute: function(){return '';}}).getAttribute('content') || '', title: document.title || ''})";

/// 处理探针结果：更新标签名与主题（只在真的变了时才动）。
fn handle_theme_probe(state: &Rc<RefCell<Shell>>, _probe_id: u32, result: &str) {
    let text = result.trim_matches('"').replace("\\\"", "\"");
    let dark = text.contains("\"dark\":true");
    let color = extract_field(&text, "color");
    // 标题**不在这里处理**：页签名只由网页自己上报的 `title:` IPC 决定，
    // 和正常浏览器一致；这里只负责明暗与底色。
    apply_theme(state, if dark { "dark" } else { "light" }, &color);
}
/// 从 `{"k":"v"}` 里粗取一个字符串字段（只为避免引 JSON 依赖）。
fn extract_field(json: &str, key: &str) -> String {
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
fn apply_theme(state: &Rc<RefCell<Shell>>, mode: &str, color: &str) {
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

/// 刷新下拉：原生弹出菜单（刷新当前页 / 全部重载 / 重启 dsh web）。
#[cfg(windows)]
fn popup_refresh_menu(window: &Window) -> u32 {
    popup_menu_with(
        window,
        &[
            (1u32, "刷新当前页面"),
            (2, "全部重新加载"),
            (3, "重启 dsh web"),
        ],
    )
}

#[cfg(not(windows))]
fn popup_refresh_menu(_window: &Window) -> u32 {
    0
}

/// 在标题栏里弹出内联确认条（DSH 风格，不用系统弹窗）。
fn ask_restart_confirmation(state: &Rc<RefCell<Shell>>) {
    let shell = state.borrow();
    if let Some(chrome) = shell.chrome.as_ref() {
        // 只在页面就绪时调用；失败就退化成直接确认，不让功能卡死。
        let _ = chrome.evaluate_script(
            "window.__confirmRestart && window.__confirmRestart('重启会结束所有 dsh web 实例（含 3080）')",
        );
        log("已弹出重启确认条");
    }
}

/// 重启 dsh web：先停（尽量优雅），再重新拉起壳。
///
/// **默认跳过宿主**：3080 那个实例就是用户正在用的 DSH（也是本会话的宿主），
/// 停掉它会把当前界面一起关掉。要连它一起停必须显式设
/// `DSH_PWA_RESTART_INCLUDE_HOST=1`。
fn restart_dsh_web(state: &Rc<RefCell<Shell>>) {
    let _ = state;
    // 正式环境：**所有 dsh web 端口一起停**（含 3080），不再有「保留宿主」的特例。
    log(&format!("重启 dsh web：停止 {} / 3081 上的所有实例", dsh_port()));
    let started = std::time::Instant::now();
    let killed = kill_ports(&[dsh_port(), 3081]);
    log(&format!("停止结果：killed={killed} 用时 {:?}", started.elapsed()));
    // 拉起新壳：带 DSH_PWA_RESTARTED，跳过「上次登记地址」的验证（刚亲手杀掉，必然失效）。
    match std::env::current_exe() {
        Ok(exe) => match Command::new(exe).env("DSH_PWA_RESTARTED", "1").spawn() {
            Ok(child) => {
                log(&format!("已重新拉起壳（pid={}）", child.id()));
                std::process::exit(0);
            }
            Err(error) => log(&format!("重新拉起失败：{error}")),
        },
        Err(error) => log(&format!("取不到自身路径：{error}")),
    }
}

/// 标题栏渲染器在 60 秒内连续异常两次 → 返回 true（交由调用方重建桌面壳）。
fn titlebar_failed_too_often() -> bool {
    use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};
    static COUNT: AtomicU32 = AtomicU32::new(0);
    static LAST_MS: AtomicU64 = AtomicU64::new(0);
    let now = now_ms();
    let last = LAST_MS.load(Ordering::SeqCst);
    let count = if now.saturating_sub(last) > 60_000 {
        1
    } else {
        COUNT.load(Ordering::SeqCst).saturating_add(1)
    };
    COUNT.store(count, Ordering::SeqCst);
    LAST_MS.store(now, Ordering::SeqCst);
    count >= 2
}

/// 拉起一个新的桌面壳并退出当前进程（dsh web 仍在运行，新壳会复用它的地址与会话）。
fn respawn_shell() {
    if let Ok(exe) = std::env::current_exe() {
        match Command::new(exe).env("DSH_PWA_RESTARTED", "1").spawn() {
            Ok(_) => log("已拉起新的桌面壳进程"),
            Err(error) => log(&format!("重新拉起桌面壳失败：{error}")),
        }
    }
    std::process::exit(0);
}


/// 地址就绪后导航所有占位标签，并记下地址供「新建标签」复用。
/// 后台标签省内存（方案 B）：非活动标签空闲 120s 后挂起，切回时立刻唤醒。
///
/// 为什么不用销毁重建：重建会丢滚动位置与输入框内容，还要等整页重载；
/// `TrySuspend` 是 WebView2 官方给的路子，挂起后渲染进程内存大幅回收。
fn apply_suspend_policy(state: &Rc<RefCell<Shell>>) {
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
fn resume_tab(tab: &Tab) {
    if let Some(view) = tab.view.as_ref() {
        let was = tab.suspended.load(std::sync::atomic::Ordering::SeqCst);
        let ok = suspend::resume(view, &tab.suspended);
        if ok && was {
            log(&format!("后台唤醒：{}（tab {}）", tab.label, tab.id));
        }
    }
}

fn navigate_all_tabs(state: &Rc<RefCell<Shell>>, url: &str) {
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
    }
}

/// 载入等待页：窗口已经出来了，但 dsh web 还在准备。
fn show_placeholder(view: &WebView) {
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

/// 后台解析 `dsh web` 的地址，解析完把 URL 通过 channel 送回主线程。
///
/// 这一步故意放到线程里：窗口必须立刻可见，不能等端口。
fn start_dsh_loader(dir: std::path::PathBuf) -> std::sync::mpsc::Receiver<String> {
    let (tx, rx) = std::sync::mpsc::channel::<String>();
    thread::spawn(move || {
        let url = resolve_dsh_url(&dir);
        let _ = tx.send(url);
    });
    rx
}

/// 解析顺序：3080 复用（读缓存 token）→ 没有就自己拉起 dsh web。

/// 从地址里取 ?token= 的值。
/// 从 `dsh web` 的输出行里取出整条 http(s) 地址（要求带 token）。
fn parse_launch_url(line: &str) -> Option<String> {
    let start = line.find("http://").or_else(|| line.find("https://"))?;
    let rest = &line[start..];
    let end = rest
        .find(|c: char| c.is_whitespace() || c == '"' || c == ']' || c == '>' || c == ')')
        .unwrap_or(rest.len());
    let url = &rest[..end];
    if url.contains("token=") {
        Some(url.to_string())
    } else {
        None
    }
}

/// 从地址里取端口（http://host:PORT/...），拿不到就回退到 DSH_PORT。
fn port_from_url(url: &str) -> u16 {
    let rest = url.split("://").nth(1).unwrap_or("");
    let authority = rest.split('/').next().unwrap_or("");
    authority
        .rsplit_once(':')
        .and_then(|(_, port)| port.parse::<u16>().ok())
        .unwrap_or(dsh_port())
}

fn token_from_url(url: &str) -> Option<String> {
    let rest = url.split("token=").nth(1)?;
    let value = rest.split(['&', '#']).next().unwrap_or("").trim();
    if value.is_empty() {
        None
    } else {
        Some(value.to_string())
    }
}

fn resolve_dsh_url(dir: &PathBuf) -> String {
    // ① 上次登记的地址（含 token）仍可用 → 直接复用，不 spawn。
    //    DSH_PWA_RESTARTED：刚被杀掉的 dsh web 地址必然失效，跳过验证直接重建。
    if !RESTARTED.load(std::sync::atomic::Ordering::SeqCst) {
        if let Some(recorded) = read_recorded_url() {
            if url_authenticated(&recorded) {
                log(&format!("复用上次登记的地址：{}", redact_url(&recorded)));
                return recorded;
            }
            log("上次登记的地址已失效，重新解析");
        }
    }

    // ② 3080 上已有实例：有缓存 token 就用它拼地址；没 token 就重启拿一个新的。
    if port_open(dsh_port()) {
        if let Some(cached) = read_cached_token(&token_file()) {
            let token = cached.trim().to_string();
            if !token.is_empty() {
                let url = format!("http://127.0.0.1:{}/?token={token}", dsh_port());
                // 缓存的 token 可能已过期（dsh web 重启过），**验证过才复用**，
                // 否则打开的就是鉴权失败页。
                if url_authenticated(&url) {
                    log(&format!("复用已在运行的 dsh web（{}），使用已缓存 token", dsh_port()));
                    return url;
                }
                log("缓存的 token 已失效");
            }
        }
        log(&format!("{} 在运行但没有可用 token → 重启 dsh web 以获取新 token", dsh_port()));
        kill_dsh_web();
        std::thread::sleep(std::time::Duration::from_millis(600));
    } else {
        log("启动 dsh web");
    }

    // ③ 拉起并等它打印「带 token 的地址」：整条地址直接用（端口以打印的为准）。
    match spawn_dsh_web(dir).ok().flatten() {
        Some(url) => {
            log(&format!("拿到 dsh web 地址：{}", redact_url(&url)));
            if let Some(token) = token_from_url(&url) {
                save_cached_token(&token_file(), &token);
            }
            let pid = LAST_SPAWN_PID.load(std::sync::atomic::Ordering::SeqCst);
            if pid != 0 {
                record_runtime(pid, &url);
            }
            url
        }
        None => {
            // 超时/失败：端口可能已经起来了，退回裸地址（靠已有 cookie）
            log("没有等到 dsh web 打印地址：走裸地址，依赖已保存的会话 cookie");
            format!("http://127.0.0.1:{}/", dsh_port())
        }
    }
}

/// 结束正在监听 3080 的 dsh web（重启用）。
/// 一次性列出若干本地端口上的监听进程（`netstat -ano`，比每次起 PowerShell 快一个数量级）。
fn listening_pids(ports: &[u16]) -> Vec<u32> {
    let Ok(output) = Command::new("netstat").args(["-ano", "-p", "tcp"]).output() else {
        return Vec::new();
    };
    let text = String::from_utf8_lossy(&output.stdout);
    let mut pids: Vec<u32> = Vec::new();
    for line in text.lines() {
        let cols: Vec<&str> = line.split_whitespace().collect();
        if cols.len() < 5 || !cols[3].eq_ignore_ascii_case("LISTENING") {
            continue;
        }
        let Some(port_text) = cols[1].rsplit(':').next() else {
            continue;
        };
        let Ok(port) = port_text.parse::<u16>() else {
            continue;
        };
        if !ports.contains(&port) {
            continue;
        }
        if let Ok(pid) = cols[4].parse::<u32>() {
            if pid > 0 && !pids.contains(&pid) {
                pids.push(pid);
            }
        }
    }
    pids
}

/// 结束这些端口上的监听进程（连同子进程树），并等端口真正没有监听者。返回结束的进程数。
fn kill_ports(ports: &[u16]) -> usize {
    let t0 = std::time::Instant::now();
    let pids = listening_pids(ports);
    let found = t0.elapsed();
    for pid in &pids {
        // /T 连子进程一起杀：node 可能派生子进程继承监听句柄，只杀主进程端口不会立刻释放。
        let _ = Command::new("taskkill")
            .args(["/F", "/T", "/PID", &pid.to_string()])
            .output();
    }
    let killed = t0.elapsed();
    for _ in 0..20 {
        // 用 netstat 判断「还有没有监听进程」，不用 TCP connect（连接超时会白等 400ms×N）。
        if listening_pids(ports).is_empty() {
            break;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    log(&format!(
        "停进程明细：pids={pids:?} 查找 {:?} 终止 {:?} 等释放 {:?}",
        found,
        killed - found,
        t0.elapsed() - killed
    ));
    pids.len()
}

fn kill_dsh_web() {
    let count = kill_ports(&[dsh_port()]);
    log(&format!("已结束 {} 上的 dsh web（{count} 个进程）", dsh_port()));
}

fn port_open(port: u16) -> bool {
    let addr = SocketAddr::from((Ipv4Addr::LOCALHOST, port));
    TcpStream::connect_timeout(&addr, Duration::from_millis(400)).is_ok()
}

/// 挑一个真的可写的运行期目录：优先 `%LOCALAPPDATA%\dsh-pwa`，否则 exe 目录。
///
/// 判据是**写一次探针文件**，不是「目录存在」——受限令牌下目录存在但写不进（实测 EACCES）。
/// 数据目录：~/.dsh/storages/dsh-magica-pwa（不可写时退回 %LOCALAPPDATA%）。
/// 数据目录：`%LOCALAPPDATA%\dsh-magica-pwa`（用户级标准位置，不随 exe 走）。
fn user_data_dir() -> std::path::PathBuf {
    let base = std::env::var_os("LOCALAPPDATA")
        .map(std::path::PathBuf::from)
        .unwrap_or_else(std::env::temp_dir);
    let d = base.join("dsh-magica-pwa");
    let _ = std::fs::create_dir_all(&d);
    d
}

/// 配置目录：%LOCALAPPDATA%\dsh-magica-pwa\config（runtime/token/theme/tabs.json）
fn config_dir() -> PathBuf {
    let d = user_data_dir().join("config");
    let _ = std::fs::create_dir_all(&d);
    d
}

/// 数据目录：%LOCALAPPDATA%\dsh-magica-pwa\data（downloads.json 等用户数据）
fn data_dir() -> PathBuf {
    let d = user_data_dir().join("data");
    let _ = std::fs::create_dir_all(&d);
    d
}

/// 日志目录：%LOCALAPPDATA%\dsh-magica-pwa\logs（按日期轮转：shell-YYYY-MM-DD.log / dsh-web-YYYY-MM-DD.log）
fn logs_dir() -> PathBuf {
    let d = user_data_dir().join("logs");
    let _ = std::fs::create_dir_all(&d);
    d
}

fn token_file() -> PathBuf {
    config_dir().join("token.json")
}

fn local_date() -> String {
    #[cfg(windows)]
    {
        use windows_sys::Win32::System::SystemInformation::GetLocalTime;
        let mut st: windows_sys::Win32::Foundation::SYSTEMTIME =
            unsafe { std::mem::zeroed() };
        unsafe { GetLocalTime(&mut st) };
        return format!("{:04}-{:02}-{:02}", st.wYear, st.wMonth, st.wDay);
    }
    #[cfg(not(windows))]
    { "1970-01-01".to_string() }
}

fn local_timestamp() -> String {
    #[cfg(windows)]
    {
        use windows_sys::Win32::System::SystemInformation::GetLocalTime;
        let mut st: windows_sys::Win32::Foundation::SYSTEMTIME =
            unsafe { std::mem::zeroed() };
        unsafe { GetLocalTime(&mut st) };
        return format!(
            "{:04}-{:02}-{:02} {:02}:{:02}:{:02}.{:03}",
            st.wYear, st.wMonth, st.wDay, st.wHour, st.wMinute, st.wSecond, st.wMilliseconds
        );
    }
    #[cfg(not(windows))]
    { "1970-01-01 00:00:00.000".to_string() }
}

fn move_if_exists(from: &Path, to: &Path) {
    if from.exists() && !to.exists() {
        let _ = std::fs::rename(from, to);
    }
}

/// 把旧版散在数据目录顶层的配置/日志迁移到 config/ data/ logs/；并清理旧缓存日志。
fn migrate_layout() {
    let base = user_data_dir();
    let config = config_dir();
    let data = data_dir();
    let logs = logs_dir();
    for name in ["runtime.json", "theme.json", "tabs.json"] {
        move_if_exists(&base.join(name), &config.join(name));
    }
    let legacy_token = cache_dir().join("token.json");
    if legacy_token.exists() && !token_file().exists() {
        let _ = std::fs::rename(&legacy_token, token_file());
    }
    move_if_exists(&base.join("token.json"), &token_file());
    // 下载记录：旧位置 ~/.dsh/storages/dsh-pwa/downloads.json 或数据目录顶层 → data/
    if let Some(home) = std::env::var_os("USERPROFILE") {
        let old = PathBuf::from(home)
            .join(".dsh")
            .join("storages")
            .join("dsh-pwa")
            .join("downloads.json");
        move_if_exists(&old, &data.join("downloads.json"));
    }
    move_if_exists(&base.join("downloads.json"), &data.join("downloads.json"));
    // 旧日志（含明文 token）：脱敏后搬进 logs/legacy-*.log
    for (name, legacy_name) in [
        ("shell.log", "legacy-shell.log"),
        ("dsh-web.log", "legacy-dsh-web.log"),
    ] {
        let old = base.join(name);
        if old.exists() {
            let target = logs.join(legacy_name);
            if let Ok(text) = std::fs::read_to_string(&old) {
                let _ = std::fs::write(&target, redact_url(&text));
                let _ = std::fs::remove_file(&old);
            }
        }
    }
    // 旧的每进程日志副本（cache/shell-*.log）：直接清掉
    if let Ok(entries) = std::fs::read_dir(cache_dir()) {
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            if name.starts_with("shell-") && name.ends_with(".log") {
                let _ = std::fs::remove_file(entry.path());
            }
        }
    }
    prune_logs();
}

/// 日志按日期轮转，保留 14 天（按文件修改时间清理）。
fn prune_logs() {
    let Ok(entries) = std::fs::read_dir(logs_dir()) else { return };
    let cutoff = std::time::SystemTime::now() - std::time::Duration::from_secs(14 * 24 * 3600);
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if !(name.starts_with("shell-") || name.starts_with("dsh-web-")) {
            continue;
        }
        if !name.ends_with(".log") {
            continue;
        }
        if let Ok(meta) = entry.metadata() {
            if let Ok(modified) = meta.modified() {
                if modified < cutoff {
                    let _ = std::fs::remove_file(entry.path());
                }
            }
        }
    }
}

/// WebView2 profile 根目录：`%LOCALAPPDATA%\dsh-magica-pwa\WebView2`。
fn local_profile_root() -> std::path::PathBuf {
    user_data_dir().join("WebView2")
}
fn writable_dir() -> PathBuf {
    let d = user_data_dir();
    std::fs::create_dir_all(&d).ok();
    d
}

///
/// 为什么不能只写 `cmd /C dsh`：脱离当前 shell 之后，`cmd` 只认 `.cmd/.bat/.exe`，
/// 而 npm 同时在同目录放了无扩展名的 `dsh`、`dsh.cmd`、`dsh.ps1`；解析顺序不可控，
/// 实测直接 `cmd /C dsh` 会静默退出（子进程立刻消失、没有输出）。
fn resolve_dsh() -> Option<PathBuf> {
    let path = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path) {
        for name in ["dsh.cmd", "dsh.bat", "dsh.exe"] {
            let candidate = dir.join(name);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

/// 最近一次 spawn 成功的 pid（0 表示没 spawn）。
///
/// 用原子量而不是改返回值：调用链上只有记录进程信息这一处需要它。
static LAST_SPAWN_PID: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);

fn spawn_dsh_web(_dir: &PathBuf) -> Result<Option<String>, Box<dyn std::error::Error>> {
    // 日志固定写到 exe 旁边：这是唯一保证可写的位置（用户目录可能被策略/沙箱拦住）。
    let web_log = logs_dir().join(format!("dsh-web-{}.log", local_date()));
    let dsh = resolve_dsh();
    let custom_command = settings().launch_command.clone();
    let mut command = if let Some(custom) = custom_command {
        log(&format!("使用配置的启动命令：{custom}"));
        let mut command = Command::new("cmd");
        command.args(["/C", custom.as_str()]);
        command
    } else {
        match &dsh {
            Some(path) => {
                log(&format!("使用 {}", path.display()));
                let mut command = Command::new("cmd");
                command.args([
                    "/C",
                    path.to_string_lossy().as_ref(),
                    "web",
                    "--port",
                    &dsh_port().to_string(),
                    "--no-open",
                ]);
                command
            }
            None => {
                log("PATH 里没找到 dsh.cmd，退回 `cmd /C dsh`");
                let mut command = Command::new("cmd");
                command.args([
                    "/C",
                    "dsh",
                    "web",
                    "--port",
                    &dsh_port().to_string(),
                    "--no-open",
                ]);
                command
            }
        }
    };
    command
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .stdin(Stdio::null());
    // CREATE_NO_WINDOW：不加这一位，Windows 会闪一个黑色 cmd 窗口出来。
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000);
    }
    let mut child = command.spawn()?;

    // stderr 必须有人持续抽干：只 pipe 不读，管道缓冲一满，子进程就卡在写 stderr 上，
    // 表现为「进程起来了、端口始终不监听、日志也没有」（实测踩过）。
    if let Some(stderr) = child.stderr.take() {
        let err_log = web_log.clone();
        thread::spawn(move || {
            use std::io::Write;
            let mut file = std::fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(err_log)
                .ok();
            for line in std::io::BufReader::new(stderr)
                .lines()
                .map_while(Result::ok)
            {
                if let Some(f) = file.as_mut() {
                    let _ = writeln!(f, "[stderr] {line}");
                }
            }
        });
    }
    // 记下 pid：地址解析完成后由 resolve_dsh_url 与 url 一起写进 runtime.json。
    LAST_SPAWN_PID.store(child.id(), std::sync::atomic::Ordering::SeqCst);
    log(&format!("已 spawn dsh web pid={}", child.id()));
    // url 由调用方在导航时补记（那时才有 token）。

    let stdout = child.stdout.take().ok_or("拿不到 dsh web 的 stdout")?;
    let found: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));
    let sink = Arc::clone(&found);
    let web_log = logs_dir().join(format!("dsh-web-{}.log", local_date()));

    thread::spawn(move || {
        use std::io::Write;
        let mut file = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(web_log)
            .ok();
        for line in std::io::BufReader::new(stdout)
            .lines()
            .map_while(Result::ok)
        {
            // 取整条带 token 的地址：端口和 token 一起用，不再自己拼。
            if let Some(url) = parse_launch_url(&line) {
                let mut slot = sink.lock().unwrap();
                if slot.is_none() {
                    *slot = Some(url);
                }
            }
            if let Some(f) = file.as_mut() {
                let _ = writeln!(f, "{}", redact_url(&line));
            }
        }
    });

    let exited = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let exited_flag = Arc::clone(&exited);
    // 进程退出 = 失败，立即结束等待；拿到地址 = 成功，也立即返回。
    thread::spawn(move || {
        let _ = child.wait();
        exited_flag.store(true, std::sync::atomic::Ordering::SeqCst);
    });

    let deadline = Instant::now() + TOKEN_WAIT;
    loop {
        if let Some(value) = found.lock().unwrap().clone() {
            return Ok(Some(value));
        }
        if exited.load(std::sync::atomic::Ordering::SeqCst) {
            crate::log("dsh web 提前退出，没有等到地址");
            return Ok(None);
        }
        if Instant::now() >= deadline {
            break;
        }
        thread::sleep(Duration::from_millis(150));
    }
    crate::log(&format!(
        "等待 dsh web 打印地址超时（{}s）",
        TOKEN_WAIT.as_secs()
    ));
    Ok(None)
}

// ── token 缓存 ─────────────────────────────────────────────────────────────

// ── 密钥保护（token / 带 token 的地址不能明文落盘，也不能进日志）──────────────
//
// 落盘用 Windows DPAPI（当前用户）加密后存 hex；`runtime.json` 的 urlEnc、`token.json` 的
// tokenEnc。解密只在本机当前用户下有效，复制走文件也解不开。日志里统一走 redact_url。

/// 把 URL 里的 token 参数遮掉：日志里绝不出现明文 token。
fn redact_url(url: &str) -> String {
    let mut out = url.to_string();
    for key in ["token=", "access_token="] {
        let mut from = 0usize;
        while let Some(at) = out[from..].find(key) {
            let start = from + at;
            let value_start = start + key.len();
            let value_end = out[value_start..]
                .find(|c| c == '&' || c == '#' || c == ' ')
                .map(|offset| value_start + offset)
                .unwrap_or(out.len());
            if value_end > value_start {
                out.replace_range(value_start..value_end, "***");
                from = value_start + 3;
            } else {
                from = value_start;
            }
        }
    }
    out
}

fn hex_encode(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        out.push_str(&format!("{byte:02x}"));
    }
    out
}

fn hex_decode(text: &str) -> Option<Vec<u8>> {
    let text = text.trim();
    if text.is_empty() || text.len() % 2 != 0 {
        return None;
    }
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len() / 2);
    for pair in bytes.chunks(2) {
        let hi = (pair[0] as char).to_digit(16)?;
        let lo = (pair[1] as char).to_digit(16)?;
        out.push((hi * 16 + lo) as u8);
    }
    Some(out)
}

/// DPAPI 加密（当前用户）。失败返回 None。
#[cfg(windows)]
fn encrypt_secret(plain: &str) -> Option<String> {
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Cryptography::{
        CryptProtectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };
    let mut input = plain.as_bytes().to_vec();
    let in_blob = CRYPT_INTEGER_BLOB {
        cbData: input.len() as u32,
        pbData: input.as_mut_ptr(),
    };
    let mut out = CRYPT_INTEGER_BLOB {
        cbData: 0,
        pbData: std::ptr::null_mut(),
    };
    let ok = unsafe {
        CryptProtectData(
            &in_blob,
            std::ptr::null(),
            std::ptr::null(),
            std::ptr::null(),
            std::ptr::null(),
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut out,
        )
    };
    if ok == 0 {
        return None;
    }
    let bytes = unsafe { std::slice::from_raw_parts(out.pbData, out.cbData as usize) }.to_vec();
    unsafe { LocalFree(out.pbData as *mut core::ffi::c_void) };
    Some(hex_encode(&bytes))
}

/// DPAPI 解密（当前用户）。失败返回 None。
#[cfg(windows)]
fn decrypt_secret(hex: &str) -> Option<String> {
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Cryptography::{
        CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };
    let mut input = hex_decode(hex)?;
    let in_blob = CRYPT_INTEGER_BLOB {
        cbData: input.len() as u32,
        pbData: input.as_mut_ptr(),
    };
    let mut out = CRYPT_INTEGER_BLOB {
        cbData: 0,
        pbData: std::ptr::null_mut(),
    };
    let ok = unsafe {
        CryptUnprotectData(
            &in_blob,
            std::ptr::null_mut(),
            std::ptr::null(),
            std::ptr::null(),
            std::ptr::null(),
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut out,
        )
    };
    if ok == 0 {
        return None;
    }
    let bytes = unsafe { std::slice::from_raw_parts(out.pbData, out.cbData as usize) }.to_vec();
    unsafe { LocalFree(out.pbData as *mut core::ffi::c_void) };
    String::from_utf8(bytes).ok()
}

#[cfg(not(windows))]
fn encrypt_secret(plain: &str) -> Option<String> {
    Some(hex_encode(plain.as_bytes()))
}

#[cfg(not(windows))]
fn decrypt_secret(hex: &str) -> Option<String> {
    hex_decode(hex).and_then(|bytes| String::from_utf8(bytes).ok())
}
/// 一次性清理历史遗留的明文密钥：token.json / runtime.json 迁成 DPAPI，dsh-web.log 遮掉 token。
fn migrate_plaintext_secrets() {
    let token_path = token_file();
    if let Ok(text) = std::fs::read_to_string(&token_path) {
        if text.contains("\"token\"") {
            if let Some(token) = read_cached_token(&token_path) {
                save_cached_token(&token_path, &token);
                log("token.json 已迁移为加密格式");
            }
        }
    }
    let runtime = config_dir().join("runtime.json");
    if let Ok(text) = std::fs::read_to_string(&runtime) {
        if text.contains("\"url\":\"") {
            if let Some(url) = json_field(&text, "url") {
                let port = port_from_url(&url);
                let pid = text
                    .split("\"pid\":")
                    .nth(1)
                    .and_then(|r| r.split(',').next())
                    .and_then(|v| v.trim().parse::<u32>().ok())
                    .unwrap_or(0);
                let started = text
                    .split("\"startedAt\":")
                    .nth(1)
                    .and_then(|r| r.split(',').next())
                    .and_then(|v| v.trim().parse::<u64>().ok())
                    .unwrap_or(0);
                if let Some(enc) = encrypt_secret(&url) {
                    let record = format!(
                        "{{\"pid\":{pid},\"port\":{port},\"urlEnc\":\"{enc}\",\"startedAt\":{started},\"cmd\":\"dsh web --port {port} --no-open\"}}\n"
                    );
                    let _ = std::fs::write(&runtime, record);
                    log("runtime.json 已迁移为加密格式");
                }
            }
        }

    }
}
fn cache_dir() -> PathBuf {
    let d = user_data_dir().join("cache");
    let _ = std::fs::create_dir_all(&d);
    d
}

fn json_field(text: &str, key: &str) -> Option<String> {
    let needle = format!("\"{key}\":\"");
    let start = text.find(&needle)? + needle.len();
    let rest = &text[start..];
    let end = rest.find('"')?;
    Some(rest[..end].to_string())
}

fn read_cached_token(path: &PathBuf) -> Option<String> {
    let text = std::fs::read_to_string(path).ok()?;
    // 新格式：DPAPI 加密（tokenEnc）。旧格式（明文 token）兼容读取，下次保存自动迁移。
    if let Some(enc) = json_field(&text, "tokenEnc") {
        if let Some(token) = decrypt_secret(&enc) {
            if token.len() >= 16 {
                return Some(token);
            }
        }
        return None;
    }
    let value = json_field(&text, "token")?;
    if value.len() >= 16 { Some(value) } else { None }
}

fn save_cached_token(path: &PathBuf, token: &str) {
    match encrypt_secret(token) {
        Some(enc) => {
            let _ = std::fs::write(path, format!("{{\"tokenEnc\":\"{enc}\"}}\n"));
        }
        None => log("token 加密失败，未写入 token.json"),
    }
}

fn json_string(value: &str) -> String {
    let mut out = String::with_capacity(value.len() + 2);
    out.push('"');
    for ch in value.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

// ── 日志 ───────────────────────────────────────────────────────────────────

/// 注册任务栏 Jump List 的「New window」任务（系统 PWA 的那一条）。
#[cfg(windows)]
#[cfg(windows)]
#[cfg(windows)]
fn register_jump_list() {
    use std::os::windows::ffi::OsStrExt;
    use windows::Win32::Storage::EnhancedStorage::PKEY_Title;
    use windows::Win32::System::Com::StructuredStorage::PROPVARIANT;
    use windows::Win32::System::Com::{
        CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED, CoCreateInstance, CoInitializeEx,
    };
    use windows::Win32::UI::Shell::Common::{IObjectArray, IObjectCollection};
    use windows::Win32::UI::Shell::PropertiesSystem::IPropertyStore;
    use windows::Win32::UI::Shell::{
        DestinationList, EnumerableObjectCollection, ICustomDestinationList, IShellLinkW,
        SetCurrentProcessExplicitAppUserModelID, ShellLink,
    };
    use windows::core::{Interface, PCWSTR};

    unsafe {
        let _ = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
        let app_id: Vec<u16> = "Meiyukichan.DSHMagicaPWA"
            .encode_utf16()
            .chain(std::iter::once(0))
            .collect();
        let _ = SetCurrentProcessExplicitAppUserModelID(PCWSTR::from_raw(app_id.as_ptr()));

        let Ok(exe) = std::env::current_exe() else {
            return;
        };
        let exe_w: Vec<u16> = exe
            .as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        let arg_w: Vec<u16> = "--new-window"
            .encode_utf16()
            .chain(std::iter::once(0))
            .collect();

        let Ok(link) = CoCreateInstance::<_, IShellLinkW>(&ShellLink, None, CLSCTX_INPROC_SERVER)
        else {
            return;
        };
        let _ = link.SetPath(PCWSTR::from_raw(exe_w.as_ptr()));
        let _ = link.SetArguments(PCWSTR::from_raw(arg_w.as_ptr()));
        if let Ok(store) = link.cast::<IPropertyStore>() {
            let pv = PROPVARIANT::from("新建窗口");
            if store.SetValue(&PKEY_Title, &pv).is_ok() {
                let _ = store.Commit();
            }
        }

        let Ok(coll) = CoCreateInstance::<_, IObjectCollection>(
            &EnumerableObjectCollection,
            None,
            CLSCTX_INPROC_SERVER,
        ) else {
            return;
        };
        let _ = coll.AddObject(&link);
        let Ok(arr) = coll.cast::<IObjectArray>() else {
            return;
        };

        let Ok(dest) = CoCreateInstance::<_, ICustomDestinationList>(
            &DestinationList,
            None,
            CLSCTX_INPROC_SERVER,
        ) else {
            return;
        };
        let _ = dest.SetAppID(PCWSTR::from_raw(app_id.as_ptr()));
        let mut slots: u32 = 0;
        if let Ok(_removed) = dest.BeginList::<IObjectArray>(&mut slots) {
            let _ = dest.AddUserTasks(&arr);
            let _ = dest.CommitList();
        }
    }
}

#[cfg(not(windows))]
fn register_jump_list() {}

#[cfg(not(windows))]
fn register_jump_list() {}

/// 用命名互斥量判断是否已有实例在跑（Local\ 前缀 = 当前会话内唯一）。
#[cfg(windows)]
fn already_running() -> bool {
    use windows_sys::Win32::Foundation::GetLastError;
    use windows_sys::Win32::System::Threading::CreateMutexW;
    const ERROR_ALREADY_EXISTS: u32 = 183;
    let name: Vec<u16> = "Local\\dsh-magica-pwa-single\0".encode_utf16().collect();
    unsafe {
        let handle = CreateMutexW(std::ptr::null(), 0, name.as_ptr());
        // 句柄故意不关：进程退出时系统回收；保住互斥量到进程结束。
        if handle.is_null() {
            return false;
        }
        GetLastError() == ERROR_ALREADY_EXISTS
    }
}

#[cfg(not(windows))]
fn already_running() -> bool {
    false
}

/// 把已存在实例的窗口提到前台。
#[cfg(windows)]
fn focus_existing_window() {
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        FindWindowW, SW_RESTORE, SetForegroundWindow, ShowWindow,
    };
    let title: Vec<u16> = "DSH\0".encode_utf16().collect();
    unsafe {
        let hwnd = FindWindowW(std::ptr::null(), title.as_ptr());
        if !hwnd.is_null() {
            ShowWindow(hwnd, SW_RESTORE);
            SetForegroundWindow(hwnd);
        }
    }
}

#[cfg(not(windows))]
fn focus_existing_window() {}

/// 主日志：logs/shell-YYYY-MM-DD.log（按本地日期轮转；每行带本地时间）。
fn log(message: &str) {
    use std::io::Write;
    let line = format!("{} {}\n", local_timestamp(), message);
    let path = logs_dir().join(format!("shell-{}.log", local_date()));
    if let Ok(mut file) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
    {
        let _ = file.write_all(line.as_bytes());
        let _ = file.flush();
    }
}

/// 在 Rust ↔ WebView2 的边界处拦截 panic（release 的 panic 策略是 unwind）：
/// 单个 IPC 回调/新标签创建里的异常不应该让整个桌面壳直接消失。
/// 钩子（set_hook）负责记下位置与回溯，这里负责让进程继续活着。
fn guard<T>(label: &str, work: impl FnOnce() -> T) -> Option<T> {
    match std::panic::catch_unwind(std::panic::AssertUnwindSafe(work)) {
        Ok(value) => Some(value),
        Err(_) => {
            log(&format!("已拦截 panic：{label}"));
            None
        }
    }
}
/// 建一个标签 WebView。open_tab 与「重建被丢弃的标签」共用同一条构建链。
fn build_tab_view(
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
    post('theme:' + (dark ? 'dark' : 'light') + ':' + color);
  }};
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
  document.addEventListener('wheel', (e) => {{
    if (!e.ctrlKey) return;
    e.preventDefault();
    post('zoom:{id}:' + (e.deltaY < 0 ? 1 : -1));
  }}, {{ passive: false }});
  document.addEventListener('keydown', (e) => {{
    if (!e.ctrlKey || e.altKey) return;
    if (e.key === '=' || e.key === '+') {{ e.preventDefault(); post('zoom:{id}:1'); }}
    else if (e.key === '-') {{ e.preventDefault(); post('zoom:{id}:-1'); }}
    else if (e.key === '0') {{ e.preventDefault(); post('zoom:{id}:0'); }}
  }});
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
