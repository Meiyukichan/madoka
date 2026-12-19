# 待办与已知问题

**已知、但当前决定不处理**的事项。每一条都写清：现象、影响、为什么先放着、真要动手时往哪走。

修完一条就把对应小节删掉（历史在 git 里）。

---

## 来源：2026-12-06 全量回归（alpha.8）

依据：

- `docs/castboard-scenario-test-plan.md` 的 46 个场景
- 两轮实测记录：`.tmp/castboard-regression-2026-12-06-b.md`（B 组）、`.tmp/castboard-regression-2026-12-06.md`（R4 组）
- 两轮是**并行**跑的同一份手册，用了相同的产物路径、共用 `maxConcurrent` 名额。判定以执行者回报的命令与时间戳为准；两轮在 K1（字符串参数）上结论相反，见下。

### 本轮已修

| 编号 | 问题 | 处理 |
|---|---|---|
| P-03 | 远端终态回写失败后每 5 秒无限重试（一次 400 刷了 283 条日志） | 校验类错误不再重试；临时错误退避 5→10→20→40→60s，共 6 次。`1bfb4d3` |
| P-04 | runtime issue 申请 `danger-full-access` 无审批直接执行 | 新增设置 `runtimeMaxPermission`（默认 `workspace-write`），超出拒绝。`c6b5412`，决策见 `decisions.md` D-06 |
| P-07 | 验收轮因并发满没启动，之后不补跑，卡片永久停在 `in_review` | 进待补跑集合，名额释放后重试。`da75e87` |

---

## 未处理

### U-01 验收轮：进程重启后不补跑（P-07 的边界）

**现象** 已修的部分只覆盖进程内：把「因并发满没启动的验收」记在内存集合里，每次名额释放时重试。进程重启后这个集合清空，重启前被挡住的卡仍然停在 `in_review`，没有任何东西再触发它。

**影响** 卡片卡住，依赖它的下游不放行。分发者只能靠「在该 issue 下发一条评论」把会话唤醒，但评论唤醒**不会**启动验收轮。

**为什么先放着** 要覆盖重启，需要「启动时扫一遍台账」或「定时扫」，两者都会引入新的调度入口，属于新功能而不是修补。

**方向**
- 启动时扫 `in_review` 且 `acceptanceInjectedAt === undefined` 且有名额的任务，补跑一轮
- 或者给分发者一个显式触发工具（例如 `castboard_task acceptance <taskId>`），当前分发者完全无法推动这件事
- 顺带考虑：验收会话是否必须占用执行名额。目前它和执行共用 `maxConcurrent`，所以执行越满，验收越容易被挡

### U-02 已 `done` 的卡被关联 issue 的评论唤醒（P-08）

**现象** H3 的返工 issue 上出现了 3 条 `issue-comment` 执行记录，都发生在原任务 `done` 之后。原任务的保留会话被返工 issue 的评论唤醒，还参与了返工讨论（指出产物带结尾换行，返工执行者据此又重写一次）。

**影响** 多消耗 3 次模型调用；结果没有错，但「已完成的任务还在插手返工」不符合预期。

**为什么先放着** 涉及评论唤醒的路由判定，改错会让「等待用户评论」这条正常路径失灵。

**方向** 任务进入终态后，不再因关联 issue 的评论唤醒原执行会话；返工交给返工 issue 自己的会话。若确实需要原会话知道进度，用一条汇总系统评论代替逐条唤醒。

### U-03 `castboard_teamwork workspaces` 省略 `userId` 时失败（P-01）

**现象** 工具说明写「omit for the local user」，照做返回：

```json
{"ok": false, "degraded": true, "error": "invalid_user_id: castboardWorkspaceIndexes 解析不到 userId：没传，也没从登录会话/环境解析到账号"}
```

补 `userId=demo-user` 后同一调用成功。从 alpha.7 到 alpha.8 未变。

**影响** 只影响前置查询，不影响任何场景结果。

