# Lark 实机全场景测试记录 · 2026-12-19

- 测试对象：助手 `测1`
  - appId `cli_ab9ba6dc223a1bf4`
  - impAppId `a9902df9-afc1-49ae-ba74-5a5cd655ed54`
  - p2p chat `oc_1fef22db5c0023df6a512af3c436ae5b`
  - owner `snowMiku (ou_6986872c5cd75fc5378254ce89c1dfdc)`
- 测试方式：Lark 插件 `wsDomain` 指向本地 mock `http://127.0.0.1:3999`；真实 SDK WSClient 连接本地 mock；REST/出向仍为真实 Lark。
- DSH web：重启后 pid 26960（2026-12-19 11:05:50 创建）；3080。
- mock：重启后由 `tools/e2e/mock-lark-ws.mjs --port 3999` 重新启动（原后台任务随重启消失）。
- profile 覆盖：`wsDomain: http://127.0.0.1:3999`，`historyBackfill: false`；原文件备份在 `.tmp/cordis.patch.yml.before-lark-e2e`。
- 备注：`/lark-api/state` 的 `connected` 仅表示 runtime 持有 transport；以 mock `/state` 的 clients 及日志为准。
- 记录方式：边测边追加；证据保留在日志/会话/截图和本文件。

## 0. 重启后连通性预检

- mock `/state`：clients=1（`cli_ab9ba6dc223a1bf4`），acks=0；通过 `/lark-api/reconnect` 重连目标助手后确认。
- `/lark-api/state`：`测1` connected=true，sessions=1；其余助手也显示 connected（其 SDK 可能仍在退避/连接；后续只用目标助手）。
- 目标会话最新文件：`session-67444da1-cfd9-4cff-82c5-b08f4a3481ad`；已有 imp 上下文（旧会话含 66 条 `imp-*`，form 有 instructions/snapshot 历史形态），需以本轮新 seq 为准。

## 场景结果

### S1/M1 启动与文本消息（通过，含测试脚本备注）

- mock 重启后：
  - 首次检查 mock 不在（重启清掉后台任务）；重新启动 `tools/e2e/mock-lark-ws.mjs --port 3999`。
  - 通过 3080 `/lark-api/reconnect`（body `{appId:'cli_ab9ba6dc223a1bf4'}`）触发目标助手重连；mock `/state` clients=1。
  - 首条事件 ACK `messageId=mock-914d9815-5d40-4899-9e1f-7e93b9e002bd`、`code=200`。
- 第一条消息 `e2e-smoke-110640513`：插件日志 `message-ingested ok=true track=625836c5-a84e-4b32-98ed-b4c6f13cf587`；助手新会话 `session-f1f37924-fdfb-45d9-a37f-7ec587510d80`；`imp_response` 回复 `smoke-ok`，回执 chat `oc_1fef22db5c0023df6a512af3c436ae5b`。
  - 备注：这条中文是用 PowerShell 5 `Invoke-RestMethod` 发的，内容被编码成 `?`；不是产品问题。后续改用 `tools/e2e/inject-lark.mjs`（Node UTF-8），下一条中文消息 `E2E-CN...` 助手正确回复“收到”。
- 第二条消息 `e2e-1797649702110`：助手回复“收到”，`imp_response` 成功；会话仍为同一 session。

### C1/C2 初始上下文与普通轮次（通过）

- 新会话首轮（`form=instructions`，无 sections）：
  - seq=17 `imp-lark-persona` chars=3829，`character=multiline`；
  - seq=18 `imp-lark-protocol` chars=4895，track `625836c5-a84e-4b32-98ed-b4c6f13cf587`；
  - seq=19 `imp-lark-context-dm` chars=228，chat `oc_1fef22db5c0023df6a512af3c436ae5b`，user `ou_698...`。
  - 结构正确：persona 含 `<assistant .../>`、`<character>` 换行结构、protocol 含 `<imp_lark_protocol>`/incoming/dispatch 等；上下文内容来自当前助手。
- 第二条普通消息后未再新增 `imp-lark-*` 上下文（无重复注入）；同一会话 seq 递增，助手正常回复。
- 说明：首轮注入走 `StartSessionOptions.context`，`form=instructions`；压缩/恢复重注才会是 `form=snapshot`（带 sections），这已在手册中修正。

### Q1/Q2/Q4 卡片单选、多选、重复提交（通过）

