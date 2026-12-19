# dsh-magica-pwa

把 `dsh web` 包成一个**原生桌面窗口**：一行 32px 标题栏（鲸鱼 · 标签 · ＋ · ⋯ · 最小化/最大化/关闭），
下面是 DSH 页面本身。产物是**一个 exe**。

> 这是旧版 `dsh-pwa`（PowerShell + Chrome `--app`）的 Rust 重写。
> 旧 PWA 的脚本已清理；`scripts/` 只保留构建/签名工具、`verify/` 调试页与 `ultra-stress.mjs` 压测脚本。

## 它是什么、不是什么

| 是 | 不是 |
|---|---|
| 一个 Rust + WebView2 的桌面壳 | 不是 Web PWA（没有 Service Worker / manifest / 离线安装） |
| 一个约 986 KB 的单文件 exe | 不打包 Chromium；用系统自带的 WebView2 Runtime |
| 标题栏与 DSH 同色同尺寸 | 不代理、不转发请求；页面直连 `127.0.0.1` |

## 架构

```
窗口（WS_CAPTION|WS_THICKFRAME，客户区铺满整个窗口）
├─ 标题栏 32px      HTML（外观）+ 系统热区（行为）
│    ├─ 鲸鱼 logo   CSS mask，跟随明暗换色（深色灰 / 浅色深灰）
│    ├─ 标签        24px 高、8px 圆角，标题跟随页面 document.title
│    ├─ ＋ / ⋯      IPC 到 Rust
│    └─ ⋯—□✕ 热区   HTMINBUTTON / HTMAXBUTTON / HTCLOSE（系统处理点击与 Snap Layouts）
├─ 内容 WebView ×N  每个标签一个独立 WebView2，直连 dsh web
└─ 四边 6px         HTLEFT/RIGHT/TOP/BOTTOM（边缘拖拽缩放）
```

**外观自己画，行为交给系统。** 这是 Chrome / VS Code 走的同一条路：
`WM_NCCALCSIZE` 返回 0 让客户区等于窗口矩形（系统标题栏消失 → 只有一行），
再用 `WM_NCHITTEST` 把三个按钮区和四边交还给 Windows。

## 构建

以下命令在 `rust/` 目录下执行：

```powershell
cargo build            # debug
cargo build --release  # single-file exe: target/release/dsh-magica-pwa.exe
cargo test -p pwa-theme -p pwa-titlebar -p pwa-runtime -p pwa-webviews
```

release 产物约 **986 KB**，静态链接 CRT（不依赖 `vcruntime140.dll`），图标是鲸鱼（9 帧 ICO）。
唯一外部依赖是 **WebView2 Runtime**（Win10 1803+ 与 Win11 自带）。

## 运行

```powershell
.\target\release\dsh-magica-pwa.exe
```

行为：

1. 3081 端口已有 `dsh web` → 直接复用
2. 否则以 `dsh web --port 3081 --no-open` 启动它（**不弹 cmd 窗口**，stdout/stderr 都收进 `dsh-web.log`）
3. 3081 起不来 → 回退到已有的 3080（宿主），并丢弃不匹配的 token
4. 从 stdout 抓 `?token=` 打开页面；进程信息写入 `~/.dsh/storages/pwa/runtime.json`

诊断参数：

| 参数 | 用途 |
|---|---|
| `--url <地址>` | 直接指定标签打开的地址（验证主题/标题链路时不必依赖 dsh web） |
| `--tabs <n>` | 一次开 n 个标签（测多标签内存） |
| `--no-tabs` | 只开标题栏，不建标签 |

## 验证手段

```powershell
# Structure self-check: single row (client area == window), three native button codes, four-way resize
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/verify/check-window.ps1

# Theme sync: run against a controlled page (hard-coded data-ds-dark-theme / meta[theme-color])
.\target\debug\dsh-magica-pwa.exe --url "file:///$($PWD.Path -replace '\\','/')/scripts/verify/theme-light.html"
# Expected log: the theme-sync line reports light #ffffff
```

## 压测

$env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = '--remote-debugging-port=9366'
node scripts/ultra-stress.mjs [轮数=100] [cdpPort=9366] [pagePort=3997]

脚本自带本地测试页服务（127.0.0.1:3997，/p0../p9、/ha、/hb、/x），不点「重启 dsh web」、不关闭应用，结束时把标签收敛到 1 个。

## 内存

实测（private 增量，扣掉机器上其它 WebView2 应用）：

| 标签数 | 进程 | 增量 | 说明 |
|---|---|---|---|
| 2 | +8 | +214 MB | 后台标签 `MemoryUsageLevel::Low` |
| 8 | +10 | +256 MB | 超过 `MAX_LIVE_TABS=4` 的最久未用标签被销毁 |

## 已知限制

1. **Snap Layouts** 依赖 `HTMAXBUTTON`，已实现；但最大化按钮的**悬停高亮由系统画在非客户区**，
   我们抹掉非客户区后看不到系统高亮（分屏菜单仍然正常弹出）。
2. 窗口最右侧有 1px 的可拖拽边框（`WS_THICKFRAME` 的代价，换来八向缩放）。
3. 受限沙箱里 `~/.dsh` 不可写时，进程记录降到 `%LOCALAPPDATA%\dsh-pwa`，再不行就停用并记日志。
4. 旧 PWA 的脚本已清理；`scripts/` 仅保留 `make-app-ico.mjs`、`sign.ps1`、`verify/` 与 `ultra-stress.mjs`。
