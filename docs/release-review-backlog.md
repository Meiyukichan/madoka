# 预发布评审：剩余事项

八份只读评审报告的结论已按「发布阻塞 / 正确性 / 质量」分类处理。本文件只记录**尚未处理**的部分，供后续排期；已修的部分见 `git log`（`4ace21a` 及其后的提交）。

---

## 一、需要产品决策（不是缺陷）

| 项 | 说明 | 现状 |
|---|---|---|
| `issue` 型验收策略不通过时原 issue 仍 `success` | 见 `dsh-magica-castboard/docs/decisions.md` 的 D-05。要改得先定「`issue` 策略该不该参与收卡判定」 | 保持现状，待决策 |
| imp-lark 群聊上下文超出 imp 的节点预算 | 群聊上下文渲染后约 889 字，而 imp 对单个上下文节点的预算是 800 字：**超预算的节点会被整条丢弃且不记日志**，也就是说群会话实际收不到 `<lark_group>` 这一段。文案是精心设计的，不宜压缩；要解决应该调 imp 的预算或让它记日志，由 owner 决定 | 文案保持原样，待决策 |
| spellbook 的 `lib/agent.js` 与 `./directory-browser` | AGENTS.md 一.1 要求 `lib/` 只有 `index.js` / `client.js`，而 spellbook 有第三个 JS，`./directory-browser` 还直接导出未编译的 `.tsx`。两个 README 都写成有意设计 | 保持现状，需决定「改文档」还是「改产物」 |
| imp-lark 的飞书 WebSocket | AGENTS.md 二.5 禁止插件自建长连接，这条通道是**明确允许的例外**（飞书 SDK 只能长连接） | 无需处理，记录以免后续被重复上报 |
| 跨账号 runtime 的放行判定 | 由任务创建侧保证「对方是本人 manage 下的实例」并给出 `ip:port` 才能下发，runtime worker 不需要再判一次 | 保持现状（`allowCrossAccount` 仍按环境变量为 OFF 才禁用） |
| 前端约定整改 | castboard、imp-lark、teamwork 三个包的 client 半侧有相当一部分没用 `ui-primitives`、没走 CSS Modules、部分可见文案未 i18n、跨插件用模块级全局而非 service/slot | 改动量大，未处理 |
| imp-lark 的前端未纳入类型检查 | `tsconfig.json` 的 `exclude` 排除了 `src/client`，`react` 也不在 devDependencies | 未处理 |

---

## 二、代码质量：死代码（无生产调用）

删除这些不影响运行行为，但需要连带确认测试与类型，故留给后续集中处理。

### dsh-magica-castboard

- `host/tools/shared.ts`：`ParamSpec`、`renderJson`、`renderTaskList`、`renderTaskDetail`、`withHumanRender`、`tool`、`str`、`optStr`、`enumArg`、`boolArg`、`taskIdArg`、`draftTask`（`renderHuman` 仅一个测试在用）。
- `host/tools/task-tools.ts`：五个未经网关暴露、也未注册的工具 `castboard_create`、`castboard_update`、`castboard_comment_add`、`castboard_comments`、`castboard_delete`，以及随之无用的 `ExecutionFace`、`releaseSessions`。
- `host/exec/acceptance.ts` 的 `settleAcceptance`：注释已标明 **Currently unwired**，仅测试调用。保留它是因为它把结算规则写成了可执行的文字；若要删，请先把规则搬进文档。
- `host/pipeline/thread.ts` 的 `coverage` / `coveredUntil` / `markCovered`：与 `ExecutionService.commentsSeededUntil` 是两套「已覆盖水位」，前者已死。
- `host/exec/engine.ts` 的 `SessionsFace.startDetached`、`SessionHandle.pushNamedContext`、`SessionHandle.steer`、`TurnSettlementLike.externallyDisposed`。
- `host/pipeline/attachments.ts` 的 `listForTask`；`host/pipeline/uplink.ts` 的 `ScheduledBatch`。
- `host/ledger/task-store.ts` 的 `archivedBacklog` / `archivedBacklogRecords` / `dropArchivedDetails` / `flushIndex`。注意：`status: 'backlog'` 的历史记录因此永远不进台账，也没有迁移路径。
- `host/rules.ts` 的 `cronSegment` / `cronCanFire` / `CRON_SEGMENTS` / `CRON_CYCLE_DAYS`（约 80 行）、`strOr` / `numOr`、`autoRouteEnabled`。
- `host/imp/**` 里合并后遗留的：`interactions/client.ts` 整个文件、`interactions/service-client.ts` 的 `createPreferringInteractionClient`、`assembly.ts` 的 `castboardClientOf` / `defaultInteractionBase` / `CASTBOARD_BASE_PATH` / `taskContextsOf` / `sessionIds`、`tools/imp-response-register.ts` 整个文件、`imp/session-map.ts`（仅测试用）。
- `host/imp/config.ts` 的 `interactionBaseUrl` / `DSH_IMP_INTERACTION_BASE` / `maxAttachmentBytes`：均无人消费（附件大小上限因此实际未执行）。

