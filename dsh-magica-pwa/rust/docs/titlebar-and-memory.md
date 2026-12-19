# dsh-magica-pwa 设计文档：低内存 Rust 壳 + 原生级标题栏

- 日期：2026-12-13
- 状态：设计（未实现）
- 目标读者：实现这个壳的人（含我自己）

---

## 0. 一句话

用 Rust + WebView2 做一个 **PWA 的替代品**：外观与系统 PWA 一致（一行标题栏、同样的窗口按钮），
但内存可控（后台标签挂起 + LRU 卸载）、能重启 `dsh web`、主题跟随 DSH 的深浅色。

---

## 1. 本机实测基线（2026-12-13，`127.0.0.1:3081` 的 dsh web）

测量方法：等 15 秒稳定；本机常驻 6 个 `msedgewebview2` 进程（434 MB WS / 247 MB private，属于另一个 WebView2 应用），
所以壳的占用按**增量**计算。

| 指标 | Chrome `--app`（PWA 本体） | Rust + WebView2（当前壳） |
|---|---|---|
| 启动到出窗口 | 455 ms | **417 ms** |
| 进程数 | 10 | **7**（增量） |
| 工作集 WS | 671 MB | 558 MB（增量）+ 29 MB 壳 |
| 私有内存 private | **468 MB** | **394 MB（增量）+ 10 MB 壳 ≈ 404 MB** |

单个最大渲染进程：**private 172 MB**（就是 dsh web 那个页面）。

### 关键结论

**内存的大头不是壳，是 Chromium 渲染的那个页面。** 壳本体实测只占 `WS 29 MB / private 10 MB`。
换成 Rust 省下的是「Chrome 浏览器进程」那几十 MB，约占 14%——不是数量级。

真正的杠杆只有一个：**同时活着几个渲染进程**。

---

## 2. 目标与验收指标

| 场景 | 现在 | 目标 | 手段 |
|---|---|---|---|
| 1 个标签 | ~404 MB private | ~400 MB | 不变（已经是底线） |
| **2 个标签** | **~560 MB** | **≤ 420 MB** | 后台标签挂起 |
| **8 个标签** | **~1.5 GB** | **≤ 520 MB** | 挂起 + LRU 卸载（上限 4 个驻留） |

验收方式：同一套进程测量脚本，切到第 2/第 8 个标签后稳定 15 秒读数，记录 `msedgewebview2` 增量 private。

---

## 3. 架构

```
窗口（无边框 / 或保留原生边框，见 §4）
├─ 标题栏 WebView      高 32px，常驻，加载 /chrome（本地静态页）
└─ 标签 WebView × N    每个标签一个独立 WebView，加载 127.0.0.1:3081
     ├─ 可见      → MemoryUsageLevel::Normal
     ├─ 隐藏      → MemoryUsageLevel::Low + TrySuspend
     └─ 超过上限  → 销毁（记录 URL/滚动位置；回来时重建，DSH 会恢复会话）
```

为什么不是「一个 WebView + iframe」：iframe 是嵌套浏览上下文，焦点、快捷键、剪贴板、`SameSite`
cookie 都要为「父页不是它自己」付代价（老 PWA 为了 cookie 才在 3084 起同 site 父页）。
每标签一个 WebView 时，每个页面都是顶层文档，这些全部自然成立。

### 3.1 挂起与恢复（Rust 侧）

wry 0.58 已经把两条 API 暴露出来（源码 `wry/src/lib.rs:2388-2460`）：

```rust
use wry::WebViewExtWindows;          // Windows-specific extension
use wry::MemoryUsageLevel;

// Switch away
view.set_memory_usage_level(MemoryUsageLevel::Low)?;
// When stronger reclamation is needed (COM layer): ICoreWebView2_3
let core = view.webview();            // wry exposes ICoreWebView2
// core.cast::<ICoreWebView2_3>()?.TrySuspend(&handler)?;
// Switch back
view.set_memory_usage_level(MemoryUsageLevel::Normal)?;
// Resume is the same
```

顺序很重要：**先 `set_visible(false)` → 再 `Low` → 再 `TrySuspend`**；恢复相反。
`TrySuspend` 是异步的（回调确认），拿不到 `ICoreWebView2_3`（运行时版本旧）时退化为只设 `Low`。

### 3.2 标签上限与 LRU

