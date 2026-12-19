// //! The shell's own loopback page service (chrome.html / downloads.html, template injection).
// This file was split out of main.rs (pure move); shared types/constants/static state remain at the crate root.
use crate::*;

pub(crate) fn shell_origin() -> String {
    SHELL_ORIGIN.get().cloned().unwrap_or_default()
}

/// Whether this is the shell's own "My Downloads" page (current shell origin + `/downloads`).
pub(crate) fn is_downloads_url(url: &str) -> bool {
    let origin = shell_origin();
    if origin.is_empty() || !url.starts_with(&origin) {
        return false;
    }
    let path = url[origin.len()..]
        .split(['?', '#'])
        .next()
        .unwrap_or("");
    path.trim_end_matches('/') == "/downloads"
}

/// Recognize a shell "My Downloads" address saved in a session (the shell port is assigned by
/// the system on each launch; older versions used 3084).
/// Only `http://127.0.0.1:<port>/downloads` is accepted; DSH's own page at the same path is
/// excluded by the caller using the origin.
pub(crate) fn looks_like_downloads_url(url: &str) -> bool {
    let Some(rest) = url.strip_prefix("http://127.0.0.1:") else {
        return false;
    };
    let Some((port, path)) = rest.split_once('/') else {
        return false;
    };
    if port.is_empty() || !port.bytes().all(|b| b.is_ascii_digit()) {
        return false;
    }
    path.split(['?', '#'])
        .next()
        .unwrap_or("")
        .trim_end_matches('/')
        == "downloads"
}

/// Serve only the shell's own static pages: title bar HTML/JS, whale icon, downloads page
/// (/downloads + /downloads.json).
/// Binding 127.0.0.1:0 lets the system assign a free port, avoiding conflicts with fixed ports
/// used by dsh (3080) or other processes.
pub(crate) fn serve_shell_pages(page: String) -> Result<String, Box<dyn std::error::Error>> {
    let server = tiny_http::Server::http(SocketAddr::from((Ipv4Addr::LOCALHOST, 0)))
        .map_err(|error| format!("壳页面服务启动失败：{error}"))?;
    let Some(port) = server.server_addr().to_ip().map(|addr| addr.port()) else {
        return Err("壳页面服务端口解析失败".into());
    };

    let whale = WHALE_SVG.to_string();
    let script = CHROME_JS.to_string();
    thread::spawn(move || {
        for request in server.incoming_requests() {
            let path = request.url().split('?').next().unwrap_or("/").to_string();
            // Test hook: only when DSH_PWA_TEST_SLOW_DOWNLOAD is set, provide a 4MB slow
            // download to verify the progress bar/percentage.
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
                // tiny_http switches to chunked for responses >= 32KB by default; the test
                // verifies "known total size -> percentage", so force Content-Length.
                .with_chunked_threshold(usize::MAX);
                // A slow download occupies the server thread; run it on its own thread so
                // /downloads.json polling is not blocked.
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
