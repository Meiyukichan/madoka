#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
// Win32 FFI lives in a few unsafe fns; Rust 2024's unsafe_op_in_unsafe_fn lint requires each call
// to be wrapped in another unsafe block. This is waived uniformly here (the unsafe boundary is
// already in the function signature).
#![allow(unsafe_op_in_unsafe_fn)]

//! DSH desktop shell (Rust).
//!
//! Its structure is that of a browser itself; only the "content" is replaced with dsh web:
//!
//! ```text
//! Window (borderless)
//! ├─ chrome   WebView: 38px-tall title bar (whale / tabs / ⋯ / window buttons), inline HTML
//! └─ tab×N    WebView: one independent WebView per tab, loading http://127.0.0.1:3080 directly
//! ```
//!
//! Why one WebView per tab instead of an iframe inside one page: an iframe is a **nested
//! browsing context**, so focus, clipboard, shortcuts, and `SameSite` cookies all pay a price
//! for "the parent page is not the page itself" (the old shell
//! started a same-site parent page for cookies). With one WebView per tab, each page is a
//! top-level document, cookies work naturally, and that static service is no longer needed.
//!
//! The shell does only two extra things: start `dsh web` (exchange `?token=` for a session
//! cookie once), and draw that title bar.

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
mod settings;
mod ipc;
mod tabs;
mod storage;
mod layout;
mod downloads;
mod theme;
mod backend;
mod pages;

pub(crate) use settings::*;
pub(crate) use ipc::*;
pub(crate) use tabs::*;
pub(crate) use storage::*;
pub(crate) use layout::*;
pub(crate) use downloads::*;
pub(crate) use theme::*;
pub(crate) use backend::*;
pub(crate) use pages::*;

use tao::window::{Window, WindowBuilder};
use wry::dpi::{Position, Size};
use wry::{Rect, WebView, WebViewBuilder};

/// Port for `dsh web`: use 3080 in production.
const DSH_PORT: u16 = 3080;
/// The shell's own local page service: serves only the title bar, downloads page, and icons,
/// and forwards no data.
/// The port is not fixed; on startup it binds 127.0.0.1:0 and lets the system assign a free
/// port, avoiding conflicts with dsh (3080)
/// or other fixed local ports.
///
/// Why not use `with_html`: WebView2 treats a `NavigateToString` document as an opaque-origin
/// document, and inline
/// scripts in that environment do not execute (the same HTML works in Chromium). Going
/// through loopback HTTP works.
/// Default title bar height (logical pixels).
const BAR_HEIGHT: f64 = 32.0;
/// Settings read at startup from `~/.dsh/storages/dsh-pwa/settings.json` (defaults used if absent).
struct Settings {
    bar_height: f64,
    /// `dsh web` port (default 3080); also accepts --port in launchCommand.
    port: u16,
    /// Absolute paths of custom logos (one each for light/dark themes); none = use the
    /// built-in whale SVG.
    logo_light: Option<String>,
    logo_dark: Option<String>,
    /// Command that launches dsh web (default `dsh web --port 3080 --no-open`).
    launch_command: Option<String>,
}









/// Extra slack the title bar WebView has beyond `#bar` (logical pixels).
///
/// At high DPI the WebView's CSS viewport is a few pixels shorter than the configured
/// logical height, clipping exactly the title bar's
/// bottom 4px breathing room and 1px separator. Give 4 extra px; the lower part of the
/// WebView is transparent and the page shows through as usual.
const CHROME_SLACK: f64 = 4.0;
/// Whether this process was launched by "restart dsh web" (used to skip verifying the old
/// address we just killed).
static RESTARTED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
/// Upper bound for waiting until `dsh web` prints the "URL with token". The window is already
/// drawn, so the wait does not affect experience.
const TOKEN_WAIT: Duration = Duration::from_secs(180);