- 常驻上限 `MAX_LIVE_TABS = 4`（可配置）
- 空闲超过 `IDLE_UNLOAD_MS = 10 min` 且不在前台的标签直接销毁
- 销毁前把 `url`、`title` 记进 `tabs.json`；重建时按 URL 重新加载

---

## 4. 标题栏：要「像系统 PWA」，先决定走哪条路

### 4.1 实测系统 PWA 的尺寸

本机（96 DPI）实测 Chrome `--app` 窗口：**标题栏高 31–32 px**（像素扫描：y=0..30 是标题栏，y=31 起是内容）。
系统度量：`SM_CYCAPTION = 23 px`、`SM_CXSIZE = 36 px`（这是纯标题栏；Chrome 的 tab strip 比它高，31px）。

**结论：我们的标题栏高度应该从现在的 38px 改成 32px**，与 Chrome app 模式一致。

### 4.2 三个窗口按钮：能不能「直接复制」？

**不能复制图片**，原因：按钮是 OS/浏览器实时绘制的，有 hover / active / 禁用 / 高 DPI 多套状态，
截图搬过来只有一种状态，且缩放会糊。**但可以做到像素级一致**，有两条正路：

#### 方案 A（推荐）：保留原生边框，让 DWM 画按钮

做法：

1. `WindowBuilder::with_decorations(true)`（保留 `WS_CAPTION | WS_THICKFRAME`）
2. `DwmExtendFrameIntoClientArea(hwnd, &MARGINS { -1, -1, -1, -1 })` 把客户区扩展到整个窗口
3. 标题栏 WebView 铺满顶部 32px，按钮区域（右上角）**留空**，让 DWM 把真实按钮画在上面
4. `DwmSetWindowAttribute(DWMWA_USE_IMMERSIVE_DARK_MODE, &dark)` 跟随明暗

收益（一次拿到三样）：

| 能力 | 说明 |
|---|---|
| 窗口按钮 | **系统原样**：尺寸、hover、按下、禁用、焦点环全部一致 |
| Snap Layouts | 悬停最大化按钮弹出 Windows 11 分屏菜单（自绘做不到，需 `HTMAXBUTTON`） |
| 边缘拖拽缩放 | 原生 `WS_THICKFRAME` 直接可用（当前壳没有这个，用户会明显感觉到别扭） |

代价：标题栏右上角要给按钮留出宽度（`3 × 46px ≈ 138px`，最大化时系统按钮仍按 `SM_CXSIZE` 排布），
布局不能像现在这样随便摆；`⋯` 菜单要放在按钮左侧。

#### 方案 B：自己在 HTML 里画

用 Segoe Fluent Icons（本机已安装）的字形，几何按 Windows 11 规范：

| 按钮 | 字形 | 码位 |
|---|---|---|
| 最小化 | `─` | `U+E921` |
| 最大化 | `□` | `U+E922` |
| 还原 | `❐` | `U+E923` |
| 关闭 | `✕` | `U+E8BB` |

尺寸：每个按钮 `46 × 32px`；字色用 `--dsw-alias-label-primary`；
hover 背景 `--dsw-alias-interactive-bg-hover`；关闭按钮 hover `#C42B1C` + 白字。

代价：Snap Layouts 永远没有（需要实现 `WM_NCHITTEST` 返回 `HTMAXBUTTON`，还得自己弹 DWM 菜单），
边缘缩放也要自己做 hit-test。**不推荐**，除非方案 A 的布局约束不可接受。

> **建议：走方案 A。** 它同时解决「按钮像不像」和「能不能拖边缘改大小」两个问题，
> 而这两个恰恰是当前壳最不像原生应用的地方。

---

## 5. 标题栏视觉规范（与 DSH 同源）

标题栏是独立文档，拿不到 DSH 页面的 CSS 变量，所以**按 DSH 的 alias token 取同名值**。
取自 `deepseek-harness/packages/client/ui-theme/src/styles/design-platform.css`：

