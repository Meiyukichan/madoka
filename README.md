# madoka

DSH 0.2 插件集合。所有 0.2 包统一以 **DSH `0.2.1-rc.5`** 为编译/测试基线，
peer 范围覆盖 **0.2.0 ~ 0.2.2**（安装范围；0.2.0 与 0.2.2 尚未做全量回归）。

---

## 包地图

| 包 | 作用 | 形态 | 版本 |
|---|---|---|---|
| [`dsh-magica-spellbook`](dsh-magica-spellbook/) | 0.2 插件 SDK：`AgentExecutor` 契约、事件日志、通用工具 | 纯库 | `0.2.1-alpha.1` |
| [`dsh-magica-teamwork`](dsh-magica-teamwork/) | 本地协作服务（issue / 项目 / 设备 / 文件）+ 客户端 SDK | 服务 | `0.2.1-alpha.1` |
| [`dsh-magica-imp`](dsh-magica-imp/) | IM 接入插件与助手宿主之间的**契约**（只有类型） | 纯库 | `0.2.1-alpha.1` |
| [`dsh-magica-agent-dsh`](dsh-magica-agent-dsh/) | 用 DSH 会话执行任务的执行者 | 插件 | `0.2.1-alpha.1` |
| [`dsh-magica-castboard`](dsh-magica-castboard/) | 任务台账 + 看板 + 派活中枢，**同时是助手宿主** | 插件 | `0.2.1-alpha.2` |
| [`dsh-magica-imp-lark`](dsh-magica-imp-lark/) | 飞书接入：单聊 / 群聊，图片、文件、语音、视频、卡片 | 插件 | `0.2.1-alpha.1` |
| [`dsh-magica-rune`](dsh-magica-rune/) | 能力管理：按全局 / 工作区启用或禁用工具与技能 | 插件 | `0.2.0-alpha.9` |
| [`dsh-magica-index`](dsh-magica-index/) | **0.1.2 线**（旧版索引插件），只维护 | 插件 | `0.1.2-rc.1` |

### 依赖方向

箭头指向「被依赖」：

```
                    spellbook
                 ↑     ↑      ↑
        teamwork   agent-dsh   imp-lark
                 ↑        ↑        ↑
                 └──── castboard ──┘
                          ↑
                         imp
```

- `castboard` → `agent-dsh` / `imp` / `spellbook` / `teamwork`（装它等于装齐看板与助手宿主）
- `imp-lark` → `imp` / `spellbook`
- `teamwork` / `agent-dsh` → `spellbook`
- `imp`、`rune`、`index` 无内部依赖

发布顺序按这张图从底层往上：`spellbook` → `imp` / `teamwork` / `agent-dsh` → `imp-lark` / `castboard`。

---

## 安装

### 只要任务看板

```bash
dsh plugin --profile web add @meiyukichan/dsh-magica-castboard
```

会带上 `agent-dsh`、`teamwork`、`imp`、`spellbook`。重启 `dsh web` 后从侧栏进看板。

### 在飞书里跟助手说话

```bash
dsh plugin --profile web add @meiyukichan/dsh-magica-castboard   # 宿主（看板 + 助手能力）
dsh plugin --profile web add @meiyukichan/dsh-magica-imp-lark    # 飞书接入
```

`dsh web` 重启后：

1. 设置 → **飞书助手** → 「创建助手」，填名字、扫码；
2. 在飞书里搜索这个机器人开单聊，或拉进群；
3. 直接说话。

创建流程、支持的媒体类型、权限清单、已知限制见
[飞书接入文档](dsh-magica-imp-lark/README.md)。

### 只要能力管理

```bash
dsh plugin --profile web add @meiyukichan/dsh-magica-rune
```

设置 → **能力管理**，按全局或单个工作区开关工具与技能。被禁用的工具会同时从
模型的工具清单和系统提示词里消失。

---

## 各包做什么

### castboard — 看板 + 助手宿主

两半职责，共用一套台账：

- **看板**：issue / 任务 / 评论 / 验收策略、失败重试、runtime 命令通道、项目肖像；
- **助手宿主**：persona / skill / memory 三类库、蒸馏馆长、自定义蒸馏通道，
  通过 `ctx.provide('imp', …)` 提供给 IM 接入插件。