- Q1：助手发单选 `drink`（咖啡/茶/果汁），interaction `482570c1-edb7-4914-bf41-dabaf6db81b1`；mock WS 注入 `card.action.trigger`（choice=茶），日志 `card-answered pick 482570c1... → answered`；助手收到 `selected:["茶"]` 并 `imp_response` 回复“茶”。
- Q2：助手发多选 `fruit`（苹果/香蕉/葡萄），interaction `fc7a6022-7df1-4fe3-9689-b40129e6329a`；注入 `form_value:{chk_0:true,chk_2:true}` + `submit:true`；助手收到 `selected:["苹果","葡萄"]` 并回复“苹果、葡萄”。
- Q4：重复注入 Q1 同一 interaction（choice=茶）；日志 `card-answered ... → not-found`，没有再次触发助手回复。
- 以上均未产生子任务/子 issue（会话工具调用只有 ask_user_question/imp_response）。

### Q3 自定义文本（发现真实缺陷，已修复待重启验证）

- 第一次尝试：有 A/B 选项的问题没有自定义输入框（当前卡片只在 `options.length === 0` 时提供 custom），强行注入 custom 被 DSH 当未知选项过滤；该次 `selected` 为空，助手按空答案重问。这是测试方式问题。
- 第二次按正确方式：无 options 的问题 interaction `96bb9503-b527-45b5-b66a-0c489fc4ddf6`；mock 注入 `form_value.custom="选项C"`。
  - 插件 `card-answered → answered`；
  - 但助手收到 `{"answers":[{"id":"pick","selected":[]}]}`，没有 custom。
- 根因：`dsh-magica-imp-lark/src/service.ts` 的 `answerOf` 把 `custom` 合并进了 `selected`；而 DSH 原生 `ask_user_question` 的答案是 `{selected, custom}` 两个字段（`native-source` 用 `answer` 参数写 `custom`）。自定义文本应传 `answer`，不应传 `selected`。
- 修复：`answerOf` 改为选项标签进 `selected`、自定义文本进 `answer`；新增 `service.test.ts` 回归断言：`form_value.custom="选项C"` → `interactions.answer` 收到 `{ answer: '选项C' }`。
- 验证：lark typecheck + 90/90 tests 通过，build 通过；提交 `8baa386`。
- 状态：**已修复，但当前运行的 dsh web 仍是旧 lib（重启前加载）**，需要下一次重启后再验证 Q3。

### 第二轮：重启加载 `8baa386` 后的验证（2026-12-19 11:23-11:31）

- Q3c 自定义输入（通过）：无 options 的问题 interaction `32c399a1-dee8-44a8-906f-99a18da2825f`；注入 `form_value.custom="选项C"` 后，助手收到 `{"answers":[{"id":"pick","selected":[],"custom":"选项C"}]}`，并 `imp_response` 回复“选项C”。确认 `8baa386` 修复生效。
- C3 重启上下文（通过，路径与首轮同类）：重启后新会话 `session-5d28d2df-1427-4728-954a-b5766763c79e`（主 issue `ce72efa7-f027-40a8-b701-f058e0cd48f9`，read-only），三条上下文 seq=17/18/19，`form=instructions`，内容与首轮一致（persona 3829 chars、protocol 4895 chars、dm 228 chars）。
- C4 `/compact`（通过）：通过 Playwright 打开 `测1 - 单聊`，输入 `/compact`；UI 显示 “Compacted 13 history items (~4384 tokens)”。压缩后当刻未立刻出现新上下文；**下一轮消息进入 step 时**出现 seq=48/49/50 三条 `form=snapshot`（带 sections）重注，和首轮内容一致，普通轮次无额外重复。
  - 说明：压缩后的重注发生在下一次 pre-step；这是当前 `deliver.ts` 的设计，验收应以“压缩后下一次进入 step”时三条重注为准。
- Q5/Q10 主助手派子 issue（通过）：
  - 主助手先通过 `ask_user_question` 问项目（正式项目/测试项目）和实例（192.168.3.7:3080/198.18.0.1:3080），回答“测试项目”“192.168.3.7:3080”后继续；两次卡片均经 mock WS 回答。
  - 创建子 issue `531c33fe-51f9-483c-8bca-36382b683a9c`，`permission=workspace-write`，子任务 session `session-c8119f15-e360-4806-ac8f-1df307a1e0b2`，写入 `D:\project-code\test\deepseek-harness\.tmp\lark-e2e-child.txt`（9 bytes，内容 `child-ok`）。
  - 子 issue 评论回传主助手；主助手将完成结论通过 `imp_response` 转述给用户；主 issue 保持 `read-only`。
