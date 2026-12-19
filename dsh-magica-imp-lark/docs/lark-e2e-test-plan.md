# Lark 实机全场景测试手册（可复用）

> 目标：在不要求用户在飞书里手动点击的前提下，用**真实 Lark SDK WebSocket 客户端**跑完整的“Lark → imp → castboard → 助手会话 → imp_response → Lark”链路，并验证重启、压缩重注入、卡片选择/编辑、子 issue 与权限/提问转发。
> 记录方式：测试期间持续写本目录外的测试记录（例如 `D:\project-code\test\deepseek-harness\.tmp\lark-e2e-<日期>.md`），每个场景记录证据、时间、结果。

## 1. 方案结论

- **不改 Lark 生产逻辑**。插件新增可选配置 `wsDomain`：只重定向 WS/事件网关的 domain；REST 和出向仍使用原来的 `domain`（`feishu` / `lark`）。
- 测试时在 profile patch 中把 `dsh-magica-imp-lark.config.wsDomain` 指向本机 mock（默认 `http://127.0.0.1:3999`），并关闭测试期间的自动历史回补 `historyBackfill: false`。
- 本地 mock 实现真实 SDK 所需的协议：
  - `POST /callback/ws/endpoint` 端点发现；
  - RFC6455 WebSocket 握手；
  - `pbbp2` protobuf Frame/Header（control/data 帧）；
  - `im.message.receive_v1`、`card.action.trigger`、群成员事件；
  - 接收 SDK 回传的 ACK，并在 `/state` 中记录。
- **不需要 `DSH_LARK_DEV_INJECT`**；入站和卡片回调都通过 mock WS 注入，走真实 SDK 的 WSClient 和 `normalizeMessage`。
- 兼容性取舍：mock 不启动真实 Lark 服务；**Lark 出向（机器人回复、卡片、附件）仍调用真实 OpenAPI**。因此测试期间选中助手所在的真实会话会收到测试回复，这是预期行为；测试结束后恢复 profile 配置。

## 2. 前置条件与测试对象

- Windows，DSH web 运行在 `http://127.0.0.1:3080`。
- 建议默认测试对象：**测1**
  - Lark appId：`cli_ab9ba6dc223a1bf4`
  - impAppId：`a9902df9-afc1-49ae-ba74-5a5cd655ed54`
  - p2p chatId：`oc_1fef22db5c0023df6a512af3c436ae5b`
  - 助手库：`C:\Users\snowYuki\.dsh\storages\imp\partner\a9902df9-afc1-49ae-ba74-5a5cd655ed54`
  - 当前 owner：`snowMiku (ou_6986872c5cd75fc5378254ce89c1dfdc)`；bot open_id：`ou_90e6aff6765caa1f64c69735f3217f71`
  - 该助手有非空的 `persona/character.md`，适合验证 `<character>` 内容和换行结构。
- 注意：`测1` 是独立租户应用；不要用其他租户的 app 去调用它的 chat。测试只操作这个助手及它的 p2p 会话。
- 配置文件：
  - profile 覆盖层：`C:\Users\snowYuki\.dsh\profiles\web\cordis.patch.yml`
  - Lark 应用凭据：`C:\Users\snowYuki\.dsh\storages\lark\lark-apps.json`（secret 加密，勿打印）
  - 会话绑定：`C:\Users\snowYuki\.dsh\storages\lark\lark-sessions.json`
  - DSH 会话目录：`C:\Users\snowYuki\.dsh\sessions\--C-Users-snowYuki-.dsh-storages-imp-partner-a9902df9-afc1-49ae-ba74-5a5cd655ed54--\`
  - 插件日志：`C:\Users\snowYuki\.dsh\logs\dsh-magica-imp-lark\log-<周>.ndjson`
  - 宿主日志：`C:\Users\snowYuki\.dsh\logs\dsh-magica-castboard\log-<周>.ndjson`
- 浏览器 token：
  - PWA 配置在 `C:\Users\snowYuki\AppData\Local\dsh-magica-pwa\config\token.json`，`tokenEnc` 为当前用户 DPAPI 加密（hex）。
  - 测试用脚本可解密并构造 `http://127.0.0.1:3080/?token=<token>`（`tools/e2e/pwa-url.ps1`）；**不要把 token 写进日志/提交**。
  - 已实测：token 可解密，`GET /?token=...` 返回 303 并设置会话 cookie；Playwright 直接打开该 URL 即可。