细节：[插件说明](dsh-magica-castboard/README.md) · [设计文档](dsh-magica-castboard/docs/technical/overall-design.md) ·
[决策记录](dsh-magica-castboard/docs/decisions.md)

### imp — 契约

只有类型。接入插件用 `import type` 拿到 `ImpService`，运行时通过 `ctx.get('imp')` 使用。
能力面（`apps` / `tracks` / `messages` / `interactions` / `templates` / `distillChannels`）、
自定义蒸馏通道、契约约束见 [契约文档](dsh-magica-imp/README.md)。

### imp-lark — 飞书接入

单聊 / 群聊、文本 / 图片 / 文件 / 富文本 / 语音 / 视频、交互卡片、附件下载、历史回补。
见 [使用文档](dsh-magica-imp-lark/README.md)。

### teamwork — 协作服务

本地 issue 库 + HTTP 服务 + 客户端 SDK。castboard 的「共享库」就是它：
项目、成员、设备在线状态、issue、评论、附件。

### agent-dsh — 执行者

把一张卡片变成一次 DSH 会话：注入上下文、跑任务、写执行报告、回传结论。
castboard 的看板靠它把「派活」变成「真的有人干」。

### spellbook — SDK

`AgentExecutor` 契约与进程级注册表、统一事件日志（`logEvent`）、若干工具层。
**不是插件**，不注册任何东西，只被其它包依赖。

### rune — 能力管理

按全局 / 工作区开关工具与技能，支持搜索与批量开关；内置保护项不可禁用。
改动即时生效，不需要重启。

---

## 架构

```
               人 / 浏览器 / Agent / 外部系统
                             │
                             ▼
              ┌─────────────────────────────┐
              │ castboard（控制面）          │
              │ 租约 / 调度 / 路由 / 策略     │
              │ 执行面：会话 / Runtime        │
              │ 助手宿主：persona/memory/…    │
              └──────────────┬──────────────┘
                             │ SDK / HTTP
                             ▼
              ┌─────────────────────────────┐
              │ teamwork（数据面）           │
              │ 项目 / 成员 / 设备 / issue    │
              └──────────────▲──────────────┘
                             │
              ┌──────────────┴──────────────┐
              │ 其它 DSH 实例（Windows/…）    │
              └─────────────────────────────┘

   飞书 ──WS──▶ imp-lark ──imp 契约──▶ castboard ──▶ agent-dsh ──▶ DSH 会话
```

三个平面各司其职：控制面管「谁执行、何时执行」，数据面管「共享库」，执行面管「真的跑」。
助手只是这套体系的另一个入口——它派活走的是同一条看板链路。

---

## 版本策略

- 主版本 `0.2` 跟随 DSH 的 `0.2.x`；
- 预发布号 `alpha.N` 递增，**六个 0.2 包同版本发布**（`rune` 单独走，`index` 属于 0.1.2 线）；
- peer 区间覆盖三条线：
  `>=0.2.0-rc.2 <0.3.0-0 || >=0.2.1-rc.5 <0.3.0-0 || >=0.2.2-rc.1 <0.3.0-0`；
- 内部依赖开发期用 `link:../dsh-magica-xxx`，发布前改成 `^<版本>`。

---

## 开发

每个包都是**独立工程**（各自的 `package.json` / `pnpm-lock.yaml` / `node_modules`），不是 monorepo：

```bash
cd dsh-magica-<包名>
pnpm install
pnpm build         # 或 node scripts/build.mjs
pnpm test          # 或 node --test --test-isolation=none "tests/**/*.ts"
pnpm typecheck     # 或 node scripts/typecheck.mjs
```

构建产物约定：`lib/` 下只有 `index.js` / `client.js`（压缩）+ 类型声明，**不产出 `*.js.map`**；
client bundle 是 lazy-CJS 闭包（`window.__ModuleLoader__.load(...)`）。

跨包联调时内部依赖用 `link:`；发布前改成 `^<版本>`，否则消费者装不上。

## 许可

[MIT](LICENSE)
