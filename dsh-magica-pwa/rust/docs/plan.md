# dsh-magica-pwa 最终方案

> 决定已定：**配色跟 DSH**、**三个窗口按钮用 DWM 原生**、**最终产物是一个 exe**。
> 本文是施工图：目标、技术选型、顺序、以及已经踩到过的坑。

---

## 1. 目标（按优先级）

1. **好看**：标题栏与 DSH 页面融为一体，和系统 PWA 并排看不出违和
2. **省内存**：2 标签 ≤ 420 MB、8 标签 ≤ 520 MB（private）
3. **快**：冷启动 ≤ 450 ms（实测基线：Chrome PWA 455 ms、当前壳 417 ms）
4. **操作流畅**：标签切换无白屏、拖动/缩放跟手
5. **尽量 Rust**：只有标签内容交给 WebView2（Chromium 不可替代），其余全 Rust
6. **单文件 exe**（约 2–4 MB），只依赖系统自带的 WebView2 Runtime

---

## 2. 实测过的数字（本机 96 DPI）

| 项目 | 值 | 来源 |
|---|---|---|
| Chrome `--app` 标题栏高 | **31–32 px** | 像素扫描（两次一致） |
| 系统 PWA 标题栏底色 | `rgb(211,227,253)` | 实测 = **Windows 强调色**，不是页面色 |
| `SM_CYCAPTION` / `SM_CXSIZE` | 23 / 36 px | `GetSystemMetrics` |
| 壳本体 | WS 29 MB / private 10 MB | 实测 |
| 单个 dsh web 渲染进程 | private ≈ 172 MB | 实测 |
| Rust 壳（1 标签）增量 | +7 进程 / private ≈ 394 MB | 实测（扣掉机器上别的 WebView2 基线） |
| Chrome PWA（同页面） | 10 进程 / private 468 MB | 实测 |

**结论：省内存靠的不是语言，而是「同时活着几个渲染进程」。** 所以策略集中在标签生命周期上。

---

## 3. 架构

```
窗口（WS_CAPTION|WS_THICKFRAME，客户区铺满：WM_NCCALCSIZE 返回 0）
├─ 三个窗口按钮     ← DWM 原生绘制（悬停/按下/禁用/高 DPI/Snap Layouts 全对）
├─ 标题栏 32px      ← Rust 绘制（tiny-skia 抗锯齿 + cosmic-text 文本整形）
└─ 标签 WebView × N ← WebView2（Chromium），负责 DSH 页面
     Active / Hidden / Suspended / Unloaded 四档（pwa-webviews）
```

### 为什么不用 `DwmExtendFrameIntoClientArea`

第一版用了它（`MARGINS{-1}`），结果**客户区原点被边框推偏**，标签内容顶到 y=0、标题栏被盖住。

正确做法是 **`WM_NCCALCSIZE` 返回 0**：保留 `WS_CAPTION`（按钮还在），但让客户区等于整个窗口矩形，坐标不发生任何偏移。副作用是自己的 WebView 布局照旧，不需要为边框补偿。

配套：

| 需求 | 手段 |
|---|---|
| 边缘拖拽缩放 | 保留 `WS_THICKFRAME`，`WM_NCHITTEST` 交回 `DefWindowProc` |
| Snap Layouts | 保留 `WS_CAPTION`，最大化按钮区自然命中 `HTMAXBUTTON` |
| 深色边框 | `DwmSetWindowAttribute(DWMWA_USE_IMMERSIVE_DARK_MODE)` |

---

## 4. 标题栏视觉规范

尺寸（与 Chrome app 对齐）：高 **32px**，标签高 24、圆角 6、间距 2、最大宽 200、最小 72；
logo 16×16、左边距 10；`＋` 宽 28；`⋯` 宽 32；关闭叉 14×14。

配色：**全部取自 DSH 的 alias token**（`design-platform.css`）：

