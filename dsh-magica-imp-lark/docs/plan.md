# dsh-magica-imp-lark 实现计划（调研稿）

> 参考：`D:\project-code\llm\dsh-im`（现成飞书渠道实现，`src/channels/feishu/`，约 600KB）、
> `dsh-magica-imp`（本仓 SDK）、`dsh-magica-imp-lark/docs/note.md`（卡片交互调研）。
>
> 配套细读：**`docs/flows.md`** —— 建机器人 / 单聊 / 拉群 / 实时群消息 / 文件图片链接 / 问题选择卡片
> 六条链路的接口与 payload 细节（含卡片 JSON 2.0 实测结构）。
>
> 官方文档事实均来自 2026-12-02 用 Playwright 实抓，原文存于 `research/raw/`：
> - 长连接：https://open.larksuite.com/document/ukTMukTMukTM/uYDNxYjL2QTM24iN0EjN/event-subscription-configure-/use-websocket
> - 发送消息：https://open.larksuite.com/document/server-docs/im-v1/message/create
> - 回复消息：https://open.larksuite.com/document/server-docs/im-v1/message/reply
> - 接收消息事件：https://open.larksuite.com/document/server-docs/im-v1/message/events/receive
> - 获取消息资源：https://open.larksuite.com/document/server-docs/im-v1/message/get
> - 上传文件：https://open.larksuite.com/document/server-docs/im-v1/file/create
> - 上传图片：https://open.larksuite.com/document/server-docs/im-v1/image/create
> - 卡片回调：https://open.larksuite.com/document/uAjLw4CM/ukzMukzMukzM/feishu-cards/handle-card-callbacks
> - 卡片 JSON 2.0：https://open.larksuite.com/document/uAjLw4CM/ukzMukzMukzM/feishu-cards/card-json-v2-structure
> - Node SDK README（1.77.0）：https://www.npmjs.com/package/@larksuiteoapi/node-sdk

---

## 0. 一条硬约束（决定了整体架构）

本仓 AGENTS 明确规定：**禁止创建 SSE/WebSocket 长连接作为插件事件通道**——dsh 的长连接归 shell 所有，
插件自建会在路由卸载后留下无法回收的连接。

因此本插件**不走 `WSClient` 长连接**，改为：

> **入向：`ctx.webServer.register()` 挂 HTTP 回调路由，接收飞书事件与卡片回调。**
> **出向：普通 HTTPS 请求（`fetch` / SDK `Client`），无长连接。**

这与飞书文档的另一个事实正好一致：**长连接只支持事件订阅，不支持回调订阅**；而卡片
`card.action.trigger` 属于回调。走 Webhook 反而是唯一能同时拿到消息事件与卡片交互的方式。

代价：需要一个公网可达地址。由使用者用反向代理 / 隧道（cloudflared、frp、ngrok）把
`https://<域名>/plugins/dsh-magica-imp-lark/event` 转到本机 dsh web 端口；插件只负责校验与处理。

## 1. 目标与边界

被实现物是一个 **imp 接入插件**（`@meiyukichan/dsh-magica-imp-lark`）：注册模板、建应用、传消息、
收回调、转发附件。它不实现 imp 的库、蒸馏与 issue 逻辑。

非目标：多租户商店应用（只做企业自建）；飞书文档/日历/审批等其它域；卡片搭建器。

## 2. 平台接口清单（已核对）

| 用途 | 方法与路径 | 关键参数 |
|---|---|---|
| 获取凭证 | `POST /open-apis/auth/v3/tenant_access_token/internal` | `app_id`、`app_secret` → `tenant_access_token`、`expire`（秒） |
| 机器人信息 | `GET /open-apis/bot/v3/info` | 返回 `bot.open_id`、`app_name` |
| 群信息 | `GET /open-apis/im/v1/chats/:chat_id` | → `name`、`chat_mode`、`member_count` |
| 发消息 | `POST /open-apis/im/v1/messages?receive_id_type=chat_id` | `receive_id`、`msg_type`、`content`（JSON 字符串） |
| 回复消息 | `POST /open-apis/im/v1/messages/:message_id/reply` | `msg_type`、`content`；可带 `reply_in_thread` |
| 拉历史 | `GET /open-apis/im/v1/messages?container_id_type=chat&container_id=…` | 分页 `page_token` |
| 下载资源 | `GET /open-apis/im/v1/messages/:message_id/resources/:file_key?type=image\|file` | 返回二进制 |
| 上传图片 | `POST /open-apis/im/v1/images` | multipart：`image_type=message` + `image` → `image_key` |
| 上传文件 | `POST /open-apis/im/v1/files` | multipart：`file_type`、`file_name`、`file` → `file_key` |
| 更新卡片 | `PATCH /open-apis/im/v1/messages/:message_id` | `content`（整张卡片） |

`msg_type`：`text`、`post`、`image`、`file`、`audio`、`media`、`sticker`、`interactive`（卡片）等；
`content` 是**序列化后的 JSON 字符串**。

## 3. 入向：事件与回调

