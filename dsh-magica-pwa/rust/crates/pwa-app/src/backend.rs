// //! dsh web backend: URL/token/port parsing, spawn / kill / restart / crash restart, jump list.
// This file was split out of main.rs (pure move); shared types/constants/static state remain at the crate root.
use crate::*;

/// Windows 下构造不留控制台窗口的子进程：taskkill / netstat 等控制台工具若不带
/// CREATE_NO_WINDOW，每调用一次都会闪出一个黑色 cmd 窗口（重启 dsh web 时连续闪）。
fn silent_command(program: &str) -> Command {
    let mut command = Command::new(program);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000);
    }
    command
}

/// The native popup menu for "⋯".
///
/// The title bar WebView is only 38px tall, so an HTML dropdown would be clipped by that
/// area; the native menu draws outside the window and opens URLs with the system default
/// program (browser).
///
/// Use `explorer.exe` instead of `ShellExecuteW`: the shell may run **elevated** (when
/// launched from an elevated terminal), while existing Edge/Chrome instances are
/// non-elevated; Windows rejects an elevated process handing a URL to a non-elevated
/// browser, showing "Edge is not responding because an existing instance is running with
/// elevated privileges". Proxying through explorer returns to the user session.
/// Find an installed Chromium-based browser: prefer Chrome, then Edge.
///
/// Only common install paths are checked; reading the registry would be more "complete" but
/// needs more APIs; these two locations cover the vast majority of installs.
pub(crate) fn browser_exe() -> Option<std::path::PathBuf> {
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

pub(crate) fn open_url(url: &str) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        use std::process::Command;

        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        match browser_exe() {
            Some(browser) => {
                // Launch the browser process directly: Chrome first, fall back to Edge if not
                // installed.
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
                // None installed: let explorer open it by default association.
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

/// Naturally unrestricted, and adding entries later is just one more `AppendMenuW` line.
///
/// @returns the selected command id; 0 when dismissed by clicking outside.
#[cfg(windows)]
pub(crate) fn popup_menu(window: &Window) -> u32 {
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
pub(crate) fn popup_menu_with(window: &Window, items: &[(u32, &str)]) -> u32 {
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
        // Separators are determined by the caller's item order: one before item 4 and one
        // before item 6.
        for (index, (id, label)) in items.iter().enumerate() {
            if items.len() > 4 && (index == 3 || index == 5) {
                let _ = AppendMenuW(menu, MF_SEPARATOR, 0, std::ptr::null());
            }
            let text = wide(label);
            let _ = AppendMenuW(menu, MF_STRING, *id as usize, text.as_ptr());
        }
        let mut point = POINT { x: 0, y: 0 };
        let _ = GetCursorPos(&mut point);
        // Bring the window to the foreground before popping the menu, otherwise clicking
        // outside will not dismiss it.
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
pub(crate) fn popup_menu(_window: &Window) -> u32 {
    0
}

// ── Loopback service for the title bar page ─────────────────────────────────

/// Record "the dsh web we launched": pid, port, URL with token.
///
/// **Storing the url is key**: DSH's token is randomly generated per process, and
/// `token.json` is only valid for that process.
/// On the next launch, if this instance is still alive and the token is still valid, open it
/// directly without spawning again.
pub(crate) fn record_runtime(pid: u32, url: &str) {
    let Some(dir) = state_dir() else { return };
    let port = port_from_url(url);
    let started = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|value| value.as_millis())
        .unwrap_or(0);
    // url contains the token: encrypt it and write urlEnc (DPAPI); never write plaintext.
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

/// Read back the previously recorded url (None if absent).
pub(crate) fn read_recorded_url() -> Option<String> {
    let dir = state_dir()?;
    let text = std::fs::read_to_string(dir.join("runtime.json")).ok()?;
    if let Some(enc) = json_field(&text, "urlEnc") {
        return decrypt_secret(&enc).filter(|url| !url.is_empty());
    }
    // Legacy format compatibility (plaintext url); migrates to urlEnc on the next record.
    let url = json_field(&text, "url")?;
    if url.is_empty() {
        None
    } else {
        Some(url)
    }
}

/// Confirm with one minimal HTTP request that "this token URL is actually accessible".
///
/// Checking the port alone is not enough: something else may be listening on it, or the
/// token may have expired with a process restart.
pub(crate) fn url_authenticated(url: &str) -> bool {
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
    // If accessible it returns the app HTML; if not, DSH replies "authentication required".
    !body.is_empty()
        && !body
            .to_ascii_lowercase()
            .contains("authentication required")
}

/// Ask the visible tab's DOM once for light/dark and background color.
///
/// Why not rely on the page posting: whether the page-side observer fires on a real DSH page
/// is uncontrollable, whereas `evaluate_script` asks once synchronously with deterministic results.
/// Take the "scheme://host:port" part of the DSH address to tell whether a tab is a DSH page.
/// Whether an address belongs to an origin (scheme://host:port).
///
/// Only used as an **initial guess**: the real "is this dsh web" test relies on page content
/// reporting (see dsh:<id>:<0|1>), because port 3082 may also run dsh web, and 3080 may be
/// something else.
pub(crate) fn same_origin(url: &str, base: &str) -> bool {
    if base.is_empty() || !url.starts_with(base) {
        return false;
    }
    match url[base.len()..].chars().next() {
        None => true,
        Some(c) => c == '/' || c == '?' || c == '#',
    }
}

pub(crate) fn dsh_url_base(url: &str) -> String {
    match url.find("://") {
        Some(scheme_end) => {
            let rest = &url[scheme_end + 3..];
            let host_end = rest.find('/').unwrap_or(rest.len());
            format!("{}{}", &url[..scheme_end + 3], &rest[..host_end])
        }
        None => String::new(),
    }
}

/// Refresh dropdown: native popup menu (refresh current page / reload all / restart dsh web).
#[cfg(windows)]
pub(crate) fn popup_refresh_menu(window: &Window) -> u32 {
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
pub(crate) fn popup_refresh_menu(_window: &Window) -> u32 {
    0
}

/// Show an inline confirmation bar in the title bar (DSH style, no system dialog).
pub(crate) fn ask_restart_confirmation(state: &Rc<RefCell<Shell>>) {
    let shell = state.borrow();
    if let Some(chrome) = shell.chrome.as_ref() {
        // Called only when the page is ready; on failure fall back to direct confirmation so
        // the feature does not hang.
        let _ = chrome.evaluate_script(
            "window.__confirmRestart && window.__confirmRestart('重启会结束所有 dsh web 进程（不限端口，含 3080）')",
        );
        log("已弹出重启确认条");
    }
}

/// Restart dsh web: kill **all** dsh web processes by command line (all ports, including the
/// current 3080/3081 and others), then relaunch the shell (the new shell starts a new dsh web
/// on the configured port).
pub(crate) fn restart_dsh_web(state: &Rc<RefCell<Shell>>) {
    static RESTART_IN_PROGRESS: std::sync::atomic::AtomicBool =
        std::sync::atomic::AtomicBool::new(false);
    if RESTART_IN_PROGRESS.swap(true, std::sync::atomic::Ordering::SeqCst) {
        log("重启 dsh web 正在进行中，忽略重复请求");
        return;
    }
    let port = dsh_port();
    log(&format!(
        "重启 dsh web：结束所有 dsh web 进程（不限端口；兜底端口 {port} / 3081）"
    ));
    // 先给每个页签盖上主题同色遮罩（淡入 + spinner），让旧窗口在结束进程期间保持一片
    // 安静的过渡画面，而不是露出 DSH 的“连接断开”页或忽然卡死。
    let veil = restart_veil_script();
    {
        let shell = state.borrow();
        for tab in &shell.tabs {
            tab.eval(&veil);
        }
    }
    // 等一帧让遮罩先绘制出来，再把耗时的结束/重拉过程放后台线程：
    // 主线程继续跑窗口消息循环，旧窗口的动画不会卡住。
    std::thread::sleep(Duration::from_millis(80));
    thread::spawn(move || {
        let started = std::time::Instant::now();
        let killed = kill_all_dsh_web(&[port, 3081]);
        log(&format!(
            "停止结果：killed={killed} 用时 {:?}",
            started.elapsed()
        ));
        // Launch the new shell with DSH_PWA_RESTARTED to skip verifying the "last recorded
        // address" (just killed it, so it is certainly invalid).
        match std::env::current_exe() {
            Ok(exe) => match Command::new(exe).env("DSH_PWA_RESTARTED", "1").spawn() {
                Ok(child) => {
                    log(&format!("已重新拉起壳（pid={}）", child.id()));
                    std::process::exit(0);
                }
                Err(error) => {
                    log(&format!("重新拉起失败：{error}"));
                    RESTART_IN_PROGRESS.store(false, std::sync::atomic::Ordering::SeqCst);
                }
            },
            Err(error) => {
                log(&format!("取不到自身路径：{error}"));
                RESTART_IN_PROGRESS.store(false, std::sync::atomic::Ordering::SeqCst);
            }
        }
    });
}

/// The title bar renderer failed twice within 60 seconds → return true (caller rebuilds the
/// desktop shell).
pub(crate) fn titlebar_failed_too_often() -> bool {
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

/// Launch a new desktop shell and exit the current process (dsh web keeps running; the new
/// shell reuses its address and session).
pub(crate) fn respawn_shell() {
    if let Ok(exe) = std::env::current_exe() {
        match Command::new(exe).env("DSH_PWA_RESTARTED", "1").spawn() {
            Ok(_) => log("已拉起新的桌面壳进程"),
            Err(error) => log(&format!("重新拉起桌面壳失败：{error}")),
        }
    }
    std::process::exit(0);
}

/// Resolve `dsh web`'s address in the background and send the URL back to the main thread
/// through a channel.
///
/// Deliberately done in a thread: the window must appear immediately rather than wait for
/// the port.
pub(crate) fn start_dsh_loader(dir: std::path::PathBuf) -> std::sync::mpsc::Receiver<String> {
    let (tx, rx) = std::sync::mpsc::channel::<String>();
    thread::spawn(move || {
        let url = resolve_dsh_url(&dir);
        let _ = tx.send(url);
    });
    rx
}

/// Resolution order: reuse 3080 (read cached token) → if absent, launch dsh web ourselves.

/// Extract the ?token= value from an address.
/// Extract the whole http(s) URL from a `dsh web` output line (requires a token).
pub(crate) fn parse_launch_url(line: &str) -> Option<String> {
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

/// Extract the port from an address (http://host:PORT/...); fall back to DSH_PORT if absent.
pub(crate) fn port_from_url(url: &str) -> u16 {
    let rest = url.split("://").nth(1).unwrap_or("");
    let authority = rest.split('/').next().unwrap_or("");
    authority
        .rsplit_once(':')
        .and_then(|(_, port)| port.parse::<u16>().ok())
        .unwrap_or(dsh_port())
}

pub(crate) fn token_from_url(url: &str) -> Option<String> {
    let rest = url.split("token=").nth(1)?;
    let value = rest.split(['&', '#']).next().unwrap_or("").trim();
    if value.is_empty() {
        None
    } else {
        Some(value.to_string())
    }
}

pub(crate) fn resolve_dsh_url(dir: &PathBuf) -> String {
    // ① Last recorded address (with token) still works → reuse directly, no spawn.
    //    DSH_PWA_RESTARTED: the just-killed dsh web address is certainly invalid; skip
    //    verification and rebuild.
    if !RESTARTED.load(std::sync::atomic::Ordering::SeqCst) {
        if let Some(recorded) = read_recorded_url() {
            if url_authenticated(&recorded) {
                log(&format!("复用上次登记的地址：{}", redact_url(&recorded)));
                return recorded;
            }
            log("上次登记的地址已失效，重新解析");
        }
    }

    // ② An instance is already on 3080: if a cached token exists, use it to build the URL;
    // without a token, restart to get a new one.
    if port_open(dsh_port()) {
        if let Some(cached) = read_cached_token(&token_file()) {
            let token = cached.trim().to_string();
            if !token.is_empty() {
                let url = format!("http://127.0.0.1:{}/?token={token}", dsh_port());
                // The cached token may have expired (dsh web restarted); **only reuse after
                // verification**, otherwise it opens an authentication-failed page.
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

    // ③ Spawn and wait for it to print the "URL with token": use the whole URL as printed
    // (the port is whatever it prints).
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
            // Timeout/failure: the port may already be up; fall back to the bare address
            // (relying on the existing cookie)
            log("没有等到 dsh web 打印地址：走裸地址，依赖已保存的会话 cookie");
            format!("http://127.0.0.1:{}/", dsh_port())
        }
    }
}

/// List processes listening on the given local ports in one go (`netstat -ano`, an order of
/// magnitude faster than starting PowerShell each time).
pub(crate) fn listening_pids(ports: &[u16]) -> Vec<u32> {
    let Ok(output) = silent_command("netstat").args(["-ano", "-p", "tcp"]).output() else {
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

/// A process snapshot (only the fields needed to identify dsh web).
#[derive(Debug, Clone)]
struct ProcessRow {
    pid: u32,
    name: String,
    cmdline: String,
}

fn base64(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = chunk.get(1).copied().unwrap_or(0) as u32;
        let b2 = chunk.get(2).copied().unwrap_or(0) as u32;
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((n >> 18) & 63) as usize] as char);
        out.push(TABLE[((n >> 12) & 63) as usize] as char);
        out.push(if chunk.len() > 1 {
            TABLE[((n >> 6) & 63) as usize] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            TABLE[(n & 63) as usize] as char
        } else {
            '='
        });
    }
    out
}

/// PowerShell's `-EncodedCommand` expects Base64 of UTF-16LE bytes.
fn encode_powershell(script: &str) -> String {
    let bytes: Vec<u8> = script
        .encode_utf16()
        .flat_map(|unit| unit.to_le_bytes())
        .collect();
    base64(&bytes)
}

fn process_snapshot() -> Vec<ProcessRow> {
    // Use -EncodedCommand instead of -Command/-File:
    // -Command passes scripts with quotes through the Windows command line, where escaping
    // rules break them (measured: only some processes returned);
    // -File requires writing a .ps1 temp file, and writing %TEMP% is rejected in
    // test/restricted environments (os error 5), and it also attracts security software.
    const SCRIPT: &str = r#"$OutputEncoding = [Console]::OutputEncoding = [Text.Encoding]::UTF8
Get-CimInstance Win32_Process | Where-Object { $_.CommandLine } | ForEach-Object { "$($_.ProcessId)`t$($_.Name)`t$($_.CommandLine)" }
"#;
    let encoded = encode_powershell(SCRIPT);
    let mut command = Command::new("powershell");
    command.args(["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", &encoded]);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000);
    }
    let output = match command.output() {
        Ok(output) => output,
        Err(error) => {
            log(&format!("枚举进程失败（无法启动 PowerShell）：{error}"));
            return Vec::new();
        }
    };
    if !output.status.success() {
        log(&format!("枚举进程失败：PowerShell 退出码 {:?}", output.status.code()));
        return Vec::new();
    }
    parse_process_snapshot(&String::from_utf8_lossy(&output.stdout))
}

fn parse_process_snapshot(text: &str) -> Vec<ProcessRow> {
    text.trim_start_matches('\u{feff}')
        .lines()
        .filter_map(|line| {
            let mut parts = line.splitn(3, '\t');
            let pid = parts.next()?.trim().parse::<u32>().ok()?;
            let name = parts.next()?.trim().to_string();
            let cmdline = parts.next()?.to_string();
            if name.is_empty() || cmdline.is_empty() {
                return None;
            }
            Some(ProcessRow { pid, name, cmdline })
        })
        .collect()
}

/// Decide by command line whether this is a dsh web process (any port).
///
/// Two entry forms are recognized: node running DSH's CLI (`@deepseek-ai/dsh/lib/bin.js web ...`
/// or `dsh/lib/bin.js web ...`), and cmd wrappers (`dsh.cmd web ...` / `dsh web ...`).
/// Only an independent `web` subcommand argument is accepted, to avoid killing teamwork
/// services, web build scripts, or dsh's child-process runners.
pub(crate) fn is_dsh_web_process(name: &str, cmdline: &str) -> bool {
    let name = name.trim().to_ascii_lowercase();
    let lower = cmdline.replace('/', "\\").to_ascii_lowercase();
    let tokens: Vec<&str> = lower
        .split_whitespace()
        .map(|token| token.trim_matches('"').trim_matches('\''))
        .collect();
    let has_web = tokens.iter().any(|token| *token == "web");
    if !has_web {
        return false;
    }
    if name == "node.exe" || name == "node" {
        return lower.contains("\\@deepseek-ai\\dsh\\lib\\bin.js")
            || lower.contains("\\dsh\\lib\\bin.js");
    }
    if name == "dsh.exe" || name == "dsh.cmd" {
        return true;
    }
    if name == "cmd.exe" || name == "cmd" {
        return lower.contains("dsh.cmd")
            || lower.contains("\\@deepseek-ai\\dsh")
            || lower.contains("\\dsh\\lib\\bin.js")
            || tokens.iter().any(|token| *token == "dsh" || *token == "dsh.exe");
    }
    false
}

fn dsh_web_targets(extra_ports: &[u16]) -> Vec<(u32, String)> {
    let mut targets: Vec<(u32, String)> = Vec::new();
    for row in process_snapshot()
        .into_iter()
        .filter(|row| is_dsh_web_process(&row.name, &row.cmdline))
    {
        targets.push((row.pid, format!("{} {}", row.name, truncate(&row.cmdline, 150))));
    }
    // Fallback: listeners not identified by command line (custom launch wrappers, etc.);
    // old behavior retained.
    for pid in listening_pids(extra_ports) {
        if !targets.iter().any(|(seen, _)| *seen == pid) {
            targets.push((pid, format!("端口监听进程（{extra_ports:?}）")));
        }
    }
    targets.sort_by_key(|(pid, _)| *pid);
    targets
}

fn truncate(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        text.to_string()
    } else {
        let mut out: String = text.chars().take(max).collect();
        out.push('…');
        out
    }
}

fn terminate_process_tree(pid: u32) -> bool {
    match silent_command("taskkill")
        .args(["/F", "/T", "/PID", &pid.to_string()])
        .output()
    {
        Ok(output) => output.status.success(),
        Err(error) => {
            log(&format!("taskkill {pid} 失败：{error}"));
            false
        }
    }
}

/// Kill **all** dsh web processes (identified by command line, any port) + listeners on the
/// given ports as fallback.
/// Kill child process trees too; wait for the listening ports to be released and re-check
/// for leftovers. Returns the number of processes ended.
pub(crate) fn kill_all_dsh_web(extra_ports: &[u16]) -> usize {
    let t0 = std::time::Instant::now();
    let targets = dsh_web_targets(extra_ports);
    let found = t0.elapsed();
    if targets.is_empty() {
        log(&format!("没有发现 dsh web 进程（兜底端口 {extra_ports:?}）"));
        return 0;
    }
    let mut taskkill_ok = 0usize;
    for (pid, label) in &targets {
        log(&format!("结束 dsh web 进程：{label}（PID {pid}）"));
        if terminate_process_tree(*pid) {
            taskkill_ok += 1;
        }
    }
    let killed_at = t0.elapsed();
    // Wait for the fallback ports to have no listeners (taskkill /F is synchronous; usually
    // released in 0–100ms).
    for _ in 0..20 {
        if listening_pids(extra_ports).is_empty() {
            break;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    // Re-check once to ensure dsh web processes on any port are truly gone; if leftovers
    // remain (permissions/race), kill them again.
    std::thread::sleep(Duration::from_millis(80));
    let mut leftover: Vec<ProcessRow> = process_snapshot()
        .into_iter()
        .filter(|row| is_dsh_web_process(&row.name, &row.cmdline))
        .collect();
    if !leftover.is_empty() {
        let pids: Vec<u32> = leftover.iter().map(|row| row.pid).collect();
        log(&format!("复查仍有 dsh web 进程残留，补杀：{pids:?}"));
        for row in &leftover {
            let _ = terminate_process_tree(row.pid);
        }
        std::thread::sleep(Duration::from_millis(120));
        leftover = process_snapshot()
            .into_iter()
            .filter(|row| is_dsh_web_process(&row.name, &row.cmdline))
            .collect();
        if !leftover.is_empty() {
            let pids: Vec<u32> = leftover.iter().map(|row| row.pid).collect();
            log(&format!("仍有 dsh web 进程未退出（可能权限不足）：{pids:?}"));
        }
    }
    let ended = targets.len().saturating_sub(leftover.len());
    log(&format!(
        "停进程明细：找到 {} 个，结束 {} 个（taskkill 成功 {} 次），查找 {:?}，终止 {:?}，总耗时 {:?}，复查残留 {} 个，兜底端口 {extra_ports:?} 已释放={}",
        targets.len(),
        ended,
        taskkill_ok,
        found,
        killed_at - found,
        t0.elapsed(),
        leftover.len(),
        listening_pids(extra_ports).is_empty()
    ));
    ended
}

pub(crate) fn kill_dsh_web() {
    let count = kill_all_dsh_web(&[dsh_port()]);
    log(&format!("已结束 dsh web 进程（{count} 个）"));
}

pub(crate) fn port_open(port: u16) -> bool {
    let addr = SocketAddr::from((Ipv4Addr::LOCALHOST, port));
    TcpStream::connect_timeout(&addr, Duration::from_millis(400)).is_ok()
}

///
/// Why not just write `cmd /C dsh`: after leaving the current shell, `cmd` only recognizes
/// `.cmd/.bat/.exe`,
/// while npm puts extensionless `dsh`, `dsh.cmd`, and `dsh.ps1` in the same directory;
/// resolution order is uncontrollable,
/// and measurements show that `cmd /C dsh` exits silently (the child disappears immediately
/// with no output).
pub(crate) fn resolve_dsh() -> Option<PathBuf> {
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

pub(crate) fn spawn_dsh_web(_dir: &PathBuf) -> Result<Option<String>, Box<dyn std::error::Error>> {
    // Logs are always written next to the exe: the only location guaranteed writable (the
    // user directory may be blocked by policy/sandbox).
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
    // CREATE_NO_WINDOW: without this flag, Windows flashes a black cmd window.
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000);
    }
    let mut child = command.spawn()?;

    // stderr must be drained continuously: piping without reading fills the pipe buffer and
    // blocks the child while writing to stderr,
    // showing as "the process started, the port never listens, and there is no log" (measured).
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
    // Record the pid: after the address is resolved, resolve_dsh_url writes it to runtime.json
    // along with the url.
    LAST_SPAWN_PID.store(child.id(), std::sync::atomic::Ordering::SeqCst);
    log(&format!("已 spawn dsh web pid={}", child.id()));
    // The url is recorded by the caller during navigation (that's when the token exists).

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
            // Take the whole URL with token: use port and token together instead of assembling
            // them ourselves.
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
    // Process exit = failure, stop waiting immediately; address received = success, return
    // immediately.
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

// ── token cache ─────────────────────────────────────────────────────────────

// ── Secret protection (tokens / token-bearing URLs must not be written in plaintext or logged) ──
//
// At rest, encrypt with Windows DPAPI (current user) and store as hex; `urlEnc` in
// runtime.json and tokenEnc in token.json. Decryption only works for the current user on this
// machine; copying the files elsewhere fails. Use redact_url for logs.

/// Register the taskbar Jump List "New window" task (the one a system PWA has).
#[cfg(windows)]
#[cfg(windows)]
#[cfg(windows)]
pub(crate) fn register_jump_list() {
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
pub(crate) fn register_jump_list() {}

#[cfg(not(windows))]
pub(crate) fn register_jump_list() {}

/// Use a named mutex to detect an already-running instance (Local\\ prefix = unique within the
/// current session).
#[cfg(windows)]
pub(crate) fn already_running() -> bool {
    use windows_sys::Win32::Foundation::GetLastError;
    use windows_sys::Win32::System::Threading::CreateMutexW;
    const ERROR_ALREADY_EXISTS: u32 = 183;
    let name: Vec<u16> = "Local\\dsh-magica-pwa-single\0".encode_utf16().collect();
    unsafe {
        let handle = CreateMutexW(std::ptr::null(), 0, name.as_ptr());
        // Deliberately keep the handle open: the system reclaims it on process exit; this
        // holds the mutex until the process ends.
        if handle.is_null() {
            return false;
        }
        GetLastError() == ERROR_ALREADY_EXISTS
    }
}

#[cfg(not(windows))]
pub(crate) fn already_running() -> bool {
    false
}

/// Bring an existing instance's window to the foreground.
#[cfg(windows)]
pub(crate) fn focus_existing_window() {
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
pub(crate) fn focus_existing_window() {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matches_all_dsh_web_processes() {
        // Real install paths (any port) + various forms
        assert!(is_dsh_web_process(
            "node.exe",
            r#""node" "D:\project-tools\nodejs\node24\node_global\node_modules\@deepseek-ai\dsh\lib\bin.js" web --port 3080 --no-open"#
        ));
        assert!(is_dsh_web_process(
            "node.exe",
            r#"node D:\x\dsh\lib\bin.js web --port 4567"#
        ));
        assert!(is_dsh_web_process(
            "node.exe",
            r#""node" "C:/Program Files/Node/node_modules/@deepseek-ai/dsh/lib/bin.js" "web" --port 5000"#
        ));
        assert!(is_dsh_web_process(
            "cmd.exe",
            r#""cmd" /C D:\x\dsh.cmd web --port 3080 --no-open"#
        ));
        assert!(is_dsh_web_process("cmd.exe", r#"cmd /C dsh web --port 5000"#));
        assert!(is_dsh_web_process(
            "cmd.exe",
            r#"cmd /C "D:\x\@deepseek-ai\dsh\lib\bin.js" web --port 4090"#
        ));
    }

    #[test]
    fn ignores_unrelated_processes() {
        // dsh plugin service / child-process runner / other web scripts / build commands must
        // not be mis-killed
        assert!(!is_dsh_web_process(
            "node.exe",
            r#"D:\project-tools\nodejs\node24\node.exe D:\project-code\llm\madoka\dsh-magica-teamwork\lib\index.js --port 3939 --data-dir C:\Users\x\.dsh\storages\teamwork"#
        ));
        assert!(!is_dsh_web_process(
            "node.exe",
            r#"node D:\x\@deepseek-ai\dsh-subprocess-local\lib\runner.js -- powershell"#
        ));
        assert!(!is_dsh_web_process("node.exe", r#"node C:\tool\web-server.js web"#));
        assert!(!is_dsh_web_process("node.exe", r#"node D:\x\web\build.js"#));
        assert!(!is_dsh_web_process("node.exe", r#"node D:\x\@deepseek-ai\dsh\lib\bin.js --help"#));
        assert!(!is_dsh_web_process("cmd.exe", r#"cmd /c npm run web"#));
        assert!(!is_dsh_web_process(
            "cmd.exe",
            r#"cmd /c pnpm --dir dsh-magica-pwa build"#
        ));
    }

    #[test]
    fn encodes_powershell_command() {
        assert_eq!(base64(b""), "");
        assert_eq!(base64(b"f"), "Zg==");
        assert_eq!(base64(b"fo"), "Zm8=");
        assert_eq!(base64(b"foo"), "Zm9v");
        assert_eq!(encode_powershell("Get-Date"), "RwBlAHQALQBEAGEAdABlAA==");
    }

    #[test]
    fn parses_process_snapshot_lines() {
        let text = "\u{feff}123\tcmd.exe\tcmd /C dsh.cmd web --port 3080 --no-open\r\n456\tnode.exe\t\"node\" \"D:\\x\\bin.js\" web --port 3080\nbad line\n";
        let rows = parse_process_snapshot(text);
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].pid, 123);
        assert_eq!(rows[0].name, "cmd.exe");
        assert_eq!(rows[0].cmdline, "cmd /C dsh.cmd web --port 3080 --no-open");
        assert_eq!(rows[1].pid, 456);
    }

    #[test]
    #[cfg(windows)]
    fn terminate_process_tree_kills_child() {
        use std::os::windows::process::CommandExt;
        let child = Command::new("cmd")
            .args(["/C", "ping", "-n", "30", "127.0.0.1"])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(0x0800_0000)
            .spawn()
            .expect("spawn ping");
        let pid = child.id();
        assert!(terminate_process_tree(pid), "taskkill 应成功结束进程树");
        let mut child = child;
        for _ in 0..20 {
            if let Ok(Some(_)) = child.try_wait() {
                return;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        panic!("被结束的进程仍存活：{pid}");
    }
}