**为什么先放着** 二选一都成立（改说明 or 修回退解析），但改说明会与另一份文档的写法冲突，需要先定口径。

**方向** 把说明改成 `userId` 必传，或修本地账号的回退解析；顺带统一错误文案语言（报错中文、说明英文）。

### U-04 issue 一侧的验收执行记录停在 `running`（P-15）

**现象** issue 本地 `assigneeMeta.executions` 里 `trigger=acceptance` 那条，`outcome` 永远是 `running`——即使 issue 已经是 `success`、任务侧那条记录已经是 `succeeded`。

**影响** 只影响本地记录的可读性；判定和评论都正确。

**为什么先放着** 修法要么在验收结束时补写回，要么干脆不写这条记录，两种都改到验收收尾路径。

**方向** 验收结束时把 `outcome` / `endedAt` 回写到 issue 侧；或者验收开始时就不写这条记录，避免两处状态不同步。

### U-05 `in_review → in_review` 被当成非法转换（P-13）

**现象** 系统在首轮结束后自动把卡片移入 `in_review`（`sys.endedWithComment`），执行者按协议第 5 步再移一次，报：

```
Error: invalid_transition: illegal transition in_review → in_review
```

**影响** 等待类任务的卡片状态与实际执行情况不一致，协议的正常收尾动作报错。

**为什么先放着** 单独改「幂等移动」很容易，但根因是「自动移入 `in_review` 的规则不区分『执行者放弃』与『执行者在等待对方』」。只修表面会让后者更隐蔽。

**方向** 目标状态等于当前状态时直接返回成功（这一条可以单独做）；自动移入规则增加条件：没有待应答的交互，且此后一段时间内没有新的分发者评论。

### U-06 依赖未满足的系统评论重复发送（P-12）

**现象** 上游每变一次状态（accepted → routing → running），下游就多一条几乎相同的系统评论，只有括号里的上游状态不同。上游已是 `abandoned` 时，文案仍然写「依赖全部 success 后会自动重新进入规划」，而它永远不会。

**影响** 评论噪声；文案在 `abandoned` / `failed` 场景下是错的。

**为什么先放着** 门控本身正确，纯属展示层问题。

**方向** 同一组未满足的依赖只发一条，状态变化时更新它；上游处于终态不可达时，明写「这个依赖不会再变为 success」并给出可操作建议（取消下游或改 `dependsOn`）。卡片上显示「被哪些依赖阻塞」，评论只作通知。

### U-07 评论投递结果把「还没开会话」说成「跨机」（P-09）

**现象** issue 刚建、执行卡和会话都还没创建时，分发者发评论，返回：

```
对端不在本机（跨机）：对方轮询到之后会收到，本机不需要再做别的。
```

**影响** 误导；实际执行者就在同一实例，只是还没开始。

**为什么先放着** 纯文案，且不影响投递本身。

**方向** 区分「执行会话尚未建立」与「对端在另一台实例」，前者提示「执行者开始后会读到这条评论」。

### U-08 建单参数 JSON 非法时报错不指出位置（P-10）

**现象** `issues` 写成不合法的 JSON（多一个 `}`），只返回 `invalid arguments: "issues" must be an array`。

**影响** 报错不区分「不是数组」与「字符串不是合法 JSON」，排查要自己找。

**为什么先放着** 纯体验问题，且整批会被整体拒绝、不产生半成品数据（这一点是好的）。

**方向** 解析失败时报告解析错误与位置；报错里保留「整批未创建」的说明。

### U-09 K1 结论冲突：字符串形式的数组/布尔/整数（P-05）

**现象** 两轮报告在这条上结论相反：

| | R4 组 | B 组 |
|---|---|---|
| K1 | ✅ 通过（未核对实际参数类型） | ❌ `attachments` / `answers` 被拒，`limit` 被静默忽略 |

**影响** 如果 B 组成立，说明工具说明里写的「fallback only：同一个数组的 JSON 字符串形式」在当前构建上不可用。

