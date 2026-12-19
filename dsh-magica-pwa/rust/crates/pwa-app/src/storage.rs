// //! Local storage and infrastructure: directory layout, log rotation, DPAPI encryption, redaction, token cache.
// This file was split out of main.rs (pure move); shared types/constants/static state remain at the crate root.
use crate::*;

/// Millisecond timestamp (for LRU).
pub(crate) fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|value| value.as_millis() as u64)
        .unwrap_or(0)
}

/// The shell's own state directory: prefer `~/.dsh/storages/pwa`, fall back to
/// `%LOCALAPPDATA%\dsh-pwa` if not writable.
///
/// Both are tried because some environments (restricted tokens, sandboxes, policies) reject
/// writes to `~/.dsh`, and the process record is only runtime auxiliary data; failing to
/// write it must not prevent dsh web from starting.
pub(crate) fn state_dir() -> Option<PathBuf> {
    if let Some(x) = std::env::var_os("DSH_PWA_STATE_DIR") {
        let d = PathBuf::from(x);
        if std::fs::create_dir_all(&d).is_ok() {
            return Some(d);
        }
    }
    Some(config_dir())
}

/// Pick a truly writable runtime directory: prefer `%LOCALAPPDATA%\dsh-pwa`, otherwise the
/// exe directory.
///
/// The test is **writing a probe file once**, not "directory exists" — under a restricted
/// token a directory can exist but not be writable (measured EACCES).
/// Data directory: ~/.dsh/storages/dsh-magica-pwa (falls back to %LOCALAPPDATA% if not writable).
/// Data directory: `%LOCALAPPDATA%\dsh-magica-pwa` (standard per-user location, not tied to the exe).
pub(crate) fn user_data_dir() -> std::path::PathBuf {
    let base = std::env::var_os("LOCALAPPDATA")
        .map(std::path::PathBuf::from)
        .unwrap_or_else(std::env::temp_dir);
    let d = base.join("dsh-magica-pwa");
    let _ = std::fs::create_dir_all(&d);
    d
}

/// Config directory: %LOCALAPPDATA%\dsh-magica-pwa\config (runtime/token/theme/tabs.json)
pub(crate) fn config_dir() -> PathBuf {
    let d = user_data_dir().join("config");
    let _ = std::fs::create_dir_all(&d);
    d
}

/// Data directory: %LOCALAPPDATA%\dsh-magica-pwa\data (downloads.json and other user data)
pub(crate) fn data_dir() -> PathBuf {
    let d = user_data_dir().join("data");
    let _ = std::fs::create_dir_all(&d);
    d
}

/// Log directory: %LOCALAPPDATA%\dsh-magica-pwa\logs (rotates daily: shell-YYYY-MM-DD.log / dsh-web-YYYY-MM-DD.log)
pub(crate) fn logs_dir() -> PathBuf {
    let d = user_data_dir().join("logs");
    let _ = std::fs::create_dir_all(&d);
    d
}

pub(crate) fn token_file() -> PathBuf {
    config_dir().join("token.json")
}

pub(crate) fn local_date() -> String {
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

pub(crate) fn local_timestamp() -> String {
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

pub(crate) fn move_if_exists(from: &Path, to: &Path) {
    if from.exists() && !to.exists() {
        let _ = std::fs::rename(from, to);
    }
}

/// Migrate old config/logs scattered at the top of the data directory into config/ data/
/// logs/; also clean up old cache logs.
pub(crate) fn migrate_layout() {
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
    // Download records: old location ~/.dsh/storages/dsh-pwa/downloads.json or the top of
    // the data directory → data/
    if let Some(home) = std::env::var_os("USERPROFILE") {
        let old = PathBuf::from(home)
            .join(".dsh")
            .join("storages")
            .join("dsh-pwa")
            .join("downloads.json");
        move_if_exists(&old, &data.join("downloads.json"));
    }
    move_if_exists(&base.join("downloads.json"), &data.join("downloads.json"));
    // Old logs (containing plaintext tokens): redact and move to logs/legacy-*.log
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
    // Old per-process log copies (cache/shell-*.log): delete directly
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

/// Logs rotate daily and are kept for 14 days (pruned by file modification time).
pub(crate) fn prune_logs() {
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

/// WebView2 profile root: `%LOCALAPPDATA%\dsh-magica-pwa\WebView2`.
pub(crate) fn local_profile_root() -> std::path::PathBuf {
    user_data_dir().join("WebView2")
}

pub(crate) fn writable_dir() -> PathBuf {
    let d = user_data_dir();
    std::fs::create_dir_all(&d).ok();
    d
}

/// Redact token parameters in URLs: plaintext tokens must never appear in logs.
pub(crate) fn redact_url(url: &str) -> String {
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

pub(crate) fn hex_encode(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        out.push_str(&format!("{byte:02x}"));
    }
    out
}

pub(crate) fn hex_decode(text: &str) -> Option<Vec<u8>> {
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

/// DPAPI encryption (current user). Returns None on failure.
#[cfg(windows)]
pub(crate) fn encrypt_secret(plain: &str) -> Option<String> {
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

/// DPAPI decryption (current user). Returns None on failure.
#[cfg(windows)]
pub(crate) fn decrypt_secret(hex: &str) -> Option<String> {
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
pub(crate) fn encrypt_secret(plain: &str) -> Option<String> {
    Some(hex_encode(plain.as_bytes()))
}

#[cfg(not(windows))]
pub(crate) fn decrypt_secret(hex: &str) -> Option<String> {
    hex_decode(hex).and_then(|bytes| String::from_utf8(bytes).ok())
}

/// One-time cleanup of legacy plaintext secrets: migrate token.json / runtime.json to DPAPI
/// and redact tokens in dsh-web.log.
pub(crate) fn migrate_plaintext_secrets() {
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

pub(crate) fn cache_dir() -> PathBuf {
    let d = user_data_dir().join("cache");
    let _ = std::fs::create_dir_all(&d);
    d
}

pub(crate) fn json_field(text: &str, key: &str) -> Option<String> {
    let needle = format!("\"{key}\":\"");
    let start = text.find(&needle)? + needle.len();
    let rest = &text[start..];
    let end = rest.find('"')?;
    Some(rest[..end].to_string())
}

pub(crate) fn read_cached_token(path: &PathBuf) -> Option<String> {
    let text = std::fs::read_to_string(path).ok()?;
    // New format: DPAPI-encrypted (tokenEnc). Old format (plaintext token) is still readable
    // and migrates automatically on the next save.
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

pub(crate) fn save_cached_token(path: &PathBuf, token: &str) {
    match encrypt_secret(token) {
        Some(enc) => {
            let _ = std::fs::write(path, format!("{{\"tokenEnc\":\"{enc}\"}}\n"));
        }
        None => log("token 加密失败，未写入 token.json"),
    }
}

pub(crate) fn json_string(value: &str) -> String {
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

// ── Logging ─────────────────────────────────────────────────────────────────