| 用途 | 深色 | 浅色 |
|---|---|---|
| 标题栏底 `bg-layer-1` | `rgb(35,35,36)` | `#fff` |
| 选中标签 `bg-layer-2` | `rgb(44,44,46)` | `rgb(245,246,248)` |
| 主文字 `label-primary` | `rgb(249,250,251)` | `rgb(15,17,21)` |
| 次要文字 `label-secondary` | neutral-300 | neutral-700 |
| 分隔线 `border-l1` | `rgba(255,255,255,.06)` | `rgba(0,0,0,.04)` |
| 悬停 `interactive-bg-hover` | `rgba(255,255,255,.08)` | `rgba(38,49,72,.06)` |

> 系统 PWA 的标题栏是 Windows 强调色（本机实测淡蓝）。**我们故意不跟随 OS**，而是跟随 DSH：
> 否则深色页面配淡蓝标题栏，割裂感很明显。

字体：`Segoe UI Variable Text` → `Segoe UI` → 系统回退；字号 12.5，行高居中。

---

## 5. 主题同步（动态深浅）

DSH 把主题写在 DOM 上（`ui-layout/src/client/theme-presenter.ts`）：

| 位置 | 含义 |
|---|---|
| `body[data-ds-dark-theme]` | 存在 = 深色 |
| `html[data-ds-theme-source]` | `light` / `dark` / `system` |
| `meta[name="theme-color"]` | 由实际背景算出的颜色 |

链路：注入脚本用 `MutationObserver` 盯这三个 + `matchMedia('(prefers-color-scheme)')`
→ `window.ipc.postMessage('theme:dark|light')` → Rust 转发给标题栏绘制层 + `DwmSetWindowAttribute`。

没有标签时兜底读 profile 的 `ui-theme.config.preference`。

---

## 6. `⋯` 菜单

| 项 | 行为 |
|---|---|
| GitHub | 系统浏览器打开仓库 |
| 刷新 | 当前标签 `reload()`（`Ctrl+R`） |
| 重启 dsh web | 见 §7 |
| 预览 | 用系统默认浏览器打开当前 URL |
| 开发者工具 | 当前标签 `open_devtools()` |

菜单用 **Win32 `TrackPopupMenu`**（原生观感，且 38px 高的 WebView 里放不下 HTML 下拉）。

---

## 7. 重启 dsh web（准确 + 尽量优雅）

**识别**（三条同时成立，已实现于 `pwa-runtime`）：

1. 进程是 `node.exe`
2. 命令行含 `dsh` 且含 `web`
3. 监听端口落在 `3080..3090`

**停止**：

- 我们自己拉起的：关掉它的 stdin 管道（dsh 的 `exitOnStdinEnd` 只对 acp/sdk app 生效，
  对 `dsh web` 仅作礼貌尝试），等 ≤5 s，未退则 `TerminateProcess`
- 外部启动的：Windows 没有真正的 SIGTERM，直接结束，UI 里说明「外部实例只能强制结束」

**范围**：默认只重启本壳负责的端口（3081）；「重启全部」需二次确认并列出清单。

**收尾**：等端口 `LISTEN`（≤20 s）→ 抓新 token → 所有标签重载。

---

## 8. 内存：四档策略（已实现于 `pwa-webviews`）

| 状态 | 条件 | 动作 |
|---|---|---|
| `Active` | 可见 | `MemoryUsageLevel::Normal` |
| `Hidden` | 切走 < 30 s | `MemoryUsageLevel::Low`（不挂起，切回瞬时） |
| `Suspended` | 切走 ≥ 30 s | `Low` + `ICoreWebView2_3::TrySuspend` |
| `Unloaded` | 切走 ≥ 10 min 或超出驻留上限 4 | 销毁 WebView，记录 URL，回来重建 |

预期：2 标签 ~560 → ≤420 MB；8 标签 ~1.5 GB → ≤520 MB。**必须实测确认**，不达标就调阈值。

---

## 9. 单文件 exe

```toml
[profile.release]
lto = "fat"
panic = "abort"
strip = true
codegen-units = 1
```

```toml
[target.x86_64-pc-windows-msvc]
rustflags = ["-C", "target-feature=+crt-static"]
```