| Token | 深色 | 浅色 |
|---|---|---|
| `--dsw-alias-bg-layer-1`（标题栏底） | `rgb(35,35,36)` | `rgb(255,255,255)` |
| `--dsw-alias-bg-layer-2`（标签选中） | `rgb(44,44,46)` | `rgb(245,246,248)` |
| `--dsw-alias-label-primary` | `rgb(249,250,251)` | `rgb(15,17,21)` |
| `--dsw-alias-label-secondary` | neutral-300 | neutral-700 |
| `--dsw-alias-label-tertiary` | neutral-400 | neutral-600 |
| `--dsw-alias-border-l1`（分隔线） | `rgba(255,255,255,.06)` | `rgba(0,0,0,.04)` |
| `--dsw-alias-border-l2` | `rgba(255,255,255,.12)` | `rgba(0,0,0,.1)` |
| `--dsw-alias-interactive-bg-hover` | `rgba(255,255,255,.08)` | `rgba(38,49,72,.06)` |

排版：

- 高度 **32px**（见 §4.1）
- 左侧：鲸鱼图标 16×16，`margin-left: 10px`，与 DSH 侧栏 logo 同尺寸
- 标签：高 24px、圆角 6px、水平内边距 8px、最大宽 200px、字重 400（选中 500）
- 关闭叉 14×14，默认 `opacity: 0`，标签 hover 或选中时 `.65`
- 分隔线：标题栏底部 1px `--dsw-alias-border-l1`
- 字体：`system-ui, "Segoe UI", "Microsoft YaHei"`，12.5px（与 DSH 一致）

---

## 6. 主题跟随 DSH（动态明暗）

DSH 已经把主题写在 DOM 上（`ui-layout/src/client/theme-presenter.ts`）：

| 位置 | 值 |
|---|---|
| `body[data-ds-dark-theme]` | 存在 = 深色，不存在 = 浅色 |
| `html[data-ds-theme-source]` | `light` / `dark` / `system` |
| `html { color-scheme }` | `light` / `dark` |
| `meta[name="theme-color"]` | 由 body 实际背景算出 |

**所以「有没有参数能看到深浅色」——有，而且不用读配置文件，直接看这三个属性。**

### 同步链路

```
tab WebView（dsh web）
  注入脚本：MutationObserver 盯 body 属性 + meta[theme-color] + matchMedia('(prefers-color-scheme)')
  变化时 → window.ipc.postMessage('theme:dark:#232324')
        ↓
  Rust：记住最近的主题，转发给标题栏
        ↓
  chrome WebView：evaluate_script("window.__setTheme('dark','#232324')")
        ↓
  标题栏切 CSS 变量 + color-scheme（滚动条、表单控件跟着变）
```

- 初始化：第一个 tab 加载完成时主动读一次（不等第一次变化）
- 没有 tab 时：读 profile 配置 `ui-theme.config.preference` 兜底
- 只信**可见 tab** 的主题；后台标签的变化不覆盖

---

## 7. `⋯` 菜单规范

右上角顺序（从右到左）：窗口按钮（系统）→ `⋯` → 拖动区。

菜单项：

| 项 | 行为 |
|---|---|
| **GitHub** | 打开 `https://github.com/Meiyukichan/madoka`（系统浏览器） |
| **刷新** | 当前 tab `reload()`（快捷键 `Ctrl+R`） |
| **重启 dsh web** | 见 §8：优雅停掉所有 `dsh web`，再在 3081 重新拉起 |
| **预览** | 用系统默认浏览器打开当前 tab 的 URL（把壳里的页面「拿出来」看） |
| 分隔线 | |
| **开发者工具** | 当前 tab `open_devtools()` |

图标：GitHub 用官方 mark；其余用 Segoe Fluent Icons 字形（`U+E72C` 刷新、`U+E777` 重启、`U+E8A7` 预览）。

---

## 8. 重启 dsh web：怎么「优雅且准确」地干掉所有实例

### 8.1 准确识别（只杀 dsh web，不误伤）

三条同时成立才算：

1. 是监听端口的进程：`Get-NetTCPConnection -State Listen` 里端口在 `3080..3090`（可配置）
2. 进程是 `node.exe`
3. **命令行**包含 `dsh` 且包含 `web`（`Win32_Process.CommandLine`）

用命令行而不是仅凭端口，避免误杀别的开发服务器；用端口而不是仅凭命令行，避免误杀 `dsh build` 之类的短命进程。

### 8.2 优雅停止

DSH 有一条官方优雅退出路径（`boot/cmdline/src/index.ts` 的 `exitOnStdinEnd`）：
**stdin EOF → 触发 launcher 的有界优雅关闭**（先 dispose 插件树，再退出）。