**为什么先放着** 需要一次真实调用核对参数到达网关时的类型才能定论；两轮的证据都不足以判死。

**方向** 用会话日志里的实际参数类型复核一次；若字符串形式确实不可用，就把 `arrayOrJsonString` 的第二个分支和说明一起删掉，别让调用方继续尝试。顺带检查 `limit` 为什么没被 `coerceArgs` 转换成数字。

### U-10 规划会话改写 `assignerMeta` 与 `detail`（P-06）

**现象** 建单传 `assignerMeta: {}`，规划完成后 `castboard_issue state` 返回的是规划会话重写的版本（新增背景/验收标准/边界），建单原文看不到了。

**影响** 分发者无法从 `state` 核对建单原文；行为本身没有造成执行偏差。

**为什么先放着** 属于既有的规划设计，不是缺陷。

**方向** `state` 里保留建单原文（例如 `originalDetail`），规划结果放单独字段。

### U-11 `pwsh` 工具在这台机器上是 Windows PowerShell 5.1（P-02）

**现象** 本机没装 PowerShell 7，`pwsh` 工具回退到 5.1。规划会话给出的建议里有 `Set-Content -Encoding utf8NoBOM`（7 才有），导致 3 次首次写入失败。

**影响** 环境问题，不是插件缺陷。

**方向** 装 PowerShell 7；或在规划提示里注明执行端可能是 5.1，写无 BOM 的 UTF-8 用 `[System.IO.File]::WriteAllText`。

---

## 来源：2026-12-12 IM 助手全线不通（新建助手收不到回复）

现象：新建助手（蓝色大肥鱼）在飞书里发消息，会话起来了、也进了工作区，但**没有任何回复**；会话记录里只有 castboard 的五条上下文，imp 的三条（protocol / persona / channel）完全没有，助手随后调 `imp_response` 得到 `no-session`，退化成写评论。

### U-12 imp 的上下文注册被删了，只剩一段注释【主因，未修】

**现象** `providers=0` 从进程启动起就没变过，整份日志里 `task-section-provider-registered` 一次都没有。

```
host/exec/engine.ts:1025  providers=${this.deps.taskContexts?.size}   → 永远是 0
host/imp/assembly.ts:320  // Context injection has only one path: pass it in as a named context when castboard creates the session
                          // (`castboard` service's `contexts.register`, the same route as `castboard-task-protocol`).
                          // Runtime inject/pre-step appending is redundant and has been removed.
```

注释描述的注册**在代码里不存在**：`grep -r "\.register(" src/host/imp/` 零命中。castboard 侧的面是好的（`index.ts:450` 建 `TaskContextRegistry`，`index.ts:465` 通过 `CASTBOARD_SERVICE` 暴露 `contexts.register`），只是没人来注册。

**影响** 新建的助手会话拿不到 imp 协议，于是：
- 模型不知道要用 `imp_response` 回话；
- `imp_response` 解析 sessionId → 频道失败，返回 `no-session`（`imp-response.ts:64`）；
- 只能退回 `castboard_comment` 写评论，用户在飞书端看不到任何东西。

老助手（桑多涅）不受影响：它们的会话建立时这条腿还在，历史里已经有注入过的上下文，所以照样能回。

**为什么先放着** 2026-12-12 只做定位，未动代码。修复要碰装配期注册，需要连测试一起补，不宜仓促。

**方向**
- 在 imp 装配时真正调用一次 `castboard.contexts.register(provider)`，provider 用现成的 `sectionsFor(service, {...})`（`taskContextsOf` 里已经在用它）
- 同时补系统提示词那条腿（`taskSections.register`），否则压缩后 section 不会重建
- 回归用例：新建一个助手 → 断言 `providers >= 1`、会话上下文里出现 imp 协议、`imp_response` 不返回 `no-session`

### U-13 首条消息投递撞会话启动窗口，欠账不重投（已修，未发布）

**现象** 新助手的第一条消息必然走这条路径：