## 3. 测试前准备（用户只做一次重启）

1. 备份并修改 profile 覆盖层（本次测试已完成；原文件备份在 `D:\project-code\test\deepseek-harness\.tmp\cordis.patch.yml.before-lark-e2e`），增加：

```yaml
  - id: dsh-magica-imp-lark
    name: "@meiyukichan/dsh-magica-imp-lark"
    config:
      label: lark
      wsDomain: "http://127.0.0.1:3999"
      historyBackfill: false
```

   `historyBackfill: false` 避免 mock WS 启动时通过真实 API 回补旧消息；出向/REST 仍走真实 Lark。

2. 启动本地 mock（可后台运行，测试期间保持）：

```powershell
node dsh-magica-imp-lark\tools\e2e\mock-lark-ws.mjs --port 3999
```

3. 重启 DSH web（3080）。重启后验证：

```powershell
Invoke-RestMethod http://127.0.0.1:3999/state
```

`clients` 应包含 `cli_ab9ba6dc223a1bf4`（以及 profile 中其他已配置 Lark app）。如果为空，等待几秒或查看插件的 `lark-connect-failed` / `lark-sdk` 日志。

4. 关闭测试结束后恢复：

- 停止测试用 mock；
- 还原 `cordis.patch.yml`（删除或恢复本节新增的 `dsh-magica-imp-lark` 覆盖）；
- 重启 DSH web，使真实 Lark WS 恢复；
- 注意：不要把 `wsDomain`/`historyBackfill` 留在生产 profile 中。

## 4. 证据与自动化入口

### 4.1 注入一条入站事件（真实 WS）

```powershell
$body = @{
  appId = 'cli_ab9ba6dc223a1bf4'
  eventType = 'im.message.receive_v1'
  event = @{
    message = @{
      message_id = "test-$(Get-Date -Format 'HHmmssfff')"
      chat_id = 'oc_1fef22db5c0023df6a512af3c436ae5b'
      chat_type = 'p2p'
      message_type = 'text'
      content = (@{ text = '你好，测试文本' } | ConvertTo-Json -Compress)
      create_time = [string]([DateTimeOffset]::Now.ToUnixTimeMilliseconds())
    }
    sender = @{
      sender_id = @{ union_id = 'ou_6986872c5cd75fc5378254ce89c1dfdc'; open_id = 'ou_6986872c5cd75fc5378254ce89c1dfdc' }
      sender_type = 'user'
    }
  }
} | ConvertTo-Json -Depth 10
Invoke-RestMethod -Method Post -Uri http://127.0.0.1:3999/inject -ContentType 'application/json' -Body $body
```

- `sender.sender_id.union_id` 使用该助手当前 owner 的真实 id（见 impApp 的 `accountOwner`，当前为 `ou_6986872c5cd75fc5378254ce89c1dfdc`），否则可能触发 owner 规则差异；测试前确认 `C:\Users\snowYuki\.dsh\storages\imp\imp-apps.json` 中 `测1` 的 owner。
- 每个事件使用唯一 `message_id`；重复 ID 用于测试去重。
- 消息类型矩阵见 §5.2。

### 4.2 模拟卡片点击 / 选择 / 编辑

向 mock 注入一个 `card.action.trigger` 事件。助手发问（或审批）后，从插件日志抓最新的 `lark-interaction-sent`：

```powershell
Get-Content 'C:\Users\snowYuki\.dsh\logs\dsh-magica-imp-lark\log-2026-12-14.ndjson' -Tail 100 |
  Select-String 'lark-interaction-sent'
```

