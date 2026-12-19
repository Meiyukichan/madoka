// //! Downloads: records and persistence, Progress/State events, cancel retry, folder actions, title bar toast data.
// This file was split out of main.rs (pure move); shared types/constants/static state remain at the crate root.
use crate::*;

pub(crate) fn downloads_store() -> &'static Mutex<DownloadsStore> {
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

/// Lock the download record table; a panicked thread does not invalidate the whole table.
pub(crate) fn downloads_lock() -> std::sync::MutexGuard<'static, DownloadsStore> {
    downloads_store().lock().unwrap_or_else(|error| error.into_inner())
}

/// Path where download records are persisted: `~/.dsh/storages/dsh-pwa/downloads.json` (same
/// directory as settings); falls back to `%LOCALAPPDATA%\dsh-magica-pwa\downloads.json` if unwritable.
pub(crate) fn downloads_store_path() -> PathBuf {
    data_dir().join("downloads.json")
}

pub(crate) fn write_downloads_atomic(path: &PathBuf, text: &str) -> std::io::Result<()> {
    // Write a temporary file then rename: prevent a crash mid-write from corrupting the record file.
    let temp = path.with_extension("json.tmp");
    std::fs::write(&temp, text)?;
    std::fs::rename(&temp, path)?;
    Ok(())
}