### dsh-magica-imp-lark

- `lark/client.ts` 的 `chatOwner`、`appOwner`。
- `lark/cards.ts` 的两段 `allowCustom` 分支、`imp/interactions.ts` 的审批分支与 `choices`。
- `config.ts` 的 `eventPath` 与两个附件上限配置（README 的配置示例里也还列着它们）。
- `store/sessions.ts` 的 `bindIssue` / `retire`。
- `service.ts` 的 `dispose()` 是空函数。

### dsh-magica-agent-dsh

- `interactions/route.ts`（293 行）、`interactions/index.ts`、`sessions/index.ts`：`/magica/interactions` 这套 HTTP 面从未挂载。
- 约 1000 行与 spellbook 逐字相同的文件（`core/logger.ts`、`core/router.ts`、`core/home.ts`、`shared/dsh.ts`、`shared/interaction.ts`、`sessions/ensure-workspace.ts`）。本包已依赖 spellbook，应改为复用。

### dsh-magica-teamwork

- `sdk/ops.ts` 的 `strictProtocol`（两个分支结果相同）。
- `db/migrate.ts` 的 `defaultMigrationsDir`、`migrateInMemory`、`inspectSchema`、`isAttached`、`affectedOf`、`existsResolved`、`toIsoLocal`、`safeFileName`。
- `server/db/smoke.ts` 放在 `src/` 里的开发脚本。
- 多处 `void x` 残句（`userOf`、`isLoopback`、`project`）。

---

## 三、代码质量：乱码

`09b5ef0` 引入的编码事故，父提交里这些文件还不存在，无法从历史恢复。

已修：`src/sdk/local-service.ts` 的失败文案、`src/client/components/index.tsx` 的四条缺省文案。

**未修（都在注释里，不影响运行）**：

| 文件 | 含乱码行数 |
|---|---|
| `src/sdk/local-service.ts` | 43 |
| `src/sdk/project-management.ts` | 28 |
| `src/client/components/index.tsx` | 17 |
| `src/client/model/columns.ts` | 13 |
| `src/client/pages/board.tsx` | 5 |

建议按语义重写这些注释，而不是逐字猜。

---

## 四、代码质量：重复实现

同一功能在一个范围内有十几到二十几份实现，收口会牵动大量调用点，建议单独一次重构：

- `errorText` / `explain`：castboard 的 `host` 里有 47 处。
- 「必填非空字符串」校验：`stringArg`、`requiredText`、`mustText`、`str` 四份。
- `fullJson` 三份 + `genericRender`。
- `sideOf` 两份；会话 id 提取三份且取值顺序不同。
- 串行队列五种写法（task-store queue、issue-store exclusive、link-store WriteGate、comment-store schedule、settings enqueue）。
- `isValidId` 两份加两个别名（这是路径安全边界，不该有两份正则）。
- `serviceOf` 三份（spellbook 两份、agent-dsh 一份）。
- `DSH_HOME` 解析在 teamwork 里有四处，口径还不一致（只有 `local-service.ts` 认 `DSH_HOME`，其余只认 `DSH_TEAMWORK_*`）。

---

## 五、尚未处理的正确性问题

这些在报告里被标为中等风险，或需要运行时确认，本轮未改：