const CHROME_HTML: &str = include_str!("../../../assets/chrome.html");
const CHROME_JS: &str = include_str!("../../../assets/chrome.js");
const DOWNLOADS_HTML: &str = include_str!("../../../assets/downloads.html");
const WHALE_SVG: &str = include_str!("../../../icons/whale.svg");

/// Edge-resize probe injected into every tab page.
///
/// Why inject it into the page: the outermost few pixels of a borderless window belong
/// neither to the WebView nor receive
/// `WM_NCHITTEST` from the parent window (measured: always HTCLIENT); only the page can
/// reliably receive real mouse events.
/// After the page decides "pressed against the viewport edge" it sends `resize:<direction>`,
/// and Rust has tao run system resizing.
/// Saturation self-test script: triggers **every** button in the title bar and menu in order.
///
/// Why use the DOM instead of synthetic mouse events: synthetic coordinates depend on window
/// position and pixel alignment and are very flaky;
/// `element.click()` goes through the same event handlers and covers the real business paths.
/// Each step logs via ipc, and shell.log asserts the result at the end.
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
  // The shell has two kinds of WebView: the chrome title bar handles only the top/left/right
  // window edges; tabs handle left/right/bottom edges.
  // Do not judge by each viewport's four edges: the tab viewport's top edge sits below the
  // title bar and would be mistaken for the window's top edge;
  // the title bar viewport's bottom edge (~32px) would be mistaken for the window's bottom edge.
  var KIND = window.__dshEdgeKind === 'chrome' ? 'chrome' : 'tab';
  var EDGE = 6;
  // Set to true by Rust when maximized: maximized windows cannot resize, so no resize cursor
  // on any edge.
  window.__noResize = false;
  var CURSORS = {
    left: 'ew-resize', right: 'ew-resize',
    top: 'ns-resize', bottom: 'ns-resize',
    'top-left': 'nwse-resize', 'bottom-right': 'nwse-resize',
    'top-right': 'nesw-resize', 'bottom-left': 'nesw-resize'
  };
  function dirAt(x, y) {
    if (window.__noResize) return '';
    var w = window.innerWidth, h = window.innerHeight;
    var dpr = window.devicePixelRatio || 1;
    // The WebView has 2 more physical pixels than the window's visible area (to prevent 1px
    // gaps); subtract it from the right boundary's page coordinate.
    var right = w - 2 / dpr;
    var l = x <= EDGE, r = x >= right - EDGE;
    var t = KIND === 'chrome' && y <= EDGE;
    var b = KIND === 'tab' && y >= h - EDGE;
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
  var overlay = null;
  function ensureOverlay() {
    if (overlay && overlay.parentNode) return overlay;
    if (!document.documentElement) return null;
    overlay = document.getElementById('__dshEdgeOverlay');
    if (!overlay) {
      overlay = document.createElement('div');
      overlay.id = '__dshEdgeOverlay';
      overlay.style.cssText = 'position:fixed;inset:0;z-index:2147483647;background:transparent;display:none;';
      (document.body || document.documentElement).appendChild(overlay);
    }
    return overlay;
  }
  function hideCursor() {
    if (overlay) { overlay.style.display = 'none'; overlay.style.cursor = ''; }
    if (document.documentElement) document.documentElement.style.cursor = '';
  }
  function setCursor(d) {
    if (!d) { hideCursor(); return; }
    var o = ensureOverlay();
    if (!o) return;
    // Use a top-level transparent overlay to carry the cursor: the page's own
    // link/button/scrollbar cursor cannot override it;
    // hide immediately when leaving the edge area to avoid a lingering cursor.
    o.style.display = 'block';
    o.style.cursor = CURSORS[d];
  }
  function send(text) { try { window.ipc.postMessage(text); } catch (e) {} }
  // F12 errors in a tab are reported back too (only error/warn, to avoid spam).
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
    setCursor(dirAt(e.clientX, e.clientY));
  }, true);
  // Clear the overlay when the cursor leaves the WebView / the window loses focus, preventing
  // a lingering resize cursor.
  document.addEventListener('mouseout', function (e) {
    if (!e.relatedTarget) hideCursor();
  }, true);
  window.addEventListener('blur', hideCursor);
})();"#;

