# 设计决策记录

记录**看起来像缺陷、但确认按设计保留**的行为。目的是避免每次回归测试都重新讨论一遍，也避免后续改动无意中破坏这些取舍。

每条都写明：现象、为什么不改、代码依据。日期是决策日期，决策人写「作者」的那条来自回归测试后的明确答复。

---

## D-01 等交互的会话占用执行并发名额

**日期** 2026-12-05 · **结论** 按设计保留

**现象**：`maxConcurrent` 个会话在等待人类回答审批/提问时，执行名额被占满，后续任务停在 `routing` 无法开始。看起来像队头阻塞。

**为什么不改**：等待中的会话确实活着（进程、上下文都在），算作「在执行的会话」符合现有语义。这是 DSH 会话模型的自然结果，插件不应改写宿主的并发语义。

**代码依据**：`src/host/exec/engine.ts` 的启动闸口按 `execution.outcome === 'running'` 计数，等待交互的执行记录仍是 `running`。

---

## D-02 依赖状态探测失败时放行（fail-open）

**日期** 2026-12-05 · **结论** 按设计保留

**现象**：依赖状态查询抛错时，下游 issue 被放行，而不是阻塞。

**为什么不改**：「查不到」包含三种情况——上游还没上报、已被清理、属于别人（404）。对这三种一律阻塞会让下游永久卡死。放行是有意的取舍：宁可偶尔早跑，也不要永久堵住。探测失败有 `issue-depends-on-probe-failed` 日志可查。

**代码依据**：
- `src/index.ts` 的 `dependsOnStatuses` 在 catch 里返回 `{ found: false }`
- `src/host/pipeline/router.ts` 的 `unmetDependency` 只拦截 `found && status !== 'success'`

---

## D-03 提问没有超时终止

**日期** 2026-12-05 · **结论** 按设计保留

**现象**：一个提问挂起 45 分钟仍是「待答」，不会过期。

**为什么不改**：DSH 的阻塞式提问本就没有超时——`ask_user_question` 的 `timeout` 参数只用于 timed 模式（工具层自己起计时），而 castboard 接管的是 blocking 模式。人类要多久回答就该等多久。

**代码依据**：`agent-dsh` 的 `installQuestionAnswerer` 只在 `options.timeoutMs` 配置存在时才起计时器，与 DSH 的 `timeout` 参数无关。

**注**：更早一轮记录里「33–34 分钟后过期」的现象未再复现，更可能是会话被重启或消息顶掉，不是超时生效。

---

## D-04 未指定 cwd 时落到 `.cache/<issueId>` 临时目录

**日期** 2026-12-05 · **结论** 按设计保留（**这是正确的行为**）

**现象**：issue 建单时不给 `cwd`，router 规划后任务的 cwd 是 `~/.dsh/storages/castboard/.cache/<issueId>`，产物不在任何项目目录里，只能从 issue 附件取回。

**为什么保留**：派单的人常常与执行机打开的工作区**没有关系**——分发者可能只是临时派一件事，不该被迫落进某个打开着的项目。给它一个独立的临时目录比随手挑一个工作区更安全：不会污染别人的仓库。缺 cwd 时说明需求本身不绑定项目。

**代码依据**：
- `src/index.ts`：`scratchRoot = join(paths.root, '.cache')`，`fallbackCwd = join(scratchRoot, issue.id)`，建目录后写进上下文
- `src/host/context/issue-context.ts`：`fallback_cwd` 元素
- `src/host/context/router-context.ts`：允许在无法决定时使用 `fallback_cwd`，并要求在 `reference.proposal` 里说明

**给使用者的建议**：确实要产物落在某个项目里时，建单时显式给 `cwd`。

---

## D-05 issue 型验收策略不通过时，原 issue 仍记为 success

**日期** 2026-12-05 · **结论** 保持现状，**待后续决策**

**现象**：任务只有 `issue` 型验收策略、且该策略不通过时，宿主会新建一张返工 issue；但原卡仍然被移到 `done`、原 issue 记为 `success`。看板上原 issue 显示成功，而真正完成工作的是那张返工 issue。