| 位置 | 问题 |
|---|---|
| `imp/context/reinject.ts` | 会话的 agent 在同进程内重建后，重投会进到已失效的监听；`sessions` 表按 sessionId 记录且从不清理。修法：监听 `agent/disposed` 删条目，或比对 agent 的 `ctx` 身份。 |
| `imp/tracks/registry.ts` | 同一频道并发的两条消息可能各建一条 issue（`ensureIssue` 没有按 track 串行）。 |
| `imp/storage/lock.ts` | `withDirLockSync` 用 `Atomics.wait` 忙等，最长 5 秒阻塞事件循环；注释说反了。 |
| `imp/templates/registry.ts` | `get()` 每次读盘解析，而它在关系表重建、上下文渲染、入站消息等热路径上。 |
| `imp/gateway/teamwork.ts` | 入向附件用 `readFileSync` 整读，没有大小上限。 |
| `pipeline/sdk-face.ts` | `isoLocal` 用宿主本地时区写入，读取却按 `+08:00` 解析；非东八区宿主会读偏。 |
| `pipeline/uplink.ts` | 产物上传的幂等键只用本地绝对路径，没按 issue 区分，不同任务的同名产物会互相挡住。 |
| `pipeline/direct.ts` | 校验失败时先写评论再写云端，云端故障期间每 3 秒重复一条评论。 |
| `pipeline/deliver.ts` | 混合方向的批次只按最后一条定方向，另一方向的评论不投递也不记欠账。 |
| `http/router.ts` | 每个 GET 都 `reload()` 整文件读取并解析；建议按 mtime/size 比对或 `fs.watch` 失效。 |
| `agent-dsh/sessions/core.ts` | `agent/disposed` 监听注册在 agent 作用域上，宿主销毁时作用域先回收，`externallyDisposed` 恒为 false。 |
| `teamwork/sdk/endpoints.ts` | 带 CAS 的状态更新标了 `retry:true`，重放会得到假的 `status_conflict`（认领后无人执行）。 |
| `teamwork/sdk/local-service.ts` | 停机请求不带凭据（服务端必回 401），随后按 pid 文件直接 SIGTERM，未与 health 返回的 pid 核对。 |
| `teamwork/sdk/net.ts` | `proxy` 选项只用来选模式，没有传给 spellbook，显式代理被丢弃。 |
| `imp-lark/lark/ws.ts` | 没传 `onError`，也没读连接状态：连接死掉后设置页仍显示「已连接」，断线期间消息在自动重连后不会补收。 |
| `imp-lark/store/crypto.ts` | 密钥文件长度不对时会静默生成新钥覆盖，已加密的 secret 永久无法解密。 |

---

## 六、发布前的操作项（非代码）

1. **把内部依赖从 `link:` 改成真实版本范围**。现在四个包用的是 `link:../dsh-magica-*`：
   - `castboard` → agent-dsh、imp、spellbook、teamwork
   - `imp-lark` → imp、spellbook
   - `teamwork`、`agent-dsh` → spellbook

   `link:` 原样发布出去谁装不上；但**不能提前改成 `^0.2.0-alpha.8`**——那个版本还没上 npm，
   一改 `pnpm install` 就解析失败、构建也跑不动。正确顺序是：先发布 spellbook 与 imp，
   再把这四个包的依赖改成对应版本范围，重新构建后发布其余包。
2. 仓库本地分支领先远端 244 个提交且没有 tag；发布物对应的源码尚未推送。
3. `imp-lark/tools/` 下约 60 个一次性脚本已入库（不在 `files` 里，不会发布），其中一个写死了飞书 appId 与一个 `open_id`。
4. `imp-lark/.lark-app.json`、`.lark-app.v1.json` 是旧版明文凭据（已忽略、未跟踪）。建议删除并轮换对应 secret。
5. 根 `.gitignore` 的注释仍写「本仓只发布 dsh-magica-rune」，根 `README.md` 只列了 4 个包。
6. `teamwork/.build-fix.mjs` 是一次性补丁脚本，已入库；匹配条件已对不上当前构建脚本。
7. 根目录有四个未跟踪的空目录（`dsh-magica-agent-claude` 等）。