fn main() -> Result<(), Box<dyn std::error::Error>> {
    // Crash diagnostics: the release profile uses panic = "abort"; any panic terminates the
    // process with no trace.
    // Write the panic location, message, and backtrace first so they can be located in
    // shell.log (the hook itself must not panic again).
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
    // WebView2's initial default background color must be set before creating any WebView,
    // otherwise there is a white flash before load.
    {
        let (r, g, b, _) = theme_rgba();
        let hex = format!("#{r:02x}{g:02x}{b:02x}");
        unsafe {
            std::env::set_var("WEBVIEW2_DEFAULT_BACKGROUND_COLOR", hex);
        }
    }
    // Runtime files (token cache, dsh-web.log, process record) must land somewhere
    // **truly writable**:
    // `%LOCALAPPDATA%` gives EACCES under restricted tokens/sandboxes, while the exe's
    // directory is almost always writable, so probe and fall back.
    let dir = writable_dir();
    // Load download records at startup (those still running on last exit are marked
    // interrupted), and persist once immediately.
    let _ = downloads_store();
    if let Err(error) = persist_downloads() {
        log(&format!("初始化下载记录文件失败：{error}"));
    }
    // Single instance: if an instance is running → bring its window to the foreground and
    // exit (avoids profile-lock error 0x800700AA).
    // --new-window: skip the single-instance check and use a separate profile directory
    // (WebView2 does not allow sharing a profile across processes).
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
    // Put the profile at %LOCALAPPDATA%\dsh-magica-pwa\WebView2 and point there with an
    // environment variable
    // (wry's WebContext gives 0x8000FFFF in this combination; the environment variable is
    // measured to work).
    {
        let profile = if new_window {
            // New window: prefer reusing an unused "WebView2-N" (2, 3, ...).
            // Try opening instance.lock with share mode 0 to test occupation: exclusive open = free.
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
                    // Exclusive open succeeded: this profile is free. Leak the handle until
                    // process exit to keep it occupied.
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
    // Diagnostic: --tabs N opens N tabs at once, to measure multi-tab memory.
    // Diagnostic: --url <address> directly sets the address a tab opens (so theme/title chain
    // verification need not depend on dsh web).
    let url_override: Option<String> = std::env::args()
        .position(|arg| arg == "--url")
        .and_then(|index| std::env::args().nth(index + 1));

    let tabs_arg: usize = std::env::args()
        .position(|arg| arg == "--tabs")
        .and_then(|index| std::env::args().nth(index + 1))
        .and_then(|value| value.parse().ok())
        .unwrap_or(1);

    // ── 1. Plan the dsh web address: **never wait here** ─────────────────────
    //
    // The key to startup speed: the window must open immediately; preparing `dsh web` runs on
    // a background thread.
    // Previously "wait for port + grab token" happened before creating the window, so a cold
    // start took over ten seconds to show a window.
    //
    //   ① `--url` specifies an address → immediately available
    //   ② otherwise show a placeholder page first; the background thread resolves by
    //      "reuse 3080 → otherwise start our own",
    //      then sends the address back to the main thread through a channel, and the main
    //      thread navigates the tab.
    // Fast path: if the last recorded address verifies, get it synchronously before creating
    // the window.
    // This avoids briefly flashing "starting dsh web…" when reusing an existing dsh web.
    // A shell relaunched after restart skips verifying the old address (the just-killed
    // dsh web address is certainly invalid, and verification would waste an HTTP timeout).
    let restarted = std::env::var_os("DSH_PWA_RESTARTED").is_some();
    if restarted {
        // Record it in a process static (clear the env immediately so child processes/new
        // windows launched later do not inherit it;
        // the resolver thread reads this state later, so env cannot be used).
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
    // ── 2. Open the window ──────────────────────────────────────────────────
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

    // Native window buttons + edge resize + Snap Layouts: delegated to DWM, not drawn
    // ourselves.

    // Edge resize: a borderless window has no draggable border by default; add WS_THICKFRAME
    // manually so the system provides it.
    native_frame::enable_resize_border(&window);
    native_frame::install(&window);
    // Set the window background to the previous theme color at startup: the first frame does
    // not show the default white/black (the border stays none, not following the theme).
    native_frame::set_background(&window, &theme_bar());

    let state = Rc::new(RefCell::new(Shell {
        window: Arc::clone(&window),
        dsh_url: dsh_url.clone(),
        chrome: None,
        chrome_hwnd: 0,
        new_tab_tx: None,
        tabs: Vec::new(),
        favorites: Vec::new(),
        active: 0,
        next_id: 1,
        applied_theme: None,
        bar_phys: 0.0,
        chrome_phys: 0.0,
        pool: Vec::new(),
        webview_env: None,
    }));

    // New-tab request channel: target=_blank / window.open inside tabs comes back through here.
    let (new_tab_tx, new_tab_rx) = std::sync::mpsc::channel::<UiAction>();
    state.borrow_mut().new_tab_tx = Some(new_tab_tx);
    UI_STATE.with(|slot| {
        *slot.borrow_mut() = Some(Rc::clone(&state));
    });

    // ── 3. Title bar WebView ────────────────────────────────────────────────
    let size = window.inner_size();
    let scale = window.scale_factor();
    let (width, _height) = logical_size(size, scale);

    // The first tab's id is fixed at 1 and written directly into the HTML: the title bar does
    // not wait for IPC to have content.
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
    // The title bar page is served over loopback HTTP; the page's JS is instead injected as an
    // **initialization script**.
    //
    // Why this detour: in this WebView2 + wry combination, the page's own `<script>` (inline
    // and external both tried)
    // is fetched and syntactically valid but does not execute; scripts injected by the host
    // through `add_script_to_execute_on_document_created`
    // execute normally (that is where `window.ipc` comes from). So the title bar script takes
    // the same path.
    let page_url = serve_shell_pages(initial)?;
    // Since JS is now injected, placeholders must be replaced again in the JS (the replacement
    // in HTML is unrelated).
    let boot_js = CHROME_JS
        .replace("__TABS__", "[{\"id\":1,\"label\":\"DSH\"}]")
        .replace("__ACTIVE__", "1")
        .replace("__BAR_HEIGHT__", &bar_height().to_string());
    // Injection timing is not necessarily "loading": when the DOM is already ready,
    // DOMContentLoaded will not fire again,
    // so that callback never runs — the symptom is all title bar buttons dead and no IPC
    // received (measured).
    let boot = format!(
        "(function(){{var run=function(){{{boot_js}}};if(document.readyState==='loading'){{document.addEventListener('DOMContentLoaded',run);}}else{{run();}}}})();"
    );
    let chrome = WebViewBuilder::new()
        // Transparent background: this WebView temporarily grows when a menu opens, and the
        // area outside the menu must show the page.
        .with_transparent(true)
        .with_url(&page_url)
        .with_initialization_script(&boot)
        .with_initialization_script("window.__dshEdgeKind = 'chrome';")
        .with_initialization_script(EDGE_JS)
        .with_bounds(Rect {
            position: Position::Logical(LogicalPosition::new(0.0, 0.0)),
            size: Size::Logical(LogicalSize::new(width, bar_height() + CHROME_SLACK)),
        })
        .with_ipc_handler(move |request: wry::http::Request<String>| {
            guard("ipc", || handle_command(&ipc_state, request.body()));
            wake_event_loop(&ipc_state);
        })
        .build_as_child(window.as_ref())?;
    // The title bar page is fixed at 100% zoom: if a zoom residue remains in the profile, the
    // CSS px to window logical px ratio
    // would be off (measured around 1.14x), making all menu/tooltip height conversions wrong.
    let _ = chrome.zoom(1.0);
    // All tabs share one WebView2 environment (≈ Chrome's shared browser process):
    // wry creates a new environment per WebView by default, so frequent tab open/close
    // repeatedly starts/stops msedgewebview2,
    // measured to occasionally hang in CreateCoreWebView2Controller. A shared environment
    // makes creation faster and uses less memory.
    #[cfg(windows)]
    let shared_environment = {
        use wry::WebViewExtWindows;
        Some(chrome.environment())
    };
    #[cfg(not(windows))]
    let shared_environment: Option<()> = None;
    // Record the title bar WebView's HWND: after a menu grows it must be raised to the front
    // in the same layer, otherwise tab WebViews cover it.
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

    // ── 4. The first tab ────────────────────────────────────────────────────
    // `--no-tabs` is an explicit switch (no longer an environment variable: leftover env makes
    // tabs silently disappear).
    if !no_tabs {
        for _ in 0..tabs_arg.max(1) {
            open_tab(&state, &dsh_url)?;
        }
        // Push once right after creation: the title bar's initial content is the HTML
        // placeholder and must be replaced with the real list.
        sync_chrome(&state);
        // Relayout once with the latest window size: open_tab's initial bounds cover the whole
        // client area,
        // so the 1px edge hot zone belongs to the WebView, and the system cannot show a resize
        // cursor or drag edges.
        relayout(&state, window.inner_size());
        // When --url is given directly (no background resolution), also restore the last
        // session; the background path calls it at url_rx.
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

    // Edge press → let tao run system resizing. Direction codes are HT* constants; map them
    // to ResizeDirection here.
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

    // Register relayout in the window subclass procedure: relayout WebViews in real time even
    // while dragging/resizing (inside the modal loop).
    {
        let hook_state = Rc::clone(&state);
        native_frame::set_relayout_hook(Rc::new(move || {
            // Take the size first so the borrow ends immediately; relayout borrows again
            // internally.
            if IN_WEBVIEW_CREATE.load(std::sync::atomic::Ordering::SeqCst) {
                PENDING_RELAYOUT.store(true, std::sync::atomic::Ordering::SeqCst);
                return;
            }
            let size = { hook_state.borrow().window.inner_size() };
            relayout(&hook_state, size);
        }));
    }

    // Focus the window at startup so the first click activates rather than just focuses.
    window.set_focus();

    log("窗口已打开");
    // One-shot probe: ask the page for its real DOM state after load (IPC may be entirely
    // down; evaluate bypasses it).
    let probe_state = Rc::clone(&state);
    let probed = std::cell::Cell::new(false);
    let deadline = std::time::Instant::now() + Duration::from_millis(2500);
    // Theme polling: do not rely on the page posting (measured: the page-side observer is
    // unreliable); ask the DOM directly every 1.2 seconds.
    let theme_state = Rc::clone(&state);
    let next_theme_poll =
        std::cell::Cell::new(std::time::Instant::now() + Duration::from_millis(1200));
    // Probe results go back to the main thread via a channel (the callback must be Send and
    // cannot capture Rc directly).
    let (theme_tx, theme_rx) = std::sync::mpsc::channel::<(u32, String)>();

    event_loop.run(move |event, _, control_flow| {
        // Events dispatched by the nested message pump while creating a WebView (inside
        // with_msg_hook) re-enter here: ignore them.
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
            // Theme polling: when due, ask the visible tab's DOM once (do not rely on page posting).
            if std::time::Instant::now() >= next_theme_poll.get() {
                next_theme_poll.set(std::time::Instant::now() + Duration::from_millis(1200));
                poll_theme(&theme_state, &theme_tx);
            }
              // Self-test (DSH_PWA_SELFTEST=<menu|more>): at startup, auto-open the dropdown
              // after 6 seconds and auto-close after 13 seconds.
              // Used when reliable mouse injection is unavailable, to verify "menu render / grow /
              // close and shrink" stages.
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
                              // kind=tab: simulate "click GitHub", exercising the full open:
                              // command chain.
                              // kind=cookie: open a tab with the bare no-token address to check
                              // whether the session cookie is shared.
                              // kind=many: open 11 external tabs in a row (for scenario testing).
                              // kind=address: verify the "＋ → type address → Enter" chain.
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
                                  // Saturation self-test: script-click all buttons (DOM path, covering real handlers)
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
                      // Stage three: at 9 seconds click the first item (refresh current page) to
                      // verify the menu item really executes.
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
                // Keep WebView sizes unchanged while minimized (no need to enlarge everything
                // on restore).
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

// ── Shell state ─────────────────────────────────────────────────────────────

/// Actions queued into the event loop from WebView callbacks (IPC).
///
/// **Creating/rebuilding/destroying WebViews may only happen in the event loop**: doing it
/// directly in a WebView2 IPC callback makes
/// the message loop re-enter and hang — the symptom is "after one click, the whole title
/// bar/tabs are unclickable and cannot be closed".
enum UiAction {
    /// Open a URL in a new tab (from open: / target=_blank / redirect when opening My Downloads).
    Open(String),
    /// Switch to a tab (recreating a discarded WebView if needed).
    Activate(u32),
    /// Close a tab.
    Close(u32),
    /// "My Downloads": activate if it exists (and close extra duplicates), otherwise create it.
    OpenDownloads,
    /// The background thread resolved the dsh web address (from url_rx).
    UrlReady(String),
    /// WebView2 ProcessFailed: auto-recover after a renderer process failure (reload the
    /// corresponding WebView, rebuild the desktop shell if needed).
    Recover { tab: Option<u32>, reason: &'static str, restart: bool },
}

// ── Run UI work outside event callbacks (Chrome style: UI callbacks do not block on engine creation) ──
//
// wry's WebView2 creation waits synchronously (wait_with_pump pumps messages). If called from
// a tao event callback,
// the nested message pump re-enters the callback that is currently busy (old version panicked
// → abort 0xc0000409; after the panic was swallowed,
// event_handler was lost → frozen). So event callbacks only put intent into UI_QUEUE and wake
// the event loop,
// and actual create/destroy/navigate happens uniformly in the window message-loop hook
// (with_msg_hook) — where tao's event
// handler is idle and usable; re-entrant event callbacks during that window are ignored
// directly by the UI_BUSY guard.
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



struct Tab {
    id: u32,
    label: String,
    /// None when discarded: the WebView is destroyed and rebuilt by url when switching back.
    view: Option<WebView>,
    /// Last activation time (ms), shared by LRU discard and suspend policy.
    last_active: u64,
    /// Whether a suspend request has been issued (background tabs save memory, approach B).
    suspended: std::sync::Arc<std::sync::atomic::AtomicBool>,
    /// Whether this tab is the "DSH main tab from startup" — closing it equals exiting the whole app.
    home: bool,
    /// Whether this is still a placeholder tab (not yet navigated to dsh web). Only these are
    /// navigated at startup readiness.
    placeholder: bool,
    /// The URL this tab opened (used to decide whether it is a DSH page).
    url: String,
    /// Whether content has been discarded (view=None; rebuilt on switch back).
    discarded: bool,
    /// Whether the page's real title has been received: tabs without a title are not discarded
    /// yet, otherwise the tab name would only show the site domain.
    has_title: bool,
    /// Whether this tab **actually loads dsh web** (reported by page content, not guessed from port).
    is_dsh: bool,
    /// Last memory tier applied (true=Low). Avoids re-setting on every tab switch and triggering repaints.
    low_memory: std::cell::Cell<bool>,
    /// A pooled WebView stays hidden until the new page finishes navigating, to avoid showing
    /// the previous tab's old content.
    reveal_on_load: bool,
    /// Page zoom ratio (1.0 = 100%). Adjusted by Ctrl+wheel / Ctrl+± / Ctrl+0.
    zoom: f64,
    /// In-tab browsing history (URL list) and current position index; used to rebuild the
    /// back/forward stack after restart.
    history: Vec<String>,
    history_index: usize,
    /// Replaying navigation from restored history (NavigationStarting does not rewrite history during this).
    replaying_history: bool,
    /// History restored from tabs.json has not yet been rebuilt in the WebView.
    restore_history_pending: bool,
    /// Double-click tab to favorite: after restart it reopens as a favorite tab even if it was closed.
    favorite: bool,
}

/// Closed favorite tabs (persistent entries in the favorites list).
#[derive(Clone)]
struct FavoriteTab {
    url: String,
    label: String,
    zoom: f64,
    history: Vec<String>,
    history_index: usize,
}

struct Shell {
    window: Arc<Window>,
    dsh_url: String,
    chrome: Option<WebView>,
    /// Title bar WebView HWND (raised to the front after a menu grows).
    chrome_hwnd: isize,
    /// When a new window is requested from a tab, send the URL back to the main thread to
    /// create a tab (new-window requests are async callbacks).
    new_tab_tx: Option<std::sync::mpsc::Sender<UiAction>>,
    tabs: Vec<Tab>,
    /// Closed but favorited tabs: automatically reopened on next startup.
    favorites: Vec<FavoriteTab>,
    /// Chrome-style reuse pool: hidden WebViews kept after closing a tab (original tab id kept,
    /// so injected script bindings remain valid).
    pool: Vec<Tab>,
    active: u32,
    next_id: u32,
    /// Last applied theme (mode|color), used to skip repeated application.
    applied_theme: Option<String>,
    /// The **physical pixel** bottom edge of the title bar (measured by the page via
    /// devicePixelRatio and reported); 0 = unknown.
    /// The tab WebView's top edge is exactly this: it neither falls back to logical pixels nor
    /// overlaps the title bar.
    bar_phys: f64,
    /// Current physical height of the title bar WebView (taller when menu/tooltip is open);
    /// 0 = use bar_phys.
    chrome_phys: f64,
    /// WebView2 environment shared by all tabs (≈ Chrome's shared browser process); None = fall
    /// back to a new environment per tab.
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

// ── Tab management ──────────────────────────────────────────────────────────

impl Tab {
    /// Show/hide. Does nothing when discarded (view=None).
    fn set_visible(&self, visible: bool) {
        if let Some(view) = self.view.as_ref() {
            let _ = view.set_visible(visible);
        }
    }

    /// Load an address. Does nothing when discarded (only used when rebuilding).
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



















static SESSION_RESTORED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
/// Marker that a WebView2 is being created (build_as_child blocks and pumps nested messages).
/// Skip relayout during this time (set_bounds re-entering WebView2 deadlocks — measured hang
/// in stress tests).
pub(crate) static IN_WEBVIEW_CREATE: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
static PENDING_RELAYOUT: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// Start instant (ms) of the WebView being created; 0 = not creating. The watchdog uses it to
/// detect a wry creation hang.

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

/// IPC commands arriving during WebView creation: wry pumps nested messages during creation,
/// so re-entrant calls to WebView2 APIs
/// (reload/evaluate_script/window operations, etc.) may deadlock; buffer them and process
/// after build_as_child returns.
static DEFERRED_COMMANDS: std::sync::Mutex<Vec<String>> = std::sync::Mutex::new(Vec::new());




static CLOSED_TABS: std::sync::Mutex<Vec<String>> = std::sync::Mutex::new(Vec::new());












#[derive(Clone)]
struct DownloadRecord {
    id: u32,
    /// Saved file name (take the file name after choosing a path; before that it is the suggested name).
    name: String,
    /// Final save path (ResultFilePath).
    path: String,
    url: String,
    /// TotalBytesToReceive; -1 = unknown (no Content-Length).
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


















/// Current title bar theme (the `downloads` page switches light/dark based on it; defaults to
/// the chrome page's dark).
/// State must be module-level shared: separate statics in the read/write functions would each
/// hold a copy and never see updates.
static THEME_MODE: std::sync::OnceLock<Mutex<String>> = std::sync::OnceLock::new();
static THEME_BAR: std::sync::OnceLock<Mutex<String>> = std::sync::OnceLock::new();

















// Persistent containers for download operations and event handlers. COM AddRefs on add_*, but
// we keep another reference here,
// to avoid early release; removed after the download ends (completed/interrupted). Accessed
// only on the main thread
// (event callbacks are dispatched on the UI thread), so use thread-local tables; no Send needed.
#[cfg(windows)]
thread_local! {
    static DOWNLOAD_OBJECTS: RefCell<std::collections::HashMap<u32, Vec<Box<dyn std::any::Any>>>> =
        RefCell::new(std::collections::HashMap::new());
    // Cancelling a download needs the DownloadOperation itself (the Any table cannot yield the concrete type).
    static DOWNLOAD_OPERATIONS: RefCell<
        std::collections::HashMap<
            u32,
            webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2DownloadOperation,
        >,
    > = RefCell::new(std::collections::HashMap::new());
static CANCEL_RETRIES: RefCell<Vec<(u32, std::time::Instant, u8)>> = RefCell::new(Vec::new());
}















/// Tab ids whose history must be cleared after a pooled/placeholder tab loads a new page
/// (handled at NavigationCompleted).
static PENDING_HISTORY_RESET: std::sync::Mutex<Vec<u32>> = std::sync::Mutex::new(Vec::new());











/// Slow-download reader for tests: sleeps 150ms after every 256KB (only used by
/// `/__slow_download_test`).
/// Note: do not sleep on every `read`: tiny_http may call read with a tiny buffer, dragging
/// 4MB out to minutes.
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

/// The origin actually used by the shell page service (ports may be occupied;
/// `serve_shell_pages` auto-increments, so it is recorded dynamically).
static SHELL_ORIGIN: std::sync::OnceLock<String> = std::sync::OnceLock::new();





/// Repository URL ("GitHub repository" in the ⋯ menu).
const GITHUB_URL: &str = "https://github.com/Meiyukichan/madoka";







/// Read "light/dark + background color + title" once; return JSON to avoid multiple round trips.
const THEME_PROBE: &str = "JSON.stringify((function(){var src=document.documentElement.getAttribute('data-ds-theme-source');var bd=!!(document.body&&document.body.hasAttribute('data-ds-dark-theme'));var color=(document.querySelector('meta[name=\"theme-color\"]')||{getAttribute:function(){return '';}}).getAttribute('content')||'';var dsh=!!(src!==null||bd)&&!!color;var dark=bd||src==='dark'||(src==='system'&&typeof matchMedia!=='undefined'&&matchMedia('(prefers-color-scheme: dark)').matches);return {dsh:dsh,dark:dark,color:color,title:document.title||''};})())";



































/// pid of the most recent successful spawn (0 = no spawn).
///
/// Use an atomic rather than changing the return value: only process-info recording in the
/// call chain needs it.
static LAST_SPAWN_PID: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);




















/// Main log: logs/shell-YYYY-MM-DD.log (rotates by local date; each line has a local timestamp).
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

/// Intercept panics at the Rust ↔ WebView2 boundary (the release panic strategy is unwind):
/// an exception in a single IPC callback/new-tab creation should not make the whole desktop
/// shell disappear.
/// The hook (set_hook) records location and backtrace; this keeps the process alive.
fn guard<T>(label: &str, work: impl FnOnce() -> T) -> Option<T> {
    match std::panic::catch_unwind(std::panic::AssertUnwindSafe(work)) {
        Ok(value) => Some(value),
        Err(_) => {
            log(&format!("已拦截 panic：{label}"));
            None
        }
    }
}
