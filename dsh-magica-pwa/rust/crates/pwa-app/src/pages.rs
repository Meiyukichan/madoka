// //! 壳自己的 loopback 页面服务（chrome.html / downloads.html，模板注入）。
// 本文件由 main.rs 拆分而来（纯搬移）；共享类型/常量/静态状态仍在 crate 根。
use crate::*;

pub(crate) fn shell_origin() -> String {
    SHELL_ORIGIN
        .get()
        .cloned()
        .unwrap_or_else(|| format!("http://127.0.0.1:{SHELL_PORT}"))
}

/// 是不是壳自己的「我的下载」页（`http://127.0.0.1:<shell_port>/downloads`）。
pub(crate) fn is_downloads_url(url: &str) -> bool {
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
pub(crate) fn serve_shell_pages(page: String) -> Result<String, Box<dyn std::error::Error>> {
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