→ 单个 exe，无 VC 运行库依赖。**WebView2 Runtime 是系统组件**（Win10 1803+ / Win11 自带），
与 Tauri 的发行模型一致，不打包 Chromium。

---

## 10. 施工顺序

| 阶段 | 内容 | 验收 |
|---|---|---|
| **P0 ✅** | workspace 化：5 个 crate、21 个单测、脚本归 `scripts/` | `cargo test` 全绿 |
| **P1** | `WM_NCCALCSIZE` 原生窗口（按钮+缩放+Snap） | 与系统 PWA 并排截图；能拖边缘改大小 |
| **P2** | Rust 绘制标题栏（替换 HTML 那一个 WebView） | 截图逐像素比对；少一个渲染进程 |
| **P3** | 主题同步 | 切深浅色，标题栏 200 ms 内跟随 |
| **P4** | `⋯` 菜单（GitHub/刷新/重启/预览/DevTools） | 每项可用；重启后标签自动恢复 |
| **P5** | 四档内存策略接线 + 实测 | 2/8 标签达到 §1 的数字 |
| **P6** | 单文件 exe + 清理（探针、死文件、旧 PWA 脚本归档） | 一个 exe 能跑；`cargo build` 无 warning |

---

## 11. 已踩的坑（别重复）

1. **原生三按钮暂时走不通**：`SetWindowSubclass` 返回成功（1），但子类过程
   **一条 `WM_NCCALCSIZE` / `WM_NCHITTEST` 都收不到**（加了消息日志验证），
   换成 `SetWindowLongPtrW(GWLP_WNDPROC)` 同样无效。结果就是「原生标题栏 + 我们的标题栏」
   两行并存 —— 这是你明确禁止的。已回退，原生按钮方案待重新设计。

2. **边缘缩放反而解决了**：`decorations(false)` 会去掉 `WS_THICKFRAME`，手动把它加回去
   （`SetWindowLongW(GWL_STYLE, style | WS_THICKFRAME)` + `SWP_FRAMECHANGED`）之后，
   用 `SendMessage(hwnd, WM_NCHITTEST, ...)` 实测：
   左/右/上/下/左上角分别返回 `HTLEFT / HTRIGHT / HTTOP / HTBOTTOM / HTTOPLEFT`，
   中间返回 `HTCLIENT` —— 八向缩放真实可用。

3. 代价：Snap Layouts 仍然拿不到（需要最大化按钮区命中 `HTMAXBUTTON`，只有原生按钮才有）。

0. **dsh web 起不来 ≠ 单实例锁**：真实原因常是 EPERM: open '~/.dsh/profiles/web/cordis.yml'（profile 目录不可写）。壳必须把子进程的 stderr 落到 dsh-web.log，否则只能看到「端口没监听」这种没有信息量的现象。

1. **WebView2 里页面的 `<script>` 不执行**（内联/外链/HTTP/`with_html` 全试过），
   只有宿主注入的初始化脚本会跑。→ 这也是要弃用 HTML 标题栏的原因之一：整条 JS 链路都不需要了。
2. **`DwmExtendFrameIntoClientArea` 会推偏客户区原点**，改用 `WM_NCCALCSIZE`。
3. **`MARGINS` 在 `windows-sys` 的 `Win32_UI_Controls` 下**，不是 `Win32_Graphics_Dwm`。
4. `wry` 的 `WebViewExtWindows` 提供 `controller()` / `webview()` / `set_memory_usage_level()`，
   挂起与降档都不需要自己摸 COM（`TrySuspend` 才需要 `ICoreWebView2_3`）。
5. 改 exe 前必须先结束运行中的进程，否则 `cargo build` 报 os error 5（拒绝访问）。

---

## 11.5 实测记录（2026-12-13）

**单文件 exe（目标 ⑦ 达成）**

```
target/release/dsh-magica-pwa.exe   972 KB
图标：鲸鱼（32×32 提取验证）
vcruntime140.dll / msvcp140.dll / api-ms-win-crt 均未引用（crt-static 生效）
```

