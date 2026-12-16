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
//! 焦点、剪贴板、快捷键、`SameSite` cookie 都要为「父页面不是它自己」付出代价（老壳为了
//! cookie 曾起一个同 site 的父页）。每标签一个 WebView 之后，每个页面都是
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

/// `dsh web` 的端口：正式环境直接用 3080。
const DSH_PORT: u16 = 3080;
/// 壳自己的本地页面服务：只发标题栏、下载页和图标，不转发任何数据。
/// 端口不写死，启动时绑定 127.0.0.1:0 由系统分配空闲端口，避免与 dsh（3080）
/// 或本机其它固定端口冲突。
///
/// 为什么不用 `with_html`：WebView2 把 `NavigateToString` 的文档当无来源文档，页面里的内联
/// 脚本在这个环境下不执行（同一份 HTML 在 Chromium 里正常）。走一次 loopback HTTP 就正常。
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









/// 标题栏 WebView 比 `#bar` 多出来的余量（逻辑像素）。
///
/// 高 DPI 下 WebView 的 CSS 视口会比设定的逻辑高度短几像素，裁掉的正好是标题栏
/// 最下面的 4px 呼吸区和 1px 分隔线。多给 4px，WebView 下部是透明的，页面照常透出。
const CHROME_SLACK: f64 = 4.0;
/// 本进程是不是被「重启 dsh web」拉起来的（用来跳过对刚被我们杀掉的旧地址的验证）。
static RESTARTED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
/// 等 `dsh web` 打印「带 token 的地址」的上限。窗口早就画出来了，等多久都不影响体验。
const TOKEN_WAIT: Duration = Duration::from_secs(180);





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
  // 壳有两类 WebView：标题栏 chrome 只负责窗口的上/左/右边缘；标签页负责左/右/下边缘。
  // 不能按各自视口四边判断：标签页视口顶边在标题栏下面，会被误当成窗口上边缘；
  // 标题栏视口底边（32px 左右）也会被误当成窗口下边缘。
  var KIND = window.__dshEdgeKind === 'chrome' ? 'chrome' : 'tab';
  var EDGE = 6;
  // 最大化时由 Rust 置为 true：最大化后不可缩放，四边不该出现拉伸光标。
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
    // WebView 比窗口可见区多 2 个物理像素（防 1px 漏底）；右边界的页面坐标要减掉它。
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
    // 用顶层透明覆盖层承载光标：页面 link/按钮/滚动条自己的 cursor 盖不掉它；
    // 移出边缘区立即隐藏，避免光标残留。
    o.style.display = 'block';
    o.style.cursor = CURSORS[d];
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
    setCursor(dirAt(e.clientX, e.clientY));
  }, true);
  // 光标离开 WebView / 窗口失焦时清掉覆盖层，防止拉伸光标残留。
  document.addEventListener('mouseout', function (e) {
    if (!e.relatedTarget) hideCursor();
  }, true);
  window.addEventListener('blur', hideCursor);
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
    /// 复用池的 WebView 在新页面导航完成前保持隐藏，避免露出上一个页签的旧内容。
    reveal_on_load: bool,
    /// 页面缩放比例（1.0 = 100%）。由 Ctrl+滚轮 / Ctrl+± / Ctrl+0 调整。
    zoom: f64,
    /// 页签内浏览历史（URL 列表）与当前位置下标；用于重启后重建前进/后退栈。
    history: Vec<String>,
    history_index: usize,
    /// 正在按恢复的历史重放导航（此时 NavigationStarting 不改写 history）。
    replaying_history: bool,
    /// 从 tabs.json 恢复的历史还没在 WebView 里重建。
    restore_history_pending: bool,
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




static CLOSED_TABS: std::sync::Mutex<Vec<String>> = std::sync::Mutex::new(Vec::new());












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


















/// 当前标题栏主题（`downloads` 页据此切深浅色；默认按 chrome 页的深色）。
/// 状态必须是模块级共享的：读写函数各自写 `static` 会各持一份，永远读不到更新。
static THEME_MODE: std::sync::OnceLock<Mutex<String>> = std::sync::OnceLock::new();
static THEME_BAR: std::sync::OnceLock<Mutex<String>> = std::sync::OnceLock::new();

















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















/// 复用池/占位页签刚载入新页面后需要清空历史的标签 id（在 NavigationCompleted 时处理）。
static PENDING_HISTORY_RESET: std::sync::Mutex<Vec<u32>> = std::sync::Mutex::new(Vec::new());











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





/// 仓库地址（⋯ 菜单里的「GitHub 仓库」）。
const GITHUB_URL: &str = "https://github.com/Meiyukichan/madoka";







/// 一次性读出「明暗 + 底色 + 标题」；用 JSON 回传，避免多次往返。
const THEME_PROBE: &str = "JSON.stringify({dark: !!(document.body && document.body.hasAttribute('data-ds-dark-theme')), color: (document.querySelector('meta[name=\"theme-color\"]') || {getAttribute: function(){return '';}}).getAttribute('content') || '', title: document.title || ''})";



































/// 最近一次 spawn 成功的 pid（0 表示没 spawn）。
///
/// 用原子量而不是改返回值：调用链上只有记录进程信息这一处需要它。
static LAST_SPAWN_PID: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);




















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