日志 detail 形如 `<interactionId> <chatId>`。然后注入：

```json
{
  "appId": "cli_ab9ba6dc223a1bf4",
  "eventType": "card.action.trigger",
  "event": {
    "operator": { "open_id": "ou_test" },
    "context": { "open_message_id": "om_test", "open_chat_id": "oc_1fef22db5c0023df6a512af3c436ae5b" },
    "action": {
      "value": {
        "action": "imp_pick",
        "interaction_id": "<interactionId>",
        "choice": "选项值"
      },
      "form_value": {}
    }
  }
}
```

- 单选：按钮 `action=imp_pick`、`choice=<选项>`。
- 多选：`form_value` 传 `chk_<index>: true`，并带 `submit: true`（见 `src/lark/cards.ts`）。
- 自定义：`form_value.custom` 写自定义文本，单选/多选表单提交都走同一 callback。
- 审批类卡片在助手会话中不应出现：助手主会话是 `read-only`，其提权会被 imp 自动拒绝；需要验证的是**子 issue**的审批/提问转发（见 §5.5）。

### 4.3 校验 WS 返回 / ACK

```powershell
Invoke-RestMethod http://127.0.0.1:3999/state
```

每个入站事件应出现一条 ACK，`code=200`；`messageId` 与注入对应。若没有 ACK 或插件未入库，按以下顺序查：
1. mock `/state` 是否有目标 app 连接；
2. 插件日志是否有 `lark-event-raw` / `message-ingested` / `lark-sdk`；
3. 事件 envelope 是否符合 SDK 的 v2 格式（`schema/header/event`，header 必须有 `event_type`）。

### 4.4 出向与真实会话

- 助手回复通过真实 Lark API 发到 chat；用飞书消息历史接口或浏览器观察：
  - 机器人应只通过 `imp_response` 发送消息；助手普通文本不应到达用户；
  - 长文本按 4000 字分片；
  - 附件/图片通过 `imp_response` 的附件路径发送；
  - 群里 `@` 前缀只在第一片出现。
- 需要读取历史时，使用 `lark-apps.json` 中目标 app 的凭据交换 tenant token，再调用 `GET /open-apis/im/v1/messages?container_id_type=chat&container_id=<chatId>`（只读；不要打印 token/secret）。

### 4.5 检查三条上下文注入

当前要验证的三条命名上下文（order 120/130/140）：

| 名称 | 内容要点 |
|---|---|
| `imp-lark-persona` | `<imp_lark_persona source="template:lark-assistant">`；`<assistant .../>`；`<owner-rule>`；`<persona>`；`<character>`（**开标签后换行、正文、闭标签前换行**）；`<discipline>`；`<libraries>`；不得出现 `truncated`，除非确实超预算 |
| `imp-lark-protocol` | `<imp_lark_protocol reply_tool="imp_response" track_id="<当前 track>" label="lark">`；`<incoming>`、`<conclusion>`、`<issues>`、`<permission>`、`<dispatch>`、`<relay>`、`<safety>`；track/main issue 与当前会话一致 |
| `imp-lark-context-dm` 或 `imp-lark-context-group` | DM：`<imp_lark_context_dm><lark_direct_message chat_id="..." user="...">...`；群：`<imp_lark_context_group><lark_group chat_id="..." name="...">...` 子节点完整（context/frequency/addressed/not_addressed/urgent/noise/peers） |

会话存储中，每条为 `user/message`：

```jsonc
{
  "type": "user/message",
  "seq": 28,
  "data": {
    "role": "user",
    "content": [{ "type": "text", "text": "<imp_lark_persona ...>...</imp_lark_persona>" }],
    "source": {
      "kind": "imp-lark-persona",
      "form": "snapshot",
      "sections": [{ "name": "imp-lark-persona", "text": "..." }]
    }
  }
}
```

校验命令（`tools/e2e/session-contexts.mjs` 为通用解码器，见 §4.6）：