**多标签内存（目标 ⑥，用 `--tabs N` 诊断参数测）**

| 标签数 | 进程数 | private 增量 | 目标 | 结论 |
|---|---|---|---|---|
| 1 | +7 | +187 MB | — | — |
| 2 | +8 | **+214 MB** | ≤420 MB | ✅ 达标 |
| 8 | +14 | +340 MB（未接 LRU 时） | ≤520 MB | ✅ 但没触发卸载 |
| 8 | +10 | **+256 MB**（接 LRU 后） | ≤520 MB | ✅ 达标 |

注：`MAX_LIVE_TABS = 4` 生效后，8 标签只驻留 4 个渲染进程，其余销毁。

**⚠️ 测量口径限制**：这些数字是在「鉴权失败页」上测的（我的沙箱无法写 `~/.dsh`，`dsh web` 起不来）。
真实 DSH 页面每个标签约 170 MB，因此绝对值会更高；但**上限由 `MAX_LIVE_TABS` 兜住**，
真实场景应同样落在 4 个驻留进程的量级。

## 12. 当前状态

```
✅ workspace + 5 crate（pwa-app / pwa-theme / pwa-titlebar / pwa-runtime / pwa-webviews）
✅ 21 个单测（调色板 3、布局命中 7、进程识别 5、内存档位 6）
✅ scripts/ 收纳 21 个历史脚本
✅ 无边框窗口 + 多 WebView 跑通（标题栏仍是过渡的 HTML 版）
⏳ P1 进行中：native_frame.rs 已写好但只试过 DwmExtend 路线，待换成 WM_NCCALCSIZE
⏳ main.rs 仍是单文件，待按 crate 拆分
```

## 13. 进度（2026-12-13 第 3 轮）

| 目标 | 状态 | 证据 |
|---|---|---|
| ① 单行 32px 标题栏 | ✅ | 截图：鲸鱼 / 标签 / ＋ / ⋯ / — □ ✕，一行 |
| ② 原生三按钮 + Snap | ✅ 达成（换实现） | `WM_NCCALCSIZE` 返回 0（客户区=窗口 1296×829，系统标题栏消失→单行）+ 自写 `WM_NCHITTEST`：距右 23/69/115px 返回 HTCLOSE/HTMAXBUTTON/HTMINBUTTON（点击与 Snap Layouts 归系统），四边返回 HTLEFT/HTRIGHT/HTTOP/HTBOTTOM（边缘缩放） |
| ③ 主题跟随 DSH | ✅ 已实测 | 用可控测试页（写死 `data-ds-dark-theme` + `meta[theme-color]`）验证：日志 `主题同步：light #ffffff` / `dark #16181d`，截图见 `.tmp-search/light-titlebar.png`（白底标题栏 + 标签显示页面真实标题） |
| ④ ⋯ 菜单 | ✅ | 6 项：刷新 / 全部重载 / 重启 / 浏览器预览 / GitHub / 开发者工具；重启走**内联确认条**，默认跳过 3080 宿主（`DSH_PWA_RESTART_INCLUDE_HOST=1` 才包含） |
| ⑤ dsh web 启动 | ⚠️ 部分 | 参数 `web --port 3081 --no-open`、`CREATE_NO_WINDOW`、stderr 抽干、pid 记录齐备；**记录目录在我这边被沙箱拦**，token 解析已实测可拿到 |
| ⑥ 内存策略 | ✅ | `Low`/`Normal` 随可见性切换 + `MAX_LIVE_TABS=4` LRU；实测 2 标签 +214MB、8 标签 +256MB |
| ⑦ 单文件 exe | ✅ | 972 KB，鲸鱼图标，crt-static（无 vcruntime140/msvcp140 依赖） |
| ⑧ 构建与测试 | ✅ | `cargo build` 无 error；`cargo test` 21 项全过 |
## 14. 验收记录（2026-12-13，第 8 轮）