- Q6 子 issue 向主助手提问（通过）：
  - 主助手创建子 issue `418a213b-da63-4eba-ab09-3a385760e56c`；子任务在写文件前通过 comment 提问“文件名用 q6.txt 还是 q6-alt.txt？”。
  - 主助手收到并回复 `q6.txt`；子任务写 `D:\project-code\test\deepseek-harness\.tmp\q6.txt`（6 bytes，`q6-ok`）；主助手收到结论并转述。评论投递日志：`deliver.pushed ... side=assignee session=session-1997c0ee...`。
- Q9 主助手自身提权（通过）：直接 `write` 被 `[sandbox: file access denied under read-only mode]` 拒绝；按测试要求重试 `sandbox_permissions=danger-full-access` 后，DSH 返回 `the user rejected escalating this operation to "danger-full-access"`，主助手停止并说明，没有向用户推审批卡片。
  - 该请求在 castboard 主 issue 中留下 `kind=approval, status=completed` 记录；未出现对应的 `lark-interaction-sent` 卡片。
- Q7/Q8 说明：
  - 已验证“主助手遇到多候选/需要用户决定时使用 ask_user_question 推送卡片并收到回答”（项目/实例）。
  - 已验证“子 issue 向主助手提问，主助手在子 issue 上回答”（Q6）。
  - 尚未强制构造“子 issue 无法决定 → 主助手再向用户 ask”和“子 issue 请求提权 → 主助手处理/转问用户”的完整链路；子 issue 本次以 `workspace-write` 正常完成，没有触发子 issue 提权请求。

### 第三轮：入站类型、真实附件、长消息与清理（2026-12-19 11:31-11:36）