```powershell
node dsh-magica-imp-lark\tools\e2e\session-contexts.mjs `
  --app a9902df9-afc1-49ae-ba74-5a5cd655ed54
```

重点断言：
- 三条 `source.kind` 顺序为 `imp-lark-persona` → `imp-lark-protocol` → `imp-lark-context-dm`（群聊为 `-group`）；
- `form` 为 `snapshot`；
- persona 中 `<character>` 的正文与 `persona/character.md` 对应（不含评论/骨架），且开闭标签各占一行；
- 协议中 track 与 `lark-sessions.json` 当前 track 一致，main issue 与 `imp-tracks.json` / issues 一致；
- 内容中不出现未转义的 `<`/`&`（文本节点应按 XML 转义，根标签/属性除外）；
- 同一会话普通轮次不应重复注入；可用 `source.kind` 计数与 `imp-context-present` 日志确认。

### 4.6 会话 JSONL 解码器

`session.v4.jsonl.zstd` 是**多个独立 zstd 帧**拼接，不能只用一次 `zstdDecompressSync`。`tools/e2e/session-contexts.mjs` 按 DSH 的帧头规则逐帧解压，再解析 JSONL，输出最近会话的 `imp-*` context 事件（seq、kind、form、text 长度/摘要）并可选做结构断言。

### 4.7 Playwright 与 PWA token

- 用 PWA token 打开 3080，加载后是已认证页面；
- 可用于：
  - 验证助手会话出现在侧栏、打开后能看到对话与“上下文注入”行；
  - 在会话输入框发送 `/compact`（DSH `command-compact` 注册的 human command）触发压缩；
  - 截图 `research/e2e/<场景>.png`；
  - 通过页面 `fetch('/lark-api/state')` 检查连接状态（不要直接读取浏览器 cookie/日志中的 token）。
- token 获取脚本/命令应在本地完成，结果只放入变量，不落到测试记录里。

## 5. 场景矩阵与验收标准

> 每个场景都记录：时间、注入的 `message_id`/interactionId、mock `/state` ACK、插件日志、会话 seq、UI 截图（如适用）、真实聊天中的出向消息、结论。

### 5.1 启动与连接（S）

| ID | 动作 | 验收 |
|---|---|---|
| S1 | 重启 3080，查看 mock `/state` | 目标 app 出现在 `clients`；日志有 `lark-ws-ready`（或连接成功）；无 `lark-connect-failed` |
| S2 | 查看 `/lark-api/state` | 目标助手的 `connected=true`；label/impAppId 对应正确 |
| S3 | 查看 `lark-sessions.json` / `imp-tracks.json` | 目标 chat 绑定稳定；无意外新 track；当前 main issue 正确 |
| S4 | 检查 `historyBackfill=false` | 启动后没有真实历史回补日志；mock 连接后也不会自动触发 `lark-backfilled` |

### 5.2 入站消息类型（M）

| ID | 注入（mock WS） | 验收 |
|---|---|---|
| M1 | text：`{text:"..."}` | `normalizeMessage` 后文本一致；imp 评论/主 issue 正确；真实助手有 `imp_response` 回复；ACK 200 |
| M2 | text 含 `@_user_1` / mentions | 文本中 `@` 还原为名字；不丢失 `mentions` 信息 |
| M3 | post 富文本：title + 多行 text + link + 行内 img | 正文按顺序拼为标题/行/`文本(url)`；图片作为附件（需要真实 key/message） |
| M4 | image：`message_type=image` + image_key | 图片下载到 `$DSH_HOME/storages/lark/attachments/<chatId>/<fileKey>/...`；附件 kind=image 进入 issue 评论 |
| M5 | file：`message_type=file` + file_key/file_name | 文件落盘且文件名清洗；kind=file；大小/内容核对 |
| M6 | audio：`message_type=audio` + file_key + duration | 文本 `[语音 N 秒]`；附件名 `voice.opus`；kind=file |
| M7 | media：`message_type=media` + file_key/image_key/duration/file_name | 文本 `[视频 N 秒]`；视频 + 封面图两个附件；kind 分别为 file/image |
| M8 | 未知/忽略类型（sticker/todo/vote/location） | 不崩溃；按当前设计忽略；日志无异常 |
| M9 | 重复 `message_id` 注入两次 | 第二次 `duplicate=true`（或按去重语义跳过）；不重复创建会话/评论 |
| M10 | 延迟事件（`create_time` 很旧） | 日志 `lark-message-delayed`；不当作“刚刚发生”导致时间线错乱；必要时尝试回补（测试配置 `historyBackfill=false` 时只验证标记） |
| M11 | 群聊消息（`chat_type=group`，`@`/不 `@`） | 正确进入 group context；仅 @ 时回复；不 @ 时不抢答；群名/track 标签正确 |
| M12 | 群成员 bot added/deleted 事件 | 触发 join history 200 条一次/移除后 retire 绑定；**不关闭 app 级 WS**；后续其他 chat 正常 |

> 附件类 M4-M7 需要真实的 `message_id`/resource key；可用目标 bot 的真实上传/发送接口先造一条自己的 fixture 消息，或从历史消息中取现成 key。若使用假 key，预期应看到 `attachment-failed`（此时不能算通过附件链路）。

### 5.3 出向（O）

| ID | 动作 | 验收 |
|---|---|---|
| O1 | 触发助手回复（文本） | 通过真实 Lark 发送；聊天历史出现回复；普通文本不发送 |
| O2 | 超长回复（>4000 字） | 按段落分片；顺序正确；不多发 |
| O3 | 回复带图片/文件 | 真实上传并发送；文件字节/名称正确 |
| O4 | 群聊回复带 `at` | 只有第一片带 `<at ...>`；DM 忽略 `at` |
| O5 | 失败出向（错误 chat/权限） | imp 返回失败并记录，不伪造成功 |

### 5.4 三条上下文注入、重启与压缩（C）

| ID | 动作 | 验收 |
|---|---|---|
| C1 | 新会话首条消息 | 注入 3 条 context，顺序/名称/结构/内容正确（§4.5） |
| C2 | 同一会话再发普通消息 | 不重复注入 3 条 context；日志 `imp-context-present`；会话 seq 不增加 context 行 |
| C3 | 重启 3080（mock 仍在）后继续会话 | 3 条 context 重新出现（`imp-context-restored`）；track/issue/session 绑定未变；不重复投递用户消息 |
| C4 | Playwright 发送 `/compact`（或等价压缩入口） | 会话出现 `compaction/end`；随后 3 条 context 以**新 seq**重新出现，日志 `imp-context-reinjected`；压缩后普通轮次不再重复 |
| C5 | 压缩前先让助手 `imp_response` 一个 `remember:true` 回复 | 压缩重注入时多一条 `imp-lark-context-remembered`，内容为该窗口；下一次压缩不含旧窗口（按 `remember` 设计） |
| C6 | 会话从侧栏打开/恢复（无新用户消息） | 恢复时 `imp-context-restored`；三条 context 在当轮可用；不依赖 system prompt section |
| C7 | 重启后再压缩 | 仍能重注入；无重复、无丢条；新 seq 递增 |

### 5.5 卡片选择/编辑、子 issue、权限与提问（Q / I）

| ID | 动作 | 验收 |
|---|---|---|
| Q1 | 助手发单选问题；mock 注入 `card.action.trigger` 选择 | 选择成功；`interaction` 关闭；助手收到答案；**不创建子 issue** |
| Q2 | 助手发多选问题；注入 `chk_*` + submit | 多选答案逐项正确；不创建子 issue |
| Q3 | 助手发自定义输入；“编辑”自定义文本提交 | 自定义文本原样到达；不创建子 issue |
| Q4 | 重复点击/重复提交 | 第二次不再生效（stale/已关闭）；助手不重复执行 |
| Q5 | 主助手要求写文件/执行命令 | 主会话保持只读，不直接写；通过 `castboard_issue create` 派子 issue；主 issue 记录子 issue id；子 issue 有独立 session/task |
| Q6 | 子 issue 向主助手提问 | 主助手收到子 issue 的提问（relay）；在子 issue 上回答；用户侧不被无谓打扰；子 issue 继续完成 |
| Q7 | 子 issue 无法决定，主助手调用 `ask_user_question` | 用户收到 Lark 问题卡片；mock 注入卡片回答后主助手拿到答案并转发/继续；不丢问题 |
| Q8 | 子 issue 请求权限/提权 | 请求被 relay 给主助手；主助手按协议决定（允许/拒绝）；如无法决定走 Q7 用户卡片；不静默执行危险操作 |
| Q9 | 主助手自身请求提权 | 因主会话 read-only 自动拒绝（`escalation-denied`），不推用户卡片；主助手改用子 issue |
| Q10 | 子 issue 结论 | 主助手收到结论并通过 `imp_response` 转述给用户；用户不在 issue 评论里直接收到回复（按设计） |
| Q11 | 子 issue 权限（只读/写/危险） | 子 issue 的权限按创建时给出；助手不能越权；提权走 Q8 |

> Q1-Q4 直接验证“选择/编辑操作不会创建子 issue”；Q5-Q11 验证“只有需要动手才派子 issue，且子 issue 的提问/权限能被主助手处理，处理不了时用 ask 工具问用户”。

### 5.6 群聊与生命周期（G）

| ID | 动作 | 验收 |
|---|---|---|
| G1 | 目标 bot 被拉入一个已有历史的群（mock 注入 bot.added + 后续消息） | 拉取最新 20 条；只在首条新消息上附一次 `<lark_history>`；不是 20 条 prompt |
| G2 | 目标 bot 被移出群（mock 注入 bot.deleted） | 清理 pending history/缓存；retire 该 chat 绑定；**app 级 WS 不断**，该 bot 的其他 chat 仍可收发 |
| G3 | 移除后重新加入 | 新绑定；历史按新一次加入重新取，不混用旧 pending |
| G4 | 多 bot 同群互相可见 | 不把自己消息回环；其他 bot 发言被接收（若权限具备） |

## 6. 建议执行顺序

1. 准备 profile + mock，重启；S1-S4。
2. C1 初始注入；核对 persona/protocol/dm 三条内容（先不压缩）。
3. C2 普通轮次不重复；C3 重启恢复；C4-C7 压缩与重启后压缩。
4. M1-M12（先文本/卡片，再文件/图片；音频/视频最后）。
5. O1-O5；Q1-Q4 卡片回传；Q5-Q11 子 issue 链路。
6. G1-G4（群聊事件）；最后清理并恢复 profile/真实 WS。
7. 每完成一组立即把结果写入测试记录，避免只留最后汇总。

## 7. 测试记录模板

```markdown
### <ID> <名称>
- 时间：
- 操作/注入：appId/chatId/messageId/eventType 或 interactionId
- 期望：
- 实际：
- 证据：
  - mock ACK：code / messageId
  - 插件日志：event + 关键 detail
  - 会话：sessionId / seq / source.kind / 文本摘要或校验结果
  - 真实聊天：message_id / 文本/附件
  - UI：截图路径
- 结论：通过 / 失败 / 未能验证；问题记录
```

## 8. 已知限制与待确认

- mock WS 不验证 Lark 服务端的鉴权/租户校验；真实生产仍由 `domain` + 真实 WS 承担。`wsDomain` 只用于本地测试。
- 附件下载需要真实的 message_id/resource key；没有真实 key 时只能验证文本/附件失败路径，不能算 M4-M7 通过。
- 出向测试会真实发送到选中助手的 chat（`测1`），测试会话可能被用户看到；这是无用户参与的代价。
- 测试结束后必须恢复 profile，避免把生产流量继续指向 localhost。
- 测试期间关闭 `historyBackfill` 是为了避免真实历史回补干扰；如需验证回补，单独安排一次真实/模拟事件并恢复该配置。