**当前为什么这样**：两类策略的分工不同——`close` 是收卡的闸门，`issue` 是把未完成项分流出去。没有 `close` 策略时，闸门不存在，于是按「无 close 默认通过」收口。

**代码依据**：
- 策略语义：`src/host/tools/gateway-schema.ts` 的 `type` 枚举说明（`issue` = 验收时新建 issue；`close` = 验收关闭任务）
- 真实判定由**验收会话的 agent** 完成（`AcceptanceRunner.run()` 起一个会话，读注入的策略后自己移卡）
- `src/host/exec/acceptance.ts` 的 `settleAcceptance()` 是写下来的规则，但注释明确标注 **Currently unwired**，运行时并不调用它

**为什么先不改**：改成任何形态都要先定「`issue` 策略该不该参与收卡判定」这个产品语义，属于设计变更而非缺陷修复。

**若后续要改，候选方向**：
- **B.** 派生出返工后，原卡标记 `blocked` 并注明「已派生返工」，而不是 `done`
- **C.** `issue` 策略也参与闸门：不通过就不许收卡，等返工完成后一并收口

---

## D-06 runtime issue 的权限受 `runtimeMaxPermission` 硬限

**日期** 2026-12-06 · **结论** 已实现

**背景**：`0.2.0-alpha.8` 之前有一道「申请权限超过实例沙箱上限就拒绝」的检查，比较对象是 `shell.sandboxMode`。那个比较选错了：DSH 文档里 `sandboxMode` 是执行器**默认**使用的模式（镜像 `sandboxPolicy.defaultMode`，默认值本身是 `read-only`），不是能力上限。用它比较会在默认安装上拒掉所有正常的 `workspace-write` 命令，所以 `4ace21a` 把它删了。

删掉之后，runtime 通道对 `danger-full-access` 就没有任何约束了——任何 runtime issue 只要写这个值，就会在目标实例上以完全访问权限执行，全程没有审批。回归测试 C3 因此从「被拒绝」变成「照常执行」。

**为什么不能靠审批解决**：runtime 是一条命令跑完就结束、**没有会话**，也就没有 `ask_user_question` 通道。它只能在「建单时申请多少权限、就跑多少」之间选，不存在执行中途提权。普通任务能提权，是因为它有会话可以问人。

**结论**：加一道显式的、由实例管理者控制的硬边界。

- 设置项 `runtimeMaxPermission`，默认 `workspace-write`（`src/shared/wire.ts` 的 `DEFAULT_SETTINGS`、`src/host/ledger/settings.ts` 的 `factorySettings()`）
- 检查在**执行端**做（`src/host/pipeline/runtime-command.ts` 的 `createShellRuntimeExecutor`），拿 issue 申请的权限和这道上限比宽严次序
- 超出就抛 `RuntimeCommandRefusedError`，命令**不执行**；issue 本地记 `abandoned`、远端同步为 `failed`（与运行时拒绝的既有路径一致）
- 拒绝文案给出两条出路：改派普通任务（可走审批），或由实例管理者调高 `runtimeMaxPermission`
- 上限是**每次命令读取**的，改设置不需要重启

**代价**：把 `runtimeMaxPermission` 留在默认值之后，原先能在 runtime 里跑的高权限命令会开始失败。需要长期高权限运维的实例，得显式调高这一项。

**代码依据**：
- 设置与默认值：`src/shared/wire.ts`、`src/host/model.ts`（`DEFAULT_RUNTIME_MAX_PERMISSION`）、`src/host/ledger/settings.ts`、`src/host/ledger/settings-yaml.ts`
- 校验与拒绝：`src/host/pipeline/runtime-command.ts`（`PERMISSION_RANK`、`createShellRuntimeExecutor`）
- 接线：`src/index.ts` 的 `shellExecutor(runtimeShell, () => settings.get().runtimeMaxPermission)`
