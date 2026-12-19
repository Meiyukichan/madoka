// Embed the whale icon in the exe resource section: the app icon shown in the taskbar,
// Alt+Tab, and Explorer comes from here.
//
// Note: `rc.exe` is not on PATH on this machine (it lives under the Windows SDK's
// `bin\<ver>\x64`), so add it to PATH before handing off to winresource; otherwise the
// icon build fails silently.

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
            // Version info: the signing certificate subject is checked against these
            // fields; missing CompanyName / LegalCopyright leaves the Digital
            // Signatures tab blank, so fill them in before a proper release.
            let version = std::env::var("CARGO_PKG_VERSION").unwrap_or_else(|_| "0.1.0".into());
            resource.set("ProductName", "DeepSeek Harness Pwa");
            resource.set("FileDescription", "DeepSeek Harness Pwa");
            resource.set("OriginalFilename", "DeepSeek Harness Pwa.exe");
            resource.set("CompanyName", "Meiyukichan");
            resource.set("LegalCopyright", "Copyright © 2026 Meiyukichan");
            resource.set("FileVersion", &version);
            resource.set("ProductVersion", &version);
            if let Err(error) = resource.compile() {
                // The icon is cosmetic: the build should still succeed if it cannot be embedded.
                println!("cargo:warning=图标资源未嵌入：{error}");
            }
        }
    }
}

/// Add the directory containing the Windows SDK `rc.exe` to the front of PATH.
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
        // `set_var` is single-threaded in a build script, so it is safe.
        unsafe { std::env::set_var("PATH", joined) };
    }
}
