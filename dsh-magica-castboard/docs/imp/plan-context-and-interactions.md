# 上下文注入与交互事件：问题、根因与实施计划

> 覆盖两条链路：**imp 的人设/协议上下文注入** 与 **助手会话的提问/审批交互**。
> 状态标记：`[x]` 已实施、`[ ]` 待实施。
> 相关设计见 [`plan-imp-sdk.md`](./plan-imp-sdk.md)。

---

## 1. 现象

| 现象 | 出现条件 |
|---|---|
| 系统提示词重建后，imp 的人设/协议不见了 | 压缩后、重启后从侧栏点开会话 |
| GUI 里看不到「上下文注入 · imp-lark-persona」这类行 | 一直看不到 |
| 提问/审批推不到飞书 | 重启后从侧栏点开的会话必现 |
| 卡片有时收到、有时收不到 | 取决于这一轮是谁驱动的会话 |
| DSH 侧提问弹窗消失 | imp 认领提问之后 |

---

## 2. 根因

### 2.1 助手会话有两种驱动方式

| 谁驱动 | 场景 | 后果 |
|---|---|---|
| castboard / agent-dsh 门面 | 飞书来消息 → 派单 → 引擎开会话 | 两条链路都成立 |
| DSH 自己恢复 | 重启后从侧栏点开、GUI 里直接发消息 | 两条链路都失效 |

第二种情况没有经过 agent-dsh 的门面，因此：

- 没人给会话传 `sections` → 系统提示词里没有 imp 的内容；
- 没人装 `installQuestionAnswerer` → 请求进不了待决表 → castboard 列表为空 → 飞书收不到。

**这是「时灵时不灵」的来源**：不是随机，而是取决于这一轮是谁起的会话。

### 2.2 上下文选错了档位

DSH 有三档上下文能力：

| 档位 | 存续 | GUI 呈现 | 依赖 |
|---|---|---|---|
| ① `systemPrompt.section` | 注册表，每步重渲染，压缩后自动回来 | 系统提示词内，**不显示为独立行** | 只能由建会话方注册 |
| ③ `agent/pre-step` 追加消息 | 普通历史消息，压缩会丢，需自己重投 | **一行一个 `kind`** | 可运行时插手，不依赖建会话方 |

我们一直用的是 ①，而 ① 恰好要求「建会话时传 `sections`」——正是 2.1 的失效点。同时 ① 在界面上不可见，**导致「到底注入没有」无法用肉眼验证**。

### 2.3 交互的传输方式受限

castboard 的 `/api/castboard/magica/*` 路由挂在 DSH 的 `connection` 服务上，每条请求先过：

```ts
const rejection = options.connection.requestRejection(request)   // Host/Origin + browser authentication
```

插件进程内的 `fetch` 没有浏览器 cookie，也没有 API 凭证 → `401`。这是过去用 `ctx.get('castboard')` 进程内服务的直接原因。

代价是：进程内服务依赖**同一模块实例**，且 imp 与 castboard 两个包通过 link 各自解析时存在多实例风险（已加 `imp-duplicate-instance` 自检兜住）。

---

## 3. 目标方案

### 3.1 上下文：改走档位 ③

照 legacy IM platform 助手的成熟做法（`deliverContext`）：

```
会话出现（全局 session/event）
   ↓ 白名单：只认 imp 自己的 track 反查出的助手会话
组装 persona / protocol 两条具名条目
   ↓ 一个 name 一条消息（source.kind = name）
agent/pre-step 追加到下一个进入的 step
   ↓
监听该会话 agent 作用域的 compaction/end → 重新组装并重投
```

要点：

- **`global: true`**：`session/event` 从会话所属 agent 作用域发出，不带 global 会被上下文过滤掉（实测只有少数会话收得到）。
- **`contextDelivered` 内存 Set**：每会话只投一次；重启清空 → 自动重投一次，不需要磁盘状态。
- **压缩后重投**：`compaction/end` 时重新组装（不能复用旧消息对象，id 要新）。
- **一个 name 一条消息**：`source.kind` 相同的快照消息在语义上互相取代，必须一个名字一条。
- **不再向 castboard 注册 `sections` provider**：彻底去掉对建会话方的依赖。

### 3.2 交互：castboard 注册 Fetch 路由 + imp 走共享 Fetch 调用

不用 `ctx.service`，也不用裸 `fetch`（会被 401），而是走 Connection 的共享 Fetch 面：

**castboard 侧**（注册精确路由，内部即带鉴权）：

```ts
ctx.connection.fetch.register({
  path: '/magica-interactions', methods: ['GET'], fetch: listFetch,
})
ctx.connection.fetch.register({
  path: '/magica-interactions/question/answer', methods: ['POST'], fetch: answerQuestionFetch,
})
ctx.connection.fetch.register({
  path: '/magica-interactions/question/cancel', methods: ['POST'], fetch: cancelQuestionFetch,
})
ctx.connection.fetch.register({
  path: '/magica-interactions/approval/answer', methods: ['POST'], fetch: answerApprovalFetch,
})
```

**imp 侧**（带 owner peer 调用）：

