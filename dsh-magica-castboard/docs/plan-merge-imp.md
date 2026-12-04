# 把 imp 实现并入 castboard：计划

> 目标：助手宿主（原 `dsh-magica-imp` 实现）成为 castboard 的一部分；
> `dsh-magica-imp` 这个名字让给**纯类型 SDK**，继续供 imp-lark 等接入方使用。

---

## 1. 为什么这么做

| 事实 | 结论 |
|---|---|
| imp 的唯一消费者是 castboard | 合并后无跨包依赖 |
| 接入方（lark）只用 `ctx.get('imp')` + 类型 | 只需要 SDK，不需要实现 |
| imp 是 host-only 之外的 client 只有一页设置 | 合并只增加少量 client 体积 |
| 交互与上下文本就依赖 castboard 的数据 | 合并后可以直接调用，消掉 HTTP/轮询/鉴权问题 |

## 2. 目标结构

```
dsh-magica-castboard/
  src/index.ts                 看板 + 助手宿主装配（唯一插件入口）
  src/host/imp/                助手宿主实现（原 imp/src/host 全部）
    apply.ts                   原 imp 的 apply，改成被 castboard 调用
    assembly.ts service.ts config.ts scaffold.ts
    apps/ tracks/ curator/ notes/ context/ interactions/ messages/ sessions/ storage/ gateway/ templates/ tools/ issues/ channels/ integrations/
  src/host/exec/ pipeline/ http/ ledger/ …    看板原有
  src/client/imp/              助手设置页（原 imp/src/client：tab 容器 + registry）
  src/client/…                 看板 UI

dsh-magica-imp/                纯类型 SDK（原 dsh-magica-imp-sdk 改名）
dsh-magica-imp-lark/           依赖 SDK 的类型 + ctx.get('imp')
```

## 3. 合并后直接复用的两处

### 3.1 交互（消掉 HTTP / 轮询 / 401）

imp 的交互桥不再需要「来源合并」：

```
原来：imp → ctx.get('castboard') 服务（or HTTP + 轮询）→ 待决项
现在：imp → 同包 InteractionService.list() / answerQuestion() / …
```

- 去掉 `interactions/client.ts`（HTTP 客户端）、`compose.ts`、`service-client.ts`；
- 保留 imp 自己的 answerer（`native-source` / `approval-source`），它负责 DSH 原生恢复的会话；
- 两条来源仍在 imp 内合并，但现在 castboard 那一路是**同进程直接调用**。

### 3.2 上下文（复用投递机制）

imp 的 `context/reinject.ts` 与 `context/deliver.ts` 与 castboard 的 `TaskSectionRegistry`/`work-session` 投递语义相同，合并后保留 imp 的实现（它已覆盖「每会话一次 + 压缩重投」），但不再通过 `ctx.inject(['castboard'])` 注册。

## 4. 阶段

### 阶段 1：目录就位（`[x]` 已完成大半）

- [x] `imp/src/host/**` → `castboard/src/host/imp/**`（先落在 `host/assistant`，需改名）
- [x] `imp/src/index.ts` → `castboard/src/host/imp/apply.ts`
- [ ] 目录改名 `host/assistant` → `host/imp`
- [ ] `apply.ts` 的 import 修正：`./host/x` → `./x`

### 阶段 2：装配接入（`[ ]`）

- `castboard/src/index.ts`：
  - `PluginConfig` 增加 `imp?: ImpConfig`；
  - `apply` 里调用 `applyAssistant(ctx, config.imp ?? {})`；
  - 注入补 `workspaceRegistry`（imp 的 workspace 标题对账要用）。
- `apply.ts`：
  - 删掉 `ctx.inject(['castboard'])` 那段（同包内直接调）；
  - 交互客户端改注入 `InteractionService`；
  - 服务名仍是 `'imp'`（lark 依赖它）。

### 阶段 3：交互直连（`[ ]`）

- 删 `interactions/client.ts`、`interactions/compose.ts`、`interactions/service-client.ts`；
- `assembly.ts` 的 `interactionsClient` 改为由 castboard 传进来的 `InteractionClient` 适配器（包一层 `InteractionService`）；
- 保留 `native-source` / `approval-source`。

### 阶段 4：client 合并（`[ ]`）

- `imp/src/client/**` → `castboard/src/client/imp/**`；
- castboard 的 client 入口里调用 `installAssistantRegistry()` 与 section 注册；
- lark 不变（走 `globalThis` 约定）。

### 阶段 5：测试搬迁（`[ ]`）

- `imp/tests/**` → `castboard/tests/imp/**`；
- 修正 import 路径；`helpers.ts` 按需合并。

### 阶段 6：SDK 改名（`[ ]`）

- `dsh-magica-imp-sdk` → 包名 `@meiyukichan/dsh-magica-imp`；
- 旧的实现包目录删除；
- castboard / imp-lark 的依赖改为指向新 SDK。

### 阶段 7：收尾（`[ ]`）

- `cordis.patch.yml`：castboard 行不再声明 imp 行（实现已并入）；
- `imp-lark` 的 patch 自己声明 imp？**不需要**——它只是 `ctx.get('imp')`，服务由 castboard 提供，所以 imp-lark 依赖 castboard 或要求先装 castboard；
- 全量构建 + 测试 + 更新本文档状态。

## 5. 风险与对策

| 风险 | 对策 |
|---|---|
| storage 路径变化导致助手数据「消失」 | **保持 `~/.dsh/storages/imp` 不变**，不迁移 |
| castboard 的 apply 是惰性 `ready()`，imp 需要在它之前装配 | imp 只依赖 `tools`/`systemPrompt`/`workspaceRegistry`，与数据面无关，**立即装配** |
| 两个 client 入口合并后 id 冲突 | 只保留 castboard 的 loader banner，imp 的 client 作为内部模块 import |
| 测试规模翻倍（381 + 199） | 分目录跑；CI 一次性跑全量 |
| 配置字段撞名 | imp 的配置放 `config.imp` 子对象 |

## 6. 验收

1. `ctx.get('imp')` 仍可用，lark 的设置页与消息链路不变；
2. castboard 单独安装即可拥有助手能力（不再需要单独的 imp 行）；
3. 交互：提问/审批在 DSH 里出现后 **一个轮询周期内**推送到飞书（无 HTTP 往返）；
4. 上下文：GUI 里有「上下文注入 · imp-lark-persona」；
5. 全量测试通过。