### 3.1 事件体（v2.0）

```jsonc
{
  "schema": "2.0",
  "header": {
    "event_id": "…",            // changes on redelivery; cannot be used as an idempotency key
    "event_type": "im.message.receive_v1",
    "create_time": "…",
    "token": "…",               // for verification
    "app_id": "cli_…",
    "tenant_key": "…"
  },
  "event": {
    "sender": { "sender_id": { "union_id": "…", "user_id": "…", "open_id": "ou_…" }, "sender_type": "user" },
    "message": {
      "message_id": "om_…",     // idempotency key: use message_id to dedupe; do not rely on event_id
      "root_id": "om_…", "parent_id": "om_…",
      "create_time": "…", "chat_id": "oc_…",
      "chat_type": "p2p | group",
      "message_type": "text | image | file | …",
      "content": "{\"text\":\"…\"}",
      "mentions": [ { "key": "@_user_1", "id": { "open_id": "ou_…" }, "name": "…" } ]
    }
  }
}
```

### 3.2 路由与校验

| 项 | 方案 |
|---|---|
| 路由 | `ctx.webServer.register({ kind: 'prefix', path: '/plugins/dsh-magica-imp-lark' })`，一个 handler 内分发 `/event` 与 `/card` |
| URL 校验 | 首次配置时飞书发 `{"type":"url_verification","challenge":"…"}`，**原样回 `{challenge}`** |
| 签名 | `X-Lark-Signature = SHA256(timestamp + nonce + encryptKey + body)`；`X-Lark-Request-Timestamp` 与 `X-Lark-Request-Nonce` 同时校验 |
| 加密 | 若开启 Encrypt Key：body 里 `{"encrypt":"…"}`，AES-256-CBC，key=SHA256(encryptKey)，前 16 字节为 IV |
| 幂等 | `header.event_id` 短缓存（10 分钟）防重推；业务幂等用 `message_id` |
| 时限 | 3 秒内必须返回 200（长连接/回调都一样），耗时任务抛给后台队列 |

### 3.3 卡片回调

- 回调类型 `card.action.trigger`；请求体含 `operator.open_id`、`action.value`、`action.form_value`、
  `action.option`（下拉）、`action.options`（多选，官方当前用**逗号分隔字符串**）。
- 3 秒内回 200；可在响应体 `data` 里返回更新后的卡片（官方推荐方式一）。
- 卡片按钮 `value` 放自定义 JSON：`{"action":"pick","choice":"A"}`。
- 去重键：`message_id + action + operator.open_id`，TTL 10 分钟（dsh-im 的做法，防双击与重推）。

## 4. 与 imp SDK 的映射

| imp 能力 | 飞书实现 |
|---|---|
| `templates.publish()` | 插件 `apply` 时发布；`label: 'lark'`，`templateId: 'lark-assistant'` |
| `apps.create()` | 页面填 `appId/appSecret` → 插件凭据存储（**不进模板**） |
| `tracks.createTrack()` | 首次收到 `chat_id` 时创建，本地维护 `chat_id ↔ trackId` |
| `messages.send()` | 事件 → 规范化 → `imp.send({ appId, trackId, author, text, attachments, msgId: message_id })` |
| `onResponse(label, deliver)` | `trackId → chat_id` 发 `im/v1/messages`；长文本切分，附件先上传 |
| 入向附件 | `image`/`file` → `GET /messages/:id/resources/:key` 下载到 `<DSH_HOME>/storages/imp-lark/downloads/<message_id>/` |
| 出向附件 | `imp_response` 给绝对路径 → 按扩展名选 `images` 或 `files` 上传 → 发 `image`/`file` |
| 交互卡片 | 问题/审批 → 卡片 JSON 2.0 → 发 `interactive`；`/card` 收回选择 → 交给 imp 的交互桥 |
| 去重 | 插件侧 `event_id` 10 分钟；业务侧 `message_id`；卡片 `message_id+action+operator` |
| 频道标签 | 群聊取 `chat.name`，单聊取 `sender` 的 `open_id` 后 6 位 |

## 5. 包结构（建议）

```
dsh-magica-imp-lark/
├── package.json          # host-only; dsh.bundle.patch
├── cordis.patch.yml
├── src/
│   ├── index.ts          # name / inject(['webServer']) / apply / Config
│   ├── config.ts         # appId / appSecret(secret) / domain / label / path
│   ├── sdk/client.ts     # tenant token cache, Client, error retry
│   ├── sdk/events.ts     # decrypt, verify signature, url_verification, dispatch
│   ├── sdk/normalize.ts  # event → ImpInbound, attachment descriptions, @ handling
│   ├── sdk/outbound.ts   # text/attachment/card sending, long-text splitting
│   ├── sdk/cards.ts      # question cards, approval cards JSON 2.0
│   └── tracks.ts         # chat_id ↔ trackId mapping
├── tests/                # see §8
└── docs/plan.md          # this file
```

## 6. 配置与权限