```
12:32:07  会话启动（关系表还没有 assigneeSessionId）
12:32:20  deliver.pending-no-target  → 记欠账
12:32:2x  那一轮跑完退出（succeeded，期间没收到任何评论）
```

`retryPending()` 里原来是 `if (this.liveOf(sessionId) === undefined) continue`，会话一旦跑完退出就永远跳过，欠账再也发不出去。而 `route()` 本来就会处理「不在内存但可唤醒」的执行会话。

**处理** 判断改成 `liveOf === undefined && !this.resumable(sessionId)`，只挡真正唤不回来的用户会话。新增两条用例（可唤醒 → 续跑并清欠账；唤不回来 → 保留欠账）。`657` 项测试通过。

**遗留** 未发布，需要重启 `dsh web` 才能生效。

### U-14 实例地址被代理 TUN 的假 IP 污染（已修，未发布）

**现象** `getLocalIp()` 取「第一个非内部 IPv4」，代理开着时网卡表里 `198.18.0.1`（Clash/Surge TUN，RFC 2544 段）排在 WLAN 前面，于是设备身份、issue 的 `assignee_instance` 全被写成代理假 IP。

实测对比（本机）：

```
TUN 198.18.0.1 / WLAN 192.0.2.10
旧实现 → 198.18.0.1   ❌
新实现 → 192.0.2.10  ✅
```

**影响** 本地认领用的实例串与 issue 上的 `assignee_instance` 不一致（`sdk.ts:397` 是字符串全等），pending issue 永远认领不上 → 不进本地台账 → 评论被兴趣集过滤掉；teamwork 里还会留下两台「本机」设备记录。

**处理** 抽出纯函数 `pickLocalIp(interfaces)`：排除 `198.18/15`、`100.64/10`、`169.254/16`，私网段按 `192.168 > 10/8 > 172.16/12` 排序，同分段里物理网卡优先；`family` 同时接受 `'IPv4'` 与数值 `4`。新增 6 条用例，其中一条直接跑**真实网卡表**。`147` 项测试通过。

**遗留** 未发布；另外 teamwork 里那条脏设备记录（`198.18.0.1:3080`）还在，需要手动清。

### U-15 同名助手「删除后重建」，issue 仍指向旧助手的会话（未修）

**现象** 哥伦比娅 被删掉后重建同名，`chat-sessions.json` 里 track 被复用，issue `6623857d` 的 `assigneeSessionId` 仍是旧助手那次的会话。新消息能投递（`deliver.pushed mode=followup`），但那是旧会话在跑旧助手的上下文，回复到不了飞书。

**为什么先放着** 属于「删除时的清理不彻底」，与 U-12 叠在一起不好判断因果。等 U-12 修完再看是否还需要单独处理。

**方向** 删除助手时清掉该 track 的 issue 绑定，或让 `chat-sessions` / `imp-tracks` 在助手 id 变化时强制轮换 issue。

### U-16 兴趣集丢弃评论时仍推进游标（未修，会永久丢消息）

**现象** `pipeline/inbox.ts:228-231`：

```ts
const fresh = page.items.filter(item => interest.has(item.issueId))   // not in the interest set -> drop
if (!ingested.failed) this.deps.cursor.advance(page.nextSinceId)       // advance anyway
```

**影响** 任何「尚未进本地台账」的 issue，它的评论被丢弃后游标仍然越过它们，之后即使 issue 进了台账也捞不回来。这是 U-14 期间「消息永久丢失」的直接机制。

**方向** 游标只推到**本页最后一个真正落库的 id**；被兴趣集过滤掉的行不计入推进依据。

---

## 手册本身待补的场景

回归报告末尾列了 12 项手册没覆盖的场景，值得逐步加进 `castboard-scenario-test-plan.md`。优先级最高的三项：

1. 验收轮的调度：并发满员时进入 `in_review` 的卡是否会被验收，名额空出后是否补跑（即 U-01）
2. `maxConcurrent` 小于批次大小小时的排队行为
3. 已 `done` 的任务被关联 issue 的评论唤醒（即 U-02）
