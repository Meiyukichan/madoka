# @meiyukichan/dsh-magica-pwa

把 DSH Web 包成原生桌面窗口的 DSH 插件：**宿主 + 客户端**在根目录，原 Rust 桌面壳整体位于 [`rust/`](rust/)。

- **宿主半侧** `src/index.ts`：加载时补齐桌面的 `DeepSeek Harness Pwa.exe`（桌面缺失才从包内 `build/` 复制，失败只记日志），并注册设置路由 `GET/POST /pwa-desktop/settings`。
- **客户端半侧** `src/client/`：在「设置 → Pwa 桌面」提供标题栏高度、端口、浅色/深色 Logo、启动命令配置，样式对齐官方通用设置。
- **Rust 桌面壳** `rust/`：tao + wry 的原生窗口；`cargo build --release` 产物为 `rust/target/release/dsh-magica-pwa.exe`。

## 目录

```
dsh-magica-pwa/
├─ package.json / cordis.patch.yml / locale/ / tsconfig*.json
├─ src/                 # Host and client TS sources
├─ tests/               # node --test unit tests
├─ scripts/             # pnpm build / typecheck / clean
├─ build/               # Build output: DeepSeek Harness Pwa.exe (for packaging)
└─ rust/                # Original Rust desktop shell (Cargo workspace, crates, assets, icons, docs, legacy scripts)
```

## 构建

```powershell
pnpm install
pnpm build
pnpm typecheck
pnpm test
```

`pnpm build` 顺序：清空 `lib/`、`build/` → esbuild 构建 `lib/index.js`（宿主 ESM）与 `lib/client.js`（闭包工厂）→ `tsc` 生成 `lib/types` → 在 `rust/` 执行 `cargo build --release` → 复制 exe 到 `build/DeepSeek Harness Pwa.exe` 与 `%USERPROFILE%\Desktop\DeepSeek Harness Pwa.exe`。

> 桌面 exe 正在运行时覆盖会失败：构建脚本会明确报错并以非零退出，请先关闭正在运行的应用再重试。
> 不要提交 `lib/`、`build/`、`rust/target/`（已在 `.gitignore` 中）。

## 设置

设置持久化在 `~/.dsh/storages/dsh-pwa/settings.json`，与 Rust 端字段对齐：

```json
{
  "barHeight": 32,
  "port": 3080,
  "logo": { "light": "C:/path/l.png", "dark": "C:/path/d.png" },
  "launchCommand": "dsh web --port 3080 --no-open"
}
```

- HTTP 接口为扁平形状 `{ barHeight, port, logoLight, logoDark, launchCommand }`；写入时合并旧值、字段校验（`barHeight` 22~64、`port` 1~65535 整数、文本字段字符串），并采用临时文件 + rename 原子落盘。
- Logo 留空表示使用 Rust 内置鲸鱼；两个 Logo 都为空时不写 `logo` 键。
- 设置页的标题栏高度 / 端口支持键盘输入、上下箭头与聚焦后滚轮 ±1。

## 说明

- 新代码面向 DSH `0.2.0 ~ 0.2.2`（基线 `0.2.1-rc.5`）；不声明 `engines.dsh`。
- 依赖真实 `@deepseek-ai/dsh-*` 类型，运行 `pnpm build` / `pnpm typecheck` 前需要先 `pnpm install`。
- 构建后的插件未在 dev profile 实际安装验证（按仓库要求不自动安装、不改 `~/.dsh/profiles/web`）。

## 安装后把 exe 放到桌面（postinstall）

`package.json` 里有 `postinstall`（`node scripts/postinstall.mjs`）：安装完成后检查桌面是否已有
`DeepSeek Harness Pwa.exe`，没有就从包内 `build/` 复制过去（已有则跳过、不覆盖）。

注意：**pnpm 10+ 默认不运行依赖包的 build 脚本**（会报 `Ignored build scripts: @meiyukichan/dsh-magica-pwa`），
所以 `dsh plugin --profile web add .` 往往看不到 postinstall 的输出。两种处理方式：

- 在 profile 的 `pnpm-workspace.yaml` 里给 `allowBuilds` 加上本包：

  ```yaml
  allowBuilds:
    '@meiyukichan/dsh-magica-pwa': true
  ```

  然后在 profile 目录执行 `pnpm rebuild @meiyukichan/dsh-magica-pwa`（或重新安装）让 postinstall 跑起来。
- 不处理也可以：插件**加载时**宿主半侧（`src/index.ts`）会再做一次同样的检查与复制，效果一致。