**开发者后台**
1. 添加「机器人」能力；
2. 事件与回调 → 请求地址：`https://<域名>/plugins/dsh-magica-imp-lark/event`；
3. 事件：`im.message.receive_v1`；回调：`card.action.trigger`；
4. 权限：`im:message`、`im:message:send_as_bot`、`im:resource`、`im:chat:readonly`；
   若要读未 @ 的群消息与消息里的图片/文件，还需要 `im:message:readonly`（dsh-im 的经验）。

**插件配置**：`appId`（明文）、`appSecret`（`role('secret')`）、`encryptKey`（可选）、
`verificationToken`（可选）、`domain`（`lark` / `feishu`）、`label`（默认 `lark`）、`path`（默认上述路由）。

## 7. 安全

- appSecret 绝不进模板、不进日志；日志只记 `app_id`；
- 签名与时间戳都校验；缺 Encrypt Key 时也必须校验 `header.token`；
- 入向文件名清洗（禁 `..`、控制字符），下载目录固定；
- 出向附件路径必须落在助手库目录内；
- 回调路由只暴露两个子路径，其它 404；请求体上限 1MB。

## 8. 测试计划

| 层 | 内容 | 自动 |
|---|---|---|
| 契约 | 本地 mock HTTP：token 请求体、发消息体、上传 multipart 字段、资源下载 URL | ✅ |
| 入向 | 用官方示例事件 JSON 断言：文本/图片/文件/@/群聊/单聊、`event_id` 去重、3 秒超时保护 | ✅ |
| 校验 | 签名正确/错误、加密体解密、`url_verification` 原样回 challenge | ✅ |
| 卡片 | `card.action.trigger` 解析（v2 嵌套 `operator`、逗号分隔多选）、去重 TTL、非法操作人拒绝 | ✅ |
| 真实探针 | `tools/probe-lark.mjs`（已写）：token → bot info → 发文本 → 回复 → 上传图片 → 下载资源；缺凭据 SKIP | 需凭据 |
| 端到端 | 装 dev profile，群里 @ 机器人 → 会话拉起 → 回复送达 | 需开发者 |

## 9. 阶段

| 阶段 | 交付 | 验收 |
|---|---|---|
| P0 | 包骨架、config、client + token 缓存、probe | probe 能拿 token / bot info |
| P1 | `/event` 路由 + 校验 + 规范化 + `imp.send` | 群里发消息，看 imp 的 ingested 日志 |
| P2 | `/card` 路由 + 卡片 JSON + 交互桥对接 | 点卡片按钮能选一次 |
| P3 | 出向文本 + 回复线程 | `imp_response` 送达 |
| P4 | 附件双向 | 图片与文件各一次 |
| P5 | 错误/限流/重试、公网地址说明、文档 | 401/频率限制有日志与恢复 |

## 10. dsh-im 的实现经验（可直接借鉴）

| 主题 | 做法 |
|---|---|
| 事件分发 | `EventDispatcher.register({ 'im.message.receive_v1': … })`，不同事件 key 分开处理 |
| 卡片操作人 | v2 是 `event.operator.open_id`，旧版是 `event.operator.operator_id.open_id`；两路都兼容 |
| 多选值 | 官方当前给**逗号分隔字符串**，旧 SDK 给数组，解析时三种形态都接 |
| 卡片去重 | `completedCardActions` Map + 10 分钟 TTL + in-flight 去重，防双击与重推 |
| 连接状态 | 长连接方案里有 `getConnectionStatus()?.state` 与 `onReconnect` 补偿；本插件走 Webhook，不需要，但**重推补偿**思路可借用（按 `message_id` 补拉历史） |
| 附件 | 下载走 `resources` 接口，落盘前清洗文件名；上传按扩展名映射 `file_type` |
| 权限 | 只加必需权限；读未 @ 群消息要 `im:message.group_msg`，读消息内资源要 `im:message:readonly` |

## 11. 待验证（P1 前）

1. 本机 dsh web 是否允许外部 POST（CORS 无关，但反向代理要保留原始 body 与 header）；
2. `X-Lark-Signature` 算法在不同域（feishu/lark）是否一致；
3. 飞书回调是否要求 HTTPS（官方示例均为 HTTPS，本地自签需代理终止 TLS）；
4. 单应用多副本时回调只投一个实例（与长连接一致），imp 的「一个助手一个频道」是否受影响。

## 12. 已完成的接口测试

`tools/probe-lark.mjs` 在无凭据下的结果（2026-12-02）：

```
domain: https://open.larksuite.com
[PASS] reachability — HTTP 200 code=10003 msg=invalid param
[SKIP] authenticated_flow — 未设置 LARK_APP_ID / LARK_APP_SECRET
summary: PASS=1 SKIP=1 FAIL=0

domain: https://open.feishu.cn
[PASS] reachability — HTTP 200 code=10003 msg=invalid param
summary: PASS=1 SKIP=1 FAIL=0
```

说明：两个域的 token 端点都可达且返回平台标准错误体；真实调用需要 `LARK_APP_ID` /
`LARK_APP_SECRET`（以及发消息时的 `LARK_CHAT_ID`）。