```ts
const api = ctx.connection.createSharedFetchHandler('/api')
const response = await api.fetch(
  new Request(`http://host/magica-interactions`, { method: 'GET' }),
  ctx.connection.browserPeer,     // owner peer; any other principal gets 403
)
```

为什么不用 `rpc.handle`：它挂的是**独立前缀路由**，而 `createSharedFetchHandler('/api')` 只认 `/api` 通道端点与精确 Fetch 路由，两者不配套（会 404）。

契约保持现有形状（与 castboard 的 `/magica/interactions` 一致），不需要 RPC 信封：

```
GET  /magica-interactions                     → { interactions: [...] }
POST /magica-interactions/question/answer     → { id, answer?, selected? }
POST /magica-interactions/question/cancel     → { id }
POST /magica-interactions/approval/answer     → { id, approved, note? }
```

### 3.3 交互：imp 自己认领，覆盖「DSH 原生恢复」的会话

castboard 的待决表只有在「agent-dsh 装了 answerer」时才有内容，因此光靠它仍会漏掉 2.1 的第二种情况。所以 imp 同时自己做 answerer：

| 层 | 事件 | 作用 |
|---|---|---|
| 主 | agent 作用域的 `user-questions/request` | 会话出现即挂，与 agent-dsh 同位置 |
| 兜底 | 根作用域的同一事件（`global: true`） | 补「会话还没被看见就提问」的缝隙 |
| 审批 | agent + 根作用域的 `approval/request` | 助手会话一律 `rejected`，结果恒定，与 agent-dsh 抢到也无差别 |

**只认 imp 自己的助手会话**：白名单由 `tracks.allIssueIds() → sessions.sessionOf()` 反查，普通任务卡片的会话一律 `next()` 放行。

两个来源合并（`compose.ts`）：imp 自己认领的 + castboard Fetch 拉到的，按 `id` 去重，答复按来源路由。

---

## 4. 实施计划

### 阶段 1：上下文改档位 ③（`[ ]`）

| 文件 | 改动 |
|---|---|
| `src/host/context/deliver.ts`（新） | `installContextDelivery` 等价物：把具名条目排进 `agent/pre-step`，一个名字一条消息 |
| `src/host/context/reinject.ts` | 由「重挂 section」改为「投消息」；`contextDelivered` 每会话一次；`compaction/end` 重投 |
| `src/host/assembly.ts` | 不再向 castboard 注册 `sections` provider |
| `src/index.ts` | `session/event` 维持 `global: true` |
| `castboard/src/host/exec/agent-sessions.ts` | 移除 `sectionRemounter` 与 `sections` 传参 |

### 阶段 2：交互改走共享 Fetch（`[ ]`）

| 文件 | 改动 |
|---|---|
| `castboard/src/index.ts` | `ctx.connection.fetch.register(...)` 四组路由，转发到现有 `InteractionService` |
| `castboard/src/host/http/routes/magica.ts` | 逻辑复用；HTTP 路由保留给浏览器面板 |
| `imp/src/host/interactions/client.ts` | 改用 `ctx.connection.createSharedFetchHandler('/api')` + `browserPeer` |
| `imp/src/host/assembly.ts` | 去掉 `ctx.get('castboard')` 分支（`service-client.ts` 退役） |

### 阶段 3：消除双认领的边界（`[ ]`，待确认）

`castboard` 对 `source === 'im'` 的任务不传 `humanInteraction`，让助手会话的交互只归 imp。

**取舍**：imp 认领后 DSH 原生弹窗不再出现（一个请求只能一个 answerer）。若要保留弹窗，imp 只能旁观通知，飞书就不能答。

### 阶段 4：收尾（`[ ]`）

- `list()` 失败与「空表」区分（失败那拍不撤卡片）
- `not-found` 视为正常结局（别处先答掉了），只记 info
- 移除临时日志：`interaction-list` 逐项、`card-raw` / `card-unknown`

---

## 5. 验收

### 5.1 日志

| event | 含义 |
|---|---|
| `imp-context-delivered` | 上下文投递成功（含条目名与字符数） |
| `imp-context-reinjected` | 压缩后重投 |
| `user-questions/request-attached` / `-attached-global` | 提问认领挂上（主 / 兜底） |
| `approval/request-attached` / `-attached-global` | 审批认领挂上 |
| `native-question-claimed` | imp 认领了一次提问 |
| `native-question-answered` | 飞书答复回填成功 |
| `escalation-denied` | 助手会话的审批被拒绝 |
| `interaction-source-failed` | 某个交互来源拉取失败（≠ 空表） |
| `imp-duplicate-instance` | 同进程加载了两个 imp（交互表会分裂） |

### 5.2 行为

1. **全新会话**：GUI 里出现「上下文注入 · imp-lark-persona / imp-lark-protocol」两行。
2. **压缩后**：两行重新出现（新的消息），系统提示词里人设仍在。
3. **重启后从侧栏点开**：上述两行照样出现；让它提一个问题 → 飞书收到卡片 → 飞书答复 → 会话继续。
4. **审批**：让它尝试写文件 → 被拒绝，日志有 `escalation-denied`。
5. **不干扰**：普通任务卡片会话的提问/审批行为完全不变。

---

## 6. 风险

| 风险 | 处置 |
|---|---|
| 档位 ③ 首轮可能晚一步（`agent/pre-step` 只影响下一个 step） | legacy IM platform 同样的边界；助手会话首轮通常已有系统提示词兜底，可接受 |
| 同名 `kind` 的快照互相取代 | 一个条目一个名字，不复用 |
| Fetch 路由要求 owner peer | 非 owner 窗口（多开 `dsh web`）天然拿不到，行为是 403，不是静默失败 |
| 两个 imp 实例 | 已有 `imp-duplicate-instance` 自检 |
| 认领导致 DSH 弹窗消失 | 见阶段 3 的取舍，需产品决定 |