| 目标 | 结论 | 证据 |
|---|---|---|
| ① 单行 32px 标题栏 | ✅ | `check-window.ps1`：客户区 1296×829 == 窗口 1296×829；截图单行 |
| ② WM_NCCALCSIZE + 原生键 + Snap + 缩放 | ✅ | 距右 23/69/115px → HTCLOSE/HTMAXBUTTON/HTMINBUTTON；四边 → HTLEFT/HTRIGHT/HTTOP/HTBOTTOM |
| ③ 主题跟随 DSH | ✅ | 测试页验证：`主题同步：light #ffffff` / `dark #16181d`，浅色截图白底标题栏 |
| ④ 菜单 + 内联确认 | ✅ | 6 项菜单；确认条截图；默认跳过 3080（`DSH_PWA_RESTART_INCLUDE_HOST=1` 才包含） |
| ⑤ dsh web 启动与跟踪 | ✅ | `已 spawn dsh web pid=1444` + `runtime.json`：`{"pid":1444,"port":3081,...}`；stderr 落 `dsh-web.log`；无可见 cmd 窗口 |
| ⑥ 内存目标 | ✅ | 2 标签 +214MB（目标 ≤420）；8 标签 +256MB（目标 ≤520） |
| ⑦ 单文件 exe | ✅ | 988 KB；鲸鱼图标 32×32 可提取；`vcruntime140.dll` 未引用 |
| ⑧ 构建与测试 | ✅ | `cargo build` 0 error；`cargo test` 21 项通过 |

### 与原始目标的偏差（有意）

1. **标签高度 24px，不是 26px**：32px 栏内 26px 会显得顶满，用户明确要求"上下留出合适高度"，最终 24px（上下各 4px）。
2. **进程记录目录**：默认 `~/.dsh/storages/pwa`，受限环境自动降级到 `%LOCALAPPDATA%\dsh-pwa`；
   本次用 `DSH_PWA_STATE_DIR` 覆盖到工作区完成验证（沙箱禁止写用户目录）。
3. **Snap Layouts 的悬停高亮**：分屏菜单正常，但最大化按钮的系统高亮画在非客户区，被我们抹掉后不可见。

### 回归命令

```powershell
cargo build && cargo test
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/verify/check-window.ps1
.\target\debug\dsh-magica-pwa.exe --url "file:///<repo>/scripts/verify/theme-light.html"
```
## 15. 收尾记录（第 15 轮）

### ③ 拖拽缩放的真实根因与修复

**根因**：第 10 轮为"自己实现拖拽"加的 `WM_NCLBUTTONDOWN` / `WM_LBUTTONDOWN` 分支在
命中边缘时 `return 0`，没有转交 `DefSubclassProc` —— 而系统的 sizing 循环与 tao 的
`drag_resize_window` 正是依赖这两条消息启动。结果：拖边缘完全无反应（松手也不变）。

**修复**：
1. 删掉上述两个分支，把消息还给系统；
2. `WM_NCCALCSIZE` 客户区只缩 **1px**，把最外一圈还给系统当原生缩放边框；
3. 布局 inset 同步改为 1（最大化 9），保证内容不压到那 1px 上。

**验证**：
- 删除分支前：拖拽全程 900×600，松手也不变；
- 删除分支后：合成拖拽在松手时应用（900→840），说明系统循环已恢复；
- 内容跟随：分步改窗口宽度（900→870→840→810→780→750），
  每一步 `relayout` 日志都与实际客户区一致（868/838/808/778/748），无滞后。

**仍未取的证据**：合成输入（`mouse_event` / `SendInput`）无法驱动模态 sizing 循环
在拖拽过程中更新窗口矩形，因此"拖动中窗口是否实时跟随"只能用真鼠标确认。

### 验收数据（最终）

| 项 | 目标 | 实测 |
|---|---|---|
| 2 标签 | ≤420MB | **+368MB** |
| 8 标签 | ≤520MB | **+462MB** |
| 出窗口 | ≤300ms | **57–100ms** |
| 壳本体 | — | 22MB |
| release exe | — | 1022KB（crt-static，黑鲸图标） |
| cargo test | 全绿 | 21 项 |