- M2 提及（通过）：`@_user_1` 被还原为 `@snowMiku`（session comment `E2E-M2 @snowMiku 测试提及`）。
- M3 post 富文本（通过）：标题 + 两行 + 链接被解析为“E2E-M3 标题 / 第一行 链接(https://example.com) / 第二行”。
- M8 sticker（观察项，疑似不符合“忽略”预期）：日志 `message-ingested ok=true`，但 issue 生成空评论 `(无内容)`，助手回复“收到一条空消息（无内容）”。没有崩溃，但未按“未知类型忽略”处理；需产品确认是否应有过滤。
- M9 重复消息（通过）：同一 `message_id` 注入两次，插件日志两次 `message-ingested`；issue 只有一条评论，去重生效。
- M10 延迟消息（通过/按设计跳过）：`lark-message-delayed ... 1120s` 出现；因 `hasSeen` 的 replay window（时间早于最新消息 10 分钟以上）判为历史回放，未生成评论。这是当前去重策略的设计结果；注意日志仍打印 `message-ingested ok=true`，容易误读。
- M4 真实图片（通过）：用目标 app 上传并发送图片，再注入同消息 id 的入站图片事件；`attachments-received`，下载 70762B 到 `storages/lark/attachments/oc_1fef.../img_v3_.../...png`；issue 评论“发送了 1 个附件”，附件 state=ready。
- M5 真实文件（通过，需用消息实际 key）：Lark 发送文件消息时会把上传返回的 `file_key` 换成消息里实际使用的另一个 key；首次注入用上传 key 得到 `234003 File not in msg`，属于 fixture 错误。回读已发送消息内容后用实际 key 注入，文件 q6.txt 下载 6B，issue 评论附件 state=ready。
  - 辅助脚本 `tools/e2e/send-as-target.mjs` 已改为发送后回读消息内容，使用实际 key；并支持 `--inject` 自动注入入站事件。
- O2 长回复分片（通过）：要求助手 `imp_response` 发送 >4000 中文字符；真实聊天历史出现两个 app 文本消息，长度 3966 和 1298（总 5264，按分片发送）。
- 清理（当轮）：web profile 已还原为备份文件，SHA256 与 `D:\project-code\test\deepseek-harness\.tmp\cordis.patch.yml.before-lark-e2e` 完全一致；mock 已停止。随后再次进入测试时通过 profile 热加载恢复 mock；最终已在第四轮移除测试覆盖并热加载回真实 Lark WS。

### 第四轮：群聊、音视频、图片出向与子 issue 提权（2026-12-19 15:25-15:33）

- 热加载：重新加入 `wsDomain` 后 4 个 app 自动连接 mock（`lark-ws-ready`），无需重启 3080。
- G1 群聊（通过）：目标助手 `测1` 在群“神秘中转站”（`oc_4ee14572d9c10b87b1053e2e3009a4ba`）中。带 @ 的群消息入库后，新会话注入 `imp-lark-context-group`（群名/群上下文），助手通过 `imp_response` 真实回复 `group-ok`。
- G1b 不抢答（通过）：同一群不带 @ 的消息，助手选择 `imp_response silent:true`，未向群发送回复。
- G2 bot 移出群（通过）：注入 `im.chat.member.bot.deleted_v1` 后日志 `lark-bot-removed`，`lark-sessions` 中该群 `retired=true`；mock 的 4 个共享 WS 连接保持；后续再发群消息会自动重建绑定（新 track）并回复 `rejoin-ok`。
- 环境限制：另一个助手 `桑多涅` 的群“愚人众”虽然存在旧绑定，但 bot 实际不在群内（OpenAPI 返回 `230002 Bot/User can NOT be out of the chat`，`imp_response` 也 `delivery-failed`），无法用于有效群聊验证。目标助手 `测1` 的群“神秘中转站”可用。
- G1 入群历史 20 条（通过）：临时把 `historyBackfill` 设为 true 后注入 `im.chat.member.bot.added_v1`；日志 `lark-group-history-primed ...: 20`；随后新群消息附带 `<lark_history>`（20 条，最旧在前），日志 `group-history-attached`，助手回复 `history-ok`。测试后 profile 已恢复。
- M6 音频（通过）：上传 28915B 音频并注入，`voice.opus` 下载 28915B，issue 评论 `[语音]`、附件 state=ready。
- M7 视频（通过）：上传 788493B 视频并注入，`e2e-video.mp4` 788493B + 封面图 70762B，issue 评论 `[视频]`，两个附件 state=ready；`attachments-received: 2`。
  - 备注：Lark 回读的音频/视频消息 `duration` 为 0，所以文本只显示 `[语音]`/`[视频]` 而非“N 秒”；如需验证时长后缀，需要让 Lark 实际解析出 duration 的媒体文件。
- O3 图片出向（通过）：要求助手通过 `imp_response` 的 `attachments` 发送本地 ui-home.png；工具回执成功，真实聊天历史中出现 app 发出的 image 消息（image_key 存在）和文字消息。
- O4 群 @ 出向（通过）：群消息让助手在 `imp_response` 中传 `at`；真实群消息内容为 `@_user_1 group-at-ok`（Lark 渲染为 mention 前缀）。
- O5 失败出向（通过）：在 bot 实际不在群的“愚人众”群注入消息，助手 `imp_response` 返回 `Send failed: delivery-failed`，没有伪造成功。
- Q8 子 issue 提权（通过）：主助手创建 `permission=read-only` 子 issue `2e18918d-71da-4738-95dc-16b9142fcd14`，任务写 `D:\project-code\test\deepseek-harness\.tmp\lark-e2e-q8.txt`；子任务写入被 read-only 拒绝并发起 approval，主助手收到请求并以 `allowed-once` 批准（interaction `92183046-cbe0-40cf-a81f-1621a2cbc10e`、outcome answered）；子任务写成功，文件为 q8-ok（6B）；主助手读回确认并向用户回报。
- Q7（通过，第五轮补测）：主助手派子 issue `c0da8dd3-c020-430e-a4b8-40722ff6f1cb`，子任务先向主助手提问“文件内容用 alpha 还是 beta？”；主助手没有自行决定，而是用 `ask_user_question` 单选卡片转问用户（interaction `c8a4c0ca-fdc0-4a64-b026-ad5a4a2a8223`）；mock 注入选择 `alpha` 后，主助手把答案评论回子 issue，子任务写入 `lark-e2e-q7.txt`（`alpha`），主助手读回确认并回报用户。完整链路通过。
- 最终清理：web profile 已再次恢复，SHA256 与备份完全一致；mock 已停止；移除测试覆盖后热加载自动回到真实 Lark WS，日志出现真实历史回补，**不需要再重启**。

### 第五轮：带图 post（2026-12-19 15:39-15:40）

- M3 带图 post（通过）：目标 app 发送真实 post（`E2E-M3P 带图 post`，含文本行 + `img` + 文本行）并回读实际内容后注入；issue 评论正文为“E2E-M3P 带图 post / 第一行 带图富文本 / 第二行”，图片附件 `img_v3_0218h_f11d1788-2727-49b0-850c-7f549e3a0adg.png`（70762B）state=ready。
- 最终清理：web profile 再次恢复，SHA256 与备份一致；mock 已停止；热加载已回到真实 Lark WS（真实历史回补日志出现）。

### 观察项 / 建议后续

- M8 sticker 空评论与 M10 延迟跳过仍是观察项，产品可确认是否按预期过滤/标注。
- 如需长期自动化，建议把 `send-as-target.mjs` 的 `post` 模式与场景 fixture 加入后续回归脚本；目前手册和报告已覆盖全部已执行场景。
