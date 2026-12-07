# madoka

DSH 0.2 插件集合。所有 0.2 包统一以 **DSH `0.2.1-rc.5`** 为编译/测试基线，
peer 范围覆盖 **0.2.0 ~ 0.2.2**。

当前版本：**`0.2.1-alpha.1`**（`dsh-magica-index` 是 0.1.2 线，只维护）。

---

## 包地图

| 包 | 作用 | 形态 |
|---|---|---|
| [`dsh-magica-spellbook`](dsh-magica-spellbook/) | 0.2 插件 SDK：`AgentExecutor` 契约、事件日志、若干通用工具 | 纯库 |
| [`dsh-magica-teamwork`](dsh-magica-teamwork/) | 本地协作服务（issue / 项目 / 设备 / 文件）+ 客户端 SDK | 服务 |
| [`dsh-magica-imp`](dsh-magica-imp/) | IM 接入插件与助手宿主之间的**契约**（只有类型） | 纯库 |
| [`dsh-magica-agent-dsh`](dsh-magica-agent-dsh/) | 用 DSH 会话执行任务的执行者 | 插件 |
| [`dsh-magica-castboard`](dsh-magica-castboard/) | 任务台账 + 看板 + 派活中枢，**同时是助手宿主** | 插件 |
| [`dsh-magica-imp-lark`](dsh-magica-imp-lark/) | 飞书接入：单聊 / 群聊，支持图片、文件、语音、视频、卡片 | 插件 |
| [`dsh-magica-rune`](dsh-magica-rune/) | 能力管理：按全局 / 工作区启用或禁用工具与技能 | 插件 |
| [`dsh-magica-index`](dsh-magica-index/) | **0.1.2 线**（旧版索引插件），只维护 | 插件 |

依赖方向（箭头指向被依赖方）：

```
            spellbook
           ↑    ↑    ↑
     teamwork  agent-dsh  imp-lark
           ↑         ↑      ↑
           └── castboard ────┘
                  ↑
                 imp
```

`castboard` 依赖另外四个；`imp-lark` 依赖 `imp` 与 `spellbook`。

---

## 快速开始：在飞书里跟助手说话

```bash
# 装宿主（看板 + 助手能力）和飞书接入
dsh plugin --profile web add @meiyukichan/dsh-magica-castboard
dsh plugin --profile web add @meiyukichan/dsh-magica-imp-lark

# 重启
dsh web
```

然后：

1. 打开设置 → **飞书助手** → 新建，扫码（插件会自动建应用、配权限、订事件）；
2. 用飞书扫码把机器人拉进单聊或群聊；
3. 直接说话。

创建助手、支持的消息类型、权限清单、已知限制，都在
[飞书接入文档](dsh-magica-imp-lark/README.md) 里。

只想要任务看板、不接 IM 的话，装 `castboard` 一个就够。

---

## 各包做什么

### castboard — 看板 + 助手宿主

任务台账（issue / 任务 / 评论 / 验收策略）、失败重试、runtime 命令通道、
项目肖像，以及**助手宿主**：persona / skill / memory 三类库、蒸馏馆长、
自定义蒸馏通道。

细节见 [插件说明](dsh-magica-castboard/README.md) 与
[设计文档](dsh-magica-castboard/docs/technical/overall-design.md)。

### imp — 契约

只有类型。接入插件用 `import type` 拿到 `ImpService`，通过 `ctx.get('imp')` 使用。
能力面、自定义蒸馏通道、契约约束见 [契约文档](dsh-magica-imp/README.md)。

### imp-lark — 飞书接入

单聊 / 群聊、图片 / 文件 / 语音 / 视频 / 富文本、交互卡片、附件下载、历史回补。
见 [使用文档](dsh-magica-imp-lark/README.md)。

### teamwork — 协作服务

本地 issue 库 + HTTP 服务 + 客户端 SDK。castboard 的共享库就是它。

### agent-dsh — 执行者

把一张卡片变成一次 DSH 会话：注入上下文、跑任务、写执行报告、回传结论。

### spellbook — SDK

`AgentExecutor` 契约与进程级注册表、统一事件日志（`logEvent`）、若干工具层。
**不是插件**，不注册任何东西。

### rune — 能力管理

按全局 / 工作区开关工具与技能；被禁用的工具会同时从工具清单和系统提示词里消失。

---

## 版本策略

- 主版本 `0.2` 跟随 DSH 的 `0.2.x`；
- 预发布号 `alpha.N` 递增，**六个包同版本发布**（发布顺序按依赖图从底层往上）；
- peer 区间覆盖三条线：`>=0.2.0-rc.2 <0.3.0-0 || >=0.2.1-rc.5 <0.3.0-0 || >=0.2.2-rc.1 <0.3.0-0`。

---

## 开发

每个包都是独立工程（各自的 `package.json` / `pnpm-lock.yaml` / `node_modules`）：

```bash
cd dsh-magica-<包名>
pnpm install
pnpm build         # 或 node scripts/build.mjs
pnpm test          # 或 node --test --test-isolation=none "tests/**/*.ts"
pnpm typecheck     # 或 node scripts/typecheck.mjs
```

构建产物约定：`lib/` 下只有 `index.js` / `client.js`（压缩）+ 类型声明，
**不产出 `*.js.map`**。

跨包联调时内部依赖用 `link:../dsh-magica-xxx`；发布前改成 `^<版本>`。

## 许可

[MIT](LICENSE)
