// //! dsh web 后端：URL/token/端口解析、spawn / kill / restart / 崩溃重启、跳转列表。
// 本文件由 main.rs 拆分而来（纯搬移）；共享类型/常量/静态状态仍在 crate 根。
use crate::*;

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
pub(crate) fn popup_menu(_window: &Window) -> u32 {
    0
}

// ── 标题栏页面的 loopback 服务 ─────────────────────────────────────────────

/// 记录「我们拉起的那个 dsh web」：pid、端口、带 token 的地址。
///
/// **存 url 是关键**：DSH 的 token 每进程随机生成，`token.json` 只对同一个进程有效。
/// 下次启动若这个实例还活着、token 仍有效，就直接打开它，不必再 spawn 一次。
pub(crate) fn record_runtime(pid: u32, url: &str) {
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
pub(crate) fn read_recorded_url() -> Option<String> {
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

/// 刷新下拉：原生弹出菜单（刷新当前页 / 全部重载 / 重启 dsh web）。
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

/// 在标题栏里弹出内联确认条（DSH 风格，不用系统弹窗）。
pub(crate) fn ask_restart_confirmation(state: &Rc<RefCell<Shell>>) {
    let shell = state.borrow();
    if let Some(chrome) = shell.chrome.as_ref() {
        // 只在页面就绪时调用；失败就退化成直接确认，不让功能卡死。
        let _ = chrome.evaluate_script(
            "window.__confirmRestart && window.__confirmRestart('重启会结束所有 dsh web 进程（不限端口，含 3080）')",
        );
        log("已弹出重启确认条");
    }
}

/// 重启 dsh web：按命令行结束**所有** dsh web 进程（不限端口，含当前 3080/3081 与其它端口），
/// 再重新拉起壳（新壳会按配置端口启动新的 dsh web）。
pub(crate) fn restart_dsh_web(state: &Rc<RefCell<Shell>>) {
    let _ = state;
    log(&format!(
        "重启 dsh web：结束所有 dsh web 进程（不限端口；兜底端口 {} / 3081）",
        dsh_port()
    ));
    let started = std::time::Instant::now();
    let killed = kill_all_dsh_web(&[dsh_port(), 3081]);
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

/// 拉起一个新的桌面壳并退出当前进程（dsh web 仍在运行，新壳会复用它的地址与会话）。
pub(crate) fn respawn_shell() {
    if let Ok(exe) = std::env::current_exe() {
        match Command::new(exe).env("DSH_PWA_RESTARTED", "1").spawn() {
            Ok(_) => log("已拉起新的桌面壳进程"),
            Err(error) => log(&format!("重新拉起桌面壳失败：{error}")),
        }
    }
    std::process::exit(0);
}

/// 后台解析 `dsh web` 的地址，解析完把 URL 通过 channel 送回主线程。
///
/// 这一步故意放到线程里：窗口必须立刻可见，不能等端口。
pub(crate) fn start_dsh_loader(dir: std::path::PathBuf) -> std::sync::mpsc::Receiver<String> {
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

/// 从地址里取端口（http://host:PORT/...），拿不到就回退到 DSH_PORT。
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

/// 一次性列出若干本地端口上的监听进程（`netstat -ano`，比每次起 PowerShell 快一个数量级）。
pub(crate) fn listening_pids(ports: &[u16]) -> Vec<u32> {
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

/// 一条进程快照（只保留识别 dsh web 需要的字段）。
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

/// PowerShell 的 `-EncodedCommand` 需要 UTF-16LE 字节的 Base64。
fn encode_powershell(script: &str) -> String {
    let bytes: Vec<u8> = script
        .encode_utf16()
        .flat_map(|unit| unit.to_le_bytes())
        .collect();
    base64(&bytes)
}

fn process_snapshot() -> Vec<ProcessRow> {
    // 用 -EncodedCommand 而不是 -Command/-File：
    // -Command 把带引号的脚本传给 Windows 命令行时会被转义规则拆坏（实测只返回部分进程）；
    // -File 要写 .ps1 临时文件，测试/受限环境下写 %TEMP% 被拒（os error 5），也容易被安全软件盯。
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

/// 按命令行判断是不是 dsh web 进程（不限端口）。
///
/// 认两种入口：node 执行 DSH 的 CLI（`@deepseek-ai/dsh/lib/bin.js web ...` 或
/// `dsh/lib/bin.js web ...`），以及 cmd 包装器（`dsh.cmd web ...` / `dsh web ...`）。
/// 只认独立的 `web` 子命令参数，避免误杀 teamwork 服务、web 构建脚本或 dsh 的子进程 runner。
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
    // 兜底：命令行识别不到的监听者（自定义启动包装器等）；旧行为保留。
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
    match Command::new("taskkill")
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

/// 结束**所有** dsh web 进程（按命令行识别，不限端口）+ 指定端口的监听者兜底。
/// 连同子进程树一起结束；等监听端口释放，并复查是否还有残留。返回结束的进程数。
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
    // 兜底端口等到没有监听者（taskkill /F 是同步的，一般 0~100ms 就释放）。
    for _ in 0..20 {
        if listening_pids(extra_ports).is_empty() {
            break;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    // 复查一次：确保不限端口的 dsh web 进程确实都没了；有残留（权限/竞态）再补杀一次。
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
/// 为什么不能只写 `cmd /C dsh`：脱离当前 shell 之后，`cmd` 只认 `.cmd/.bat/.exe`，
/// 而 npm 同时在同目录放了无扩展名的 `dsh`、`dsh.cmd`、`dsh.ps1`；解析顺序不可控，
/// 实测直接 `cmd /C dsh` 会静默退出（子进程立刻消失、没有输出）。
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

/// 注册任务栏 Jump List 的「New window」任务（系统 PWA 的那一条）。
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

/// 用命名互斥量判断是否已有实例在跑（Local\ 前缀 = 当前会话内唯一）。
#[cfg(windows)]
pub(crate) fn already_running() -> bool {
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
pub(crate) fn already_running() -> bool {
    false
}

/// 把已存在实例的窗口提到前台。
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
        // 真实安装路径（任意端口）+ 各种写法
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
        // dsh 插件服务 / 子进程 runner / 其它 web 脚本 / 构建命令，不能误杀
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