/// Persisted file contents: `{"nextId": N, "downloads": [newest first...]}` (at most 200 entries).
pub(crate) fn downloads_file_json(store: &DownloadsStore) -> String {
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

pub(crate) fn persist_downloads() -> std::io::Result<()> {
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

/// Progress updates are frequent: persist at most once every 500ms; state changes
/// (start/finish/fail) persist immediately.
pub(crate) fn maybe_persist_downloads(force: bool) {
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

/// Load download records back from disk. Records still running on last exit are treated
/// as interrupted (app exit).
pub(crate) fn load_downloads_into(store: &mut DownloadsStore) {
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
            // Still in progress on last exit: mark as interrupted after restart (reason 27 = app exit).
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

/// Read each object text inside `"key": [ {...}, {...} ]`.
pub(crate) fn json_objects_in_array<'a>(text: &'a str, key: &str) -> Vec<&'a str> {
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

pub(crate) fn json_i64(text: &str, keys: &[&str]) -> Option<i64> {
    let at = json_value_start(text, keys)?;
    let rest = &text[at..];
    let end = rest
        .find(|c: char| !(c.is_ascii_digit() || c == '-'))
        .unwrap_or(rest.len());
    rest[..end].parse::<i64>().ok()
}

/// When over the limit (200 entries), drop the oldest record; running downloads are never dropped.
pub(crate) fn trim_downloads(store: &mut DownloadsStore) {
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

pub(crate) fn download_begin(url: &str, name: &str, path: &str) -> u32 {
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

pub(crate) fn download_snapshot(id: u32) -> Option<DownloadRecord> {
    let store = downloads_lock();
    store.items.iter().find(|item| item.id == id).cloned()
}

pub(crate) fn update_download(
    id: u32,
    update: impl FnOnce(&mut DownloadRecord),
) -> Option<DownloadRecord> {
    let mut store = downloads_lock();
    let item = store.items.iter_mut().find(|item| item.id == id)?;
    update(item);
    Some(item.clone())
}

/// Download interrupt reason code → user-facing text (matches COREWEBVIEW2_DOWNLOAD_INTERRUPT_REASON).
pub(crate) fn interrupt_reason_text(code: i32) -> &'static str {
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

/// A download record → JSON (`/downloads.json` and the title bar overlay share the same fields).
pub(crate) fn download_record_json(record: &DownloadRecord) -> String {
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

pub(crate) fn downloads_json() -> String {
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

pub(crate) fn push_download_overlay(state: &Rc<RefCell<Shell>>, record: &DownloadRecord) {
    let shell = state.borrow();
    if let Some(chrome) = shell.chrome.as_ref() {
        let payload = download_record_json(record);
        let _ = chrome.evaluate_script(&format!(
            "window.__download && window.__download({payload})"
        ));
    }
}

/// Take the last path segment (file name). Accepts both `\` and `/`.
pub(crate) fn file_name_of(path: &str) -> String {
    path.rsplit(['\\', '/'])
        .next()
        .unwrap_or("")
        .trim()
        .to_string()
}

/// The Downloads folder: prefer the system Known Folder (may be redirected), fall back to
/// `%USERPROFILE%\Downloads`.
pub(crate) fn downloads_dir() -> String {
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

/// Open a folder with explorer / select a file in a folder.
pub(crate) fn open_folder(path: &str) {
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

/// "Show in folder" from the downloads page / title bar overlay: find the path by record id
/// and select it in explorer.
pub(crate) fn reveal_download(id: u32) {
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

/// Open a completed download with the system default program.
pub(crate) fn open_download(id: u32) {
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
        // ShellExecuteW returns <= 32 on failure; more reliable than cmd /C start
        // (paths with spaces, parentheses, or Chinese characters).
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

#[cfg(windows)]
pub(crate) fn keep_download_object(id: u32, object: Box<dyn std::any::Any>) {
    DOWNLOAD_OBJECTS.with(|map| {
        map.borrow_mut().entry(id).or_default().push(object);
    });
}

#[cfg(windows)]
pub(crate) fn release_download_objects(id: u32) {
    DOWNLOAD_OBJECTS.with(|map| {
        map.borrow_mut().remove(&id);
    });
    DOWNLOAD_OPERATIONS.with(|map| {
        map.borrow_mut().remove(&id);
    });
}

/// "Cancel download": call DownloadOperation::Cancel; the state becomes interrupted (reason code 26).
pub(crate) fn cancel_download(id: u32) {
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
                // WebView2 occasionally reports Cancel() success but never sends StateChanged:
                // schedule a fallback poll.
                schedule_cancel_retry(id);
            }
            }
            None => log(&format!("downloads-cancel: 没有进行中的下载 {id}")),
        }
    }
    #[cfg(not(windows))]
    let _ = id;
}

/// Schedule a fallback check for a cancelled download (see poll_cancelled_downloads).
#[cfg(windows)]
pub(crate) fn schedule_cancel_retry(id: u32) {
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

/// Fallback polling for cancelled downloads: WebView2 occasionally returns success from
/// Cancel() but never pushes StateChanged
/// (measured: about 1/5 of repeated tests stick in running). The event loop checks every 1.2s:
/// if the state has finished, refresh the record actively; if still running, send Cancel
/// again, at most 4 times.
#[cfg(windows)]
pub(crate) fn poll_cancelled_downloads(state: &Rc<RefCell<Shell>>) {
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
pub(crate) fn poll_cancelled_downloads(_state: &Rc<RefCell<Shell>>) {}

/// Read the current state from DownloadOperation, write it back to the record, and notify
/// the title bar.
#[cfg(windows)]
pub(crate) fn refresh_download(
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

/// Subscribe to progress/state change events for a download operation and retain object references.
#[cfg(windows)]
pub(crate) fn register_download_events(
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

/// Handle a DownloadStarting (no dialog, no save path change): record the default save path
/// and subscribe to progress events.
///
/// wry 0.58 already registers a DownloadStarting handler by default, setting ResultFilePath
/// to the default path WebView2 provides (Downloads) and SetHandled(true), so the default
/// download UI never appears anyway. This does not touch
/// ResultFilePath; it only attaches progress listeners + notifies the title bar toast.
#[cfg(windows)]
pub(crate) fn handle_download_starting(
    state: &Rc<RefCell<Shell>>,
    args: webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2DownloadStartingEventArgs,
) {
    use windows_core::PWSTR;
    // Hide the default WebView2 download UI: Handled=true only affects the default download
    // flyout; it does not change the save path or cancel the download.
    // Do not set ResultFilePath (keep saving to Downloads by default) and do not set Cancel.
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

/// Attach our own DownloadStarting event to a tab WebView (using the native WebView2
/// interface; wry 0.58's with_download_started_handler cannot get progress, and its default
/// handler writes silently).
#[cfg(windows)]
pub(crate) fn install_download_handler(state: &Rc<RefCell<Shell>>, view: &WebView) {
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
pub(crate) fn install_download_handler(_state: &Rc<RefCell<Shell>>, _view: &WebView) {}
