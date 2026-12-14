// 把鲸鱼图标嵌进 exe 的资源段：任务栏、Alt+Tab、资源管理器里看到的 app 图标都来自这里。
//
// 注意：本机 `rc.exe` 不在 PATH 里（在 Windows SDK 的 `bin\<ver>\x64` 下），
// 所以这里先把它加进 PATH 再交给 winresource，否则构图标会静默失败。

fn main() {
    println!("cargo:rerun-if-changed=../../icons/app.ico");

    #[cfg(windows)]
    {
        if std::env::var_os("CARGO_CFG_TARGET_OS").as_deref()
            == Some(std::ffi::OsStr::new("windows"))
        {
            add_resource_compiler_to_path();

            let mut resource = winresource::WindowsResource::new();
            resource.set_icon("../../icons/app.ico");
            // 版本信息：签名的证书主体会对照这些字段，缺 CompanyName / LegalCopyright
            // 会让「数字签名」标签里显示为空白，正规分发前必须补齐。
            let version = std::env::var("CARGO_PKG_VERSION").unwrap_or_else(|_| "0.1.0".into());
            resource.set("ProductName", "DeepSeek Harness Pwa");
            resource.set("FileDescription", "DeepSeek Harness Pwa");
            resource.set("OriginalFilename", "DeepSeek Harness Pwa.exe");
            resource.set("CompanyName", "Meiyukichan");
            resource.set("LegalCopyright", "Copyright © 2026 Meiyukichan");
            resource.set("FileVersion", &version);
            resource.set("ProductVersion", &version);
            if let Err(error) = resource.compile() {
                // 图标只是外观：嵌不进去也要能构建出来。
                println!("cargo:warning=图标资源未嵌入：{error}");
            }
        }
    }
}

/// 把 Windows SDK 的 `rc.exe` 所在目录加到 PATH 前面。
#[cfg(windows)]
fn add_resource_compiler_to_path() {
    let kits = std::path::Path::new(r"C:\Program Files (x86)\Windows Kits\10\bin");
    let Ok(entries) = std::fs::read_dir(kits) else {
        return;
    };
    let mut candidates: Vec<std::path::PathBuf> = entries
        .flatten()
        .map(|entry| entry.path().join("x64"))
        .filter(|dir| dir.join("rc.exe").is_file())
        .collect();
    candidates.sort();
    let Some(dir) = candidates.pop() else { return };

    let current = std::env::var_os("PATH").unwrap_or_default();
    let mut paths = vec![dir];
    paths.extend(std::env::split_paths(&current));
    if let Ok(joined) = std::env::join_paths(paths) {
        // `set_var` 在 build script 里是单线程的，安全。
        unsafe { std::env::set_var("PATH", joined) };
    }
}