于是分两类处理：

| 实例 | 做法 |
|---|---|
| **我们启动的**（持有 stdin 写端） | `drop(stdin)` → 等 ≤5s 进程退出 → 没退再强杀 |
| 别人的（用户自己起的） | Windows 没有真正的 SIGTERM；直接 `TerminateProcess`，并在 UI 里说明「该实例是外部启动的，只能强制结束」 |

> 这也是唯一「准确 + 体面」的组合：我们能优雅的只有自己拉起的那一个，其余坦白强杀。

### 8.3 多端口

- 重启只针对**本壳负责的端口**（默认 3081，`DSH_PWA_PORT` 可覆盖）
- 其它 `dsh web`（例如用户开着的 3080）默认**不动**，菜单里提供「重启全部」作为显式选项
- 「重启全部」按 §8.1 的识别规则列出清单，逐条结束，并等端口全部释放后再拉起

### 8.4 重启后的收尾

1. 等 3081 端口 `LISTEN`（最长 20s）
2. 从 stdout 抓新的 `?token=`（复用现有逻辑）
3. 让所有 tab 重新加载（token 变了，旧 cookie 可能失效）
4. 失败路径：日志 `restart-failed`，标题栏 `⋯` 显示红点，菜单项变成「重启（上次失败）」

---

## 9. 与 DSH 的一致性约束（来自本仓 AGENTS.md）

- 颜色只用语义 token，不硬编码 `#fff` / `rgba(...)`（标题栏虽然宿主文档，仍按同一套值取）
- 文案中英双语（`copy = { zh, en }`），不写只中文的标签
- 动画/悬停用 `--dsw-alias-*`，不自造色阶
- 深色不允许用 `body[data-ds-dark-theme]` 手写覆盖（那是 DSH 内部的选择器），我们用自己的 `[data-theme]`

---

## 10. 分阶段实施

| 阶段 | 内容 | 验收 |
|---|---|---|
| **P1** | 标题栏改 32px + DWM 原生按钮 + 边缘缩放 + Snap Layouts | 与 Chrome app 并排截图，肉眼难分辨；能拖边缘改大小 |
| **P2** | 主题同步（§6） | 在 DSH 设置里切深/浅，标题栏 200ms 内跟随 |
| **P3** | `⋯` 菜单（GitHub / 刷新 / 重启 / 预览 / DevTools） | 每项可用；重启后 tab 自动恢复 |
| **P4** | 挂起 + LRU（§3） | 2 标签 ≤420 MB、8 标签 ≤520 MB |
| **P5** | 收尾：清调试探针、删死文件、写 CHANGELOG | 构建无 warning |

每阶段都要求：`cargo build` 无 warning、截图对比、内存实测数字。

---

## 11. 风险

| 风险 | 影响 | 对策 |
|---|---|---|
| DWM 扩展边框后内容被标题栏盖住 | 布局错位 | 用 `MARGINS{-1}` 全客户区，再按 `SM_CYCAPTION` 留出顶部；最大化时重算 |
| `TrySuspend` 在旧运行时不可用 | 内存不降 | 降级为只设 `MemoryUsageLevel::Low`，日志记录 |
| 挂起后恢复白屏 | 体验 | 恢复时 `set_visible(false)` → `Resume` → 等首帧 → `set_visible(true)` |
| 重启时误杀用户实例 | 数据丢失 | 默认只重启本壳端口；「重启全部」需二次确认并列出清单 |
| 组件 WebView2 运行时版本差异 | 主题属性读不到 | 兜底读 profile 的 `ui-theme.config.preference` |

---

## 12. 附：本次已确认的工程事实

- `wry 0.58.2` 暴露 `WebViewExtWindows::{controller, environment, webview, set_memory_usage_level}`
  与 `MemoryUsageLevel::{Low, Normal}`
- `teamworkDefaultDevice()` 返回 `{ host, os, port? }`（不是 `ip`）
- DSH 主题属性：`body[data-ds-dark-theme]` / `html[data-ds-theme-source]` / `meta[name=theme-color]`
- DSH 优雅退出：stdin EOF（`exitOnStdinEnd`）
- 本机字体：Segoe Fluent Icons 已安装；DPI 96；`SM_CAPTION=23`、`SM_CXSIZE=36`
- Chrome app 标题栏实测 31–32px
